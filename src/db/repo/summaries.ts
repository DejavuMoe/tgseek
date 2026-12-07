import type { Db } from "../client";

/** `thread_id` of the main chat (outside forum topics). */
export const MAIN_THREAD = 0;

/** L1 rolling summary of one conversation (§12.4.1). */
export interface ChatSummary {
  chatId: number;
  /** Forum topic id; 0 for the main chat. */
  threadId: number;
  summary: string;
  /** Last message id already rolled into `summary`. */
  lastMsgId: number;
  /** How many messages have been rolled in so far. */
  msgCount: number;
  updatedAt: number;
}

/** A stored message as the summarizer needs it. */
export interface SummarySourceMessage {
  msgId: number;
  senderId: number | null;
  senderName: string;
  content: string;
  createdAt: number;
}

interface SummaryRow {
  chat_id: number;
  thread_id: number;
  summary: string;
  last_msg_id: number;
  msg_count: number;
  updated_at: number;
}

function toSummary(row: SummaryRow): ChatSummary {
  return {
    chatId: row.chat_id,
    threadId: row.thread_id,
    summary: row.summary,
    lastMsgId: row.last_msg_id,
    msgCount: row.msg_count,
    updatedAt: row.updated_at,
  };
}

/** Topic ids are positive; anything else is the main chat. */
export function normalizeThreadId(threadId?: number | null): number {
  return typeof threadId === "number" && threadId > 0 ? threadId : MAIN_THREAD;
}

export class ChatSummariesRepo {
  constructor(private readonly db: Db) {}

  get(chatId: number, threadId?: number | null): ChatSummary | null {
    const row = this.db
      .query<SummaryRow, [number, number]>("SELECT * FROM chat_summaries WHERE chat_id = ? AND thread_id = ?")
      .get(chatId, normalizeThreadId(threadId));
    return row ? toSummary(row) : null;
  }

  upsert(s: Omit<ChatSummary, "updatedAt" | "threadId"> & { threadId?: number | null; updatedAt?: number }): ChatSummary {
    const row = this.db
      .query<SummaryRow, Record<string, string | number>>(
        `INSERT INTO chat_summaries (chat_id, thread_id, summary, last_msg_id, msg_count, updated_at)
         VALUES ($chat_id, $thread_id, $summary, $last_msg_id, $msg_count, $updated_at)
         ON CONFLICT(chat_id, thread_id) DO UPDATE SET summary = excluded.summary, last_msg_id = excluded.last_msg_id,
           msg_count = excluded.msg_count, updated_at = excluded.updated_at
         RETURNING *`,
      )
      .get({
        chat_id: s.chatId,
        thread_id: normalizeThreadId(s.threadId),
        summary: s.summary,
        last_msg_id: s.lastMsgId,
        msg_count: s.msgCount,
        updated_at: s.updatedAt ?? Date.now(),
      });
    if (!row) throw new Error("chat summary upsert returned no row");
    return toSummary(row);
  }

  /** Most recently updated first. */
  list(limit = 50): ChatSummary[] {
    return this.db
      .query<SummaryRow, [number]>("SELECT * FROM chat_summaries ORDER BY updated_at DESC LIMIT ?")
      .all(limit)
      .map(toSummary);
  }

  delete(chatId: number, threadId?: number | null): boolean {
    return this.db
      .query("DELETE FROM chat_summaries WHERE chat_id = ? AND thread_id = ?")
      .run(chatId, normalizeThreadId(threadId)).changes > 0;
  }

  /**
   * Stored messages of the conversation after `afterMsgId`, oldest first. A
   * topic (`threadId` > 0) only sees its own messages; the main chat sees the
   * whole chat, matching how the prompt history is built.
   */
  messagesAfter(chatId: number, threadId: number | null | undefined, afterMsgId: number, limit = 500): SummarySourceMessage[] {
    const thread = normalizeThreadId(threadId);
    const topic = thread > 0 ? "AND thread_id = $thread_id" : "";
    return this.db
      .query<SummarySourceMessage, Record<string, number>>(
        `SELECT msg_id AS msgId, sender_id AS senderId, sender_name AS senderName, content, created_at AS createdAt
         FROM messages WHERE chat_id = $chat_id ${topic} AND msg_id > $after
         ORDER BY msg_id ASC LIMIT $limit`,
      )
      .all(thread > 0 ? { chat_id: chatId, thread_id: thread, after: afterMsgId, limit } : { chat_id: chatId, after: afterMsgId, limit });
  }
}
