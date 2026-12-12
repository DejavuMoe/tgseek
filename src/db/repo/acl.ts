import type { Db } from "../client";
import { LIMITABLE_CAPABILITIES, normalizeRuleLimits, parseRuleLimits, serializeRuleLimits, type RuleLimits } from "../../auth/limits";
import { GRANTABLE_CAPABILITIES, parseCapabilities, type GrantableCapability } from "../../scope";

export type SubjectType = "user" | "role";

export interface AclRule {
  scopeKey: string;
  subjectType: SubjectType;
  /**
   * `user`: the platform user id inside a conversation scope, or
   * `<instanceId>:<userId>` in the `global` scope. `role`: `chat_admin` or `everyone`.
   */
  subjectId: string;
  capabilities: GrantableCapability[];
  /**
   * Limits on the capabilities above (AD-2, `limits_json`): a capability limited to a list of tools is
   * not held as a whole. Read through `accessOf` / `boundOf` (`src/auth/limits.ts`), never by looking at
   * `capabilities` alone when the question is what a caller may do.
   */
  limits: RuleLimits;
  /** Platform user id of the granter, or `ADMIN_ACTOR` for the Web Admin Console. */
  grantedBy: string;
  createdAt: number;
}

export interface KnownUser {
  platform: string;
  userId: string;
  username: string | null;
  displayName: string;
  isBot: boolean;
  /** Scope key of the conversation the user was last seen in. */
  lastSeenScope: string | null;
  updatedAt: number;
}

interface AclRow {
  scope_key: string;
  subject_type: string;
  subject_id: string;
  capabilities_json: string;
  limits_json: string | null;
  granted_by: string;
  created_at: number;
}

/** Limits only of capabilities the rule carries. */
function limitsFor(capabilities: readonly GrantableCapability[], limits: RuleLimits): RuleLimits {
  const kept: RuleLimits = {};
  for (const cap of LIMITABLE_CAPABILITIES) if (capabilities.includes(cap) && limits[cap]) kept[cap] = limits[cap];
  return normalizeRuleLimits(kept);
}

interface KnownUserRow {
  platform: string;
  user_id: string;
  username: string | null;
  display_name: string;
  is_bot: number;
  last_seen_scope: string | null;
  updated_at: number;
}

function toRule(row: AclRow): AclRule {
  const capabilities = parseCapabilities(row.capabilities_json);
  return {
    scopeKey: row.scope_key,
    subjectType: row.subject_type as SubjectType,
    subjectId: row.subject_id,
    capabilities,
    limits: limitsFor(capabilities, parseRuleLimits(row.limits_json)),
    grantedBy: row.granted_by,
    createdAt: row.created_at,
  };
}

