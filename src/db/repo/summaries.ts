import type { Db } from "../client";
import { MAIN_THREAD, normalizeThreadId } from "./messages";

export { MAIN_THREAD, normalizeThreadId };

/** L1 rolling summary of one conversation (§12.4.1). */
export interface ChatSummary {
  scopeKey: string;
  /** Platform thread or topic id; `""` for the main conversation. */
  threadId: string;
  summary: string;
  /** Last message id already rolled into `summary`; `""` before the first roll. */
  lastMsgId: string;
  /** How many messages have been rolled in so far. */
  msgCount: number;
  updatedAt: number;
}

interface SummaryRow {
  scope_key: string;
  thread_id: string;
  summary: string;
  last_msg_id: string;
  msg_count: number;
  updated_at: number;
}

function toSummary(row: SummaryRow): ChatSummary {
  return {
    scopeKey: row.scope_key,
    threadId: row.thread_id,
    summary: row.summary,
    lastMsgId: row.last_msg_id,
    msgCount: row.msg_count,
    updatedAt: row.updated_at,
  };
}

export class ChatSummariesRepo {
  constructor(private readonly db: Db) {}

  get(scopeKey: string, threadId?: string | null): ChatSummary | null {
    const row = this.db
      .query<SummaryRow, [string, string]>("SELECT * FROM chat_summaries WHERE scope_key = ? AND thread_id = ?")
      .get(scopeKey, normalizeThreadId(threadId));
    return row ? toSummary(row) : null;
  }

  upsert(s: Omit<ChatSummary, "updatedAt" | "threadId"> & { threadId?: string | null; updatedAt?: number }): ChatSummary {
    const row = this.db
      .query<SummaryRow, Record<string, string | number>>(
        `INSERT INTO chat_summaries (scope_key, thread_id, summary, last_msg_id, msg_count, updated_at)
         VALUES ($scope_key, $thread_id, $summary, $last_msg_id, $msg_count, $updated_at)
         ON CONFLICT(scope_key, thread_id) DO UPDATE SET summary = excluded.summary, last_msg_id = excluded.last_msg_id,
           msg_count = excluded.msg_count, updated_at = excluded.updated_at
         RETURNING *`,
      )
      .get({
        scope_key: s.scopeKey,
        thread_id: normalizeThreadId(s.threadId),
        summary: s.summary,
        last_msg_id: s.lastMsgId,
        msg_count: s.msgCount,
        updated_at: s.updatedAt ?? Date.now(),
      });
    if (!row) throw new Error("chat summary upsert returned no row");
    return toSummary(row);
  }

  /** Most recently updated first; `scopeKey` keeps only the threads of one conversation. */
  list(limit = 50, scopeKey?: string): ChatSummary[] {
    if (scopeKey !== undefined) {
      return this.db
        .query<SummaryRow, [string, number]>("SELECT * FROM chat_summaries WHERE scope_key = ? ORDER BY updated_at DESC LIMIT ?")
        .all(scopeKey, limit)
        .map(toSummary);
    }
    return this.db
      .query<SummaryRow, [number]>("SELECT * FROM chat_summaries ORDER BY updated_at DESC LIMIT ?")
      .all(limit)
      .map(toSummary);
  }

  delete(scopeKey: string, threadId?: string | null): boolean {
    return this.db
      .query("DELETE FROM chat_summaries WHERE scope_key = ? AND thread_id = ?")
      .run(scopeKey, normalizeThreadId(threadId)).changes > 0;
  }
}
