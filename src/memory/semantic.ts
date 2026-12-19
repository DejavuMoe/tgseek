/**
 * Search by meaning for episodes and lessons (RM-2, P5).
 *
 * The same pattern as memories (`search.ts`): a word index decides which records
 * share enough words with the query, vectors decide which are close in meaning,
 * and the two rankings are merged by rank (reciprocal rank fusion). A record
 * reaches the caller only when it passes the lexical floor or the similarity
 * floor of the embedding model (`SimilarityCalibrator`); nothing is added to
 * fill empty places.
 *
 * Without an `embedding` slot, or when it fails or is slow, everything here falls
 * back to the word index alone: no error, no new dependency. Vectors are made
 * off the reply path (`EmbeddingIndexer`): new records are queued as they are
 * written, and what is still missing (after a start, a model change or a failed
 * request) is backfilled in small bounded batches.
 */
import type { Repos } from "../db/repo";
import type { Episode } from "../db/repo/episodes";
import type { Lesson } from "../db/repo/lessons";
import { BudgetExhaustedError, type BudgetSubject } from "../llm/budget";
import type { Logger } from "../logger";
import type { TaskTracker } from "../util/tasks";
import {
  dot, embedGroup, passesLexicalFloor, queryTermsOf, toFloat32, SWEEP_INTERVAL_MS,
  type MemoryEmbedder, type MemoryRecall,
} from "./search";

// ---------------------------------------------------------------------------
// Indexing

const QUEUE_MAX = 5_000;
/** One sweep queues at most this many records; a longer backlog is taken up again at the next tick. */
const SWEEP_BATCH = 400;
const PAGE = 100;
const SCOPE_BACKOFF_MS = 60_000;
const ERROR_BACKOFF_MS = 30_000;
const MAX_CONSECUTIVE_ERRORS = 3;
const BACKOFF_CACHE_MAX = 500;

export interface EmbeddingIndexerDeps<T extends { id: number }> {
  /** For the log lines. */
  label: string;
  embedder: () => MemoryEmbedder | undefined;
  /** Applied to the text before it leaves for the embedding provider. */
  scrub: (text: string) => string;
  tasks: Pick<TaskTracker, "spawn">;
  signal: AbortSignal;
  log?: Logger;
  /** Records without a vector of `model`, after `afterId`. */
  pending: (model: string, afterId: number, limit: number) => T[];
  get: (id: number) => T | null;
  textOf: (item: T) => string;
  /** Keep private lanes separate even when a backfill is charged only to its conversation. */
  memberOf?: (item: T) => string | null;
  subjectOf?: (item: T) => BudgetSubject | undefined;
  /** Stores the vector; false when the record changed or went meanwhile. */
  save: (item: T, model: string, vector: Float32Array) => boolean;
}

/** Embeds records as they are written (`enqueue`) and walks what is still missing (`sweep`, `tick`). */
export class EmbeddingIndexer<T extends { id: number }> {
  private readonly queue: number[] = [];
  private readonly queued = new Set<number>();
  private readonly inFlight = new Set<number>();
  private readonly dirty = new Set<number>();
  private readonly keyBackoff = new Map<string, number>();
  private backoffUntil = 0;
  private running = false;
  private sweptModel: string | null = null;
  private sweptAt = 0;
  private backlog = false;

  constructor(private readonly deps: EmbeddingIndexerDeps<T>) {}

  get pending(): number {
    return this.queue.length;
  }

  private backoffKey(key: string, until: number): void {
    const now = Date.now();
    if (this.keyBackoff.size >= BACKOFF_CACHE_MAX) {
      for (const [k, exp] of this.keyBackoff) if (exp <= now) this.keyBackoff.delete(k);
      if (this.keyBackoff.size >= BACKOFF_CACHE_MAX) this.keyBackoff.delete(this.keyBackoff.keys().next().value as string);
    }
    this.keyBackoff.set(key, until);
  }

