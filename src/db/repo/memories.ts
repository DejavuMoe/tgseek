import type { Db } from "../client";

export const MEMORY_CATEGORIES = ["fact", "preference", "rule", "event"] as const;
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

/** Who wrote a memory: a tool call, auto-extract, reflection, the console, an import, or `plugin:<id>`. */
export const MEMORY_SOURCES = ["tool", "auto", "reflection", "admin", "import"] as const;
export type MemorySource = (typeof MEMORY_SOURCES)[number] | `plugin:${string}`;

/**
 * Where a memory may be shown. `scope` is the conversation it lives in. The
 * other two only apply to a self-stated profile (`<instanceId>:user:<userId>`):
 * `private` entries are shown in that person's direct chat only, `everywhere`
 * entries (how to address or answer them) also when they call in a group.
 */
export const MEMORY_VISIBILITIES = ["scope", "private", "everywhere"] as const;
export type MemoryVisibility = (typeof MEMORY_VISIBILITIES)[number];

/** Why a memory left recall: replaced by a newer fact, merged, evicted at the cap, archived as unused, or removed by hand. */
export const RETIRE_REASONS = ["superseded", "merged", "evicted", "unused", "forgotten"] as const;
export type RetireReason = (typeof RETIRE_REASONS)[number];

/** Confidence of a fact the model extracted by itself; a fact someone asked to save is 1. */
export const AUTO_CONFIDENCE = 0.7;

export interface Memory {
  id: number;
  scopeKey: string;
  /** Platform user id the memory is about; null for a scope-wide memory. */
  targetUserId: string | null;
  fact: string;
  /** Platform user id of the author, or `ADMIN_ACTOR` for the Web Admin Console. */
  createdBy: string;
  createdAt: number;
  category: MemoryCategory;
  /** Pinned memories are always injected into the prompt of their scope. */
  pinned: boolean;
  /** Epoch ms after which the memory is ignored by recall/search; null = never. */
  expiresAt: number | null;
  /** Epoch ms of the last edit; 0 when never edited. */
  updatedAt: number;
  /** Id of the (now deleted) memory this one absorbed during consolidation, if any. */
  supersedesId: number | null;
  /** Epoch ms when daily consolidation last reviewed or merged this memory; null = never. */
  consolidatedAt: number | null;
  source: MemorySource;
  /** 0–1: how sure the writer was. */
  confidence: number;
  /** How often recall put this memory into a prompt. */
  useCount: number;
  lastUsedAt: number | null;
  /** Set once the memory is retired: it is no longer recalled and waits to be restored or purged. */
  supersededAt: number | null;
  /** The memory that replaced it, when there is one. */
  supersededBy: number | null;
  supersededReason: RetireReason | null;
  visibility: MemoryVisibility;
}

interface MemoryRow {
  id: number;
  scope_key: string;
  target_user_id: string | null;
  fact: string;
  created_by: string;
  created_at: number;
  category: string;
  pinned: number;
  expires_at: number | null;
  updated_at: number;
  supersedes_id: number | null;
  consolidated_at: number | null;
  source: string;
  confidence: number;
  use_count: number;
  last_used_at: number | null;
  superseded_at: number | null;
  superseded_by: number | null;
  superseded_reason: string | null;
  visibility: string;
}

interface EmbeddingRow extends MemoryRow {
  model: string;
  dim: number;
  vector: Uint8Array;
}

function toCategory(raw: string): MemoryCategory {
  return (MEMORY_CATEGORIES as readonly string[]).includes(raw) ? (raw as MemoryCategory) : "fact";
}

function toSource(raw: string): MemorySource {
  return (MEMORY_SOURCES as readonly string[]).includes(raw) || raw.startsWith("plugin:") ? (raw as MemorySource) : "tool";
}

function toMemory(row: MemoryRow): Memory {
  return {
    id: row.id,
    scopeKey: row.scope_key,
    targetUserId: row.target_user_id,
    fact: row.fact,
    createdBy: row.created_by,
    createdAt: row.created_at,
    category: toCategory(row.category),
    pinned: row.pinned === 1,
    expiresAt: row.expires_at,
    updatedAt: row.updated_at,
    supersedesId: row.supersedes_id,
    consolidatedAt: row.consolidated_at,
    source: toSource(row.source),
    confidence: row.confidence,
    useCount: row.use_count,
    lastUsedAt: row.last_used_at,
    supersededAt: row.superseded_at,
    supersededBy: row.superseded_by,
    supersededReason: (RETIRE_REASONS as readonly string[]).includes(row.superseded_reason ?? "") ? (row.superseded_reason as RetireReason) : null,
    visibility: (MEMORY_VISIBILITIES as readonly string[]).includes(row.visibility) ? (row.visibility as MemoryVisibility) : "scope",
  };
}

