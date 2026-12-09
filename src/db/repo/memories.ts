import type { Db } from "../client";

export const MEMORY_CATEGORIES = ["fact", "preference", "rule", "event"] as const;
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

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
}

interface EmbeddingRow extends MemoryRow {
  model: string;
  dim: number;
  vector: Uint8Array;
}

function toCategory(raw: string): MemoryCategory {
  return (MEMORY_CATEGORIES as readonly string[]).includes(raw) ? (raw as MemoryCategory) : "fact";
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
}

export interface MemoryPatch {
  fact?: string;
  category?: MemoryCategory;
  pinned?: boolean;
  /** null clears the expiry. */
  expiresAt?: number | null;
  /** Defaults to now. */
  updatedAt?: number;
}

export interface MemoryFilter {
  category?: MemoryCategory;
  pinnedOnly?: boolean;
  targetUserId?: string;
  includeExpired?: boolean;
  limit?: number;
  offset?: number;
  /** Reference time for expiry checks; defaults to now. */
  now?: number;
}

/** SQL predicate selecting memories that have not expired at `$now`. */
const ACTIVE = "(expires_at IS NULL OR expires_at > $now)";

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
const BIGRAM_STOPWORDS = new Set([
  "什么", "怎么", "为什", "我们", "你们", "他们", "她们", "大家", "这个", "那个", "一个", "一下", "没有", "不是",
  "就是", "可以", "知道", "现在", "还是", "因为", "所以", "如果", "但是", "然后", "还记", "记得", "是不", "有没",
  "的人", "了吗", "的吗", "是什", "么时", "时候", "一起", "觉得", "这样", "那样", "怎样", "哪里", "哪个", "自己",
]);

/**
 * Distinct 2-character windows of CJK runs (Han, kana, hangul). The trigram
 * index cannot see 2-character words such as「火锅」「群规」, so recall uses
 * these for a bounded LIKE pass. Very common function words are skipped.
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

/** Canonical form for duplicate detection: case, width, whitespace and punctuation are ignored. */
export function normalizeFact(fact: string): string {
  return fact.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, "");
}

export class MemoriesRepo {
  constructor(private readonly db: Db) {}