  enqueue(id: number): void {
    if (this.deps.signal.aborted || this.queued.has(id)) return;
    if (this.inFlight.has(id)) {
      this.dirty.add(id);
      return;
    }
    if (this.queue.length >= QUEUE_MAX) {
      this.backlog = true;
      return;
    }
    if (!this.deps.embedder()) return;
    this.queued.add(id);
    this.queue.push(id);
    this.drain();
  }

  /**
   * Sweeps when the model appeared or changed, while a backlog is left, and otherwise every `SWEEP_INTERVAL_MS`.
   * A provider that failed keeps its backoff across the sweeps a backlog asks for (W2-3): a backlog left by an outage
   * must not start a request again at every tick. Only a new model, the slow periodic sweep or an explicit `sweep()`
   * starts afresh, so an outage is retried once per interval at most.
   */
  tick(now = Date.now()): void {
    const model = this.deps.embedder()?.model ?? null;
    if (model === null) {
      this.sweptModel = null;
      return;
    }
    if (model !== this.sweptModel || now - this.sweptAt >= SWEEP_INTERVAL_MS) {
      this.sweep(now);
      return;
    }
    // Held back until the pause after a provider failure is over: nothing to scan or send yet.
    if (this.backlog && now >= this.backoffUntil) this.sweep(now, { keepBackoff: true });
  }

  /**
   * Queues a bounded batch of the records that have no vector of the current model. Called by hand it also forgets
   * the pauses after earlier failures; the periodic `tick` keeps them (`keepBackoff`).
   */
  sweep(now = Date.now(), opts: { keepBackoff?: boolean } = {}): void {
    const embedder = this.deps.embedder();
    if (!embedder || this.deps.signal.aborted) return;
    this.sweptModel = embedder.model;
    this.sweptAt = now;
    this.backlog = false;
    if (!opts.keepBackoff) {
      this.backoffUntil = 0;
      this.keyBackoff.clear();
    }
    let cursor = 0;
    let added = 0;
    while (this.queue.length < QUEUE_MAX) {
      const page = this.deps.pending(embedder.model, cursor, PAGE);
      if (page.length === 0) break;
      for (const item of page) {
        if (this.queued.has(item.id) || this.inFlight.has(item.id)) continue;
        if (added >= SWEEP_BATCH || this.queue.length >= QUEUE_MAX) {
          this.backlog = true;
          break;
        }
        this.queued.add(item.id);
        this.queue.push(item.id);
        added++;
      }
      if (this.backlog || page.length < PAGE) break;
      cursor = page[page.length - 1]!.id;
    }
    if (this.queue.length >= QUEUE_MAX) this.backlog = true;
    this.drain(now);
  }