export interface NewMemory {
  scopeKey: string;
  targetUserId: string | null;
  fact: string;
  createdBy: string;
  category?: MemoryCategory;
  pinned?: boolean;
  expiresAt?: number | null;
  /** Defaults to `tool`. */
  source?: MemorySource;
  /** Defaults to 1. */
  confidence?: number;
  /** Defaults to `scope`. */
  visibility?: MemoryVisibility;
}

export interface MemoryPatch {
  fact?: string;
  category?: MemoryCategory;
  pinned?: boolean;
  /** null clears the expiry. */
  expiresAt?: number | null;
  confidence?: number;
  visibility?: MemoryVisibility;
  /** Defaults to now. */
  updatedAt?: number;
}

export interface MemoryFilter {
  category?: MemoryCategory;
  pinnedOnly?: boolean;
  targetUserId?: string;
  includeExpired?: boolean;
  /** List retired memories (replaced, merged, evicted, archived) instead of live ones. */
  retired?: boolean;
  source?: MemorySource;
  limit?: number;
  offset?: number;
  /** Reference time for expiry checks; defaults to now. */
  now?: number;
}

/** SQL predicate selecting memories that are neither retired nor expired at `$now`. */
const ACTIVE = "(superseded_at IS NULL AND (expires_at IS NULL OR expires_at > $now))";
/** The same for the positional queries that alias `memories` as `m` and bind the time as `?3`. */
const ACTIVE_M3 = "(m.superseded_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?3))";

/** The trigram tokenizer only indexes 3-character windows (§4.3). */
const TRIGRAM_MIN_CHARS = 3;
const MAX_RELATED_TRIGRAMS = 48;

function charLength(s: string): number {
  return [...s].length;
}

function cleanKeyword(raw: string): string {
  // Strip control characters and collapse whitespace.
  return raw.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim();
}

function ftsPhrase(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** Splits free text into punctuation-free segments and emits their distinct trigrams. */
export function trigramsOf(text: string, max = MAX_RELATED_TRIGRAMS): string[] {
  const out = new Set<string>();
  for (const segment of text.toLowerCase().split(/[\p{P}\p{S}\s]+/u)) {
    const chars = [...segment];
    for (let i = 0; i + TRIGRAM_MIN_CHARS <= chars.length; i++) {
      out.add(chars.slice(i, i + TRIGRAM_MIN_CHARS).join(""));
    }
  }
  const all = [...out];
  if (all.length <= max) return all;
  // Sample evenly so long messages are represented end to end.
  const step = all.length / max;
  return Array.from({ length: max }, (_, i) => all[Math.floor(i * step)] as string);
}

const MAX_RELATED_BIGRAMS = 24;

/** Very common 2-character words that would match almost every memory. */
// i18n-exempt-begin: Chinese stop words, matched against stored text
const BIGRAM_STOPWORDS = new Set([
  "什么", "怎么", "为什", "我们", "你们", "他们", "她们", "大家", "这个", "那个", "一个", "一下", "没有", "不是",
  "就是", "可以", "知道", "现在", "还是", "因为", "所以", "如果", "但是", "然后", "还记", "记得", "是不", "有没",
  "的人", "了吗", "的吗", "是什", "么时", "时候", "一起", "觉得", "这样", "那样", "怎样", "哪里", "哪个", "自己",
]);
// i18n-exempt-end

/**
 * Distinct 2-character windows of CJK runs (Han, kana, hangul). The trigram
 * index cannot see 2-character words (i18n-exempt: Chinese examples follow)
 * such as「火锅」「群规」, so recall uses these for a bounded LIKE pass. Very
 * common function words are skipped.
 */
export function cjkBigramsOf(text: string, max = MAX_RELATED_BIGRAMS): string[] {
  const out = new Set<string>();
  for (const run of text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu) ?? []) {
    const chars = [...run];
    for (let i = 0; i + 2 <= chars.length; i++) {
      const gram = chars.slice(i, i + 2).join("");
      if (!BIGRAM_STOPWORDS.has(gram)) out.add(gram);
    }
  }
  const all = [...out];
  if (all.length <= max) return all;
  const step = all.length / max;
  return Array.from({ length: max }, (_, i) => all[Math.floor(i * step)] as string);
}

function clampConfidence(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 1;
}

/** Canonical form for duplicate detection: case, width, whitespace and punctuation are ignored. */
export function normalizeFact(fact: string): string {
  return fact.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, "");
}

export class MemoriesRepo {
  /** Told about every memory whose text is new or changed (embedding queue). Must not throw. */
  onChange: ((memory: Memory) => void) | null = null;

  constructor(private readonly db: Db) {}

  private changed(memory: Memory): void {
    try {
      this.onChange?.(memory);
    } catch {
      // Indexing is best effort; a write never fails because of it.
    }
  }

