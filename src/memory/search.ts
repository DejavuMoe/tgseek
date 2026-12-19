/**
 * Memory recall.
 *
 * A memory reaches a prompt only when it is relevant to the question: it must
 * share enough words with it (the lexical floor) or be closer to it than the
 * embedding model's own threshold (the semantic floor). Nothing is added to
 * fill empty places, so a turn may recall no memory at all. Candidates that
 * pass are fused by rank, then nudged by recency, use and confidence.
 *
 * Vectors are stored at unit length, so similarity is a dot product. A scope's
 * vectors are kept in a small cache keyed by a fingerprint of its rows, and
 * the query embedding gets a time budget on the reply path: when the provider
 * is slow, recall continues with the lexical ranking alone.
 */
import type { Repos } from "../db/repo";
import { cjkBigramsOf, type Memory } from "../db/repo/memories";
import { BudgetExhaustedError, type BudgetSubject } from "../llm/budget";
import type { Logger } from "../logger";
import type { TaskTracker } from "../util/tasks";

export interface MemoryEmbedder {
  model: string;
  embedBatch?(texts: readonly string[], subject?: BudgetSubject): Promise<Array<Float32Array | null>>;
  embed: (text: string, subject?: BudgetSubject, signal?: AbortSignal) => Promise<Float32Array | null>;
}

/** A later group in a queued page can pick up a replacement embedder without batch support. */
export async function embedGroup(embedder: MemoryEmbedder, texts: string[], subject: BudgetSubject | undefined, signal: AbortSignal) {
  if (embedder.embedBatch) return embedder.embedBatch(texts, subject);
  const vectors = [];
  for (const text of texts) {
    if (signal.aborted) break;
    vectors.push(await embedder.embed(text, subject));
  }
  return vectors;
}

// ---------------------------------------------------------------------------
// Indexing queue

const QUEUE_MAX = 5_000;
const SCOPE_BACKOFF_MS = 60_000;
const ERROR_BACKOFF_MS = 30_000;
const MAX_CONSECUTIVE_ERRORS = 3;
const BACKOFF_CACHE_MAX = 500;

export interface MemoryIndexerDeps {
  repos: Pick<Repos, "memories">;
  embedder: () => MemoryEmbedder | undefined;
  scrub: (text: string) => string;
  tasks: Pick<TaskTracker, "spawn">;
  signal: AbortSignal;
  log?: Logger;
}

/**
 * Embeds memories as they are written. `enqueue` is called for every
 * new or reworded memory; `sweep` walks whatever is still missing a vector of
 * the current model (after a start, a model change or a failed request).
 */
/** A full sweep runs at least this often while an embedding model is assigned. */
export const SWEEP_INTERVAL_MS = 10 * 60_000;

export class MemoryIndexer {
  private readonly queue: Array<{ scopeKey: string; id: number }> = [];
  private readonly queued = new Set<number>();
  private readonly scopeBackoff = new Map<string, number>();
  private backoffUntil = 0;
  private running = false;
  private sweptModel: string | null = null;
  private sweptAt = 0;

  constructor(private readonly deps: MemoryIndexerDeps) {}

  get pending(): number {
    return this.queue.length;
  }

  private backoffScope(scopeKey: string, until: number): void {
    const now = Date.now();
    if (this.scopeBackoff.size >= BACKOFF_CACHE_MAX) {
      for (const [k, exp] of this.scopeBackoff) if (exp <= now) this.scopeBackoff.delete(k);
      if (this.scopeBackoff.size >= BACKOFF_CACHE_MAX) this.scopeBackoff.delete(this.scopeBackoff.keys().next().value as string);
    }
    this.scopeBackoff.set(scopeKey, until);
  }

  enqueue(memory: Pick<Memory, "id" | "scopeKey">): void {
    if (this.deps.signal.aborted || this.queued.has(memory.id) || this.queue.length >= QUEUE_MAX) return;
    if (!this.deps.embedder()) return;
    this.queued.add(memory.id);
    this.queue.push({ scopeKey: memory.scopeKey, id: memory.id });
    this.drain();
  }

