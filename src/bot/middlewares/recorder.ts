import type { Context, MiddlewareFn } from "grammy";
import type { Chat, Message, User } from "grammy/types";
import type { Repos } from "../../db/repo";
import type { MessageKind } from "../../db/repo/messages";
import type { Logger } from "../../logger";

export function displayNameOf(user: Pick<User, "first_name" | "last_name">): string {
  return [user.first_name, user.last_name].filter(Boolean).join(" ").trim() || "(无名)";
}

/** A short placeholder for media without caption, so floods of stickers/photos stay deletable. */
export function describeMedia(msg: Message): string | null {
  if (msg.photo) return "[图片]";
  if (msg.video) return "[视频]";
  if (msg.animation) return "[动图]";
  if (msg.sticker) return `[贴纸${msg.sticker.emoji ? ` ${msg.sticker.emoji}` : ""}]`;
  if (msg.voice) return "[语音]";
  if (msg.audio) return `[音频${msg.audio.title ? ` ${msg.audio.title}` : ""}]`;
  if (msg.video_note) return "[视频消息]";
  if (msg.document) return `[文件${msg.document.file_name ? ` ${msg.document.file_name}` : ""}]`;
  if (msg.poll) return `[投票] ${msg.poll.question}`;
  if (msg.location) return "[位置]";
  if (msg.contact) return "[联系人]";
  if (msg.dice) return `[骰子 ${msg.dice.emoji}]`;
  return null;
}

// ---------------------------------------------------------------------------
// Forward origins (Bot API 7.0 `forward_origin`, with the pre-7.0 fields as fallback)

export interface ForwardOrigin {
  kind: "channel" | "chat" | "user" | "hidden_user";
  /** Source chat (kind channel / chat). */
  chatId?: number;
  chatType?: string;
  title?: string;
  username?: string | null;
  /** Source user (kind user). */
  userId?: number;
  isBot?: boolean;
  /** Display name (user / hidden_user). */
  name?: string;
}

type LegacyForward = {
  forward_from_chat?: Chat;
  forward_from?: User;
  forward_sender_name?: string;
};

function chatOrigin(chat: Chat, kind: "channel" | "chat"): ForwardOrigin {
  const c = chat as Chat & { title?: string; username?: string };
  return { kind, chatId: c.id, chatType: c.type, title: c.title ?? "", username: c.username ?? null };
}

function userOrigin(user: User): ForwardOrigin {
  return { kind: "user", userId: user.id, isBot: user.is_bot, name: displayNameOf(user), username: user.username ?? null };
}

/** Where a forwarded message came from, or null for an ordinary message. */
export function forwardOriginOf(msg: Message): ForwardOrigin | null {
  const o = msg.forward_origin;
  if (o) {
    switch (o.type) {
      case "channel":
        return chatOrigin(o.chat, "channel");
      case "chat":
        return chatOrigin(o.sender_chat, o.sender_chat.type === "channel" ? "channel" : "chat");
      case "user":
        return userOrigin(o.sender_user);
      case "hidden_user":
        return { kind: "hidden_user", name: o.sender_user_name };
    }
  }
  const legacy = msg as Message & LegacyForward;
  if (legacy.forward_from_chat) return chatOrigin(legacy.forward_from_chat, legacy.forward_from_chat.type === "channel" ? "channel" : "chat");
  if (legacy.forward_from) return userOrigin(legacy.forward_from);
  if (legacy.forward_sender_name) return { kind: "hidden_user", name: legacy.forward_sender_name };
  return null;
}