  save(m: NewMemory): Memory {
    const now = Date.now();
    const row = this.db
      .query<MemoryRow, Record<string, string | number | null>>(
        `INSERT INTO memories (scope_key, target_user_id, fact, created_by, created_at, category, pinned, expires_at, updated_at,
           source, confidence, visibility)
         VALUES ($scope_key, $target_user_id, $fact, $created_by, $now, $category, $pinned, $expires_at, 0,
           $source, $confidence, $visibility) RETURNING *`,
      )
      .get({
        scope_key: m.scopeKey,
        target_user_id: m.targetUserId,
        fact: m.fact,
        created_by: m.createdBy,
        now,
        category: m.category ?? "fact",
        pinned: m.pinned ? 1 : 0,
        expires_at: m.expiresAt ?? null,
        source: m.source ?? "tool",
        confidence: clampConfidence(m.confidence ?? 1),
        visibility: m.visibility ?? "scope",
      });
    if (!row) throw new Error("memory insert returned no row");
    const saved = toMemory(row);
    this.changed(saved);
    return saved;
  }

  /**
   * Scope-bound lookup of a live memory (expired ones included): an id from
   * another scope and a retired memory are reported as missing.
   */
  get(scopeKey: string, id: number): Memory | null {
    const row = this.db
      .query<MemoryRow, { scope_key: string; id: number }>(
        "SELECT * FROM memories WHERE scope_key = $scope_key AND id = $id AND superseded_at IS NULL",
      )
      .get({ scope_key: scopeKey, id });
    return row ? toMemory(row) : null;
  }

  /** Model decisions expire on edits, including same-millisecond changes, but not on recall. */
  getUnchanged(scopeKey: string, snapshot: Memory): Memory | null {
    const live = this.get(scopeKey, snapshot.id);
    return live && scopeKey === snapshot.scopeKey && live.updatedAt === snapshot.updatedAt
      && live.fact === snapshot.fact && live.category === snapshot.category && live.pinned === snapshot.pinned
      && live.targetUserId === snapshot.targetUserId && live.expiresAt === snapshot.expiresAt
      && live.visibility === snapshot.visibility && live.confidence === snapshot.confidence ? live : null;
  }

  /** Like `get`, but a retired memory is returned too (console history and restore). */
  getAny(scopeKey: string, id: number): Memory | null {
    const row = this.db
      .query<MemoryRow, { scope_key: string; id: number }>("SELECT * FROM memories WHERE scope_key = $scope_key AND id = $id")
      .get({ scope_key: scopeKey, id });
    return row ? toMemory(row) : null;
  }

  /**
   * Edits a memory of `scopeKey`; fields left out stay unchanged. The FTS5
   * update trigger keeps `memories_fts` in sync. Returns null when missing.
   */
  update(scopeKey: string, id: number, patch: MemoryPatch): Memory | null {
    const sets = ["updated_at = $updated_at"];
    const params: Record<string, string | number | null> = {
      scope_key: scopeKey,
      id,
      updated_at: patch.updatedAt ?? Date.now(),
    };
    if (patch.fact !== undefined) {
      sets.push("fact = $fact");
      params.fact = patch.fact;
    }
    if (patch.category !== undefined) {
      sets.push("category = $category");
      params.category = patch.category;
    }
    if (patch.pinned !== undefined) {
      sets.push("pinned = $pinned");
      params.pinned = patch.pinned ? 1 : 0;
    }
    if (patch.expiresAt !== undefined) {
      sets.push("expires_at = $expires_at");
      params.expires_at = patch.expiresAt;
    }
    if (patch.confidence !== undefined) {
      sets.push("confidence = $confidence");
      params.confidence = clampConfidence(patch.confidence);
    }
    if (patch.visibility !== undefined) {
      sets.push("visibility = $visibility");
      params.visibility = patch.visibility;
    }
    const row = this.db
      .query<MemoryRow, Record<string, string | number | null>>(
        `UPDATE memories SET ${sets.join(", ")} WHERE scope_key = $scope_key AND id = $id AND superseded_at IS NULL RETURNING *`,
      )
      .get(params);
    if (!row) return null;
    const updated = toMemory(row);
    if (patch.fact !== undefined) this.changed(updated);
    return updated;
  }

  /**
   * Takes a memory out of recall without deleting it: the row keeps its text
   * with `superseded_at` set, loses its vector, and can be restored until it
   * is purged. Pinned memories are only retired with `force` (an explicit
   * request), never by an automatic pass.
   */
  retire(
    scopeKey: string, id: number, reason: RetireReason,
    opts: { by?: number | null; at?: number; force?: boolean } = {},
  ): boolean {
    const done = this.db
      .query(
        `UPDATE memories SET superseded_at = $at, superseded_by = $by, superseded_reason = $reason, pinned = 0
         WHERE scope_key = $scope_key AND id = $id AND superseded_at IS NULL AND (pinned = 0 OR $force = 1)`,
      )
      .run({ scope_key: scopeKey, id, at: opts.at ?? Date.now(), by: opts.by ?? null, reason, force: opts.force ? 1 : 0 }).changes > 0;
    if (done) this.db.query("DELETE FROM memory_embeddings WHERE memory_id = ?").run(id);
    return done;
  }

