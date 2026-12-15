import type { ChannelMember } from "../channels/types";
import type { ChatConfig } from "../db/repo/settings";
import { type ChatType, isValidRawId, isValidScopeKey, type Scope, scopeFromKey } from "../scope";
import { type ToolContext, ToolError } from "./types";

/**
 * Chat target resolution: people name chats by @handle or title, rarely by
 * id. Local `chat_configs` is consulted first, within the channel instance of
 * the current conversation; a chat that is not known yet is looked up through
 * the channel's directory (when it has one), the bot's own membership is
 * checked, and the result is cached.
 */

export type ChatRef =
  | { kind: "scope"; scopeKey: string }
  | { kind: "id"; chatId: string }
  | { kind: "username"; username: string }
  | { kind: "title"; title: string };

const USERNAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{1,63}$/;

export const CHAT_TYPE_LABELS: Record<ChatType, string> = {
  group: "group",
  channel: "channel",
  private: "direct chat",
};

/** Classifies what a person typed: a scope key, a platform id, a @handle or a title. */
export function parseChatRef(raw: string): ChatRef {
  const input = raw.trim();
  if (input !== "global" && isValidScopeKey(input)) return { kind: "scope", scopeKey: input };
  if (/^-?\d{1,32}$/.test(input)) return { kind: "id", chatId: input };
  if (input.startsWith("@") && USERNAME_RE.test(input.slice(1))) return { kind: "username", username: input.slice(1) };
  return { kind: "title", title: input };
}

/** "Title" (channel, chat_id=…, @name) */
export function describeChat(c: Pick<ChatConfig, "chatId" | "chatType" | "title" | "username">): string {
  const type = CHAT_TYPE_LABELS[c.chatType] ?? c.chatType;
  return `"${c.title || "untitled"}" (${type}, chat_id=${c.chatId}${c.username ? `, @${c.username}` : ""})`;
}

/** Platform name of a channel instance (`known_users` is keyed by platform). */
export function platformOf(ctx: ToolContext, instanceId: string = ctx.scope.instanceId): string {
  const { repos, port } = ctx.services;
  return port.identity(instanceId)?.platform ?? repos.channels.platformOf(instanceId) ?? instanceId;
}

/** "Name (@handle)" of a known user, or the bare id. */
export function describeUser(ctx: ToolContext, userId: string, instanceId: string = ctx.scope.instanceId): string {
  const u = ctx.services.repos.acl.getUser(platformOf(ctx, instanceId), userId);
  return u ? `${u.displayName}${u.username ? ` (@${u.username})` : ""}` : `user_id ${userId}`;
}

export interface BotMembership {
  inChat: boolean;
  /** Channel posting right; true when the platform does not say otherwise. */
  canPost: boolean;
  status: ChannelMember["status"] | "unknown";
}

/** The bot's own standing in a chat; null when the channel could not be asked. */
export async function botMembership(ctx: ToolContext, chat: { instanceId: string; chatId: string }): Promise<BotMembership | null> {
  const { port } = ctx.services;
  const me = port.identity(chat.instanceId);
  const directory = port.directory(chat.instanceId);
  if (!me || !directory?.getMember) return null;
  let m: ChannelMember | null;
  try {
    m = await directory.getMember(chat.chatId, me.id);
  } catch (err) {
    ctx.log.warn("looking up the bot's own membership failed", { ...chat, err });
    return null;
  }
  if (!m) return { inChat: false, canPost: false, status: "unknown" };
  const inChat = m.status === "owner" || m.status === "admin" || m.status === "member" || m.status === "restricted";
  const canPost = m.status === "owner" || (m.status === "admin" && m.canPost !== false);
  return { inChat, canPost, status: m.status };
}

export interface ResolveOptions {
  /** The chat will receive messages: the bot must be in it, and be an admin that can post in a channel. */
  post?: boolean;
  /** Chat types accepted (default: any). */
  types?: readonly ChatType[];
  /** Never ask the platform: for callers who may only name chats the bot already knows. */
  localOnly?: boolean;
}

function errorText(err: unknown): string {
  const e = err as { description?: string; message?: string };
  return e.description ?? e.message ?? String(err);
}

/** A conversation the bot already knows under this name, id or @handle; never asks the platform. */
export function knownChat(ctx: ToolContext, input: string): ChatConfig | null {
  return localMatch(ctx, parseChatRef(input)).cfg;
}

