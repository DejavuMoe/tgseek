import type { ChannelRegistry } from "../channels/registry";
import type { AclRepo, AclRule } from "../db/repo/acl";
import type { OwnerIdentitiesRepo } from "../db/repo/channels";
import type { Logger } from "../logger";
import {
  ADMIN_ACTOR,
  CAPABILITIES,
  GLOBAL_SCOPE_KEY,
  globalSubjectId,
  makeScope,
  parseScopeKey,
  scopeTypeOf,
  type Capability,
  type ChatRef,
  type RoleSubject,
  type Scope,
} from "../scope";

export const ADMIN_CACHE_TTL_MS = 5 * 60_000;

/**
 * Who owns this installation on each channel instance (`owner_identities`).
 * Ownership is the only source of the `system` capability; it is looked up on
 * every request and never written to `acl_rules`.
 */
export class OwnerDirectory {
  constructor(private readonly repo: Pick<OwnerIdentitiesRepo, "isOwner" | "list">) {}

  /**
   * `ADMIN_ACTOR` — the Web Admin Console, which is the root of trust — counts
   * as an owner everywhere, so jobs created in the console keep running on
   * owner authority. No platform user can carry that id: it contains a `:`,
   * and the inbound pipeline drops senders whose id is not a valid raw id.
   */
  isOwner(instanceId: string, userId: string | null | undefined): boolean {
    if (userId === ADMIN_ACTOR) return true;
    return typeof userId === "string" && userId !== "" && this.repo.isOwner(instanceId, userId);
  }

  /** True when `scopeKey` is the direct chat of an owner (a DM's chat id is the peer's user id). */
  isOwnerDm(scopeKey: string): boolean {
    const scope = parseScopeKey(scopeKey);
    return scope?.type === "dm" && this.isOwner(scope.instanceId, scope.chatId);
  }

  /** The direct chat of every owner identity: where notices for the owner are sent. */
  dmScopes(instanceId?: string): Scope[] {
    const scopes: Scope[] = [];
    for (const o of this.repo.list(instanceId)) {
      try {
        scopes.push(makeScope(o.channelInstanceId, "dm", o.platformUserId));
      } catch {
        // an identity with a malformed id cannot be addressed
      }
    }
    return scopes;
  }
}

interface AdminEntry {
  ids: Set<string>;
  creatorId: string | null;
  fetchedAt: number;
}

/**
 * Administrator list of each chat with a 5 minute TTL (§6.3), asked from the
 * channel instance the chat belongs to. Entries are dropped immediately when a
 * membership update touches an administrator.
 */
export class AdminCache {
  private readonly cache = new Map<string, AdminEntry>();
  private readonly inflight = new Map<string, Promise<AdminEntry>>();

  constructor(
    private readonly channels: Pick<ChannelRegistry, "findPort">,
    private readonly log: Pick<Logger, "warn">,
    private readonly ttlMs = ADMIN_CACHE_TTL_MS,
  ) {}

  private key(chat: ChatRef): string {
    return `${chat.instanceId}\n${chat.chatId}`;
  }

  async get(chat: ChatRef): Promise<AdminEntry> {
    const key = this.key(chat);
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.fetchedAt < this.ttlMs) return hit;
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const p = this.fetch(chat, key, hit).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  async isAdmin(chat: ChatRef, userId: string): Promise<boolean> {
    return (await this.get(chat)).ids.has(userId);
  }

  invalidate(chat: ChatRef): void {
    this.cache.delete(this.key(chat));
  }

  private async fetch(chat: ChatRef, key: string, stale: AdminEntry | undefined): Promise<AdminEntry> {
    try {
      const directory = this.channels.findPort(chat.instanceId)?.directory;
      // A channel that cannot list administrators has none as far as RBAC is concerned.
      const admins = directory?.listAdministrators ? await directory.listAdministrators(chat.chatId) : [];
      const entry: AdminEntry = {
        ids: new Set(admins.map((a) => a.id)),
        creatorId: admins.find((a) => a.status === "owner")?.id ?? null,
        fetchedAt: Date.now(),
      };
      this.cache.set(key, entry);
      return entry;
    } catch (err) {
      this.log.warn("listing chat administrators failed", { ...chat, err });
      // Serve stale data on failure; fail closed (no admins) when there is none.
      return stale ?? { ids: new Set(), creatorId: null, fetchedAt: 0 };
    }
  }
}

