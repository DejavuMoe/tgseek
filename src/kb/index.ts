/**
 * The knowledge-base index.
 *
 * The Markdown files of `KnowledgeBase` stay the source of truth. This class
 * derives the searchable index from them: a `kb_documents` row per file, its
 * heading-aware chunks, the trigram index and, when an embedding model is
 * assigned, one `int8` vector per chunk. It is rebuilt by content hash, so it
 * can be thrown away at any time.
 *
 * Reading follows one rule everywhere (`readableFor`): a conversation reads
 * its own documents and the `global` documents bound to it; the owner in
 * their own direct chat reads all of `global`. Curated notes (`MEMORY.md`,
 * `LESSONS.md`, `USER.md`) are injected by other means and are not indexed.
 */
import { createHash } from "node:crypto";
import type { Repos } from "../db/repo";
import { KB_GLOBAL_SCOPE, KbRepo, type KbChunkRow, type KbDocument, type KbReadable, type KbSourceKind } from "../db/repo/kb";
import type { Logger } from "../logger";
import { KnowledgeBaseError, type KnowledgeBase } from "../memory/kb";
import { RESERVED_NOTE_PATHS } from "../memory/notes";
import type { BudgetKind, BudgetSubject } from "../llm/budget";
import { defaultThresholdFor, passesLexicalFloor, queryTermsOf, type MemoryEmbedder, type SimilarityCalibrator } from "../memory/search";
import type { TaskTracker } from "../util/tasks";
import { chunkMarkdown, HEADING_SEPARATOR, parseDocument } from "./chunk";

/** Chunks an installation may hold (the `kbMaxChunks` setting overrides it). */
export const KB_DEFAULT_MAX_CHUNKS = 50_000;

/**
 * Chunks one conversation's knowledge base may hold (DU-83): a fifth of the installation's limit, so one
 * conversation cannot fill it for everyone, but never less than the whole of a small limit (up to 1 000).
 * The `global` knowledge base, which only owners write, is bounded by the installation's limit alone.
 */
export function kbConversationShare(limit: number): number {
  return Math.max(Math.floor(limit / 5), Math.min(limit, 1_000));
}
const EMBED_BATCH = 16;
/**
 * Scopes whose vectors stay in memory: each scope is cached once, `global` included, whoever searches it. At the
 * worst, 32 conversations at their full share (10 000 rows of `dim` int8 bytes each by default, about 10 MB at
 * 1 024 dimensions) plus `global`: a few hundred MB only on an installation that large; the least used go first.
 */
const VECTOR_CACHE_ENTRIES = 32;
const RRF_K = 60;
const RANK_DEPTH = 40;
/** Text sent to the embedding model for one chunk. */
const EMBED_TEXT_CHARS = 6_000;

export function isReservedNote(path: string): boolean {
  return RESERVED_NOTE_PATHS.includes(path);
}

/** A unit vector as `int8` (each component × 127): a quarter of the float size, and a dot product still ranks by cosine. */
export function quantize(vector: Float32Array): Int8Array | null {
  let sum = 0;
  for (const value of vector) sum += value * value;
  if (!Number.isFinite(sum) || sum === 0) return null;
  const norm = Math.sqrt(sum);
  const out = new Int8Array(vector.length);
  for (let i = 0; i < vector.length; i++) out[i] = Math.max(-127, Math.min(127, Math.round((vector[i]! / norm) * 127)));
  return out;
}

function unit(vector: Float32Array): Float32Array | null {
  let sum = 0;
  for (const value of vector) sum += value * value;
  if (!Number.isFinite(sum) || sum === 0) return null;
  const norm = Math.sqrt(sum);
  return vector.map((value) => value / norm);
}

export interface KbHit {
  chunk: KbChunkRow;
  score: number;
  /** Matched the query's words. */
  lexical: boolean;
  /** Cosine similarity to the query, when vectors were compared. */
  similarity?: number;
}