  /** Puts a retired memory back into recall. Returns null when it is missing or was never retired. */
  restore(scopeKey: string, id: number): Memory | null {
    const row = this.db
      .query<MemoryRow, { scope_key: string; id: number }>(
        `UPDATE memories SET superseded_at = NULL, superseded_by = NULL, superseded_reason = NULL
         WHERE scope_key = $scope_key AND id = $id AND superseded_at IS NOT NULL RETURNING *`,
      )
      .get({ scope_key: scopeKey, id });
    if (!row) return null;
    const restored = toMemory(row);
    this.changed(restored);
    return restored;
  }

  /** Deletes retired memories whose retirement is older than `cutoffMs`; returns how many. */
  purgeRetired(cutoffMs: number): number {
    return this.db.query("DELETE FROM memories WHERE superseded_at IS NOT NULL AND superseded_at <= ?").run(cutoffMs).changes;
  }

  countRetired(scopeKey: string): number {
    return (
      this.db
        .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM memories WHERE scope_key = ? AND superseded_at IS NOT NULL")
        .get(scopeKey)?.n ?? 0
    );
  }

  /** Showing a speaker fact keeps it current without raising its recall rank. */
  touch(ids: readonly number[], now = Date.now()): void {
    if (!ids.length) return;
    const marks = ids.map(() => "?").join(",");
    this.db.query(`UPDATE memories SET last_used_at = ? WHERE id IN (${marks}) AND superseded_at IS NULL`).run(now, ...ids);
  }

  /** Records that recall put these memories into a prompt. */
  markUsed(ids: readonly number[], now = Date.now()): void {
    if (ids.length === 0) return;
    const stmt = this.db.query("UPDATE memories SET use_count = use_count + 1, last_used_at = ?1 WHERE id = ?2 AND superseded_at IS NULL");
    this.db.transaction(() => {
      for (const id of ids) stmt.run(now, id);
    })();
  }

  /**
   * The unpinned memory of a scope that recall would miss least: lowest
   * confidence and use first, then the one left unused the longest. Used to
   * make room when the scope is at its cap.
   */
  evictionCandidate(scopeKey: string, now = Date.now(), source?: string): Memory | null {
    const row = this.db
      .query<MemoryRow, { scope_key: string; now: number; source: string | null }>(
        `SELECT * FROM memories WHERE scope_key = $scope_key AND pinned = 0 AND ${ACTIVE} AND ($source IS NULL OR source = $source)
         ORDER BY (confidence + min(use_count, 10) * 0.1) ASC, max(created_at, updated_at, COALESCE(last_used_at, 0)) ASC, id ASC LIMIT 1`,
      )
      .get({ scope_key: scopeKey, now, source: source ?? null });
    return row ? toMemory(row) : null;
  }

  /** Unpinned memories below `maxConfidence` that nothing has used or edited since `cutoffMs` (archive candidates). */
  listUnused(scopeKey: string, cutoffMs: number, maxConfidence: number, limit = 500, now = Date.now()): Memory[] {
    return this.db
      .query<MemoryRow, { scope_key: string; now: number; cutoff: number; conf: number; limit: number }>(
        `SELECT * FROM memories WHERE scope_key = $scope_key AND pinned = 0 AND ${ACTIVE} AND confidence < $conf
           AND max(created_at, updated_at, COALESCE(last_used_at, 0)) < $cutoff
         ORDER BY id ASC LIMIT $limit`,
      )
      .all({ scope_key: scopeKey, now, cutoff: cutoffMs, conf: maxConfidence, limit })
      .map(toMemory);
  }

  /** Deletes only when the memory belongs to `scopeKey`. */
  delete(scopeKey: string, id: number): boolean {
    return (
      this.db
        .query("DELETE FROM memories WHERE scope_key = $scope_key AND id = $id")
        .run({ scope_key: scopeKey, id }).changes > 0
    );
  }

  /** Deletes every memory of one scope, retired ones included; returns how many. */
  deleteScope(scopeKey: string): number {
    return this.db.query("DELETE FROM memories WHERE scope_key = ?").run(scopeKey).changes;
  }

  /**
   * Profile scopes (`<instanceId>:user:<userId>`) with their live entry counts, for the console's People view.
   * A person whose entries are all retired is listed too (`entries` 0), so what was retired can still be restored.
   */
  profileScopes(now = Date.now()): Array<{ scopeKey: string; entries: number; shared: number; retired: number; updatedAt: number }> {
    return this.db.query<{ scopeKey: string; entries: number; shared: number; retired: number; updatedAt: number }, { now: number }>(
      `SELECT scope_key AS scopeKey, SUM(${ACTIVE}) AS entries, SUM(${ACTIVE} AND visibility = 'everywhere') AS shared,
         SUM(superseded_at IS NOT NULL) AS retired, MAX(max(created_at, updated_at, COALESCE(superseded_at, 0))) AS updatedAt
       FROM memories WHERE scope_key LIKE '%:user:%' AND (${ACTIVE} OR superseded_at IS NOT NULL)
       GROUP BY scope_key ORDER BY updatedAt DESC`,
    ).all({ now });
  }