function localMatch(ctx: ToolContext, ref: ChatRef): { cfg: ChatConfig | null; lookup: string | null } {
  const { settings } = ctx.services.repos;
  const { instanceId } = ctx.scope;
  switch (ref.kind) {
    case "scope": {
      // A user id means nothing on another channel instance: only an owner may name a conversation there.
      const cfg = settings.getChat(ref.scopeKey);
      return { cfg: cfg && (cfg.instanceId === instanceId || ctx.caller.isOwner) ? cfg : null, lookup: null };
    }
    case "id":
      return { cfg: settings.findChat(instanceId, ref.chatId), lookup: ref.chatId };
    case "username":
      return { cfg: settings.findByUsername(ref.username, instanceId), lookup: `@${ref.username}` };
    case "title": {
      const hits = settings.findByTitle(ref.title, 5, instanceId);
      const members = hits.filter((h) => h.isMember);
      const pool = members.length ? members : hits;
      if (pool.length === 1) return { cfg: pool[0]!, lookup: null };
      if (pool.length > 1) {
        throw new ToolError(`${pool.length} conversations match "${ref.title}": ${pool.map(describeChat).join("; ")}. Specify one by chat_id or @username.`);
      }
      // A bare word may still be a handle typed without the "@", or a non-numeric platform id.
      if (USERNAME_RE.test(ref.title)) {
        const byName = settings.findByUsername(ref.title, instanceId);
        if (byName) return { cfg: byName, lookup: null };
      }
      if (isValidRawId(ref.title)) return { cfg: settings.findChat(instanceId, ref.title), lookup: ref.title };
      return { cfg: null, lookup: null };
    }
  }
}

/**
 * Turns "@channel", a chat id, a scope key or a known title into a stored
 * chat. Throws a ToolError whose text the model can relay.
 */
/**
 * Whether the turn the tool runs in was stopped or ran out of time. Asked right before a step that cannot be taken
 * back (a post to another chat): what was not sent yet when the caller stopped is not sent.
 */
export function turnEnded(ctx: ToolContext): boolean {
  return Boolean(ctx.cancelled?.() || ctx.limits?.signal?.aborted);
}

export async function resolveChat(ctx: ToolContext, input: string, opts: ResolveOptions = {}): Promise<ChatConfig> {
  const { repos, port } = ctx.services;
  const { instanceId } = ctx.scope;
  const ref = parseChatRef(input);
  let { cfg, lookup } = localMatch(ctx, ref);
  let checked: BotMembership | null = null;

  if (!cfg) {
    const unknown = `The bot does not know "${input}": specify it by @username or chat_id. A private group or channel must add the bot first.`;
    if (lookup === null || opts.localOnly) throw new ToolError(unknown);
    const directory = port.directory(instanceId);
    if (!directory?.lookupChat) throw new ToolError(unknown);
    let chat: Awaited<ReturnType<NonNullable<typeof directory.lookupChat>>>;
    try {
      chat = await directory.lookupChat(lookup);
    } catch (err) {
      throw new ToolError(`${input} was not found on the platform (${errorText(err)}). A private group or channel must add the bot first.`);
    }
    if (!chat) throw new ToolError(`${input} was not found on the platform. A private group or channel must add the bot first.`);
    if (chat.chatType === "private") throw new ToolError(`${input} is a personal account, not a group or channel.`);
    checked = await botMembership(ctx, { instanceId, chatId: chat.chatId });
    cfg = repos.settings.rememberChat({
      instanceId,
      platform: platformOf(ctx, instanceId),
      chatId: chat.chatId,
      chatType: chat.chatType,
      title: chat.title,
      username: chat.username ?? null,
      isMember: checked?.inChat ?? false,
    });
    ctx.log.info("resolved chat via channel directory", { input, scopeKey: cfg.scopeKey, type: chat.chatType, member: cfg.isMember });
  }

  if (opts.types && !opts.types.includes(cfg.chatType)) {
    const wanted = [...new Set(opts.types.map((t) => CHAT_TYPE_LABELS[t] ?? t))].join(" or ");
    throw new ToolError(`${describeChat(cfg)} is not a ${wanted}.`);
  }

  // The chat this message came from obviously has the bot in it.
  if (opts.post && cfg.chatType !== "private" && cfg.scopeKey !== ctx.scope.key) {
    checked ??= await botMembership(ctx, cfg);
    if (checked && checked.inChat !== cfg.isMember) {
      repos.settings.setMembership(cfg.scopeKey, checked.inChat);
      cfg = { ...cfg, isMember: checked.inChat };
    }
    const isChannel = cfg.chatType === "channel";
    if (!cfg.isMember) {
      throw new ToolError(`The bot is not in ${describeChat(cfg)}. Add the bot first${isChannel ? " and make it an admin that can post" : ""}.`);
    }
    if (isChannel && checked && !checked.canPost) {
      throw new ToolError(`The bot is not an admin that can post in the channel ${describeChat(cfg)}. Give the bot the "Post messages" permission.`);
    }
  }
  return cfg;
}

/** The conversation scope of a resolved chat. */
export function scopeOfChat(cfg: ChatConfig): Scope {
  return scopeFromKey(cfg.scopeKey);
}