  private drain(now = Date.now()): void {
    if (this.running || this.queue.length === 0 || now < this.backoffUntil) return;
    this.running = true;
    const started = this.deps.tasks.spawn(async () => {
      const deferred: number[] = [];
      let consecutiveErrors = 0;
      let abortDrain = false;
      try {
        while (this.queue.length && !this.deps.signal.aborted && !abortDrain) {
          const current = this.deps.embedder();
          if (!current) break;
          const page = this.queue.splice(0, current.embedBatch ? PAGE : 1);
          const items = page.map((id) => {
            this.queued.delete(id);
            return this.deps.get(id);
          }).filter((item) => item !== null);
          for (const item of items) this.inFlight.add(item.id);
          const keyOf = (item: T) => JSON.stringify([this.deps.subjectOf?.(item), this.deps.memberOf?.(item)]);
          const groups = [...Map.groupBy(items, keyOf)];
          const deferFrom = (startIdx: number) => {
            for (let k = startIdx; k < groups.length; k++) {
              for (const item of groups[k]![1]) deferred.push(item.id);
            }
          };
          let first = true;
          for (let gi = 0; gi < groups.length; gi++) {
            const [key, records] = groups[gi]!;
            if (this.deps.signal.aborted) {
              abortDrain = true;
              break;
            }
            const until = this.keyBackoff.get(key);
            if (until !== undefined) {
              if (Date.now() < until) {
                for (const item of records) deferred.push(item.id);
                continue;
              }
              this.keyBackoff.delete(key);
            }
            // A previous request may have outlived a deletion, retirement or change of subject.
            const group = first ? records : records.map(({ id }) => this.deps.get(id))
              .filter((item): item is T => item !== null && keyOf(item) === key);
            first = false;
            if (!group.length) continue;
            const embedder = this.deps.embedder();
            if (!embedder) {
              deferFrom(gi);
              abortDrain = true;
              break;
            }
            try {
              const model = embedder.model;
              // Later groups have just been re-read, so only changes during this request need a rerun.
              if (group !== records) for (const item of group) this.dirty.delete(item.id);
              const subject = this.deps.subjectOf?.(group[0]!);
              const texts = group.map((item) => this.deps.scrub(this.deps.textOf(item)));
              const vectors = await embedGroup(embedder, texts, subject, this.deps.signal);
              if (this.deps.signal.aborted) {
                abortDrain = true;
                break;
              }
              if (this.deps.embedder()?.model !== model) {
                this.backlog = true;
                continue;
              }
              group.forEach((item, i) => {
                const vector = vectors[i];
                if (vector && !this.dirty.has(item.id)) this.deps.save(item, model, vector);
              });
              consecutiveErrors = 0;
            } catch (err) {
              this.deps.log?.debug(`${this.deps.label} embedding failed`, { id: group[0]!.id, err });
              this.backlog = true;
              if (this.deps.signal.aborted) {
                abortDrain = true;
                break;
              }
              if (!this.deps.embedder()) {
                deferFrom(gi + 1);
                abortDrain = true;
                break;
              }
              if (err instanceof BudgetExhaustedError && err.stop.kind === "global") {
                deferFrom(gi + 1);
                this.backoffUntil = Date.now() + ERROR_BACKOFF_MS;
                abortDrain = true;
                break;
              }
              this.backoffKey(key, Date.now() + SCOPE_BACKOFF_MS);
              if (!(err instanceof BudgetExhaustedError)) {
                consecutiveErrors++;
                if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
                  deferFrom(gi + 1);
                  this.backoffUntil = Date.now() + ERROR_BACKOFF_MS;
                  abortDrain = true;
                  break;
                }
              }
            }
          }
          this.inFlight.clear();
          if (!abortDrain) {
            for (const id of this.dirty) this.enqueue(id);
          } else {
            for (const id of this.dirty) deferred.push(id);
          }
          this.dirty.clear();
        }
      } finally {
        this.inFlight.clear();
        if (!this.deps.signal.aborted) {
          for (const id of this.dirty) deferred.push(id);
          for (const id of deferred) {
            if (this.queued.has(id) || this.queue.length >= QUEUE_MAX) continue;
            this.queued.add(id);
            this.queue.push(id);
          }
          if (deferred.length > 0) this.backlog = true;
        }
        this.dirty.clear();
        this.running = false;
      }
    }, () => {
      this.running = false;
    });
    if (!started) this.running = false; // shutting down
  }
}

/** What is embedded of an episode: what was asked and how it ended. */
export function episodeText(episode: Pick<Episode, "title" | "request" | "result" | "actions">): string {
  return [episode.title, episode.request, episode.result, episode.actions].filter(Boolean).join("\n").slice(0, 2_000);
}

export interface SemanticIndexDeps {
  repos: Pick<Repos, "episodes" | "lessons">;
  embedder: () => MemoryEmbedder | undefined;
  scrub: (text: string) => string;
  tasks: Pick<TaskTracker, "spawn">;
  signal: AbortSignal;
  log?: Logger;
}

/** The vector indexes of episodes and lessons, wired to the repositories' change hooks. */
export class SemanticIndex {
  readonly episodes: EmbeddingIndexer<Episode>;
  readonly lessons: EmbeddingIndexer<Lesson>;