function toKnownUser(row: KnownUserRow): KnownUser {
  return {
    platform: row.platform,
    userId: row.user_id,
    username: row.username,
    displayName: row.display_name,
    isBot: row.is_bot === 1,
    lastSeenScope: row.last_seen_scope,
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

  /**
   * Unions `capabilities` into the existing rule for the subject (creating it if needed). `limits`
   * speaks only for the capabilities granted by this call: one of them named there is stored with
   * that limit, one not named is stored whole (so granting a capability plainly lifts an earlier
   * limit). Limits of capabilities this call does not grant stay as they are.
   */
  grant(
    scopeKey: string,
    subjectType: SubjectType,
    subjectId: string,
    capabilities: readonly GrantableCapability[],
    grantedBy: string,
    limits: RuleLimits = {},
  ): AclRule {
    const existing = this.getRule(scopeKey, subjectType, subjectId);
    const merged = [...new Set([...(existing?.capabilities ?? []), ...capabilities])].sort();
    const next: RuleLimits = { ...existing?.limits };
    for (const cap of LIMITABLE_CAPABILITIES) {
      if (!capabilities.includes(cap)) continue;
      if (limits[cap]) next[cap] = limits[cap];
      else delete next[cap];
    }
    return this.writeRule(scopeKey, subjectType, subjectId, merged, grantedBy, next);
  }

  /** Replaces the subject's capabilities and their limits. */
  setRule(
    scopeKey: string,
    subjectType: SubjectType,
    subjectId: string,
    capabilities: readonly GrantableCapability[],
    grantedBy: string,
    limits: RuleLimits = {},
  ): AclRule {
    return this.writeRule(scopeKey, subjectType, subjectId, [...new Set(capabilities)], grantedBy, limits);
  }

  private writeRule(
    scopeKey: string, subjectType: SubjectType, subjectId: string, capabilities: readonly GrantableCapability[], grantedBy: string, limits: RuleLimits,
  ) {
    if (!capabilities.every((c) => GRANTABLE_CAPABILITIES.includes(c))) throw new Error("Capability cannot be granted");
    const saved = this.db
      .query<AclRow, Record<string, string | number | null>>(
        `INSERT INTO acl_rules (scope_key, subject_type, subject_id, capabilities_json, limits_json, granted_by, created_at)
         VALUES ($scope_key, $subject_type, $subject_id, $caps, $limits, $granted_by, $now)
         ON CONFLICT(scope_key, subject_type, subject_id) DO UPDATE SET
           capabilities_json = excluded.capabilities_json,
           limits_json = excluded.limits_json,
           granted_by = excluded.granted_by RETURNING *`,
      )
      .get({
        scope_key: scopeKey,
        subject_type: subjectType,
        subject_id: subjectId,
        caps: JSON.stringify(capabilities),
        limits: serializeRuleLimits(limitsFor(capabilities, limits)),
        granted_by: grantedBy,
        now: Date.now(),
      });
    if (!saved) throw new Error("acl rule was not saved");
    return toRule(saved);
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
    // A limit goes with its capability.
    this.db
      .query(
        `UPDATE acl_rules SET capabilities_json = $caps, limits_json = $limits
         WHERE scope_key = $scope_key AND subject_type = $subject_type AND subject_id = $subject_id`,
      )
      .run({ ...params, caps: JSON.stringify(left), limits: serializeRuleLimits(limitsFor(left, existing.limits)) });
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
    platform: string;
    userId: string;
    username?: string | null;
    displayName: string;
    isBot: boolean;
    lastSeenScope?: string | null;
  }): void {
    this.db
      .query(
        `INSERT INTO known_users (platform, user_id, username, display_name, is_bot, last_seen_scope, updated_at)
         VALUES ($platform, $user_id, $username, $display_name, $is_bot, $last_seen_scope, $now)
         ON CONFLICT(platform, user_id) DO UPDATE SET
           username = excluded.username,
           display_name = excluded.display_name,
           is_bot = excluded.is_bot,
           last_seen_scope = COALESCE(excluded.last_seen_scope, known_users.last_seen_scope),
           updated_at = excluded.updated_at`,
      )
      .run({
        platform: u.platform,
        user_id: u.userId,
        username: u.username ? normalizeUsername(u.username) : null,
        display_name: u.displayName,
        is_bot: u.isBot ? 1 : 0,
        last_seen_scope: u.lastSeenScope ?? null,
        now: Date.now(),
      });
  }

  getUser(platform: string, userId: string): KnownUser | null {
    const row = this.db
      .query<KnownUserRow, { platform: string; user_id: string }>(
        "SELECT * FROM known_users WHERE platform = $platform AND user_id = $user_id",
      )
      .get({ platform, user_id: userId });
    return row ? toKnownUser(row) : null;
  }

  /**
   * Exact (case-insensitive) username hits first, then fuzzy display-name or
   * username matches, all within one platform. Users last seen in
   * `preferScopeKey` rank ahead of others.
   */
  searchUsers(platform: string, query: string, limit = 5, preferScopeKey?: string): KnownUser[] {
    const username = normalizeUsername(query);
    if (!username) return [];
    const exact = this.db
      .query<KnownUserRow, { platform: string; username: string }>(
        "SELECT * FROM known_users WHERE platform = $platform AND username = $username",
      )
      .all({ platform, username })
      .map(toKnownUser);
    if (exact.length > 0) return exact.slice(0, limit);
    const pattern = `%${escapeLike(query.trim().replace(/^@+/, ""))}%`;
    return this.db
      .query<KnownUserRow, { platform: string; pattern: string; prefer: string; limit: number }>(
        `SELECT * FROM known_users
         WHERE platform = $platform
           AND (display_name LIKE $pattern ESCAPE '\\' OR username LIKE lower($pattern) ESCAPE '\\')
         ORDER BY (last_seen_scope = $prefer) DESC, updated_at DESC
         LIMIT $limit`,
      )
      .all({ platform, pattern, prefer: preferScopeKey ?? "", limit })
      .map(toKnownUser);
  }

  /** Paged user directory for the Web Admin Console: matches id, display name or username. */
  searchDirectory(query: string, limit: number, offset: number): { items: KnownUser[]; total: number } {
    const pattern = `%${escapeLike(query.trim().replace(/^@+/, ""))}%`;
    const where = " FROM known_users WHERE user_id LIKE ?1 ESCAPE '\\' OR display_name LIKE ?1 ESCAPE '\\' OR username LIKE ?1 ESCAPE '\\'";
    const total = this.db.query<{ n: number }, [string]>(`SELECT COUNT(*) AS n${where}`).get(pattern)?.n ?? 0;
    const items = this.db
      .query<KnownUserRow, [string, number, number]>(`SELECT *${where} ORDER BY updated_at DESC, platform, user_id LIMIT ?2 OFFSET ?3`)
      .all(pattern, limit, offset)
      .map(toKnownUser);
    return { items, total };
  }
}