export interface KbSearchOptions {
  subject?: BudgetSubject;
  readable: KbReadable;
  query: string;
  limit?: number;
  /**
   * Automatic retrieval for a free-text message: a lexical hit must pass the
   * relevance floor. False for a search someone asked for.
   */
  related?: boolean;
  /** Longest wait for the query embedding; after it the search goes on without vectors. */
  embedBudgetMs?: number;
  /** Similarity floor override (the console's test box). */
  threshold?: number;
}

export interface KbIndexDeps {
  repos: Pick<Repos, "kb">;
  files: Pick<KnowledgeBase, "list" | "read">;
  embedder: () => MemoryEmbedder | null;
  /** Per-model similarity floor shared with memory recall. */
  calibrator?: Pick<SimilarityCalibrator, "thresholdFor">;
  /** Redaction applied to text sent to the embedding provider. */
  scrub: (text: string) => string;
  maxChunks?: () => number;
  /** The daily budget that is used up for this work, the widest first; null when it may run. Absent: no budgets. */
  budgetStop?: (subject: BudgetSubject) => BudgetKind | null;
  /** Whether an owner's live request is exempt from the daily budgets (`budgetOwnersExempt`). */
  ownersExempt?: () => boolean;
  tasks: Pick<TaskTracker, "spawn">;
  signal: AbortSignal;
  log?: Pick<Logger, "debug" | "warn">;
  now?: () => number;
}

/** The vectors of one scope for one model (DU-84: a scope's vectors are held once, never per reader). */
interface CachedVectors {
  stamp: string;
  dim: number;
  ids: number[];
  paths: string[];
  matrix: Int8Array;
}

/** Whose request wrote a document, as the tool context states it. */
export interface KbCharge {
  callerKey?: string;
  exempt?: boolean;
}

export interface KbDocumentMeta {
  sourceKind?: KbSourceKind;
  sourceRef?: string;
  createdBy?: string;
  /**
   * The member whose request wrote this text (`callerKey`: `<instanceId>:user:<userId>`, from the trusted tool
   * context; `exempt`: an owner's live turn): the first embedding of it counts against their daily budget too,
   * unless it is an owner's live turn and owners are exempt. Kept in memory only, for the embedding model of the
   * moment, so a later re-embedding (another model, an edit in the console) is never charged to them.
   */
  charge?: KbCharge;
}

export class KbIndexError extends Error {
  constructor(readonly code: "KB_CHUNK_LIMIT", message: string) {
    super(message);
  }
}

export class KbIndex {
  private readonly vectors = new Map<string, CachedVectors>();
  private embedding = false;
  private sweptModel: string | null = null;

  constructor(private readonly deps: KbIndexDeps) {}

  private get kb(): KbRepo {
    return this.deps.repos.kb;
  }

  /** Documents whose embedding counts against the member who wrote them a moment ago (document id → member). */
  private readonly charged = new Map<number, { callerKey: string; until: number; model: string | null }>();
  /** Conversations (`s:<scope>`) and members (`m:<callerKey>`) waiting for a daily budget, with when to ask again. */
  private readonly held = new Map<string, number>();

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  // ---------------------------------------------------------------- reading rule

  /** What a turn in `scopeKey` may read. `ownerDm`: the caller is an owner in their own direct chat. */
  readableFor(scopeKey: string, ownerDm: boolean): KbReadable {
    if (scopeKey === KB_GLOBAL_SCOPE) return { scopeKey, globalPaths: "all" };
    return { scopeKey, globalPaths: ownerDm ? "all" : this.kb.boundPaths(scopeKey) };
  }

  /** Whether `readable` may read one file (`kb_read`). */
  mayRead(readable: KbReadable, scopeKey: string, path: string): boolean {
    return KbRepo.covers(readable, scopeKey, path);
  }

  // ---------------------------------------------------------------- indexing