  /** Active (non-expired) memories of the scope. */
  countByScope(scopeKey: string, now = Date.now()): number {
    return (
      this.db
        .query<{ n: number }, { scope_key: string; now: number }>(
          `SELECT COUNT(*) AS n FROM memories WHERE scope_key = $scope_key AND ${ACTIVE}`,
        )
        .get({ scope_key: scopeKey, now })?.n ?? 0
    );
  }

  /** Active pinned memories of the scope (counts towards the per-scope pin cap). */
  countPinned(scopeKey: string, now = Date.now()): number {
    return (
      this.db
        .query<{ n: number }, { scope_key: string; now: number }>(
          `SELECT COUNT(*) AS n FROM memories WHERE scope_key = $scope_key AND pinned = 1 AND ${ACTIVE}`,
        )
        .get({ scope_key: scopeKey, now })?.n ?? 0
    );
  }

  listRecent(scopeKey: string, limit = 10, now = Date.now()): Memory[] {
    return this.db
      .query<MemoryRow, { scope_key: string; limit: number; now: number }>(
        `SELECT * FROM memories WHERE scope_key = $scope_key AND ${ACTIVE} ORDER BY id DESC LIMIT $limit`,
      )
      .all({ scope_key: scopeKey, limit, now })
      .map(toMemory);
  }

  /** Active pinned memories, newest first: always injected into the scope's prompt. */
  listPinned(scopeKey: string, limit = 5, now = Date.now()): Memory[] {
    return this.db
      .query<MemoryRow, { scope_key: string; limit: number; now: number }>(
        `SELECT * FROM memories WHERE scope_key = $scope_key AND pinned = 1 AND ${ACTIVE}
         ORDER BY id DESC LIMIT $limit`,
      )
      .all({ scope_key: scopeKey, limit, now })
      .map(toMemory);
  }

  /** Filtered listing for `memory_list`, newest first. */
  listFiltered(scopeKey: string, opts: MemoryFilter = {}): Memory[] {
    const where = ["scope_key = $scope_key"];
    const params: Record<string, string | number> = {
      scope_key: scopeKey,
      limit: opts.limit ?? 20,
      offset: opts.offset ?? 0,
    };
    if (opts.retired) {
      where.push("superseded_at IS NOT NULL");
    } else if (opts.includeExpired) {
      where.push("superseded_at IS NULL");
    } else {
      where.push(ACTIVE);
      params.now = opts.now ?? Date.now();
    }
    if (opts.source) {
      where.push("source = $source");
      params.source = opts.source;
    }
    if (opts.category) {
      where.push("category = $category");
      params.category = opts.category;
    }
    if (opts.pinnedOnly) where.push("pinned = 1");
    if (opts.targetUserId !== undefined) {
      where.push("target_user_id = $target_user_id");
      params.target_user_id = opts.targetUserId;
    }
    return this.db
      .query<MemoryRow, Record<string, string | number>>(
        `SELECT * FROM memories WHERE ${where.join(" AND ")}
         ORDER BY ${opts.retired ? "superseded_at DESC, id DESC" : "id DESC"} LIMIT $limit OFFSET $offset`,
      )
      .all(params)
      .map(toMemory);
  }

  /**
   * An active memory of the scope whose fact equals `fact` once case,
   * whitespace and punctuation are ignored (near-duplicate guard).
   */
  findDuplicate(scopeKey: string, fact: string, now = Date.now()): Memory | null {
    const key = normalizeFact(fact);
    if (!key) return null;
    // Candidates via the indexes first; fall back to a bounded scan of the scope.
    for (const m of this.search(scopeKey, fact, 10, now)) if (normalizeFact(m.fact) === key) return m;
    const rows = this.db
      .query<MemoryRow, { scope_key: string; now: number; n: number }>(
        `SELECT * FROM memories WHERE scope_key = $scope_key AND ${ACTIVE} AND length(fact) BETWEEN $n AND $n * 3 + 8
         ORDER BY id DESC LIMIT 2000`,
      )
      .all({ scope_key: scopeKey, now, n: [...key].length });
    for (const row of rows) if (normalizeFact(row.fact) === key) return toMemory(row);
    return null;
  }

