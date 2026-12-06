import type { Db } from "../client";
import { parseCapabilities, type GrantableCapability } from "../../scope";

export type SubjectType = "user" | "role";

export interface AclRule {
  scopeKey: string;
  subjectType: SubjectType;
  subjectId: string;
  capabilities: GrantableCapability[];
  grantedBy: number;
  createdAt: number;
}

export interface KnownUser {
  tgId: number;
  username: string | null;
  displayName: string;
  isBot: boolean;
  lastSeenChatId: number | null;
  updatedAt: number;
}

interface AclRow {
  scope_key: string;
  subject_type: string;
  subject_id: string;
  capabilities_json: string;
  granted_by: number;
  created_at: number;
}

interface KnownUserRow {
  tg_id: number;
  username: string | null;
  display_name: string;
  is_bot: number;
  last_seen_chat_id: number | null;
  updated_at: number;
}

function toRule(row: AclRow): AclRule {
  return {
    scopeKey: row.scope_key,
    subjectType: row.subject_type as SubjectType,
    subjectId: row.subject_id,
    capabilities: parseCapabilities(row.capabilities_json),
    grantedBy: row.granted_by,
    createdAt: row.created_at,
  };
}

function toKnownUser(row: KnownUserRow): KnownUser {
  return {
    tgId: row.tg_id,
    username: row.username,
    displayName: row.display_name,
    isBot: row.is_bot === 1,
    lastSeenChatId: row.last_seen_chat_id,
    updatedAt: row.updated_at,
  };
}

export function normalizeUsername(raw: string): string {
  return raw.trim().replace(/^@+/, "").toLowerCase();
}