  /**
   * Indexes one file from its content. Unchanged content (same SHA-256 and an
   * existing index) is left alone. Throws `KbIndexError` when the installation,
   * or the conversation's share of it, has no room for the new chunks; the file
   * itself is not affected, and the passages of a version that was indexed
   * before stay searchable (the row records why the new one is not).
   */
  indexContent(scopeKey: string, path: string, content: string, meta: KbDocumentMeta = {}): KbDocument | null {
    if (isReservedNote(path)) return null;
    const sha256 = createHash("sha256").update(content).digest("hex");
    const existing = this.kb.getDocument(scopeKey, path);
    if (existing && existing.sha256 === sha256 && existing.status === "ready" && !meta.sourceKind && !meta.sourceRef) return existing;
    const parsed = parseDocument(content);
    const chunks = chunkMarkdown(content);
    const own = existing?.chunkCount ?? 0;
    const room = this.room(scopeKey, own);
    // A version no larger than the one indexed always fits: a conversation already over its share (an older
    // installation, a lowered limit) can still edit and shrink what it has.
    if (chunks.length > room.free && chunks.length > own) {
      const where = room.bound === "limit" ? "The knowledge base is at its chunk limit." : "This conversation's knowledge base is at its share of the chunk limit.";
      if (existing && existing.chunkCount > 0) {
        // The version indexed before stays as it was: better slightly out of date than not searchable at all.
        this.kb.failDocument(existing.id, `${where} The previous version stays searchable.`, this.now());
      } else {
        const failed = this.kb.upsertDocument({
          scopeKey, path, title: (parsed.title || titleFromPath(path)).slice(0, 200),
          sourceKind: meta.sourceKind ?? (existing ? undefined : sourceKindOf(parsed.frontmatter.source_kind)),
          sourceRef: meta.sourceRef ?? (existing ? undefined : parsed.frontmatter.source?.slice(0, 2_048)),
          sha256, bytes: Buffer.byteLength(content), createdBy: meta.createdBy, now: this.now(),
        });
        this.kb.failDocument(failed.id, where, this.now());
      }
      const bound = room.bound === "limit" ? `the limit is ${room.limit}` : `this conversation may hold ${room.share} of the installation's ${room.limit}`;
      throw new KbIndexError("KB_CHUNK_LIMIT", `This document needs ${chunks.length} chunks and there is room for ${Math.max(0, room.free)}; ${bound}.`);
    }
    const frontmatter = parsed.frontmatter;
    const kind = meta.sourceKind ?? (existing ? undefined : sourceKindOf(frontmatter.source_kind));
    const document = this.kb.upsertDocument({
      scopeKey,
      path,
      title: (parsed.title || titleFromPath(path)).slice(0, 200),
      sourceKind: kind,
      sourceRef: meta.sourceRef ?? (existing ? undefined : frontmatter.source?.slice(0, 2_048)),
      sha256,
      bytes: Buffer.byteLength(content),
      createdBy: meta.createdBy,
      now: this.now(),
    });
    this.kb.replaceChunks(document.id, scopeKey, chunks, this.now());
    this.forgetVectors(scopeKey);
    // The new text belongs to whoever wrote it now; an earlier writer is no longer charged for this document.
    this.charged.delete(document.id);
    const callerKey = meta.charge?.exempt && this.deps.ownersExempt?.() ? undefined : meta.charge?.callerKey;
    if (callerKey) {
      if (this.charged.size >= CHARGE_MAX) this.charged.delete(this.charged.keys().next().value!);
      this.charged.set(document.id, { callerKey, until: Date.now() + CHARGE_TTL_MS, model: this.deps.embedder()?.model ?? null });
    }
    this.embedPending();
    return this.kb.getDocument(scopeKey, path);
  }

  /** How many chunks a document of `scopeKey` that holds `own` now may grow to, and the bounds that decide it. */
  private room(scopeKey: string, own: number): { free: number; limit: number; share: number | null; bound: "limit" | "share" } {
    const limit = this.deps.maxChunks?.() ?? KB_DEFAULT_MAX_CHUNKS;
    const free = limit - (this.kb.countChunks() - own);
    if (scopeKey === KB_GLOBAL_SCOPE) return { free, limit, share: null, bound: "limit" };
    const share = kbConversationShare(limit);
    const shareFree = share - (this.kb.countChunks(scopeKey) - own);
    // The tighter of the two decides, and the error names it.
    return shareFree < free ? { free: shareFree, limit, share, bound: "share" } : { free, limit, share, bound: "limit" };
  }

