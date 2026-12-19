import type { ChannelRegistry } from "../channels/registry";
import type { AclRepo, AclRule } from "../db/repo/acl";
import type { OwnerIdentitiesRepo } from "../db/repo/channels";
import type { Logger } from "../logger";
import { accessOf, boundOf, type BoundName } from "./limits";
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
export const ADMIN_CACHE_MAX_STALE_MS = 15 * 60_000;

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

export interface AdminEntry {
  ids: Set<string>;
  creatorId: string | null;
  fetchedAt: number;
  /** The platform listed the administrators; false when it cannot or the listing failed with nothing cached. */
  listed: boolean;
  /** True when the latest administrator listing failed, including when bounded stale data was served. */
  fetchFailed: boolean;
}

export interface AdminCacheOptions {
  ttlMs?: number;
  maxStaleMs?: number;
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
    options: number | AdminCacheOptions = {},
  ) {
    this.ttlMs = typeof options === "number" ? options : options.ttlMs ?? ADMIN_CACHE_TTL_MS;
    this.maxStaleMs = typeof options === "number" ? ADMIN_CACHE_MAX_STALE_MS : options.maxStaleMs ?? ADMIN_CACHE_MAX_STALE_MS;
  }

  private readonly ttlMs: number;
  private readonly maxStaleMs: number;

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

  /**
   * Whether the user administers the chat as far as a listing says: null when no listing could be had (the channel
   * cannot list administrators, or the listing failed with nothing cached). Automatic rules act only on `false`.
   */
  async knownAdmin(chat: ChatRef, userId: string): Promise<boolean | null> {
    const entry = await this.get(chat);
    if (entry.ids.has(userId)) return true;
    return entry.listed ? false : null;
  }

  invalidate(chat: ChatRef): void {
    this.cache.delete(this.key(chat));
  }

  private async fetch(chat: ChatRef, key: string, stale: AdminEntry | undefined): Promise<AdminEntry> {
    try {
      const port = this.channels.findPort(chat.instanceId);
      if (!port) {
        return { ids: new Set(), creatorId: null, fetchedAt: 0, listed: false, fetchFailed: false };
      }
      const directory = port.directory;
      // A channel that cannot list administrators has none as far as RBAC is concerned.
      const listed = typeof directory?.listAdministrators === "function";
      const admins = listed ? await directory!.listAdministrators!(chat.chatId) : [];
      const entry: AdminEntry = {
        ids: new Set(admins.map((a) => a.id)),
        creatorId: admins.find((a) => a.status === "owner")?.id ?? null,
        fetchedAt: Date.now(),
        listed,
        fetchFailed: false,
      };
      this.cache.set(key, entry);
      return entry;
    } catch (err) {
      this.log.warn("listing chat administrators failed", { ...chat, err });
      if (stale?.listed && Date.now() - stale.fetchedAt <= this.maxStaleMs) {
        const entry = { ...stale, fetchFailed: true };
        this.cache.set(key, entry);
        return entry;
      }
      // Stale administrator data must expire during a prolonged platform outage.
      const entry = stale
        ? { ids: new Set<string>(), creatorId: null, fetchedAt: stale.fetchedAt, listed: false, fetchFailed: true }
        : { ids: new Set<string>(), creatorId: null, fetchedAt: 0, listed: false, fetchFailed: true };
      this.cache.set(key, entry);
      return entry;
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
    return { explicitRule, effective: [...CAPABILITIES], tools: {} as Partial<Record<Capability, string[]>>, sources: [{ kind: "owner" as const }], previewStatus: "complete" };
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
  // A capability a rule limits to a list of tools is not held: `effective` is what is held as a whole.
  const inScope = (c: Capability) => type === "chat" || c !== "mod";
  const access = accessOf(sources.map((s) => s.rule));
  const effective = [...access.full].filter(inScope);
  const tools = Object.fromEntries([...access.tools].filter(([c]) => inScope(c)).map(([c, names]) => [c, [...names].sort()])) as Partial<Record<Capability, string[]>>;
  return { explicitRule, sources, effective, tools, previewStatus: user && type === "chat" && isAdmin === null ? "partial" : "complete" };
}

/** What a caller may do in a scope: the capabilities held as a whole, and tools held by name. */
export interface CallerAccess {
  caps: Set<Capability>;
  /** Bounds and delegation come from the same rules as the visible tools. */
  bounds?: { maxMuteSec: number | null; deleteWindowMin: number | null };
  canDelegateMod?: boolean;
  /** For a capability the caller does not hold: the tools of it a limited rule names. */
  tools: Partial<Record<Capability, ReadonlySet<string>>>;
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
    return (await this.accessFor(uid, scope)).caps;
  }

  /** The capabilities a caller holds as a whole, and the tools a limited rule gives them by name. */
  async accessFor(uid: string | null, scope: Scope): Promise<CallerAccess> {
    if (this.owners.isOwner(scope.instanceId, uid)) return { caps: new Set(CAPABILITIES), tools: {} };
    const found = await this.inspect(uid, scope);
    const rules = found.sources.flatMap((s) => s.kind === "rule" ? [s.rule] : []);
    const moderates = found.effective.includes("mod") || found.tools.mod?.length;
    return {
      canDelegateMod: rules.some((rule) => rule.capabilities.includes("mod") && !rule.limits.mod),
      bounds: moderates ? {
        maxMuteSec: boundOf(rules, "mod", "mod_restrict", "maxMuteSec"),
        deleteWindowMin: boundOf(rules, "mod", "mod_delete_batch", "deleteWindowMin"),
      } : undefined,
      caps: new Set(found.effective),
      tools: Object.fromEntries(Object.entries(found.tools ?? {}).map(([c, names]) => [c, new Set(names)])),
    };
  }

  /**
   * The bound on a caller's use of a tool (`maxMuteSec`, `deleteWindowMin`), read from the rules at the
   * moment of the call. Undefined means revoked, null means unrestricted.
   */
  async boundFor(uid: string | null, scope: Scope, tool: string, bound: BoundName, requireChat: boolean): Promise<number | null | undefined> {
    if (this.owners.isOwner(scope.instanceId, uid)) return null;
    const found = await this.inspect(uid, scope);
    if (requireChat && !found.effective.includes("chat")) return undefined;
    if (!found.effective.includes("mod") && !found.tools.mod?.includes(tool)) return undefined;
    return boundOf(found.sources.flatMap((s) => (s.kind === "rule" ? [s.rule] : [])), "mod", tool, bound);
  }

  private async inspect(uid: string | null, scope: Scope) {
    const isAdmin = scope.type === "chat" && (uid === null || (await this.admins.isAdmin(scope, uid)));
    const subject: PermissionSubject = uid === null
      ? { type: "role", role: "chat_admin" }
      : { type: "user", instanceId: scope.instanceId, userId: uid };
    return inspectPermissions(this.acl, this.owners, scope.key, subject, isAdmin);
  }
}