  /** Discard results from embedding requests that finished after the fact changed. */
  saveEmbedding(memory: Pick<Memory, "scopeKey" | "id" | "fact">, model: string, vector: Float32Array): boolean {
    let sum = 0;
    for (const value of vector) sum += value * value;
    if (!model.trim() || !Number.isFinite(sum) || sum === 0) return false;
    const norm = Math.sqrt(sum);
    const normalized = vector.map((value) => value / norm);
    const blob = new Uint8Array(normalized.buffer);
    return this.db.query(`INSERT INTO memory_embeddings (memory_id, model, dim, vector, updated_at)
      SELECT id, $model, $dim, $blob, $now FROM memories
      WHERE id = $id AND scope_key = $scope AND fact = $fact AND superseded_at IS NULL
      ON CONFLICT(memory_id) DO UPDATE SET model = excluded.model, dim = excluded.dim,
        vector = excluded.vector, updated_at = excluded.updated_at`).run({
      model, dim: vector.length, blob, now: Date.now(), id: memory.id, scope: memory.scopeKey, fact: memory.fact,
    }).changes > 0;
  }

  embeddings(scopeKey: string, model: string | null, now: number) {
    return this.db.query<EmbeddingRow, [string, string | null, number]>(`
      SELECT m.*, e.model, e.dim, e.vector FROM memories m JOIN memory_embeddings e ON e.memory_id = m.id
      WHERE m.scope_key = ?1 AND (?2 IS NULL OR e.model = ?2) AND ${ACTIVE_M3}
    `).all(scopeKey, model, now).map(({ model, dim, vector, ...row }) => ({ memory: toMemory(row), model, dim, vector }));
  }

  hasEmbeddings(scopeKey: string, model: string | null, now: number): boolean {
    return this.db.query(`SELECT 1 FROM memories m JOIN memory_embeddings e ON e.memory_id = m.id
      WHERE m.scope_key = ?1 AND (?2 IS NULL OR e.model = ?2)
        AND ${ACTIVE_M3} LIMIT 1`).get(scopeKey, model, now) !== null;
  }

  /**
   * Cheap fingerprint of a scope's vectors of one model: it changes when a
   * vector is added, replaced or removed, or a memory is retired or deleted.
   */
  embeddingStamp(scopeKey: string, model: string): string {
    const row = this.db.query<{ n: number; t: number; s: number }, [string, string]>(`
      SELECT COUNT(*) AS n, COALESCE(MAX(e.updated_at), 0) AS t, COALESCE(SUM(e.memory_id), 0) AS s
      FROM memories m JOIN memory_embeddings e ON e.memory_id = m.id
      WHERE m.scope_key = ?1 AND e.model = ?2 AND m.superseded_at IS NULL
    `).get(scopeKey, model)!;
    return `${row.n}:${row.t}:${row.s}`;
  }

  /** The stored (unit-length) vectors of a scope's live memories for one model; expiry is checked when rows are read. */
  embeddingVectors(scopeKey: string, model: string): Array<{ id: number; dim: number; vector: Uint8Array }> {
    return this.db.query<{ id: number; dim: number; vector: Uint8Array }, [string, string]>(`
      SELECT e.memory_id AS id, e.dim, e.vector FROM memories m JOIN memory_embeddings e ON e.memory_id = m.id
      WHERE m.scope_key = ?1 AND e.model = ?2 AND m.superseded_at IS NULL ORDER BY e.memory_id
    `).all(scopeKey, model);
  }

  /** Models that have vectors in the scope (vectors of different models are never compared). */
  embeddingModels(scopeKey: string): string[] {
    return this.db.query<{ model: string }, [string]>(`
      SELECT DISTINCT e.model FROM memories m JOIN memory_embeddings e ON e.memory_id = m.id
      WHERE m.scope_key = ?1 AND m.superseded_at IS NULL
    `).all(scopeKey).map((row) => row.model);
  }

  /** Up to `limit` vectors of one model, spread over the whole table (similarity baseline; the text is not read). */
  sampleVectors(model: string, limit: number): Array<{ dim: number; vector: Uint8Array }> {
    const total = this.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM memory_embeddings WHERE model = ?").get(model)?.n ?? 0;
    if (total === 0) return [];
    const step = Math.max(1, Math.floor(total / limit));
    return this.db.query<{ dim: number; vector: Uint8Array }, [string, number, number]>(`
      SELECT dim, vector FROM (
        SELECT dim, vector, ROW_NUMBER() OVER (ORDER BY memory_id) AS rn FROM memory_embeddings WHERE model = ?1
      ) WHERE rn % ?2 = 0 LIMIT ?3
    `).all(model, step, limit);
  }

  /** Live, unexpired memories of the scope by id, in the order of `ids`. */
  getMany(scopeKey: string, ids: readonly number[], now = Date.now()): Memory[] {
    if (ids.length === 0) return [];
    const stmt = this.db.query<MemoryRow, { scope_key: string; id: number; now: number }>(
      `SELECT * FROM memories WHERE scope_key = $scope_key AND id = $id AND ${ACTIVE}`,
    );
    const out: Memory[] = [];
    for (const id of ids) {
      const row = stmt.get({ scope_key: scopeKey, id, now });
      if (row) out.push(toMemory(row));
    }
    return out;
  }

