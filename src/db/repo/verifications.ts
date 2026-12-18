import type { Db } from "../client";

export type VerificationMode = "member" | "join_request";

/** Where the question was posted, so it can be edited or removed afterwards. */
export interface VerificationPromptRef {
  instanceId: string;
  chatId: string;
  messageId: string;
}

export interface PendingVerification {
  /** Scope of the group being joined. */
  scopeKey: string;
  userId: string;
  mode: VerificationMode;
  promptRef: VerificationPromptRef;
  correctIdx: number;
  attemptsLeft: number;
  /** Epoch milliseconds. */
  expiresAt: number;
  createdAt: number;
}

interface Row {
  scope_key: string;
  user_id: string;
  mode: string;
  prompt_ref_json: string;
  correct_idx: number;
  attempts_left: number;
  expires_at: number;
  created_at: number;
}

function parsePromptRef(raw: string): VerificationPromptRef {
  try {
    const v = JSON.parse(raw) as Partial<VerificationPromptRef> | null;
    return {
      instanceId: typeof v?.instanceId === "string" ? v.instanceId : "",
      chatId: typeof v?.chatId === "string" ? v.chatId : "",
      messageId: typeof v?.messageId === "string" ? v.messageId : "",
    };
  } catch {
    return { instanceId: "", chatId: "", messageId: "" };
  }
}

function toPending(row: Row): PendingVerification {
  return {
    scopeKey: row.scope_key,
    userId: row.user_id,
    mode: row.mode as VerificationMode,
    promptRef: parsePromptRef(row.prompt_ref_json),
    correctIdx: row.correct_idx,
    attemptsLeft: row.attempts_left,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

const KEY = "scope_key = $scope_key AND user_id = $user_id";

export class VerificationsRepo {
  constructor(private readonly db: Db) {}

  put(v: Omit<PendingVerification, "createdAt">): void {
    this.db
      .query(
        `INSERT OR REPLACE INTO pending_verifications
           (scope_key, user_id, mode, prompt_ref_json, correct_idx, attempts_left, expires_at, created_at)
         VALUES ($scope_key, $user_id, $mode, $prompt_ref_json, $correct_idx, $attempts_left, $expires_at, $now)`,
      )
      .run({
        scope_key: v.scopeKey,
        user_id: v.userId,
        mode: v.mode,
        prompt_ref_json: JSON.stringify(v.promptRef),
        correct_idx: v.correctIdx,
        attempts_left: v.attemptsLeft,
        expires_at: v.expiresAt,
        now: Date.now(),
      });
  }

  get(scopeKey: string, userId: string): PendingVerification | null {
    const row = this.db
      .query<Row, { scope_key: string; user_id: string }>(`SELECT * FROM pending_verifications WHERE ${KEY}`)
      .get({ scope_key: scopeKey, user_id: userId });
    return row ? toPending(row) : null;
  }

  /**
   * Atomically removes and returns the record. Exactly one concurrent caller
   * (button click, timeout sweep, manual pass) wins and finishes the flow.
   */
  claim(scopeKey: string, userId: string): PendingVerification | null {
    const row = this.db
      .query<Row, { scope_key: string; user_id: string }>(
        `DELETE FROM pending_verifications WHERE ${KEY} RETURNING *`,
      )
      .get({ scope_key: scopeKey, user_id: userId });
    return row ? toPending(row) : null;
  }

  /** A sweep can yield between rows, so recheck the deadline while claiming each prompt. */
  claimExpired(scopeKey: string, userId: string, now: number, expectedExpiresAt?: number): PendingVerification | null {
    const row = this.db
      .query<Row, { scope_key: string; user_id: string; now: number; expected: number | null }>(
        `DELETE FROM pending_verifications WHERE ${KEY} AND expires_at <= $now
         AND ($expected IS NULL OR expires_at = $expected) RETURNING *`,
      )
      .get({ scope_key: scopeKey, user_id: userId, now, expected: expectedExpiresAt ?? null });
    return row ? toPending(row) : null;
  }

  /** Decrements the remaining attempts and returns the new value, or null if no record. */
  consumeAttempt(scopeKey: string, userId: string): number | null {
    const row = this.db
      .query<{ attempts_left: number }, { scope_key: string; user_id: string }>(
        `UPDATE pending_verifications SET attempts_left = attempts_left - 1
         WHERE ${KEY} AND attempts_left > 0 RETURNING attempts_left`,
      )
      .get({ scope_key: scopeKey, user_id: userId });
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