  save(m: NewMemory): Memory {
    const now = Date.now();
    const row = this.db
      .query<MemoryRow, Record<string, string | number | null>>(
        `INSERT INTO memories (scope_key, target_user_id, fact, created_by, created_at, category, pinned, expires_at, updated_at)
         VALUES ($scope_key, $target_user_id, $fact, $created_by, $now, $category, $pinned, $expires_at, 0) RETURNING *`,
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
      });
    if (!row) throw new Error("memory insert returned no row");
    return toMemory(row);
  }

  /** Scope-bound lookup (expired memories included): an id from another scope is reported as missing. */
  get(scopeKey: string, id: number): Memory | null {
    const row = this.db
      .query<MemoryRow, { scope_key: string; id: number }>(
        "SELECT * FROM memories WHERE scope_key = $scope_key AND id = $id",
      )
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
    const row = this.db
      .query<MemoryRow, Record<string, string | number | null>>(
        `UPDATE memories SET ${sets.join(", ")} WHERE scope_key = $scope_key AND id = $id RETURNING *`,
      )
      .get(params);
    return row ? toMemory(row) : null;
  }

  /** Deletes only when the memory belongs to `scopeKey`. */
  delete(scopeKey: string, id: number): boolean {
    return (
      this.db
        .query("DELETE FROM memories WHERE scope_key = $scope_key AND id = $id")
        .run({ scope_key: scopeKey, id }).changes > 0
    );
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
    if (!opts.includeExpired) {
      where.push(ACTIVE);
      params.now = opts.now ?? Date.now();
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
        `SELECT * FROM memories WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT $limit OFFSET $offset`,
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
      SELECT id, $model, $dim, $blob, $now FROM memories WHERE id = $id AND scope_key = $scope AND fact = $fact
      ON CONFLICT(memory_id) DO UPDATE SET model = excluded.model, dim = excluded.dim,
        vector = excluded.vector, updated_at = excluded.updated_at`).run({
      model, dim: vector.length, blob, now: Date.now(), id: memory.id, scope: memory.scopeKey, fact: memory.fact,
    }).changes > 0;
  }

  embeddings(scopeKey: string, model: string | null, now: number) {
    return this.db.query<EmbeddingRow, [string, string | null, number]>(`
      SELECT m.*, e.model, e.dim, e.vector FROM memories m JOIN memory_embeddings e ON e.memory_id = m.id
      WHERE m.scope_key = ?1 AND (?2 IS NULL OR e.model = ?2) AND (m.expires_at IS NULL OR m.expires_at > ?3)
    `).all(scopeKey, model, now).map(({ model, dim, vector, ...row }) => ({ memory: toMemory(row), model, dim, vector }));
  }

  hasEmbeddings(scopeKey: string, model: string | null, now: number): boolean {
    return this.db.query(`SELECT 1 FROM memories m JOIN memory_embeddings e ON e.memory_id = m.id
      WHERE m.scope_key = ?1 AND (?2 IS NULL OR e.model = ?2)
        AND (m.expires_at IS NULL OR m.expires_at > ?3) LIMIT 1`).get(scopeKey, model, now) !== null;
  }

  pendingEmbeddings(model: string, afterId: number, limit: number, now = Date.now()): Memory[] {
    return this.db.query<MemoryRow, [string, number, number, number]>(`
      SELECT m.* FROM memories m LEFT JOIN memory_embeddings e ON e.memory_id = m.id
      WHERE (e.model IS NULL OR e.model != ?1) AND m.id > ?2
        AND (m.expires_at IS NULL OR m.expires_at > ?3)
      ORDER BY m.id LIMIT ?4
    `).all(model, afterId, now, limit).map(toMemory);
  }

  /** Include scopes that have summary threads even when they have no long-term memories. */
  scopeStats(now = Date.now()) {
    type Counts = { scopeKey: string; active: number; expired: number; pinned: number; unreviewed: number };
    type Thread = { threadId: string; msgCount: number; updatedAt: number };
    const counts = this.db.query<Counts, [number]>(`SELECT scope_key AS scopeKey,
      SUM(expires_at IS NULL OR expires_at > ?1) AS active, SUM(expires_at IS NOT NULL AND expires_at <= ?1) AS expired,
      SUM(pinned) AS pinned, SUM(pinned=0 AND consolidated_at IS NULL AND (expires_at IS NULL OR expires_at > ?1)) AS unreviewed
      FROM memories GROUP BY scope_key`).all(now);
    const scopes = new Map(counts.map(row => [row.scopeKey, { ...row, summaryThreads: [] as Thread[] }]));
    const threads = this.db.query<Thread & { scopeKey: string }, []>(`SELECT scope_key AS scopeKey, thread_id AS threadId,
      msg_count AS msgCount, updated_at AS updatedAt FROM chat_summaries ORDER BY scope_key, thread_id`).all();
    for (const { scopeKey, ...thread } of threads) {
      const scope = scopes.get(scopeKey) ?? { scopeKey, active: 0, expired: 0, pinned: 0, unreviewed: 0, summaryThreads: [] };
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
           WHERE id = $id AND pinned = 0`,
        )
        .run({ id, at, keep: keep ? 1 : 0, sup: keep ? null : supersedesId }).changes > 0
    );
  }

  /** Removes expired non-pinned memories of one scope; returns how many were deleted. */
  purgeExpiredInScope(scopeKey: string, nowMs = Date.now()): number {
    return this.db
      .query("DELETE FROM memories WHERE scope_key = $scope_key AND scope_key <> 'global' AND pinned = 0 AND expires_at IS NOT NULL AND expires_at <= $now")
      .run({ scope_key: scopeKey, now: nowMs }).changes;
  }

  /** Physically removes expired memories; returns how many were deleted. */
  purgeExpired(nowMs = Date.now()): number {
    return this.db
      .query("DELETE FROM memories WHERE scope_key <> 'global' AND pinned = 0 AND expires_at IS NOT NULL AND expires_at <= $now")
      .run({ now: nowMs }).changes;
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
   * Memories relevant to a free-text message: BM25 over the message's
   * trigrams, then CJK 2-character words (bounded LIKE pass ranked by the
   * number of matching words), topped up with the most recent memories.
   */
  related(scopeKey: string, text: string, limit = 8, now = Date.now(), fillRecent = true): Memory[] {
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
    if (fillRecent && hits.length < limit) add(this.listRecent(scopeKey, limit, now));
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
           AND (m.expires_at IS NULL OR m.expires_at > $now)
         ORDER BY bm25(memories_fts), m.pinned DESC, max(m.created_at, m.updated_at) DESC, m.id DESC LIMIT $limit`,
      )
      .all({ match, scope_key: scopeKey, limit, now })
      .map(toMemory);
  }
}