  /**
   * Cheap periodic check: sweeps at once when the embedding model appeared or
   * changed (memories saved before it was assigned have no vector yet), and
   * otherwise every `SWEEP_INTERVAL_MS` to retry what a failed request left.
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
    if (this.queue.length > 0 && now >= this.backoffUntil) {
      for (const [k, exp] of this.scopeBackoff) if (exp <= now) this.scopeBackoff.delete(k);
      this.drain(now);
    }
  }

  /** Queues every live memory that has no vector of the current model. */
  sweep(now = Date.now()): void {
    const embedder = this.deps.embedder();
    if (!embedder || this.deps.signal.aborted) return;
    this.sweptModel = embedder.model;
    this.sweptAt = now;
    this.backoffUntil = 0;
    this.scopeBackoff.clear();
    let cursor = 0;
    while (this.queue.length < QUEUE_MAX) {
      const page = this.deps.repos.memories.pendingEmbeddings(embedder.model, cursor, 200);
      if (page.length === 0) break;
      for (const memory of page) {
        if (this.queued.has(memory.id)) continue;
        this.queued.add(memory.id);
        this.queue.push({ scopeKey: memory.scopeKey, id: memory.id });
      }
      cursor = page[page.length - 1]!.id;
      if (page.length < 200) break;
    }
    this.drain(now);
  }

