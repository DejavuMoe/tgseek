import type { Db } from "../client";
import { escapeLike } from "./acl";
import { ftsPhrase, searchTermsOf } from "./messages";

/**
 * The knowledge-base index (schema v7): `kb_documents`, `kb_chunks` (+ the
 * trigram index `kb_chunks_fts`), `kb_embeddings` and `kb_bindings`.
 *
 * The Markdown files under `<DATA_DIR>/memory/` stay the source of truth; the
 * rows here are derived from them and can always be rebuilt. A document lives
 * in one conversation or in `global`. A `global` document is readable in a
 * conversation only through a binding (`kb_bindings`: its path, or a folder
 * above it), except for the owner in their own direct chat.
 */

export const KB_SOURCE_KINDS = ["note", "upload", "url", "import"] as const;
export type KbSourceKind = (typeof KB_SOURCE_KINDS)[number];
export const KB_DOCUMENT_STATUSES = ["pending", "ready", "failed"] as const;
export type KbDocumentStatus = (typeof KB_DOCUMENT_STATUSES)[number];

export const KB_GLOBAL_SCOPE = "global";

export interface KbDocument {
  id: number;
  scopeKey: string;
  path: string;
  title: string;
  sourceKind: KbSourceKind;
  /** Where it came from: a URL or the original file name; empty for a note. */
  sourceRef: string;
  sha256: string;
  bytes: number;
  status: KbDocumentStatus;
  error: string;
  chunkCount: number;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  indexedAt: number | null;
}

interface DocumentRow {
  id: number;
  scope_key: string;
  path: string;
  title: string;
  source_kind: string;
  source_ref: string;
  sha256: string;
  bytes: number;
  status: string;
  error: string;
  chunk_count: number;
  created_by: string;
  created_at: number;
  updated_at: number;
  indexed_at: number | null;
}

function toDocument(row: DocumentRow): KbDocument {
  return {
    id: row.id,
    scopeKey: row.scope_key,
    path: row.path,
    title: row.title,
    sourceKind: (KB_SOURCE_KINDS as readonly string[]).includes(row.source_kind) ? (row.source_kind as KbSourceKind) : "note",
    sourceRef: row.source_ref,
    sha256: row.sha256,
    bytes: row.bytes,
    status: (KB_DOCUMENT_STATUSES as readonly string[]).includes(row.status) ? (row.status as KbDocumentStatus) : "pending",
    error: row.error,
    chunkCount: row.chunk_count,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    indexedAt: row.indexed_at,
  };
}

export interface KbChunkRow {
  id: number;
  documentId: number;
  scopeKey: string;
  seq: number;
  headingPath: string;
  text: string;
  tokensEst: number;
  /** Of its document. */
  path: string;
  title: string;
  sourceKind: KbSourceKind;
  sourceRef: string;
}

interface ChunkJoinRow {
  id: number;
  document_id: number;
  scope_key: string;
  seq: number;
  heading_path: string;
  text: string;
  tokens_est: number;
  path: string;
  title: string;
  source_kind: string;
  source_ref: string;
}

function toChunk(row: ChunkJoinRow): KbChunkRow {
  return {
    id: row.id,
    documentId: row.document_id,
    scopeKey: row.scope_key,
    seq: row.seq,
    headingPath: row.heading_path,
    text: row.text,
    tokensEst: row.tokens_est,
    path: row.path,
    title: row.title,
    sourceKind: (KB_SOURCE_KINDS as readonly string[]).includes(row.source_kind) ? (row.source_kind as KbSourceKind) : "note",
    sourceRef: row.source_ref,
  };
}

const CHUNK_COLUMNS = `c.id, c.document_id, c.scope_key, c.seq, c.heading_path, c.text, c.tokens_est, d.path, d.title, d.source_kind, d.source_ref`;

/**
 * What a search may read: one conversation's own documents, plus the `global`
 * documents named here. `globalPaths: "all"` is the owner in their own direct
 * chat; a list holds the conversation's bindings (a path, or a folder ending
 * in `/`); an empty list reads no global document at all.
 */
export interface KbReadable {
  scopeKey: string;
  globalPaths: "all" | readonly string[];
}

export interface KbBinding {
  id: number;
  /** A document path, or a folder ending in `/`. */
  path: string;
  scopeKey: string;
  createdBy: string;
  createdAt: number;
}

