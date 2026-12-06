import type { Db } from "../client";

export interface Memory {
  id: number;
  scopeKey: string;
  targetUserId: number | null;
  fact: string;
  createdBy: number;
  createdAt: number;
}

interface MemoryRow {
  id: number;
  scope_key: string;
  target_user_id: number | null;
  fact: string;
  created_by: number;
  created_at: number;
}

function toMemory(row: MemoryRow): Memory {
  return {
    id: row.id,
    scopeKey: row.scope_key,
    targetUserId: row.target_user_id,
    fact: row.fact,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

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

export class MemoriesRepo {
  constructor(private readonly db: Db) {}

  save(m: { scopeKey: string; targetUserId: number | null; fact: string; createdBy: number }): Memory {
    const row = this.db
      .query<MemoryRow, Record<string, string | number | null>>(
        `INSERT INTO memories (scope_key, target_user_id, fact, created_by, created_at)
         VALUES ($scope_key, $target_user_id, $fact, $created_by, $now) RETURNING *`,
      )
      .get({
        scope_key: m.scopeKey,
        target_user_id: m.targetUserId,
        fact: m.fact,
        created_by: m.createdBy,
        now: Date.now(),
      });
    if (!row) throw new Error("memory insert returned no row");
    return toMemory(row);
  }

  /** Scope-bound lookup: an id from another scope is reported as missing. */
  get(scopeKey: string, id: number): Memory | null {
    const row = this.db
      .query<MemoryRow, { scope_key: string; id: number }>(
        "SELECT * FROM memories WHERE scope_key = $scope_key AND id = $id",
      )
      .get({ scope_key: scopeKey, id });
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

  countByScope(scopeKey: string): number {
    return (
      this.db
        .query<{ n: number }, { scope_key: string }>(
          "SELECT COUNT(*) AS n FROM memories WHERE scope_key = $scope_key",
        )
        .get({ scope_key: scopeKey })?.n ?? 0
    );
  }

  listRecent(scopeKey: string, limit = 10): Memory[] {
    return this.db
      .query<MemoryRow, { scope_key: string; limit: number }>(
        "SELECT * FROM memories WHERE scope_key = $scope_key ORDER BY id DESC LIMIT $limit",
      )
      .all({ scope_key: scopeKey, limit })
      .map(toMemory);
  }

  /** Profile memories about one member of the scope. */
  forUser(scopeKey: string, userId: number, limit = 5): Memory[] {
    return this.db
      .query<MemoryRow, { scope_key: string; user_id: number; limit: number }>(
        `SELECT * FROM memories WHERE scope_key = $scope_key AND target_user_id = $user_id
         ORDER BY id DESC LIMIT $limit`,
      )
      .all({ scope_key: scopeKey, user_id: userId, limit })
      .map(toMemory);
  }

  /**
   * Keyword search (§4.3). Terms of 3+ characters go through the FTS5 trigram
   * index ranked by BM25; 1–2 character terms fall back to an indexed LIKE scan.
   * Results never leave `scopeKey`.
   */
  search(scopeKey: string, keyword: string, limit = 10): Memory[] {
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
    if (long.length > 0) push(this.ftsQuery(scopeKey, long.map(ftsPhrase).join(" OR "), limit));
    for (const term of short) {
      if (out.length >= limit) break;
      push(
        this.db
          .query<MemoryRow, { scope_key: string; pattern: string; limit: number }>(
            `SELECT * FROM memories WHERE scope_key = $scope_key AND fact LIKE $pattern ESCAPE '\\'
             ORDER BY id DESC LIMIT $limit`,
          )
          .all({ scope_key: scopeKey, pattern: `%${escapeLike(term)}%`, limit })
          .map(toMemory),
      );
    }
    return out;
  }

  /**
   * Memories relevant to a free-text message: BM25 over the message's
   * trigrams, topped up with the most recent memories of the scope.
   */
  related(scopeKey: string, text: string, limit = 8): Memory[] {
    if (this.countByScope(scopeKey) <= limit) return this.listRecent(scopeKey, limit);
    const grams = trigramsOf(text);
    const hits = grams.length > 0 ? this.ftsQuery(scopeKey, grams.map(ftsPhrase).join(" OR "), limit) : [];
    if (hits.length >= limit) return hits;
    const seen = new Set(hits.map((m) => m.id));
    for (const m of this.listRecent(scopeKey, limit)) {
      if (hits.length >= limit) break;
      if (!seen.has(m.id)) hits.push(m);
    }
    return hits;
  }

  private ftsQuery(scopeKey: string, match: string, limit: number): Memory[] {
    return this.db
      .query<MemoryRow, { match: string; scope_key: string; limit: number }>(
        `SELECT m.* FROM memories_fts
         JOIN memories m ON m.id = memories_fts.rowid
         WHERE memories_fts MATCH $match AND m.scope_key = $scope_key
         ORDER BY bm25(memories_fts) LIMIT $limit`,
      )
      .all({ match, scope_key: scopeKey, limit })
      .map(toMemory);
  }
}