  private drain(now = Date.now()): void {
    if (this.running || this.queue.length === 0 || now < this.backoffUntil) return;
    this.running = true;
    const started = this.deps.tasks.spawn(async () => {
      const deferred: Array<{ scopeKey: string; id: number }> = [];
      let consecutiveErrors = 0;
      let abortDrain = false;
      try {
        while (this.queue.length && !this.deps.signal.aborted && !abortDrain) {
          const current = this.deps.embedder();
          if (!current) break;
          const page = this.queue.splice(0, current.embedBatch ? 100 : 1);
          for (const item of page) this.queued.delete(item.id);
          const groups = [...Map.groupBy(page, (item) => item.scopeKey)];
          const deferFrom = (startIdx: number) => {
            for (let k = startIdx; k < groups.length; k++) {
              for (const item of groups[k]![1]) deferred.push(item);
            }
          };
          for (let gi = 0; gi < groups.length; gi++) {
            const [scopeKey, group] = groups[gi]!;
            if (this.deps.signal.aborted) {
              abortDrain = true;
              break;
            }
            const until = this.scopeBackoff.get(scopeKey);
            if (until !== undefined) {
              if (Date.now() < until) {
                for (const item of group) deferred.push(item);
                continue;
              }
              this.scopeBackoff.delete(scopeKey);
            }
            const embedder = this.deps.embedder();
            if (!embedder) {
              deferFrom(gi);
              abortDrain = true;
              break;
            }
            const memories = group
              .map(({ id }) => this.deps.repos.memories.get(scopeKey, id))
              .filter((memory) => memory != null);
            if (!memories.length) continue;
            try {
              const texts = memories.map((memory) => this.deps.scrub(memory.fact));
              const vectors = await embedGroup(embedder, texts, { scopeKey }, this.deps.signal);
              if (this.deps.signal.aborted) {
                abortDrain = true;
                break;
              }
              if (this.deps.embedder()?.model !== embedder.model) continue;
              // saveEmbedding rejects a fact changed while the request was in flight.
              memories.forEach((memory, i) => {
                const vector = vectors[i];
                if (vector) this.deps.repos.memories.saveEmbedding(memory, embedder.model, vector);
              });
              consecutiveErrors = 0;
            } catch (err) {
              this.deps.log?.debug("memory embedding failed", { memoryId: group[0]!.id, scopeKey, err });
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
              this.backoffScope(scopeKey, Date.now() + SCOPE_BACKOFF_MS);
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
        }
      } finally {
        if (!this.deps.signal.aborted) {
          for (const item of deferred) {
            if (this.queued.has(item.id) || this.queue.length >= QUEUE_MAX) continue;
            this.queued.add(item.id);
            this.queue.push(item);
          }
        }
        this.running = false;
      }
    }, () => {
      this.running = false;
    });
    if (!started) this.running = false; // shutting down
  }
}

// ---------------------------------------------------------------------------
// Lexical floor

/** English words too common to show that two texts are about the same thing. */
const STOPWORDS = new Set([
  "the", "and", "for", "are", "but", "not", "you", "all", "any", "can", "had", "her", "was", "one", "our", "out", "day",
  "get", "has", "him", "his", "how", "new", "now", "old", "see", "two", "way", "who", "did", "its", "let", "put", "say",
  "she", "too", "use", "that", "with", "have", "this", "will", "your", "from", "they", "know", "want", "been", "good",
  "much", "some", "time", "very", "when", "come", "here", "just", "like", "long", "make", "many", "more", "only", "over",
  "such", "take", "than", "them", "well", "were", "what", "about", "would", "there", "their", "which", "could", "other",
  "these", "think", "please", "should", "does", "doing", "into", "then", "also", "because", "where", "why", "yes",
]);

const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const WORD = /[\p{L}\p{N}]+/gu;
/** A shared word at least this long is specific enough to count on its own. */
const STRONG_WORD_CHARS = 5;

export interface QueryTerms {
  /** Lower-cased non-CJK words of three or more characters, common words removed. */
  words: Set<string>;
  /** Two-character windows of CJK runs, common function words removed. */
  grams: Set<string>;
}

function wordsOf(text: string): Set<string> {
  const out = new Set<string>();
  for (const token of text.toLowerCase().replace(CJK_RUN, " ").match(WORD) ?? []) {
    if ([...token].length >= 3 && !STOPWORDS.has(token)) out.add(token);
  }
  return out;
}

/** Characters of grammar, not of topic: a bigram holding one says little about what a question is about. */
// i18n-exempt: Chinese function characters, matched against queries
const CJK_FUNCTION_CHARS = new Set([..."的了是在有和与或也都就还吗呢吧啊呀么什怎哪谁这那我你他她它们个请问"]);

export function queryTermsOf(text: string): QueryTerms {
  const grams = cjkBigramsOf(text, 64);
  // i18n-exempt: the Chinese example is the point of the comment
  // "群规是什么" is about 群规; 规是, 是什 and 什么 would only raise the bar for the fact that answers it.
  const topical = grams.filter((gram) => ![...gram].some((char) => CJK_FUNCTION_CHARS.has(char)));
  return { words: wordsOf(text), grams: new Set(topical.length > 0 ? topical : grams) };
}

/**
 * The lexical floor: whether `fact` shares enough with the query to be about
 * the same thing. One long word, or two shared terms of any kind, is enough.
 * A query with at most two terms needs only one of them, and a query without
 * any term (a single character, a symbol) is not judged here.
 */
export function passesLexicalFloor(terms: QueryTerms, fact: string): boolean {
  const total = terms.words.size + terms.grams.size;
  if (total === 0) return true;
  const factWords = wordsOf(fact);
  const lower = fact.toLowerCase();
  let shared = 0;
  for (const word of terms.words) {
    if (!factWords.has(word)) continue;
    if ([...word].length >= STRONG_WORD_CHARS) return true;
    shared++;
  }
  for (const gram of terms.grams) if (lower.includes(gram)) shared++;
  return shared >= (total <= 2 ? 1 : 2);
}

// ---------------------------------------------------------------------------
// Semantic floor

/** Starting thresholds by model family, used until an installation has enough vectors to measure its own. */
const MODEL_THRESHOLDS: ReadonlyArray<[RegExp, number]> = [
  [/text-embedding-3/i, 0.3],
  [/text-embedding-ada/i, 0.78],
  [/gemini-embedding|text-embedding-00|embedding-001/i, 0.55],
  [/bge|gte|e5|m3e|jina|nomic|minilm|mxbai/i, 0.55],
];
export const DEFAULT_SIMILARITY_THRESHOLD = 0.45;
const CALIBRATION_MIN_VECTORS = 30;
const CALIBRATION_SAMPLE = 160;
const CALIBRATION_TTL_MS = 6 * 3_600_000;
const THRESHOLD_MIN = 0.2;
const THRESHOLD_MAX = 0.85;

export function defaultThresholdFor(model: string): number {
  return MODEL_THRESHOLDS.find(([pattern]) => pattern.test(model))?.[1] ?? DEFAULT_SIMILARITY_THRESHOLD;
}

export function toFloat32(blob: Uint8Array, dim: number): Float32Array | null {
  if (blob.byteLength !== dim * Float32Array.BYTES_PER_ELEMENT) return null;
  return new Float32Array(Uint8Array.from(blob).buffer);
}

export function dot(a: Float32Array, b: Float32Array, offset = 0): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i]! * b[offset + i]!;
  return sum;
}

/**
 * The similarity a pair of memories needs to count as related, measured per
 * embedding model (models differ widely: unrelated texts score near 0.1 with
 * one and near 0.7 with another). The baseline is the similarity of random
 * pairs of this installation's own memories; a hit must stand clearly above
 * it (mean plus 1.5 standard deviations).
 */
export class SimilarityCalibrator {
  private readonly cache = new Map<string, { threshold: number; at: number }>();