  constructor(private readonly deps: SemanticIndexDeps) {
    const { repos } = deps;
    const shared = { embedder: deps.embedder, scrub: deps.scrub, tasks: deps.tasks, signal: deps.signal, log: deps.log };
    this.episodes = new EmbeddingIndexer<Episode>({
      ...shared,
      label: "episode",
      pending: (model, after, limit) => repos.episodes.pendingEmbeddings(model, after, limit),
      get: (id) => repos.episodes.getById(id),
      textOf: episodeText,
      memberOf: (episode) => episode.callerId,
      subjectOf: (episode) => ({ scopeKey: episode.scopeKey }),
      save: (episode, model, vector) => repos.episodes.saveEmbedding(episode, model, vector),
    });
    this.lessons = new EmbeddingIndexer<Lesson>({
      ...shared,
      label: "lesson",
      pending: (model, after, limit) => repos.lessons.pendingEmbeddings(model, after, limit),
      get: (id) => repos.lessons.get(id),
      textOf: (lesson) => (lesson.subject ? `${lesson.subject}: ${lesson.text}` : lesson.text),
      memberOf: (lesson) => lesson.kind === "member" ? lesson.subject : null,
      subjectOf: (lesson) => (lesson.scopeKey === "global" ? undefined : { scopeKey: lesson.scopeKey }),
      save: (lesson, model, vector) => repos.lessons.saveEmbedding(lesson, model, vector),
    });
  }

  /** Hooks the repositories, so every new episode and every written or reworded lesson is embedded. */
  attach(): void {
    this.deps.repos.episodes.onChange = (episode) => this.episodes.enqueue(episode.id);
    this.deps.repos.lessons.onChange = (lesson) => this.lessons.enqueue(lesson.id);
  }

  tick(now = Date.now()): void {
    this.episodes.tick(now);
    this.lessons.tick(now);
  }
}

// ---------------------------------------------------------------------------
// Ranking

interface Row {
  id: number;
  dim: number;
  vector: Uint8Array;
}

/** Ids whose vector is at least `threshold` close to the query, closest first. */
export function similarRows(query: Float32Array, rows: readonly Row[], threshold: number, depth: number): Array<{ id: number; similarity: number }> {
  const out: Array<{ id: number; similarity: number }> = [];
  for (const row of rows) {
    const vector = toFloat32(row.vector, row.dim);
    if (!vector || vector.length !== query.length) continue;
    const similarity = dot(query, vector);
    if (Number.isFinite(similarity) && similarity >= threshold) out.push({ id: row.id, similarity });
  }
  out.sort((a, b) => b.similarity - a.similarity || b.id - a.id);
  out.length = Math.min(out.length, depth);
  return out;
}

const RRF_K = 60;
const RANK_DEPTH = 40;
const RECENCY_WEIGHT = 0.0015;
const RECENCY_HALF_LIFE_DAYS = 90;
const DAY_MS = 86_400_000;

export interface EpisodeHit {
  episode: Episode;
  score: number;
  /** Passed the lexical floor (or, for an explicit search, matched a word). */
  lexical: boolean;
  /** Cosine similarity to the query, when vectors were compared. */
  similarity?: number;
}

export interface EpisodeRecallOptions {
  scopeKey: string;
  /** Episodes are private to the caller whose lane wrote them. */
  callerId: string;
  query: string;
  limit: number;
  /** Only episodes that ended at or after this time. */
  from?: number;
  /**
   * Automatic recall for a free-text message: an episode must share enough words with it or be closer in meaning than the
   * embedding model's floor, and a query without any term matches nothing. False: a search someone asked for.
   */
  related?: boolean;
  /** The authority check of whoever reads (`mayRecallEpisode`); applied before the ranking is cut to `limit`. */
  allow?: (episode: Episode) => boolean;
  subject?: BudgetSubject;
  embedBudgetMs?: number;
  now?: number;
}

/** What an episode is judged by when the words of a message are compared with it. */
const episodeFloorText = (episode: Episode) => `${episode.title} ${episode.request} ${episode.result}`;

export interface SemanticRecallDeps {
  repos: Pick<Repos, "episodes" | "lessons">;
  recall: Pick<MemoryRecall, "queryVector" | "calibrator" | "model">;
}

/**
 * Episodes and lessons found by words and by meaning. The episode search is
 * bound to one conversation and one caller by the repository; the lessons are
 * ranked only among the candidates the caller may already carry.
 */