export interface NewKbDocument {
  scopeKey: string;
  path: string;
  title: string;
  sourceKind?: KbSourceKind;
  sourceRef?: string;
  sha256: string;
  bytes: number;
  createdBy?: string;
  now?: number;
}

export class KbRepo {
  constructor(private readonly db: Db) {}

  // ---------------------------------------------------------------- documents

  getDocument(scopeKey: string, path: string): KbDocument | null {
    const row = this.db.query<DocumentRow, [string, string]>("SELECT * FROM kb_documents WHERE scope_key = ? AND path = ?").get(scopeKey, path);
    return row ? toDocument(row) : null;
  }

  getDocumentById(id: number): KbDocument | null {
    const row = this.db.query<DocumentRow, [number]>("SELECT * FROM kb_documents WHERE id = ?").get(id);
    return row ? toDocument(row) : null;
  }

  listDocuments(scopeKey: string): KbDocument[] {
    return this.db.query<DocumentRow, [string]>("SELECT * FROM kb_documents WHERE scope_key = ? ORDER BY path ASC").all(scopeKey).map(toDocument);
  }

  countDocuments(scopeKey: string): number {
    return this.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM kb_documents WHERE scope_key = ?").get(scopeKey)?.n ?? 0;
  }

  /** Whether a conversation has anything to retrieve: an indexed document of its own, or a binding. */
  hasReadableDocuments(scopeKey: string): boolean {
    return (
      this.db.query("SELECT 1 FROM kb_documents WHERE scope_key = ? AND chunk_count > 0 LIMIT 1").get(scopeKey) !== null ||
      this.db.query("SELECT 1 FROM kb_bindings WHERE scope_key = ? LIMIT 1").get(scopeKey) !== null
    );
  }

  /** Scopes that hold indexed documents. */
  documentScopes(): string[] {
    return this.db.query<{ scope_key: string }, []>("SELECT DISTINCT scope_key FROM kb_documents ORDER BY scope_key").all().map((r) => r.scope_key);
  }

  /**
   * Creates the row of a document or records its new content. Provenance
   * (`sourceKind`, `sourceRef`, `createdBy`) is kept when the caller does not
   * give it, so editing an imported file does not forget where it came from.
   */
  upsertDocument(doc: NewKbDocument): KbDocument {
    const now = doc.now ?? Date.now();
    this.db
      .query(
        `INSERT INTO kb_documents (scope_key, path, title, source_kind, source_ref, sha256, bytes, status, created_by, created_at, updated_at)
         VALUES ($scope_key, $path, $title, COALESCE($source_kind, 'note'), COALESCE($source_ref, ''), $sha256, $bytes, 'pending', COALESCE($created_by, ''), $now, $now)
         ON CONFLICT(scope_key, path) DO UPDATE SET
           title = excluded.title, sha256 = excluded.sha256, bytes = excluded.bytes, status = 'pending', error = '', updated_at = excluded.updated_at,
           source_kind = COALESCE($source_kind, kb_documents.source_kind),
           source_ref = COALESCE($source_ref, kb_documents.source_ref),
           created_by = COALESCE($created_by, kb_documents.created_by)`,
      )
      .run({
        scope_key: doc.scopeKey,
        path: doc.path,
        title: doc.title,
        source_kind: doc.sourceKind ?? null,
        source_ref: doc.sourceRef ?? null,
        sha256: doc.sha256,
        bytes: doc.bytes,
        created_by: doc.createdBy ?? null,
        now,
      });
    return this.getDocument(doc.scopeKey, doc.path)!;
  }

  failDocument(id: number, error: string, now = Date.now()): void {
    this.db.query("UPDATE kb_documents SET status = 'failed', error = ?, updated_at = ? WHERE id = ?").run(error.slice(0, 300), now, id);
  }