  remove(scopeKey: string, path: string): void {
    if (this.kb.deleteDocument(scopeKey, path)) this.forgetVectors(scopeKey);
  }

  /**
   * Brings one scope's index in line with its files: new and changed files are
   * indexed, rows of files that are gone are dropped. A file that cannot be
   * read or indexed is recorded as failed and does not stop the rest.
   */
  syncScope(scopeKey: string): { indexed: number; removed: number; failed: number } {
    const report = { indexed: 0, removed: 0, failed: 0 };
    const rows = new Map(this.kb.listDocuments(scopeKey).map((doc) => [doc.path, doc]));
    for (const file of this.deps.files.list(scopeKey)) {
      if (this.deps.signal.aborted) return report;
      if (isReservedNote(file.path)) continue;
      const row = rows.get(file.path);
      rows.delete(file.path);
      // Same size and not touched since it was indexed: skip the read.
      if (row && row.status === "ready" && row.bytes === file.bytes && (row.indexedAt ?? 0) >= file.updatedAt) continue;
      try {
        const before = row?.sha256;
        const doc = this.indexContent(scopeKey, file.path, this.deps.files.read(scopeKey, file.path));
        if (doc && doc.sha256 !== before) report.indexed++;
      } catch (err) {
        report.failed++;
        if (!(err instanceof KnowledgeBaseError) && !(err instanceof KbIndexError)) this.deps.log?.warn("knowledge base file was not indexed", { scopeKey, path: file.path, err });
      }
    }
    for (const path of rows.keys()) {
      this.remove(scopeKey, path);
      report.removed++;
    }
    return report;
  }

  // ---------------------------------------------------------------- embeddings

  /** Cheap periodic check: embeds what is missing when an embedding model appeared or changed. */
  tick(): void {
    const model = this.deps.embedder()?.model ?? null;
    if (model !== this.sweptModel) this.sweptModel = null;
    if (model) this.embedPending();
  }

  /** Embeds chunks that have no vector of the current model, in the background, one batch after another. */
  embedPending(): void {
    if (this.embedding || this.deps.signal.aborted || !this.deps.embedder()) return;
    this.embedding = true;
    const started = this.deps.tasks.spawn(async () => {
      try {
        for (;;) {
          const embedder = this.deps.embedder();
          if (!embedder || this.deps.signal.aborted) return;
          // What waits for a budget is left out of the query and asked about again a few minutes later.
          const now = Date.now();
          for (const [key, until] of this.held) if (until <= now) this.held.delete(key);
          // A charge is for the first embedding only: it ends with its time, and with another embedding model.
          for (const [id, charge] of this.charged) {
            if (charge.model === null) charge.model = embedder.model;
            if (charge.until <= now || charge.model !== embedder.model) this.charged.delete(id);
          }
          const batch = this.kb.pendingEmbeddings(embedder.model, embedder.embedBatch ? EMBED_BATCH : 1, {
            scopes: [...this.held.keys()].filter((key) => key.startsWith("s:")).map((key) => key.slice(2)),
            // A waiting member's documents are the ones still charged to them.
            documents: [...this.charged].filter(([, charge]) => this.held.has(`m:${charge.callerKey}`)).map(([id]) => id),
          });
          if (batch.length === 0) {
            if (this.held.size === 0) this.sweptModel = embedder.model;
            return;
          }
          const chunk = batch[0]!;
          // Re-read pending chunks after each document so a concurrent edit cannot transfer an old charge.
          const chunks = batch.filter((row) => row.documentId === chunk.documentId && row.scopeKey === chunk.scopeKey);
          try {
            // Counted against the conversation, and against the member whose request just wrote the document.
            const charge = this.charged.get(chunk.documentId);
            const subject: BudgetSubject = { scopeKey: chunk.scopeKey, ...(charge ? { callerKey: charge.callerKey } : {}) };
            const stop = this.deps.budgetStop?.(subject) ?? null;
            // The installation's budget stops everything; a conversation's or a member's only their own documents.
            if (stop === "global" || (stop && this.held.size >= HELD_MAX)) return;
            if (stop) {
              // A member stop without a charge cannot be: it would be held as the conversation's.
              this.held.set(stop === "member" && charge ? `m:${charge.callerKey}` : `s:${chunk.scopeKey}`, now + HOLD_MS);
              continue;
            }
            const texts = chunks.map(({ headingPath, text }) =>
              this.deps.scrub((headingPath ? headingPath + "\n" + text : text).slice(0, EMBED_TEXT_CHARS)));
            const vectors = embedder.embedBatch
              ? await embedder.embedBatch(texts, subject)
              : [await embedder.embed(texts[0]!, subject)];
            if (this.deps.signal.aborted) return;
            if (this.deps.embedder()?.model !== embedder.model) continue;
            let missing = false;
            chunks.forEach(({ id }, i) => {
              const raw = vectors[i];
              const vector = raw && quantize(raw);
              if (vector) this.kb.saveEmbedding(id, embedder.model, vector, this.now());
              else missing = true;
            });
            // Save good siblings, then stop before a missing vector is requested forever.
            if (missing) return;
          } catch (err) {
            // The next tick tries again; a failing provider is not hammered.
            this.deps.log?.debug("knowledge base embedding failed", { chunkId: chunk.id, err });
            return;
          }
          // New vectors change the stamp of their scope; the next search of that scope reloads it.
        }
      } finally {
        this.embedding = false;
      }
    }, () => {
      this.embedding = false;
    });
    if (!started) this.embedding = false;
  }

