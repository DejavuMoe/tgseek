import type { Context, MiddlewareFn } from "grammy";
import type { Repos } from "../../db/repo";
import type { Logger } from "../../logger";
import { CAPABILITIES, scopeForChat, type Capability, type Scope } from "../../scope";
import type { TelegramActionPort } from "../action-port";

export const ADMIN_CACHE_TTL_MS = 5 * 60_000;

interface AdminEntry {
  ids: Set<number>;
  creatorId: number | null;
  fetchedAt: number;
}

/**
 * Per-chat Telegram administrator list with a 5 minute TTL (§6.3). Entries are
 * dropped immediately when a `chat_member` update touches an admin.
 */
export class AdminCache {
  private readonly cache = new Map<number, AdminEntry>();
  private readonly inflight = new Map<number, Promise<AdminEntry>>();

  constructor(
    private readonly port: Pick<TelegramActionPort, "getChatAdministrators">,
    private readonly log: Logger,
    private readonly ttlMs = ADMIN_CACHE_TTL_MS,
  ) {}

  async get(chatId: number): Promise<AdminEntry> {
    const hit = this.cache.get(chatId);
    if (hit && Date.now() - hit.fetchedAt < this.ttlMs) return hit;
    const pending = this.inflight.get(chatId);
    if (pending) return pending;
    const p = this.fetch(chatId, hit).finally(() => this.inflight.delete(chatId));
    this.inflight.set(chatId, p);
    return p;
  }

  async isAdmin(chatId: number, userId: number): Promise<boolean> {
    return (await this.get(chatId)).ids.has(userId);
  }

  invalidate(chatId: number): void {
    this.cache.delete(chatId);
  }

  private async fetch(chatId: number, stale: AdminEntry | undefined): Promise<AdminEntry> {
    try {
      const admins = await this.port.getChatAdministrators(chatId);
      const entry: AdminEntry = {
        ids: new Set(admins.map((a) => a.user.id)),
        creatorId: admins.find((a) => a.status === "creator")?.user.id ?? null,
        fetchedAt: Date.now(),
      };
      this.cache.set(chatId, entry);
      return entry;
    } catch (err) {
      this.log.warn("getChatAdministrators failed", { chatId, err });
      // Serve stale data on failure; fail closed (no admins) when there is none.
      return stale ?? { ids: new Set(), creatorId: null, fetchedAt: 0 };
    }
  }
}

/** Computes effective capabilities for a caller in a scope (§6.3). */
export class AuthService {
  constructor(
    private readonly repos: Repos,
    private readonly admins: Pick<AdminCache, "isAdmin">,
    readonly ownerId: number,
  ) {}

  isOwner(uid: number | null | undefined): boolean {
    return uid === this.ownerId;
  }

  /**
   * @param uid caller id, or null for an anonymous group admin (message sent "as the group").
   */
  async capabilitiesFor(uid: number | null, scope: Scope): Promise<Set<Capability>> {
    if (uid !== null && uid === this.ownerId) return new Set(CAPABILITIES);
    const caps = new Set<Capability>();
    const add = (scopeKey: string, type: "user" | "role", id: string) => {
      const rule = this.repos.acl.getRule(scopeKey, type, id);
      for (const c of rule?.capabilities ?? []) caps.add(c);
    };
    if (uid !== null) {
      add("global", "user", String(uid));
      add(scope.key, "user", String(uid));
    }
    add(scope.key, "role", "everyone");
    if (scope.type === "chat") {
      const isAdmin = uid === null ? true : await this.admins.isAdmin(scope.chatId, uid);
      if (isAdmin) {
        add(scope.key, "role", "tg_admin");
        add("global", "role", "tg_admin");
      }
    }
    // `mod` only has meaning inside groups.
    if (scope.type !== "chat") caps.delete("mod");
    return caps;
  }
}

/**
 * Inbound gate (§6.4 line 1): private messages from callers without `chat`
 * are dropped before any database write or model call. Callback queries pass,
 * because join-request applicants answer their verification in private chat.
 */
export function dmGate(auth: AuthService, log: Logger): MiddlewareFn<Context> {
  return async (ctx, next) => {
    const msg = ctx.message ?? ctx.editedMessage;
    if (ctx.chat?.type === "private" && msg) {
      const uid = ctx.from?.id;
      if (!uid) return;
      const caps = await auth.capabilitiesFor(uid, scopeForChat(ctx.chat, uid));
      if (!caps.has("chat")) {
        log.debug("dropped private message from caller without chat capability", { uid });
        return;
      }
    }
    await next();
  };
}