  /** Replaces the chunks of a document (their vectors go with them) and marks it ready. */
  replaceChunks(
    documentId: number,
    scopeKey: string,
    chunks: ReadonlyArray<{ seq: number; headingPath: string; text: string; tokensEst: number }>,
    now = Date.now(),
  ): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM kb_chunks WHERE document_id = ?").run(documentId);
      const insert = this.db.query("INSERT INTO kb_chunks (document_id, scope_key, seq, heading_path, text, tokens_est) VALUES (?, ?, ?, ?, ?, ?)");
      for (const chunk of chunks) insert.run(documentId, scopeKey, chunk.seq, chunk.headingPath, chunk.text, chunk.tokensEst);
      this.db
        .query("UPDATE kb_documents SET status = 'ready', error = '', chunk_count = ?, indexed_at = ?, updated_at = ? WHERE id = ?")
        .run(chunks.length, now, now, documentId);
    })();
  }

  deleteDocument(scopeKey: string, path: string): boolean {
    return this.db.query("DELETE FROM kb_documents WHERE scope_key = ? AND path = ?").run(scopeKey, path).changes > 0;
  }

  deleteScope(scopeKey: string): number {
    this.db.query("DELETE FROM kb_bindings WHERE scope_key = ?").run(scopeKey);
    return this.db.query("DELETE FROM kb_documents WHERE scope_key = ?").run(scopeKey).changes;
  }

  countChunks(scopeKey?: string): number {
    return scopeKey === undefined
      ? this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM kb_chunks").get()?.n ?? 0
      : this.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM kb_chunks WHERE scope_key = ?").get(scopeKey)?.n ?? 0;
  }

  chunksOf(documentId: number, limit = 50, offset = 0): KbChunkRow[] {
    return this.db
      .query<ChunkJoinRow, [number, number, number]>(
        `SELECT ${CHUNK_COLUMNS} FROM kb_chunks c JOIN kb_documents d ON d.id = c.document_id WHERE c.document_id = ? ORDER BY c.seq ASC LIMIT ? OFFSET ?`,
      )
      .all(documentId, limit, offset)
      .map(toChunk);
  }

  // ---------------------------------------------------------------- reading rules

  /** SQL condition (on aliases `c` and `d`) that keeps a query inside what `readable` may read. */
  private readableCondition(readable: KbReadable, params: Record<string, string | number>): string {
    params.kb_scope = readable.scopeKey;
    if (readable.scopeKey === KB_GLOBAL_SCOPE || readable.globalPaths === "all") {
      return readable.scopeKey === KB_GLOBAL_SCOPE ? "c.scope_key = $kb_scope" : `c.scope_key IN ($kb_scope, '${KB_GLOBAL_SCOPE}')`;
    }
    const bound = readable.globalPaths.slice(0, 200).map((path, i) => {
      if (path.endsWith("/")) {
        params[`kb_b${i}`] = `${escapeLike(path)}%`;
        return `d.path LIKE $kb_b${i} ESCAPE '\\'`;
      }
      params[`kb_b${i}`] = path;
      return `d.path = $kb_b${i}`;
    });
    return bound.length > 0 ? `(c.scope_key = $kb_scope OR (c.scope_key = '${KB_GLOBAL_SCOPE}' AND (${bound.join(" OR ")})))` : "c.scope_key = $kb_scope";
  }

  /** Whether `readable` covers one global path (a binding names it or a folder above it). */
  static covers(readable: KbReadable, scopeKey: string, path: string): boolean {
    if (scopeKey === readable.scopeKey) return true;
    if (scopeKey !== KB_GLOBAL_SCOPE) return false;
    if (readable.globalPaths === "all") return true;
    return readable.globalPaths.some((bound) => (bound.endsWith("/") ? path.startsWith(bound) : path === bound));
  }

  /**
   * Chunks matching `text`: the trigram index first (ranked by BM25), then a
   * LIKE pass for short words and CJK two-character words. Never leaves
   * `readable`.
   */
  searchChunks(readable: KbReadable, text: string, limit: number): KbChunkRow[] {
    const { phrases, likes } = searchTermsOf(text);
    const params: Record<string, string | number> = { limit };
    const cond = this.readableCondition(readable, params);
    const rows: ChunkJoinRow[] = [];
    const seen = new Set<number>();
    const add = (found: ChunkJoinRow[]) => {
      for (const row of found) {
        if (rows.length >= limit) return;
        if (!seen.has(row.id)) {
          seen.add(row.id);
          rows.push(row);
        }
      }
    };
    if (phrases.length > 0) {
      add(
        this.db
          .query<ChunkJoinRow, Record<string, string | number>>(
            `SELECT ${CHUNK_COLUMNS} FROM kb_chunks_fts JOIN kb_chunks c ON c.id = kb_chunks_fts.rowid JOIN kb_documents d ON d.id = c.document_id
             WHERE kb_chunks_fts MATCH $match AND ${cond} ORDER BY bm25(kb_chunks_fts), c.id ASC LIMIT $limit`,
          )
          .all({ ...params, match: phrases.map(ftsPhrase).join(" OR ") }),
      );
    }
    if (rows.length < limit && likes.length > 0) {
      const likeParams: Record<string, string | number> = { ...params };
      const score = likes.map((term, i) => {
        likeParams[`p${i}`] = `%${escapeLike(term)}%`;
        return `((c.heading_path || ' ' || c.text) LIKE $p${i} ESCAPE '\\')`;
      });
      add(
        this.db
          .query<ChunkJoinRow, Record<string, string | number>>(
            `SELECT * FROM (
               SELECT ${CHUNK_COLUMNS}, (${score.join(" + ")}) AS score FROM kb_chunks c JOIN kb_documents d ON d.id = c.document_id WHERE ${cond}
             ) WHERE score > 0 ORDER BY score DESC, id ASC LIMIT $limit`,
          )
          .all(likeParams),
      );
    }
    return rows.map(toChunk);
  }

  /** Chunks by id, filtered to what `readable` may read. */
  chunksByIds(readable: KbReadable, ids: readonly number[]): KbChunkRow[] {
    if (ids.length === 0) return [];
    const params: Record<string, string | number> = {};
    const cond = this.readableCondition(readable, params);
    const marks = ids.map((id, i) => {
      params[`id${i}`] = id;
      return `$id${i}`;
    });
    return this.db
      .query<ChunkJoinRow, Record<string, string | number>>(
        `SELECT ${CHUNK_COLUMNS} FROM kb_chunks c JOIN kb_documents d ON d.id = c.document_id WHERE c.id IN (${marks.join(",")}) AND ${cond}`,
      )
      .all(params)
      .map(toChunk);
  }

  // ---------------------------------------------------------------- embeddings

  /** Chunks without a vector of `model`, oldest first. */
  /** Chunks without a vector of `model`, oldest first, leaving out the conversations and documents in `skip`. */
  pendingEmbeddings(
    model: string,
    limit: number,
    skip: { scopes?: readonly string[]; documents?: readonly number[] } = {},
  ): Array<{ scopeKey: string; id: number; documentId: number; headingPath: string; text: string }> {
    const scopes = skip.scopes ?? [];
    const documents = skip.documents ?? [];
    const marks = (count: number) => Array.from({ length: count }, () => "?").join(", ");
    return this.db
      .query<{ scope_key: string; id: number; document_id: number; heading_path: string; text: string }, Array<string | number>>(
        `SELECT c.scope_key, c.id, c.document_id, c.heading_path, c.text FROM kb_chunks c LEFT JOIN kb_embeddings e ON e.chunk_id = c.id AND e.model = ?
         WHERE e.chunk_id IS NULL${scopes.length ? ` AND c.scope_key NOT IN (${marks(scopes.length)})` : ""}${documents.length ? ` AND c.document_id NOT IN (${marks(documents.length)})` : ""}
         ORDER BY c.id ASC LIMIT ?`,
      )
      .all(model, ...scopes, ...documents, limit)
      .map((row) => ({ scopeKey: row.scope_key, id: row.id, documentId: row.document_id, headingPath: row.heading_path, text: row.text }));
  }

  /** Stores the vector of a chunk that still exists. */
  saveEmbedding(chunkId: number, model: string, vector: Int8Array, now = Date.now()): boolean {
    return (
      this.db
        .query(
          `INSERT INTO kb_embeddings (chunk_id, model, dim, vector, updated_at)
           SELECT id, $model, $dim, $vector, $now FROM kb_chunks WHERE id = $id
           ON CONFLICT(chunk_id) DO UPDATE SET model = excluded.model, dim = excluded.dim, vector = excluded.vector, updated_at = excluded.updated_at`,
        )
        .run({ id: chunkId, model, dim: vector.length, vector: new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength), now }).changes > 0
    );
  }

  /** Changes whenever the vectors a search over these scopes would load change. */
  embeddingStamp(scopeKeys: readonly string[], model: string): string {
    const marks = scopeKeys.map(() => "?").join(",");
    const row = this.db
      .query<{ n: number; latest: number | null; top: number | null }, string[]>(
        `SELECT COUNT(*) AS n, MAX(e.updated_at) AS latest, MAX(e.chunk_id) AS top FROM kb_embeddings e JOIN kb_chunks c ON c.id = e.chunk_id
         WHERE e.model = ? AND c.scope_key IN (${marks})`,
      )
      .get(model, ...scopeKeys);
    return `${row?.n ?? 0}:${row?.latest ?? 0}:${row?.top ?? 0}`;
  }

  /** Every vector of `model` in these scopes, with the path of its document (bindings are applied by the reader). */
  embeddingVectors(scopeKeys: readonly string[], model: string): Array<{ id: number; scopeKey: string; path: string; dim: number; vector: Uint8Array }> {
    const marks = scopeKeys.map(() => "?").join(",");
    return this.db
      .query<{ id: number; scope_key: string; path: string; dim: number; vector: Uint8Array }, string[]>(
        `SELECT c.id, c.scope_key, d.path, e.dim, e.vector FROM kb_embeddings e JOIN kb_chunks c ON c.id = e.chunk_id JOIN kb_documents d ON d.id = c.document_id
         WHERE e.model = ? AND c.scope_key IN (${marks}) ORDER BY c.id ASC`,
      )
      .all(model, ...scopeKeys)
      .map((row) => ({ id: row.id, scopeKey: row.scope_key, path: row.path, dim: row.dim, vector: row.vector }));
  }

  /** The embedding models that hold vectors in these scopes. */
  embeddingModels(scopeKeys: readonly string[]): string[] {
    const marks = scopeKeys.map(() => "?").join(",");
    return this.db
      .query<{ model: string }, string[]>(
        `SELECT DISTINCT e.model FROM kb_embeddings e JOIN kb_chunks c ON c.id = e.chunk_id WHERE c.scope_key IN (${marks})`,
      )
      .all(...scopeKeys)
      .map((row) => row.model);
  }

  /** Chunks and embedded chunks of one scope (the console's coverage figure). */
  coverage(scopeKey: string, model: string | null): { chunks: number; embedded: number } {
    const chunks = this.countChunks(scopeKey);
    if (!model) return { chunks, embedded: 0 };
    const embedded =
      this.db
        .query<{ n: number }, [string, string]>(
          "SELECT COUNT(*) AS n FROM kb_embeddings e JOIN kb_chunks c ON c.id = e.chunk_id WHERE c.scope_key = ? AND e.model = ?",
        )
        .get(scopeKey, model)?.n ?? 0;
    return { chunks, embedded };
  }

  // ---------------------------------------------------------------- bindings

  /** Global paths a conversation may read. */
  boundPaths(scopeKey: string): string[] {
    return this.db.query<{ path: string }, [string]>("SELECT path FROM kb_bindings WHERE scope_key = ? ORDER BY path").all(scopeKey).map((r) => r.path);
  }

  listBindings(path?: string): KbBinding[] {
    const rows = path === undefined
      ? this.db.query<{ id: number; path: string; scope_key: string; created_by: string; created_at: number }, []>("SELECT * FROM kb_bindings ORDER BY path, scope_key").all()
      : this.db
          .query<{ id: number; path: string; scope_key: string; created_by: string; created_at: number }, [string]>(
            "SELECT * FROM kb_bindings WHERE path = ? ORDER BY scope_key",
          )
          .all(path);
    return rows.map((row) => ({ id: row.id, path: row.path, scopeKey: row.scope_key, createdBy: row.created_by, createdAt: row.created_at }));
  }

  bind(path: string, scopeKey: string, createdBy: string, now = Date.now()): boolean {
    return (
      this.db
        .query("INSERT OR IGNORE INTO kb_bindings (path, scope_key, created_by, created_at) VALUES (?, ?, ?, ?)")
        .run(path, scopeKey, createdBy, now).changes > 0
    );
  }

  unbind(path: string, scopeKey: string): boolean {
    return this.db.query("DELETE FROM kb_bindings WHERE path = ? AND scope_key = ?").run(path, scopeKey).changes > 0;
  }
}