  constructor(private readonly repos: Pick<Repos, "memories">, private readonly now: () => number = Date.now) {}

  thresholdFor(model: string): number {
    const cached = this.cache.get(model);
    if (cached && this.now() - cached.at < CALIBRATION_TTL_MS) return cached.threshold;
    const threshold = this.measure(model) ?? defaultThresholdFor(model);
    this.cache.set(model, { threshold, at: this.now() });
    return threshold;
  }

  private measure(model: string): number | null {
    const vectors: Float32Array[] = [];
    for (const row of this.repos.memories.sampleVectors(model, CALIBRATION_SAMPLE)) {
      const vector = toFloat32(row.vector, row.dim);
      if (vector && (vectors.length === 0 || vector.length === vectors[0]!.length)) vectors.push(vector);
    }
    if (vectors.length < CALIBRATION_MIN_VECTORS) return null;
    // Each vector against the ones a fixed stride away: a deterministic sample of pairs.
    const sims: number[] = [];
    for (const stride of [1, 7, 13]) {
      for (let i = 0; i + stride < vectors.length; i++) sims.push(dot(vectors[i]!, vectors[i + stride]!));
    }
    const mean = sims.reduce((sum, x) => sum + x, 0) / sims.length;
    const deviation = Math.sqrt(sims.reduce((sum, x) => sum + (x - mean) ** 2, 0) / sims.length);
    const threshold = mean + 1.5 * deviation;
    return Number.isFinite(threshold) ? Math.min(THRESHOLD_MAX, Math.max(THRESHOLD_MIN, threshold)) : null;
  }
}

// ---------------------------------------------------------------------------
// Vector cache

const CACHE_SCOPES = 64;

interface ScopeVectors {
  stamp: string;
  model: string;
  dim: number;
  ids: number[];
  /** `ids.length × dim` unit vectors, row by row. */
  matrix: Float32Array;
}

/** Keeps the vectors of recently used scopes in memory; an entry is reused while the scope's fingerprint is unchanged. */
export class MemoryVectorCache {
  private readonly scopes = new Map<string, ScopeVectors>();

  load(memories: Repos["memories"], scopeKey: string, model: string, dim: number): ScopeVectors {
    const stamp = memories.embeddingStamp(scopeKey, model);
    const key = `${scopeKey}\n${model}`;
    const cached = this.scopes.get(key);
    if (cached && cached.stamp === stamp && cached.dim === dim) {
      this.scopes.delete(key);
      this.scopes.set(key, cached); // most recently used last
      return cached;
    }
    const rows = memories.embeddingVectors(scopeKey, model).filter((row) => row.dim === dim && row.vector.byteLength === dim * 4);
    const matrix = new Float32Array(rows.length * dim);
    rows.forEach((row, index) => matrix.set(new Float32Array(Uint8Array.from(row.vector).buffer), index * dim));
    const entry: ScopeVectors = { stamp, model, dim, ids: rows.map((row) => row.id), matrix };
    this.scopes.set(key, entry);
    if (this.scopes.size > CACHE_SCOPES) this.scopes.delete(this.scopes.keys().next().value as string);
    return entry;
  }
}

// ---------------------------------------------------------------------------
// Recall

export interface RecallOptions {
  subject?: BudgetSubject;
  scopeKey: string;
  query: string;
  limit?: number;
  now?: number;
  /**
   * Automatic recall for a free-text message: the lexical floor applies. When
   * false the query is a keyword search someone asked for, and every lexical
   * match counts.
   */
  related?: boolean;
  embed?: MemoryEmbedder["embed"];
  model?: string;
  /** Longest wait for the query embedding; after it recall goes on without vectors. */
  embedBudgetMs?: number;
  cache?: MemoryVectorCache;
  calibrator?: SimilarityCalibrator;
  /** Similarity floor override (tests, the console's test box). */
  threshold?: number;
}

export interface RecallHit {
  memory: Memory;
  score: number;
  /** Passed the lexical floor. */
  lexical: boolean;
  /** Cosine similarity to the query, when vectors were compared. */
  similarity?: number;
}

const RRF_K = 60;
const RANK_DEPTH = 40;
const RECENCY_WEIGHT = 0.0015;
const USE_WEIGHT = 0.001;
const RECENCY_HALF_LIFE_DAYS = 60;
const DAY_MS = 86_400_000;

