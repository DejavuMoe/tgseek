import type { Context, MiddlewareFn } from "grammy";
import type { Message, User } from "grammy/types";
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

export interface MessageView {
  content: string;
  kind: MessageKind | "media";
}

export function messageView(msg: Message, isChannelPost: boolean): MessageView | null {
  const text = msg.text ?? msg.caption;
  if (text) {
    return { content: text, kind: isChannelPost ? "channel_post" : msg.text !== undefined ? "text" : "caption" };
  }
  const media = describeMedia(msg);
  return media ? { content: media, kind: isChannelPost ? "channel_post" : "media" } : null;
}

/**
 * Silent archive (§7.1): every group message, caption and channel post is
 * stored — whether or not it wakes the bot — together with the sender's
 * identity, so later moderation and digests have complete data.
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
        repos.db.transaction(() => {
          repos.settings.ensureChat(chat.id, chat.type, title);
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
              kind: view.kind as MessageKind,
              content: view.content,
              createdAt,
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