  /** The vectors of one scope, cached per scope and model, so `global` is held once for every reader. */
  private loadVectors(scopeKey: string, model: string, dim: number): CachedVectors {
    const key = `${scopeKey}\n${model}`;
    const stamp = this.kb.embeddingStamp([scopeKey], model);
    const cached = this.vectors.get(key);
    if (cached && cached.stamp === stamp && cached.dim === dim) {
      // Most recently used last: the oldest entry is the one dropped.
      this.vectors.delete(key);
      this.vectors.set(key, cached);
      return cached;
    }
    const rows = this.kb.embeddingVectors([scopeKey], model).filter((row) => row.dim === dim && row.vector.byteLength === dim);
    const matrix = new Int8Array(rows.length * dim);
    rows.forEach((row, index) => matrix.set(new Int8Array(row.vector.buffer, row.vector.byteOffset, dim), index * dim));
    const entry: CachedVectors = { stamp, dim, ids: rows.map((r) => r.id), paths: rows.map((r) => r.path), matrix };
    this.vectors.delete(key);
    this.vectors.set(key, entry);
    if (this.vectors.size > VECTOR_CACHE_ENTRIES) this.vectors.delete(this.vectors.keys().next().value as string);
    return entry;
  }

  /** Drops the cached vectors of one scope (its chunks changed); other scopes, `global` included, stay. */
  private forgetVectors(scopeKey: string): void {
    for (const key of [...this.vectors.keys()]) if (key.startsWith(scopeKey + "\n")) this.vectors.delete(key);
  }

  /** Scopes whose vectors are in memory (tests: `global` is cached once however many conversations search it). */
  cachedVectorScopes(): string[] {
    return [...this.vectors.keys()].map((key) => key.split("\n")[0]!);
  }

  // ---------------------------------------------------------------- search