export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export class AclRepo {
  constructor(private readonly db: Db) {}

  // ---- acl_rules -----------------------------------------------------------

  getRule(scopeKey: string, subjectType: SubjectType, subjectId: string): AclRule | null {
    const row = this.db
      .query<AclRow, { scope_key: string; subject_type: string; subject_id: string }>(
        `SELECT * FROM acl_rules
         WHERE scope_key = $scope_key AND subject_type = $subject_type AND subject_id = $subject_id`,
      )
      .get({ scope_key: scopeKey, subject_type: subjectType, subject_id: subjectId });
    return row ? toRule(row) : null;
  }

  /** Unions `capabilities` into the existing rule for the subject (creating it if needed). */
  grant(
    scopeKey: string,
    subjectType: SubjectType,
    subjectId: string,
    capabilities: readonly GrantableCapability[],
    grantedBy: number,
  ): AclRule {
    const existing = this.getRule(scopeKey, subjectType, subjectId);
    const merged = [...new Set([...(existing?.capabilities ?? []), ...capabilities])].sort();
    this.db
      .query(
        `INSERT INTO acl_rules (scope_key, subject_type, subject_id, capabilities_json, granted_by, created_at)
         VALUES ($scope_key, $subject_type, $subject_id, $caps, $granted_by, $now)
         ON CONFLICT(scope_key, subject_type, subject_id) DO UPDATE SET
           capabilities_json = excluded.capabilities_json,
           granted_by = excluded.granted_by`,
      )
      .run({
        scope_key: scopeKey,
        subject_type: subjectType,
        subject_id: subjectId,
        caps: JSON.stringify(merged),
        granted_by: grantedBy,
        now: Date.now(),
      });
    const saved = this.getRule(scopeKey, subjectType, subjectId);
    if (!saved) throw new Error("acl rule was not saved");
    return saved;
  }

  /**
   * Removes the given capabilities (or the whole rule when omitted). Returns the
   * remaining rule, or `null` when nothing is left. `removed` is false when no rule existed.
   */
  revoke(
    scopeKey: string,
    subjectType: SubjectType,
    subjectId: string,
    capabilities?: readonly GrantableCapability[],
  ): { removed: boolean; remaining: AclRule | null } {
    const existing = this.getRule(scopeKey, subjectType, subjectId);
    if (!existing) return { removed: false, remaining: null };
    const left = capabilities ? existing.capabilities.filter((c) => !capabilities.includes(c)) : [];
    const params = { scope_key: scopeKey, subject_type: subjectType, subject_id: subjectId };
    if (left.length === 0) {
      this.db
        .query(
          `DELETE FROM acl_rules
           WHERE scope_key = $scope_key AND subject_type = $subject_type AND subject_id = $subject_id`,
        )
        .run(params);
      return { removed: true, remaining: null };
    }
    this.db
      .query(
        `UPDATE acl_rules SET capabilities_json = $caps
         WHERE scope_key = $scope_key AND subject_type = $subject_type AND subject_id = $subject_id`,
      )
      .run({ ...params, caps: JSON.stringify(left) });
    return { removed: true, remaining: this.getRule(scopeKey, subjectType, subjectId) };
  }

  list(scopeKey?: string): AclRule[] {
    if (scopeKey) {
      return this.db
        .query<AclRow, { scope_key: string }>(
          "SELECT * FROM acl_rules WHERE scope_key = $scope_key ORDER BY subject_type, subject_id",
        )
        .all({ scope_key: scopeKey })
        .map(toRule);
    }
    return this.db
      .query<AclRow, []>("SELECT * FROM acl_rules ORDER BY scope_key, subject_type, subject_id")
      .all()
      .map(toRule);
  }

  // ---- known_users ---------------------------------------------------------

  upsertUser(u: {
    tgId: number;
    username?: string | null;
    displayName: string;
    isBot: boolean;
    lastSeenChatId?: number | null;
  }): void {
    this.db
      .query(
        `INSERT INTO known_users (tg_id, username, display_name, is_bot, last_seen_chat_id, updated_at)
         VALUES ($tg_id, $username, $display_name, $is_bot, $last_seen_chat_id, $now)
         ON CONFLICT(tg_id) DO UPDATE SET
           username = excluded.username,
           display_name = excluded.display_name,
           is_bot = excluded.is_bot,
           last_seen_chat_id = COALESCE(excluded.last_seen_chat_id, known_users.last_seen_chat_id),
           updated_at = excluded.updated_at`,
      )
      .run({
        tg_id: u.tgId,
        username: u.username ? normalizeUsername(u.username) : null,
        display_name: u.displayName,
        is_bot: u.isBot ? 1 : 0,
        last_seen_chat_id: u.lastSeenChatId ?? null,
        now: Date.now(),
      });
  }

  getUser(tgId: number): KnownUser | null {
    const row = this.db
      .query<KnownUserRow, { tg_id: number }>("SELECT * FROM known_users WHERE tg_id = $tg_id")
      .get({ tg_id: tgId });
    return row ? toKnownUser(row) : null;
  }

  /**
   * Exact (case-insensitive) username hits first, then fuzzy display-name or
   * username matches. Users seen in `preferChatId` rank ahead of others.
   */
  searchUsers(query: string, limit = 5, preferChatId?: number): KnownUser[] {
    const username = normalizeUsername(query);
    if (!username) return [];
    const exact = this.db
      .query<KnownUserRow, { username: string }>("SELECT * FROM known_users WHERE username = $username")
      .all({ username })
      .map(toKnownUser);
    if (exact.length > 0) return exact.slice(0, limit);
    const pattern = `%${escapeLike(query.trim().replace(/^@+/, ""))}%`;
    return this.db
      .query<KnownUserRow, { pattern: string; prefer: number; limit: number }>(
        `SELECT * FROM known_users
         WHERE display_name LIKE $pattern ESCAPE '\\' OR username LIKE lower($pattern) ESCAPE '\\'
         ORDER BY (last_seen_chat_id = $prefer) DESC, updated_at DESC
         LIMIT $limit`,
      )
      .all({ pattern, prefer: preferChatId ?? 0, limit })
      .map(toKnownUser);
  }
}