/** Who a permission question is about: a user of one channel instance, or a role. */
export type PermissionSubject =
  | { type: "user"; instanceId: string; userId: string }
  | { type: "role"; role: RoleSubject };

/**
 * Shared by the live inbound gate and the admin preview. `isAdmin` null means
 * the platform could not confirm whether the user administers the chat.
 *
 * Rules that apply to a user in a conversation scope: the user's `global`
 * rule (stored as `<instanceId>:<userId>`), the user's rule in the scope, the
 * scope's `everyone` rule and, for chat administrators, the `chat_admin`
 * rules of the scope and of `global`. `mod` only exists in group chats.
 */
export function inspectPermissions(
  acl: Pick<AclRepo, "getRule">,
  owners: Pick<OwnerDirectory, "isOwner">,
  scopeKey: string,
  subject: PermissionSubject,
  isAdmin: boolean | null,
) {
  const type = scopeTypeOf(scopeKey);
  const user = subject.type === "user";
  const kind = user ? "user" : "role";
  const ownId = user
    ? scopeKey === GLOBAL_SCOPE_KEY ? globalSubjectId(subject.instanceId, subject.userId) : subject.userId
    : subject.role;
  const explicitRule = acl.getRule(scopeKey, kind, ownId);
  if (user && owners.isOwner(subject.instanceId, subject.userId)) {
    return { explicitRule, effective: [...CAPABILITIES], sources: [{ kind: "owner" as const }], previewStatus: "complete" };
  }
  const sources: Array<{ kind: "rule"; rule: AclRule }> = [];
  const add = (key: string, ruleKind: "user" | "role", id: string) => {
    const rule = key === scopeKey && ruleKind === kind && id === ownId ? explicitRule : acl.getRule(key, ruleKind, id);
    if (rule) sources.push({ kind: "rule", rule });
  };
  if (user) {
    const scopeInstance = parseScopeKey(scopeKey)?.instanceId;
    // A user id means nothing on another channel instance.
    if (scopeInstance === undefined || scopeInstance === subject.instanceId) {
      if (scopeKey !== GLOBAL_SCOPE_KEY) add(GLOBAL_SCOPE_KEY, "user", globalSubjectId(subject.instanceId, subject.userId));
      add(scopeKey, "user", ownId);
    }
  }
  add(scopeKey, "role", "everyone");
  const adminRole = !user && subject.role === "chat_admin";
  if ((type === "chat" && (isAdmin || adminRole)) || (type === "global" && adminRole)) {
    add(scopeKey, "role", "chat_admin");
    if (scopeKey !== GLOBAL_SCOPE_KEY) add(GLOBAL_SCOPE_KEY, "role", "chat_admin");
  }
  const effective = [...new Set(sources.flatMap((s) => s.rule.capabilities))].filter((c) => type === "chat" || c !== "mod");
  return { explicitRule, sources, effective, previewStatus: user && type === "chat" && isAdmin === null ? "partial" : "complete" };
}

/** Computes effective capabilities for a caller in a scope (§6.3). */
export class AuthService {
  constructor(
    private readonly acl: Pick<AclRepo, "getRule">,
    private readonly admins: Pick<AdminCache, "isAdmin">,
    readonly owners: OwnerDirectory,
  ) {}

  isOwner(instanceId: string, uid: string | null | undefined): boolean {
    return this.owners.isOwner(instanceId, uid);
  }

  /**
   * @param uid caller id, or null for an anonymous group admin (message sent "as the group").
   */
  async capabilitiesFor(uid: string | null, scope: Scope): Promise<Set<Capability>> {
    if (this.owners.isOwner(scope.instanceId, uid)) return new Set(CAPABILITIES);
    const isAdmin = scope.type === "chat" && (uid === null || (await this.admins.isAdmin(scope, uid)));
    const subject: PermissionSubject = uid === null
      ? { type: "role", role: "chat_admin" }
      : { type: "user", instanceId: scope.instanceId, userId: uid };
    return new Set(inspectPermissions(this.acl, this.owners, scope.key, subject, isAdmin).effective);
  }
}
