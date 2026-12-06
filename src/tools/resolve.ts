import type { ChatMember } from "grammy/types";
import type { ChatConfig } from "../db/repo/settings";
import { type Scope, scopeForChatType } from "../scope";
import { type ToolContext, ToolError } from "./types";

/**
 * Chat target resolution (§7.6.1): people name chats by @username, t.me link
 * or title, never by their -100… id. Local `chat_configs` is consulted first;
 * unknown public chats are looked up with getChat, the bot's own membership is
 * checked with getChatMember, and the result is cached.
 */

export type ChatRef =
  | { kind: "id"; chatId: number }
  | { kind: "username"; username: string }
  | { kind: "title"; title: string }
  | { kind: "invite" };

const USERNAME_RE = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;
const TME_RE = /^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)\/(.+)$/i;
const TG_RESOLVE_RE = /^tg:\/\/resolve\?(?:.*&)?domain=([A-Za-z0-9_]+)/i;

export const CHAT_TYPE_LABELS: Record<string, string> = {
  group: "群组",
  supergroup: "群组",
  channel: "频道",
  private: "私聊",
};

/** Classifies what a person typed: a numeric id, a @username / t.me link, an invite link or a title. */
export function parseChatRef(raw: string): ChatRef {
  const input = raw.trim();
  if (/^-?\d{1,16}$/.test(input)) return { kind: "id", chatId: Number(input) };
  const tg = TG_RESOLVE_RE.exec(input);
  if (tg) return { kind: "username", username: tg[1]! };
  const link = TME_RE.exec(input);
  if (link) {
    const path = (link[1] ?? "").split(/[?#]/)[0]!.replace(/\/+$/, "");
    const parts = path.split("/");
    const head = parts[0] ?? "";
    if (head.startsWith("+") || head === "joinchat") return { kind: "invite" };
    // t.me/c/<internal id>/<msg>: private supergroup or channel.
    if (head === "c" && /^\d+$/.test(parts[1] ?? "")) return { kind: "id", chatId: Number(`-100${parts[1]}`) };
    const name = head === "s" ? (parts[1] ?? "") : head;
    if (USERNAME_RE.test(name)) return { kind: "username", username: name };
    return { kind: "title", title: input };
  }
  if (input.startsWith("@") && USERNAME_RE.test(input.slice(1))) return { kind: "username", username: input.slice(1) };
  return { kind: "title", title: input };
}

/** 「标题」(频道, chat_id=-100…, @name) */
export function describeChat(c: Pick<ChatConfig, "chatId" | "chatType" | "title" | "username">): string {
  const type = CHAT_TYPE_LABELS[c.chatType] ?? c.chatType;
  return `「${c.title || "未命名"}」(${type}, chat_id=${c.chatId}${c.username ? `, @${c.username}` : ""})`;
}

export interface BotMembership {
  inChat: boolean;
  /** Channel posting right: the creator, or an administrator with can_post_messages. */
  canPost: boolean;
  status: ChatMember["status"] | "unknown";
}

function isTelegramRefusal(err: unknown): boolean {
  const code = (err as { error_code?: number }).error_code;
  return code === 400 || code === 403;
}

/** The bot's own standing in a chat; null when Telegram could not be asked (network trouble). */
export async function botMembership(ctx: ToolContext, chatId: number): Promise<BotMembership | null> {
  const { port } = ctx.services;
  let m: ChatMember;
  try {
    m = await port.getChatMember(chatId, port.identity.id);
  } catch (err) {
    if (isTelegramRefusal(err)) return { inChat: false, canPost: false, status: "unknown" };
    ctx.log.warn("getChatMember for the bot failed", { chatId, err });
    return null;
  }
  const inChat =
    m.status === "creator" || m.status === "administrator" || m.status === "member" || (m.status === "restricted" && m.is_member);
  const canPost = m.status === "creator" || (m.status === "administrator" && m.can_post_messages !== false);
  return { inChat, canPost, status: m.status };
}

export interface ResolveOptions {
  /** The chat will receive messages: the bot must be in it, and be an admin that can post in a channel. */
  post?: boolean;
  /** Chat types accepted (default: any). */
  types?: readonly string[];
  /** Never ask Telegram: for callers who may only name chats the bot already knows. */
  localOnly?: boolean;
}

function errorText(err: unknown): string {
  const e = err as { description?: string; message?: string };
  return e.description ?? e.message ?? String(err);
}

function localMatch(ctx: ToolContext, ref: ChatRef): { cfg: ChatConfig | null; lookup: string | number | null } {
  const { settings } = ctx.services.repos;
  switch (ref.kind) {
    case "id":
      return { cfg: settings.getChat(ref.chatId), lookup: ref.chatId };
    case "username":
      return { cfg: settings.findByUsername(ref.username), lookup: `@${ref.username}` };
    case "invite":
      return { cfg: null, lookup: null };
    case "title": {
      const hits = settings.findByTitle(ref.title);
      const members = hits.filter((h) => h.isMember);
      const pool = members.length ? members : hits;
      if (pool.length === 1) return { cfg: pool[0]!, lookup: null };
      if (pool.length > 1) {
        throw new ToolError(`有 ${pool.length} 个会话都对得上「${ref.title}」：${pool.map(describeChat).join("；")}。请用 chat_id 或 @用户名指定。`);
      }
      // A bare word may still be a username typed without the "@".
      if (USERNAME_RE.test(ref.title)) return { cfg: settings.findByUsername(ref.title), lookup: `@${ref.title}` };
      return { cfg: null, lookup: null };
    }
  }
}

/**
 * Turns "@channel", "https://t.me/channel", "-100…" or a known title into a
 * stored chat. Throws a ToolError whose text the model can relay.
 */
export async function resolveChat(ctx: ToolContext, input: string, opts: ResolveOptions = {}): Promise<ChatConfig> {
  const { repos, port } = ctx.services;
  const ref = parseChatRef(input);
  if (ref.kind === "invite") {
    throw new ToolError("邀请链接没法直接解析：先把本鲸拉进那个群或频道，再用群名、@用户名或 chat_id 指定。");
  }
  let { cfg, lookup } = localMatch(ctx, ref);
  let checked: BotMembership | null = null;

  if (!cfg) {
    if (lookup === null || opts.localOnly) {
      throw new ToolError(`本鲸不认识「${input}」：可以用 @用户名、t.me 链接或 chat_id 指定，私有群/频道要先把本鲸拉进去。`);
    }
    let chat: Awaited<ReturnType<typeof port.getChat>>;
    try {
      chat = await port.getChat(lookup);
    } catch (err) {
      throw new ToolError(`Telegram 上找不到 ${input}（${errorText(err)}）。私有群/频道要先把本鲸拉进去。`);
    }
    if (chat.type === "private") throw new ToolError(`${input} 是个人账号，不是群或频道。`);
    checked = await botMembership(ctx, chat.id);
    cfg = repos.settings.rememberChat({
      chatId: chat.id,
      chatType: chat.type,
      title: chat.title ?? "",
      username: chat.username ?? null,
      isMember: checked?.inChat ?? false,
    });
    ctx.log.info("resolved chat via Telegram", { input, chatId: chat.id, type: chat.type, member: cfg.isMember });
  }

  if (opts.types && !opts.types.includes(cfg.chatType)) {
    const wanted = [...new Set(opts.types.map((t) => CHAT_TYPE_LABELS[t] ?? t))].join("或");
    throw new ToolError(`${describeChat(cfg)} 不是${wanted}。`);
  }

  // The chat this message came from obviously has the bot in it.
  if (opts.post && cfg.chatType !== "private" && cfg.chatId !== ctx.scope.chatId) {
    checked ??= await botMembership(ctx, cfg.chatId);
    if (checked && checked.inChat !== cfg.isMember) {
      repos.settings.setMembership(cfg.chatId, checked.inChat);
      cfg = { ...cfg, isMember: checked.inChat };
    }
    const isChannel = cfg.chatType === "channel";
    if (!cfg.isMember) {
      throw new ToolError(`本鲸不在${describeChat(cfg)}里，先把本鲸拉进去${isChannel ? "并设为能发帖的管理员" : ""}。`);
    }
    if (isChannel && checked && !checked.canPost) {
      throw new ToolError(`本鲸在频道${describeChat(cfg)}不是能发帖的管理员，请给本鲸「发布消息」权限。`);
    }
  }
  return cfg;
}

/** The conversation scope of a resolved chat. */
export function scopeOfChat(cfg: ChatConfig): Scope {
  const scope = scopeForChatType(cfg.chatId, cfg.chatType);
  if (!scope) throw new ToolError(`不支持的会话类型：${cfg.chatType}`);
  return scope;
}