  pendingEmbeddings(model: string, afterId: number, limit: number, now = Date.now()): Memory[] {
    return this.db.query<MemoryRow, [string, number, number, number]>(`
      SELECT m.* FROM memories m LEFT JOIN memory_embeddings e ON e.memory_id = m.id
      WHERE (e.model IS NULL OR e.model != ?1) AND m.id > ?2
        AND ${ACTIVE_M3}
      ORDER BY m.id LIMIT ?4
    `).all(model, afterId, now, limit).map(toMemory);
  }

  /**
   * Include scopes that have summary threads even when they have no long-term memories. `unreviewed` leaves out
   * rules: the nightly pass never reviews them (DU-86).
   */
  scopeStats(now = Date.now()) {
    type Counts = { scopeKey: string; active: number; expired: number; pinned: number; unreviewed: number; retired: number };
    type Thread = { threadId: string; msgCount: number; updatedAt: number };
    const counts = this.db.query<Counts, [number]>(`SELECT scope_key AS scopeKey,
      SUM(superseded_at IS NULL AND (expires_at IS NULL OR expires_at > ?1)) AS active,
      SUM(superseded_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?1) AS expired,
      SUM(superseded_at IS NULL AND pinned = 1) AS pinned,
      SUM(superseded_at IS NULL AND pinned=0 AND category != 'rule' AND consolidated_at IS NULL AND (expires_at IS NULL OR expires_at > ?1)) AS unreviewed,
      SUM(superseded_at IS NOT NULL) AS retired
      FROM memories GROUP BY scope_key`).all(now);
    const scopes = new Map(counts.map(row => [row.scopeKey, { ...row, summaryThreads: [] as Thread[] }]));
    const threads = this.db.query<Thread & { scopeKey: string }, []>(`SELECT scope_key AS scopeKey, thread_id AS threadId,
      msg_count AS msgCount, updated_at AS updatedAt FROM chat_summaries ORDER BY scope_key, thread_id`).all();
    for (const { scopeKey, ...thread } of threads) {
      const scope = scopes.get(scopeKey) ?? { scopeKey, active: 0, expired: 0, pinned: 0, unreviewed: 0, retired: 0, summaryThreads: [] };
      scope.summaryThreads.push(thread);
      scopes.set(scopeKey, scope);
    }
    return [...scopes.values()].sort((a, b) => a.scopeKey.localeCompare(b.scopeKey));
  }

  /** Distinct scope keys that hold at least one memory. */
  listScopes(): string[] {
    return this.db
      .query<{ scope_key: string }, []>("SELECT DISTINCT scope_key FROM memories ORDER BY scope_key")
      .all()
      .map((r) => r.scope_key);
  }

  /**
   * Active, non-pinned memories of a scope, oldest first: the only rows daily
   * consolidation may touch (pinned rules are never auto-edited).
   */
  listForConsolidation(scopeKey: string, limit = 500, now = Date.now()): Memory[] {
    return this.db
      .query<MemoryRow, { scope_key: string; limit: number; now: number }>(
        `SELECT * FROM memories WHERE scope_key = $scope_key AND pinned = 0 AND ${ACTIVE} ORDER BY id ASC LIMIT $limit`,
      )
      .all({ scope_key: scopeKey, limit, now })
      .map(toMemory);
  }

  /**
   * Records a consolidation pass on a non-pinned memory. `supersedesId`
   * undefined keeps the previous value. Pinned rows are never touched.
   */
  markConsolidated(id: number, supersedesId: number | null | undefined, at = Date.now()): boolean {
    const keep = supersedesId === undefined;
    return (
      this.db
        .query(
          `UPDATE memories SET consolidated_at = $at, supersedes_id = CASE WHEN $keep = 1 THEN supersedes_id ELSE $sup END
           WHERE id = $id AND pinned = 0 AND superseded_at IS NULL`,
        )
        .run({ id, at, keep: keep ? 1 : 0, sup: keep ? null : supersedesId }).changes > 0
    );
  }

  /** Removes expired non-pinned memories of one scope; returns how many were deleted. */
  purgeExpiredInScope(scopeKey: string, nowMs = Date.now()): number {
    return this.db
      .query("DELETE FROM memories WHERE scope_key = $scope_key AND scope_key <> 'global' AND pinned = 0 AND superseded_at IS NULL AND expires_at IS NOT NULL AND expires_at <= $now")
      .run({ scope_key: scopeKey, now: nowMs }).changes;
  }