  /** Hybrid search over the chunks `readable` may read: words and vectors, fused by rank. May be empty. */
  async search(opts: KbSearchOptions): Promise<KbHit[]> {
    const { readable, limit = 5, related = false } = opts;
    const query = opts.query.trim();
    if (!query || limit < 1) return [];
    const depth = Math.max(limit, RANK_DEPTH);

    const terms = queryTermsOf(query);
    const lexical = this.kb
      .searchChunks(readable, query, depth)
      .filter((chunk) => !related || passesLexicalFloor(terms, `${chunk.headingPath} ${chunk.text}`));

    const semantic: Array<{ id: number; similarity: number }> = [];
    const embedder = this.deps.embedder();
    const scopeKeys = readable.scopeKey === KB_GLOBAL_SCOPE || (readable.globalPaths !== "all" && readable.globalPaths.length === 0)
      ? [readable.scopeKey]
      : [readable.scopeKey, KB_GLOBAL_SCOPE];
    if (embedder && this.kb.embeddingModels(scopeKeys).includes(embedder.model)) {
      const queryVector = unit((await this.embedQuery(embedder, query, opts.embedBudgetMs, opts.subject)) ?? new Float32Array(0));
      if (queryVector) {
        const threshold = opts.threshold ?? this.deps.calibrator?.thresholdFor(embedder.model) ?? defaultThresholdFor(embedder.model);
        for (const scopeKey of scopeKeys) {
          const vectors = this.loadVectors(scopeKey, embedder.model, queryVector.length);
          const { dim, matrix } = vectors;
          for (let row = 0; row < vectors.ids.length; row++) {
            if (!KbRepo.covers(readable, scopeKey, vectors.paths[row]!)) continue;
            let sum = 0;
            const offset = row * dim;
            for (let i = 0; i < dim; i++) sum += queryVector[i]! * matrix[offset + i]!;
            const similarity = sum / 127;
            if (Number.isFinite(similarity) && similarity >= threshold) semantic.push({ id: vectors.ids[row]!, similarity });
          }
        }
        semantic.sort((a, b) => b.similarity - a.similarity || a.id - b.id);
        semantic.length = Math.min(semantic.length, depth);
      }
    }

    const byId = new Map<number, KbHit>();
    for (const [rank, chunk] of lexical.entries()) byId.set(chunk.id, { chunk, score: 1 / (RRF_K + rank + 1), lexical: true });
    const missing = semantic.filter((hit) => !byId.has(hit.id)).map((hit) => hit.id);
    const fetched = new Map(this.kb.chunksByIds(readable, missing).map((chunk) => [chunk.id, chunk]));
    for (const [rank, { id, similarity }] of semantic.entries()) {
      const score = 1 / (RRF_K + rank + 1);
      const hit = byId.get(id);
      if (hit) {
        hit.score += score;
        hit.similarity = similarity;
      } else {
        const chunk = fetched.get(id);
        if (chunk) byId.set(id, { chunk, score, lexical: false, similarity });
      }
    }
    return [...byId.values()].sort((a, b) => b.score - a.score || a.chunk.id - b.chunk.id).slice(0, limit);
  }

  private async embedQuery(embedder: MemoryEmbedder, query: string, budgetMs?: number, subject?: BudgetSubject): Promise<Float32Array | null> {
    if (!budgetMs) return embedder.embed(this.deps.scrub(query), subject).catch(() => null);
    const controller = new AbortController();
    const request = embedder.embed(this.deps.scrub(query), subject, controller.signal).catch(() => null);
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
}

/** How long the embedding of a document counts against the member who wrote it. */
const CHARGE_TTL_MS = 6 * 60 * 60_000;
const CHARGE_MAX = 500;
/** How long a conversation or document that met a used-up budget is left alone before the budget is asked again. */
const HOLD_MS = 5 * 60_000;
const HELD_MAX = 200;

function sourceKindOf(value: string | undefined): KbSourceKind | undefined {
  return value === "upload" || value === "url" || value === "import" ? value : undefined;
}

function titleFromPath(path: string): string {
  return (path.split("/").pop() ?? path).replace(/\.md$/i, "");
}

// ---------------------------------------------------------------------------
// Citations

/** `document › heading` of a chunk, for a citation line. */
export function chunkLabel(chunk: Pick<KbChunkRow, "title" | "path" | "headingPath">): string {
  const title = chunk.title || titleFromPath(chunk.path);
  // The first heading usually repeats the title.
  const headings = chunk.headingPath.split(HEADING_SEPARATOR).filter((part) => part && part !== title);
  return [title, ...headings].join(HEADING_SEPARATOR);
}

/** The address of a document's source when it is a web address; nothing else is ever shown as a link. */
export function sourceUrlOf(chunk: Pick<KbChunkRow, "sourceRef">): string | undefined {
  return /^https:\/\/[^\s<>"]+$/i.test(chunk.sourceRef) ? chunk.sourceRef : undefined;
}
