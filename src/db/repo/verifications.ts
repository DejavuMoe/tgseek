import type { Db } from "../client";

export type VerificationMode = "member" | "join_request";

export interface PendingVerification {
  chatId: number;
  userId: number;
  mode: VerificationMode;
  promptChatId: number;
  promptMsgId: number;
  correctIdx: number;
  attemptsLeft: number;
  /** Epoch milliseconds. */
  expiresAt: number;
  createdAt: number;
}

interface Row {
  chat_id: number;
  user_id: number;
  mode: string;
  prompt_chat_id: number;
  prompt_msg_id: number;
  correct_idx: number;
  attempts_left: number;
  expires_at: number;
  created_at: number;
}

function toPending(row: Row): PendingVerification {
  return {
    chatId: row.chat_id,
    userId: row.user_id,
    mode: row.mode as VerificationMode,
    promptChatId: row.prompt_chat_id,
    promptMsgId: row.prompt_msg_id,
    correctIdx: row.correct_idx,
    attemptsLeft: row.attempts_left,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

const KEY = "chat_id = $chat_id AND user_id = $user_id";

export class VerificationsRepo {
  constructor(private readonly db: Db) {}

  put(v: Omit<PendingVerification, "createdAt">): void {
    this.db
      .query(
        `INSERT OR REPLACE INTO pending_verifications
           (chat_id, user_id, mode, prompt_chat_id, prompt_msg_id, correct_idx, attempts_left, expires_at, created_at)
         VALUES ($chat_id, $user_id, $mode, $prompt_chat_id, $prompt_msg_id, $correct_idx, $attempts_left, $expires_at, $now)`,
      )
      .run({
        chat_id: v.chatId,
        user_id: v.userId,
        mode: v.mode,
        prompt_chat_id: v.promptChatId,
        prompt_msg_id: v.promptMsgId,
        correct_idx: v.correctIdx,
        attempts_left: v.attemptsLeft,
        expires_at: v.expiresAt,
        now: Date.now(),
      });
  }

  get(chatId: number, userId: number): PendingVerification | null {
    const row = this.db
      .query<Row, { chat_id: number; user_id: number }>(`SELECT * FROM pending_verifications WHERE ${KEY}`)
      .get({ chat_id: chatId, user_id: userId });
    return row ? toPending(row) : null;
  }

  /**
   * Atomically removes and returns the record. Exactly one concurrent caller
   * (button click, timeout sweep, manual pass) wins and finishes the flow.
   */
  claim(chatId: number, userId: number): PendingVerification | null {
    const row = this.db
      .query<Row, { chat_id: number; user_id: number }>(
        `DELETE FROM pending_verifications WHERE ${KEY} RETURNING *`,
      )
      .get({ chat_id: chatId, user_id: userId });
    return row ? toPending(row) : null;
  }

  /** Decrements the remaining attempts and returns the new value, or null if no record. */
  consumeAttempt(chatId: number, userId: number): number | null {
    const row = this.db
      .query<{ attempts_left: number }, { chat_id: number; user_id: number }>(
        `UPDATE pending_verifications SET attempts_left = attempts_left - 1
         WHERE ${KEY} AND attempts_left > 0 RETURNING attempts_left`,
      )
      .get({ chat_id: chatId, user_id: userId });
    return row ? row.attempts_left : null;
  }

  listExpired(now: number, limit = 50): PendingVerification[] {
    return this.db
      .query<Row, { now: number; limit: number }>(
        "SELECT * FROM pending_verifications WHERE expires_at <= $now ORDER BY expires_at LIMIT $limit",
      )
      .all({ now, limit })
      .map(toPending);
  }

  count(): number {
    return this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM pending_verifications").get()?.n ?? 0;
  }
}