  /** Active profile memories about one member of the scope. */
  forUser(scopeKey: string, userId: string, limit = 5, now = Date.now()): Memory[] {
    return this.db
      .query<MemoryRow, { scope_key: string; user_id: string; limit: number; now: number }>(
        `SELECT * FROM memories WHERE scope_key = $scope_key AND target_user_id = $user_id AND ${ACTIVE}
         ORDER BY id DESC LIMIT $limit`,
      )
      .all({ scope_key: scopeKey, user_id: userId, limit, now })
      .map(toMemory);
  }

  /**
   * Keyword search (§4.3). Terms of 3+ characters go through the FTS5 trigram
   * index ranked by BM25; 1–2 character terms fall back to an indexed LIKE scan.
   * Results never leave `scopeKey`; expired memories are skipped.
   */
  search(scopeKey: string, keyword: string, limit = 10, now = Date.now()): Memory[] {
    const terms = cleanKeyword(keyword).split(" ").filter(Boolean);
    if (terms.length === 0) return [];
    const long = terms.filter((t) => charLength(t) >= TRIGRAM_MIN_CHARS);
    const short = terms.filter((t) => charLength(t) < TRIGRAM_MIN_CHARS);
    const seen = new Set<number>();
    const out: Memory[] = [];
    const push = (rows: Memory[]) => {
      for (const m of rows) {
        if (out.length >= limit) return;
        if (!seen.has(m.id)) {
          seen.add(m.id);
          out.push(m);
        }
      }
    };
    if (long.length > 0) push(this.ftsQuery(scopeKey, long.map(ftsPhrase).join(" OR "), limit, now));
    for (const term of short) {
      if (out.length >= limit) break;
      push(
        this.db
          .query<MemoryRow, { scope_key: string; pattern: string; limit: number; now: number }>(
            `SELECT * FROM memories WHERE scope_key = $scope_key AND fact LIKE $pattern ESCAPE '\\' AND ${ACTIVE}
             ORDER BY pinned DESC, max(created_at, updated_at) DESC, id DESC LIMIT $limit`,
          )
          .all({ scope_key: scopeKey, pattern: `%${escapeLike(term)}%`, limit, now })
          .map(toMemory),
      );
    }
    return out;
  }

  /**
   * Lexical candidates for a free-text message: BM25 over the message's
   * trigrams, then CJK 2-character words (bounded LIKE pass ranked by the
   * number of matching words). Nothing is added when little matches: recall
   * may return no memory at all (the relevance floor is applied by the caller).
   */
  related(scopeKey: string, text: string, limit = 8, now = Date.now()): Memory[] {
    const grams = trigramsOf(text);
    const hits = grams.length > 0 ? this.ftsQuery(scopeKey, grams.map(ftsPhrase).join(" OR "), limit, now) : [];
    if (hits.length >= limit) return hits;
    const seen = new Set(hits.map((m) => m.id));
    const add = (rows: Memory[]) => {
      for (const m of rows) {
        if (hits.length >= limit) return;
        if (!seen.has(m.id)) {
          seen.add(m.id);
          hits.push(m);
        }
      }
    };
    const keyword = cleanKeyword(text);
    if (hits.length < limit && charLength(keyword) < TRIGRAM_MIN_CHARS) add(this.search(scopeKey, keyword, limit, now));
    if (hits.length < limit) add(this.bigramQuery(scopeKey, cjkBigramsOf(text), limit, now));
    return hits;
  }

  /** Scores each active memory by how many of `bigrams` it contains; best first. */
  private bigramQuery(scopeKey: string, bigrams: string[], limit: number, now: number): Memory[] {
    if (bigrams.length === 0) return [];
    const params: Record<string, string | number> = { scope_key: scopeKey, limit, now };
    const terms = bigrams.map((g, i) => {
      params[`p${i}`] = `%${escapeLike(g)}%`;
      return `(fact LIKE $p${i} ESCAPE '\\')`;
    });
    return this.db
      .query<MemoryRow, Record<string, string | number>>(
        `SELECT * FROM (
           SELECT *, (${terms.join(" + ")}) AS score FROM memories WHERE scope_key = $scope_key AND ${ACTIVE}
         ) WHERE score > 0 ORDER BY score DESC, pinned DESC, max(created_at, updated_at) DESC, id DESC LIMIT $limit`,
      )
      .all(params)
      .map(toMemory);
  }

  private ftsQuery(scopeKey: string, match: string, limit: number, now: number): Memory[] {
    return this.db
      .query<MemoryRow, { match: string; scope_key: string; limit: number; now: number }>(
        `SELECT m.* FROM memories_fts
         JOIN memories m ON m.id = memories_fts.rowid
         WHERE memories_fts MATCH $match AND m.scope_key = $scope_key
           AND m.superseded_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > $now)
         ORDER BY bm25(memories_fts), m.pinned DESC, max(m.created_at, m.updated_at) DESC, m.id DESC LIMIT $limit`,
      )
      .all({ match, scope_key: scopeKey, limit, now })
      .map(toMemory);
  }
}