export async function embedWithin(embed: MemoryEmbedder["embed"], query: string, budgetMs?: number): Promise<Float32Array | null> {
  if (!budgetMs) return embed(query).catch(() => null); // embedding availability never blocks lexical recall
  const controller = new AbortController();
  const request = embed(query, undefined, controller.signal).catch(() => null); // embedding availability never blocks lexical recall
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, budgetMs);
  });
  try {
    return await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function unitVector(vector: Float32Array): Float32Array | null {
  let sum = 0;
  for (const value of vector) sum += value * value;
  if (!Number.isFinite(sum) || sum === 0) return null;
  const norm = Math.sqrt(sum);
  return vector.map((value) => value / norm);
}

/** Relevant memories of one scope, best first, each with how it qualified. May be empty. */
export async function recallMemories(repos: Pick<Repos, "memories">, opts: RecallOptions): Promise<RecallHit[]> {
  const { memories } = repos;
  const { scopeKey, query, limit = 8, now = Date.now(), related = false } = opts;
  if (limit < 1 || !query.trim()) return [];
  const depth = Math.max(limit, RANK_DEPTH);

  // Lexical ranking: the trigram and bigram path, plus plain keywords for an explicit search.
  const terms = queryTermsOf(query);
  const lexical: Memory[] = [];
  const seen = new Set<number>();
  const candidates = related
    ? memories.related(scopeKey, query, depth, now)
    : [...memories.search(scopeKey, query, depth, now), ...memories.related(scopeKey, query, depth, now)];
  for (const memory of candidates) {
    if (seen.has(memory.id)) continue;
    seen.add(memory.id);
    if (!related || passesLexicalFloor(terms, memory.fact)) lexical.push(memory);
  }

  // Semantic ranking: only when the scope holds vectors of exactly one comparable model.
  const semantic: Array<{ id: number; similarity: number }> = [];
  const model = opts.model ?? null;
  const models = opts.embed ? memories.embeddingModels(scopeKey) : [];
  const usable = model ? models.includes(model) : models.length === 1;
  if (opts.embed && usable) {
    const vectorModel = model ?? models[0]!;
    const queryVector = unitVector((await embedWithin(opts.embed, query, opts.embedBudgetMs)) ?? new Float32Array(0));
    if (queryVector) {
      const vectors = (opts.cache ?? new MemoryVectorCache()).load(memories, scopeKey, vectorModel, queryVector.length);
      const threshold = opts.threshold ?? opts.calibrator?.thresholdFor(vectorModel) ?? defaultThresholdFor(vectorModel);
      for (let row = 0; row < vectors.ids.length; row++) {
        const similarity = dot(queryVector, vectors.matrix, row * vectors.dim);
        if (Number.isFinite(similarity) && similarity >= threshold) semantic.push({ id: vectors.ids[row]!, similarity });
      }
      semantic.sort((a, b) => b.similarity - a.similarity || b.id - a.id);
    }
  }

  const byId = new Map<number, RecallHit>();
  for (const [rank, memory] of lexical.entries()) {
    byId.set(memory.id, { memory, score: 1 / (RRF_K + rank + 1), lexical: true });
  }
  // Cached vectors can outlive their memories. Only live rows consume a rank.
  let rank = 0;
  for (let i = 0; i < semantic.length && rank < depth; i += depth) {
    const batch = semantic.slice(i, i + depth);
    const missing = batch.filter(hit => !byId.has(hit.id)).map(hit => hit.id);
    const fetched = new Map(memories.getMany(scopeKey, missing, now).map(memory => [memory.id, memory]));
    for (const { id, similarity } of batch) {
      const hit = byId.get(id);
      const memory = hit?.memory ?? fetched.get(id);
      if (!memory) continue;
      const score = 1 / (RRF_K + rank + 1);
      byId.set(id, { memory, score: (hit?.score ?? 0) + score, lexical: !!hit, similarity });
      if (++rank === depth) break;
    }
  }
  for (const hit of byId.values()) {
    const { memory } = hit;
    const touched = Math.max(memory.createdAt, memory.updatedAt, memory.lastUsedAt ?? 0);
    const recency = 0.5 ** (Math.max(0, now - touched) / DAY_MS / RECENCY_HALF_LIFE_DAYS);
    hit.score = (hit.score + RECENCY_WEIGHT * recency + USE_WEIGHT * (Math.min(memory.useCount, 10) / 10)) * (0.85 + 0.15 * memory.confidence);
  }
  return [...byId.values()].sort((a, b) => b.score - a.score || b.memory.id - a.memory.id).slice(0, limit);
}

export interface MemoryRecallDeps {
  repos: Pick<Repos, "memories">;
  /** The current embedding model, if one is assigned. */
  embedder: () => MemoryEmbedder | undefined;
  /** Applied to the query before it leaves for the embedding provider. */
  scrub: (text: string) => string;
}

/** A query embedding is reused for this long: the memory, episode and lesson lookups of one turn ask for the same text. */
const QUERY_MEMO_MS = 60_000;
const QUERY_MEMO_MAX = 32;

/** Recall with the process-wide vector cache and per-model thresholds; shared by the reply path and the tools. */
export class MemoryRecall {
  readonly cache = new MemoryVectorCache();
  readonly calibrator: SimilarityCalibrator;
  private readonly queries = new Map<string, { at: number; request: Promise<Float32Array | null> }>();

  constructor(private readonly deps: MemoryRecallDeps) {
    this.calibrator = new SimilarityCalibrator(deps.repos);
  }

  /** The assigned embedding model, if any. */
  model(): string | undefined {
    return this.deps.embedder()?.model;
  }

  /** One request per query text and model within a minute; a failed request is not kept. */
  private embedQuery(embedder: MemoryEmbedder, query: string, subject: BudgetSubject | undefined, signal?: AbortSignal): Promise<Float32Array | null> {
    const text = this.deps.scrub(query);
    const key = `${embedder.model}\n${text}`;
    const now = Date.now();
    if (signal?.aborted) return Promise.resolve(null);
    const hit = this.queries.get(key);
    if (hit && now - hit.at < QUERY_MEMO_MS) return hit.request;
    for (const [k, v] of this.queries) if (now - v.at >= QUERY_MEMO_MS) this.queries.delete(k);
    if (this.queries.size >= QUERY_MEMO_MAX) this.queries.delete(this.queries.keys().next().value as string);
    const request = embedder.embed(text, subject, signal).then(
      (vector) => {
        if (!vector || signal?.aborted) {
          if (this.queries.get(key)?.request === request) this.queries.delete(key);
          return signal?.aborted ? null : vector;
        }
        return vector;
      },
      () => {
        if (this.queries.get(key)?.request === request) this.queries.delete(key);
        return null;
      },
    );
    this.queries.set(key, { at: now, request });
    return request;
  }

  /**
   * The unit vector of a query under the assigned model, within `budgetMs`; null without an embedding model, after a
   * failure or a timeout. The episode and lesson lookups use it, so a turn that already recalled memories pays nothing more.
   */
  async queryVector(query: string, subject?: BudgetSubject, budgetMs?: number): Promise<{ model: string; vector: Float32Array } | null> {
    const embedder = this.deps.embedder();
    if (!embedder || !query.trim()) return null;
    const raw = await embedWithin((text, _subject, signal) => this.embedQuery(embedder, text, subject, signal), query, budgetMs);
    const vector = raw ? unitVector(raw) : null;
    return vector ? { model: embedder.model, vector } : null;
  }

  recall(opts: Omit<RecallOptions, "embed" | "model" | "cache" | "calibrator">): Promise<RecallHit[]> {
    const embedder = this.deps.embedder();
    return recallMemories(this.deps.repos, {
      ...opts,
      model: embedder?.model,
      embed: embedder
        ? (query, _subject, signal) => this.embedQuery(embedder, query, opts.subject ?? { scopeKey: opts.scopeKey }, signal)
        : undefined,
      cache: this.cache,
      calibrator: this.calibrator,
    });
  }
}

/** `recallMemories` without the scores. */
export async function searchMemoriesHybrid(repos: Pick<Repos, "memories">, opts: RecallOptions): Promise<Memory[]> {
  return (await recallMemories(repos, opts)).map((hit) => hit.memory);
}

/** The text recall searches with: the message, what it replies to and the caller's previous messages. */
export function recallQueryOf(trigger: string, previous: readonly string[] = [], repliedTo?: string | null, maxChars = 1_200): string {
  const parts = [trigger, repliedTo ?? "", ...previous].map((part) => part.replace(/\s+/g, " ").trim()).filter(Boolean);
  const out: string[] = [];
  let used = 0;
  for (const part of parts) {
    if (used >= maxChars) break;
    const clipped = [...part].slice(0, maxChars - used).join("");
    out.push(clipped);
    used += clipped.length;
  }
  return out.join("\n");
}