/** Titles and names come from strangers: keep them on one line and out of the tag syntax. */
function tagText(s: string | undefined, fallback: string): string {
  const clean = (s ?? "")
    .replace(/[\r\n[\]|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64);
  return clean || fallback;
}

/** The trusted one-line label stored in front of a forwarded message, e.g. `[转发自频道: 博客 | chat_id=-100… | @blog]`. */
export function forwardTag(o: ForwardOrigin): string {
  const at = o.username ? ` | @${o.username}` : "";
  switch (o.kind) {
    case "channel":
      return `[转发自频道: ${tagText(o.title, "未命名频道")} | chat_id=${o.chatId}${at}]`;
    case "chat":
      return `[转发自群: ${tagText(o.title, "未命名群")} | chat_id=${o.chatId}${at}]`;
    case "user":
      return `[转发自${o.isBot ? "机器人" : "用户"}: ${tagText(o.name, "无名")} | tg_id=${o.userId}${at}]`;
    case "hidden_user":
      return `[转发自用户: ${tagText(o.name, "无名")}（隐藏了账号）]`;
  }
}

const CHAT_TAG_RE = /^\[转发自(频道|群): (.*?) \| chat_id=(-?\d+)(?: \| @([A-Za-z0-9_]+))?\]/;

/** Reads the source chat back out of a stored forward tag (first line of the content). */
export function parseForwardTag(content: string): { kind: "channel" | "chat"; title: string; chatId: number; username: string | null } | null {
  const m = CHAT_TAG_RE.exec(content);
  if (!m) return null;
  return { kind: m[1] === "频道" ? "channel" : "chat", title: m[2] ?? "", chatId: Number(m[3]), username: m[4] ?? null };
}

/** Remembers a forward's source chat (so "post it there" can resolve) or user. */
export function rememberForwardOrigin(repos: Repos, o: ForwardOrigin): void {
  if ((o.kind === "channel" || o.kind === "chat") && o.chatId !== undefined && o.chatType && o.chatType !== "private") {
    repos.settings.rememberChat({ chatId: o.chatId, chatType: o.chatType, title: o.title ?? "", username: o.username ?? null });
  } else if (o.kind === "user" && o.userId !== undefined) {
    repos.acl.upsertUser({ tgId: o.userId, username: o.username ?? null, displayName: o.name ?? "", isBot: o.isBot ?? false });
  }
}

export interface MessageView {
  content: string;
  kind: MessageKind;
}

/** The stored form of a message: its text (or a media placeholder), prefixed by the forward tag if forwarded. */
export function messageView(msg: Message, isChannelPost: boolean): MessageView | null {
  const origin = forwardOriginOf(msg);
  const tag = origin ? forwardTag(origin) : null;
  const text = msg.text ?? msg.caption;
  const body = text ?? describeMedia(msg);
  const content = tag ? (body ? `${tag}\n${body}` : tag) : body;
  if (!content) return null;
  const kind: MessageKind = isChannelPost ? "channel_post" : text === undefined ? "media" : msg.text !== undefined ? "text" : "caption";
  return { content, kind };
}

/**
 * Silent archive (§7.1): every group message, caption and channel post is
 * stored — whether or not it wakes the bot — together with the sender's
 * identity, so later moderation and digests have complete data. Forwards keep
 * a tag naming their source, and the source chat is remembered (§7.1.1).
 */
export function recorder(repos: Repos, log: Logger): MiddlewareFn<Context> {
  return async (ctx, next) => {
    const isChannelPost = Boolean(ctx.channelPost ?? ctx.editedChannelPost);
    const msg = ctx.message ?? ctx.editedMessage ?? ctx.channelPost ?? ctx.editedChannelPost;
    const chat = ctx.chat;
    if (msg && chat) {
      try {
        const view = messageView(msg, isChannelPost);
        const from = isChannelPost ? undefined : msg.from;
        const senderChat = msg.sender_chat;
        const createdAt = msg.date * 1000;
        const title = chat.type === "private" ? displayNameOf(chat) : (chat.title ?? "");
        const origin = forwardOriginOf(msg);
        repos.db.transaction(() => {
          repos.settings.ensureChat(chat.id, chat.type, title, chat.username ?? null);
          if (origin) rememberForwardOrigin(repos, origin);
          // Messages "sent as" a channel or the group itself carry a placeholder `from`.
          if (from && !senderChat) {
            repos.acl.upsertUser({
              tgId: from.id,
              username: from.username ?? null,
              displayName: displayNameOf(from),
              isBot: from.is_bot,
              lastSeenChatId: chat.id,
            });
          }
          repos.settings.touchLastMessage(chat.id, createdAt);
          if (view) {
            repos.messages.upsert({
              chatId: chat.id,
              msgId: msg.message_id,
              senderId: senderChat ? null : (from?.id ?? null),
              senderName: senderChat
                ? (senderChat.title ?? "频道")
                : from
                  ? displayNameOf(from)
                  : (msg.author_signature ?? (chat.type === "channel" ? (chat.title ?? "频道") : "")),
              replyToMsgId: msg.reply_to_message?.message_id ?? null,
              kind: view.kind,
              content: view.content,
              createdAt,
              threadId: msg.is_topic_message ? (msg.message_thread_id ?? null) : null,
            });
          }
        })();
      } catch (err) {
        log.error("recorder failed", { chatId: chat.id, msgId: msg.message_id, err });
      }
    }
    await next();
  };
}
