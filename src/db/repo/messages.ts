import type { Db } from "../client";

export const MAX_STORED_CONTENT = 4000;

export type MessageKind = "text" | "caption" | "media" | "channel_post";

export interface StoredMessage {
  chatId: number;
  msgId: number;
  senderId: number | null;
  senderName: string;
  replyToMsgId: number | null;
  kind: MessageKind;
  content: string;
  /** Epoch milliseconds. */
  createdAt: number;
}

interface MessageRow {
  chat_id: number;
  msg_id: number;
  sender_id: number | null;
  sender_name: string;
  reply_to_msg_id: number | null;
  kind: string;
  content: string;
  created_at: number;
}

function toMessage(row: MessageRow): StoredMessage {
  return {
    chatId: row.chat_id,
    msgId: row.msg_id,
    senderId: row.sender_id,
    senderName: row.sender_name,
    replyToMsgId: row.reply_to_msg_id,
    kind: row.kind as MessageKind,
    content: row.content,
    createdAt: row.created_at,
  };
}

export function truncateContent(text: string): string {
  if (text.length <= MAX_STORED_CONTENT) return text;
  return `${text.slice(0, MAX_STORED_CONTENT - 1)}…`;
}

export class MessagesRepo {
  constructor(private readonly db: Db) {}

  /** Inserts a message; an edit of an existing message only replaces its content. */
  upsert(m: StoredMessage): void {
    this.db
      .query(
        `INSERT INTO messages (chat_id, msg_id, sender_id, sender_name, reply_to_msg_id, kind, content, created_at)
         VALUES ($chat_id, $msg_id, $sender_id, $sender_name, $reply_to_msg_id, $kind, $content, $created_at)
         ON CONFLICT(chat_id, msg_id) DO UPDATE SET content = excluded.content`,
      )
      .run({
        chat_id: m.chatId,
        msg_id: m.msgId,
        sender_id: m.senderId,
        sender_name: m.senderName,
        reply_to_msg_id: m.replyToMsgId,
        kind: m.kind,
        content: truncateContent(m.content),
        created_at: m.createdAt,
      });
  }

  get(chatId: number, msgId: number): StoredMessage | null {
    const row = this.db
      .query<MessageRow, { chat_id: number; msg_id: number }>(
        "SELECT * FROM messages WHERE chat_id = $chat_id AND msg_id = $msg_id",
      )
      .get({ chat_id: chatId, msg_id: msgId });
    return row ? toMessage(row) : null;
  }

  /** The latest `limit` messages of a chat, oldest first. */
  recent(chatId: number, limit = 20): StoredMessage[] {
    return this.db
      .query<MessageRow, { chat_id: number; limit: number }>(
        `SELECT * FROM (
           SELECT * FROM messages WHERE chat_id = $chat_id ORDER BY created_at DESC, msg_id DESC LIMIT $limit
         ) ORDER BY created_at ASC, msg_id ASC`,
      )
      .all({ chat_id: chatId, limit })
      .map(toMessage);
  }

  /** Messages in a time window, oldest first (digest source). */
  between(chatId: number, fromMs: number, toMs: number, limit = 2000): StoredMessage[] {
    return this.db
      .query<MessageRow, { chat_id: number; from: number; to: number; limit: number }>(
        `SELECT * FROM messages WHERE chat_id = $chat_id AND created_at >= $from AND created_at < $to
         ORDER BY created_at ASC, msg_id ASC LIMIT $limit`,
      )
      .all({ chat_id: chatId, from: fromMs, to: toMs, limit })
      .map(toMessage);
  }

  /** IDs of everything `userId` sent in `chatId` since `sinceMs` (§7.4 flood cleanup). */
  userMessageIdsSince(chatId: number, userId: number, sinceMs: number): number[] {
    return this.db
      .query<{ msg_id: number }, { chat_id: number; sender_id: number; since: number }>(
        `SELECT msg_id FROM messages
         WHERE chat_id = $chat_id AND sender_id = $sender_id AND created_at >= $since
         ORDER BY msg_id ASC`,
      )
      .all({ chat_id: chatId, sender_id: userId, since: sinceMs })
      .map((r) => r.msg_id);
  }

  createdAtOf(chatId: number, msgIds: readonly number[]): Map<number, number> {
    const out = new Map<number, number>();
    const stmt = this.db.query<{ created_at: number }, { chat_id: number; msg_id: number }>(
      "SELECT created_at FROM messages WHERE chat_id = $chat_id AND msg_id = $msg_id",
    );
    for (const id of msgIds) {
      const row = stmt.get({ chat_id: chatId, msg_id: id });
      if (row) out.set(id, row.created_at);
    }
    return out;
  }

  deleteMany(chatId: number, msgIds: readonly number[]): number {
    const stmt = this.db.query("DELETE FROM messages WHERE chat_id = $chat_id AND msg_id = $msg_id");
    let n = 0;
    this.db.transaction(() => {
      for (const id of msgIds) n += stmt.run({ chat_id: chatId, msg_id: id }).changes;
    })();
    return n;
  }

  countByChat(chatId: number): number {
    return (
      this.db
        .query<{ n: number }, { chat_id: number }>("SELECT COUNT(*) AS n FROM messages WHERE chat_id = $chat_id")
        .get({ chat_id: chatId })?.n ?? 0
    );
  }

  purgeOlderThan(cutoffMs: number): number {
    return this.db.query("DELETE FROM messages WHERE created_at < $cutoff").run({ cutoff: cutoffMs }).changes;
  }
}
