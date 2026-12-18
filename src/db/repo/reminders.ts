import type { Db } from "../client";

export const REMINDER_STATUSES = ["pending", "sending", "sent", "cancelled", "failed", "expired"] as const;
export type ReminderStatus = (typeof REMINDER_STATUSES)[number];

/** A one-shot note a member asked the bot to post back to them (`self_remind`). */
export interface Reminder {
  id: number;
  scopeKey: string;
  userId: string;
  userName: string;
  text: string;
  /** Epoch milliseconds. */
  dueAt: number;
  threadId: string | null;
  /** The message that asked for the reminder: the note is posted as a reply to it. */
  replyToId: string | null;
  status: ReminderStatus;
  createdAt: number;
  doneAt: number | null;
}

export interface NewReminder {
  scopeKey: string;
  userId: string;
  userName: string;
  text: string;
  dueAt: number;
  threadId?: string | null;
  replyToId?: string | null;
}

interface Row {
  id: number;
  scope_key: string;
  user_id: string;
  user_name: string;
  text: string;
  due_at: number;
  thread_id: string | null;
  reply_to_id: string | null;
  status: string;
  created_at: number;
  done_at: number | null;
}

/** Finished reminders are kept this long, then dropped. */
const FINISHED_RETENTION_MS = 30 * 86_400_000;

function toReminder(row: Row): Reminder {
  return {
    id: row.id,
    scopeKey: row.scope_key,
    userId: row.user_id,
    userName: row.user_name,
    text: row.text,
    dueAt: row.due_at,
    threadId: row.thread_id,
    replyToId: row.reply_to_id,
    status: (REMINDER_STATUSES as readonly string[]).includes(row.status) ? (row.status as ReminderStatus) : "failed",
    createdAt: row.created_at,
    doneAt: row.done_at,
  };
}

export class RemindersRepo {
  constructor(private readonly db: Db) {}

  create(r: NewReminder, now = Date.now()): Reminder {
    const row = this.db
      .query<Row, Record<string, string | number | null>>(
        `INSERT INTO reminders (scope_key, user_id, user_name, text, due_at, thread_id, reply_to_id, status, created_at)
         VALUES ($scope_key, $user_id, $user_name, $text, $due_at, $thread_id, $reply_to_id, 'pending', $now) RETURNING *`,
      )
      .get({
        scope_key: r.scopeKey,
        user_id: r.userId,
        user_name: r.userName,
        text: r.text,
        due_at: r.dueAt,
        thread_id: r.threadId || null,
        reply_to_id: r.replyToId || null,
        now,
      });
    if (!row) throw new Error("reminder was not saved");
    return toReminder(row);
  }

  /** A member's waiting reminders in one conversation, the soonest first. */
  pendingOf(scopeKey: string, userId: string): Reminder[] {
    return this.db
      .query<Row, [string, string]>("SELECT * FROM reminders WHERE scope_key = ? AND user_id = ? AND status = 'pending' ORDER BY due_at, id")
      .all(scopeKey, userId)
      .map(toReminder);
  }

  /** Waiting reminders whose time has come, the oldest first. */
  due(now: number, limit = 20, after?: Reminder): Reminder[] {
    return this.db
      .query<Row, [number, number, number, number]>(
        "SELECT * FROM reminders WHERE status = 'pending' AND due_at <= ? AND (due_at, id) > (?, ?) ORDER BY due_at, id LIMIT ?",
      )
      .all(now, after?.dueAt ?? Number.MIN_SAFE_INTEGER, after?.id ?? 0, limit)
      .map(toReminder);
  }

  /** Ends a waiting reminder. False when it was not waiting any more, so it is sent or cancelled once. */
  delivered(id: number, status: "sent" | "failed", now = Date.now()): void {
    this.db.query("UPDATE reminders SET status = ?, done_at = ? WHERE id = ? AND status = 'sending'").run(status, now, id);
  }

  finish(id: number, status: Exclude<ReminderStatus, "pending">, now = Date.now()): boolean {
    return this.db.query("UPDATE reminders SET status = ?, done_at = ? WHERE id = ? AND status = 'pending'").run(status, now, id).changes > 0;
  }

  /** Cancels a member's own waiting reminder; false when there is none with that id. */
  cancel(scopeKey: string, userId: string, id: number, now = Date.now()): boolean {
    return this.db
      .query("UPDATE reminders SET status = 'cancelled', done_at = ? WHERE id = ? AND scope_key = ? AND user_id = ? AND status = 'pending'")
      .run(now, id, scopeKey, userId).changes > 0;
  }

  /** Drops reminders that ended long ago. */
  prune(now = Date.now()): number {
    return this.db.query("DELETE FROM reminders WHERE status <> 'pending' AND done_at < ?").run(now - FINISHED_RETENTION_MS).changes;
  }
}