export class SemanticRecall {
  constructor(private readonly deps: SemanticRecallDeps) {}

  private threshold(model: string): number {
    return this.deps.recall.calibrator.thresholdFor(model);
  }

  /** The caller's own episodes in one conversation that relate to the query, best first. May be empty. */
  async episodes(opts: EpisodeRecallOptions): Promise<EpisodeHit[]> {
    const { episodes } = this.deps.repos;
    const { scopeKey, callerId, query, limit, related = false, allow, now = Date.now() } = opts;
    if (limit < 1 || !query.trim()) return [];
    const depth = Math.max(limit * 3, RANK_DEPTH);

    // Lexical ranking from the word index.
    const terms = queryTermsOf(query);
    const lexical: Episode[] = [];
    if (!related || terms.words.size + terms.grams.size > 0) {
      for (const episode of episodes.search({ scopeKey, callerId, text: query, from: opts.from, limit: depth })) {
        if (!related || passesLexicalFloor(terms, episodeFloorText(episode))) lexical.push(episode);
      }
    }

    // Semantic ranking: only when this caller's episodes hold vectors of the model that is assigned now.
    const semantic: Array<{ id: number; similarity: number }> = [];
    const model = this.deps.recall.model();
    if (model && episodes.embeddingModels(scopeKey, callerId).includes(model)) {
      const embedded = await this.deps.recall.queryVector(query, opts.subject ?? { scopeKey }, opts.embedBudgetMs);
      if (embedded && embedded.model === model) {
        semantic.push(...similarRows(embedded.vector, episodes.embeddingVectors(scopeKey, callerId, model, opts.from), this.threshold(model), depth));
      }
    }

    const byId = new Map<number, EpisodeHit>();
    for (const [rank, episode] of lexical.entries()) byId.set(episode.id, { episode, score: 1 / (RRF_K + rank + 1), lexical: true });
    const missing = semantic.filter((hit) => !byId.has(hit.id)).map((hit) => hit.id);
    const fetched = new Map(episodes.getMany(scopeKey, callerId, missing).map((episode) => [episode.id, episode]));
    const live = semantic.filter((hit) => byId.has(hit.id) || fetched.has(hit.id));
    for (const [rank, { id, similarity }] of live.entries()) {
      const score = 1 / (RRF_K + rank + 1);
      const hit = byId.get(id);
      if (hit) {
        hit.score += score;
        hit.similarity = similarity;
      } else {
        const episode = fetched.get(id);
        if (episode && (opts.from === undefined || episode.endedAt >= opts.from)) byId.set(id, { episode, score, lexical: false, similarity });
      }
    }
    const hits = [...byId.values()]
      .filter((hit) => !allow || allow(hit.episode))
      .map((hit) => ({
        ...hit,
        score: hit.score + RECENCY_WEIGHT * 0.5 ** (Math.max(0, now - hit.episode.endedAt) / DAY_MS / RECENCY_HALF_LIFE_DAYS),
      }));
    return hits.sort((a, b) => b.score - a.score || b.episode.id - a.episode.id).slice(0, limit);
  }

  /**
   * How close each candidate lesson is to the query in meaning, for those at or above the model's floor.
   * Empty without an embedding model, without vectors among the candidates, or when the embedding is slow.
   */
  async lessonSimilarities(opts: { candidates: readonly Lesson[]; query: string; subject?: BudgetSubject; embedBudgetMs?: number }): Promise<Map<number, number>> {
    const out = new Map<number, number>();
    const model = this.deps.recall.model();
    if (!model || opts.candidates.length === 0 || !opts.query.trim()) return out;
    const rows = this.deps.repos.lessons.embeddingVectors(opts.candidates.map((lesson) => lesson.id), model);
    if (rows.length === 0) return out;
    const embedded = await this.deps.recall.queryVector(opts.query, opts.subject, opts.embedBudgetMs);
    if (!embedded || embedded.model !== model) return out;
    for (const hit of similarRows(embedded.vector, rows, this.threshold(model), rows.length)) out.set(hit.id, hit.similarity);
    return out;
  }
}
