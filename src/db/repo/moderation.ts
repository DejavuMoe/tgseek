import type { Db } from "../client";

/** What a group rule did, as a moderator reads it back (DU-92). Never the text of the message it acted on. */
export interface ModerationAction {
  id: number;
  scopeKey: string;
  /** The rule that acted: `flood`, `lock`, `blocklist`, `sender_chat`, `service`, `unpin`, `raid`, `call_admins`, `spam`. */
  rule: string;
  /** `delete`, `mute`, `ban`, `unpin`, `notice`, `review`. */
  action: string;
  /** The member or the chat acted on; null for an action on no one (a service message, a call for the admins). */
  targetId: string | null;
  targetName: string;
  messageId: string | null;
  /** Which part of the rule: the kind of a lock, the entry of the blocklist, the kind of a service message. */
  detail: string;
  /** `done`, `failed`, or `skipped` (no action warranted or unable to confirm). */
  outcome: string;
  /** Why it failed, redacted and short. */
  error: string;
  createdAt: number;
}

export type NewModerationAction = Omit<ModerationAction, "id" | "createdAt" | "outcome" | "error" | "targetName" | "detail" | "targetId" | "messageId">
  & Partial<Pick<ModerationAction, "outcome" | "error" | "targetName" | "detail" | "targetId" | "messageId">>;

interface ActionRow {
  id: number;
  scope_key: string;
  rule: string;
  action: string;
  target_id: string | null;
  target_name: string;
  message_id: string | null;
  detail: string;
  outcome: string;
  error: string;
  created_at: number;
}

/** A message the bot removes later: a welcome or a notice of the rules. */
export interface ScheduledDeletion {
  id: number;
  scopeKey: string;
  messageId: string;
  dueAt: number;
  createdAt: number;
}

/** Records are kept this long (the daily housekeeping drops older ones). */
export const MODERATION_RETENTION_MS = 30 * 86_400_000;
/** Deletions not done this long after they were due are given up. */
/** A deletion asked for longer ago than this is given up: a delay is at most a day, and a day more to carry it out. */
const DELETION_GIVE_UP_MS = 2 * 86_400_000;

const toAction = (row: ActionRow): ModerationAction => ({
  id: row.id,
  scopeKey: row.scope_key,
  rule: row.rule,
  action: row.action,
  targetId: row.target_id,
  targetName: row.target_name,
  messageId: row.message_id,
  detail: row.detail,
  outcome: row.outcome,
  error: row.error,
  createdAt: row.created_at,
});

export class ModerationRepo {
  constructor(private readonly db: Db) {}

  /** The stored rules of a conversation as written (`{}` when none were set); `GroupRules` reads them. */
  rulesJson(scopeKey: string): string | null {
    return this.db.query<{ rules_json: string }, [string]>("SELECT rules_json FROM chat_configs WHERE scope_key = ?").get(scopeKey)?.rules_json ?? null;
  }

  /** False when the conversation is not known. */
  saveRulesJson(scopeKey: string, json: string): boolean {
    return this.db.query("UPDATE chat_configs SET rules_json = ?, updated_at = ? WHERE scope_key = ?").run(json, Date.now(), scopeKey).changes > 0;
  }

  /** The primary key rejects redelivery. Deleting a post never reopens a slot. */
  claimSpamReview(scopeKey: string, senderId: string, messageId: string): boolean {
    return this.db.query(`
      INSERT OR IGNORE INTO spam_review_messages (scope_key, sender_id, message_id)
      SELECT ?1, ?2, ?3 WHERE (SELECT COUNT(*) FROM spam_review_messages WHERE scope_key = ?1 AND sender_id = ?2) < 3
    `).run(scopeKey, senderId, messageId).changes === 1;
  }

  record(action: NewModerationAction, now = Date.now()): number {
    const row = this.db.query<{ id: number }, Record<string, string | number | null>>(
      `INSERT INTO moderation_actions (scope_key, rule, action, target_id, target_name, message_id, detail, outcome, error, created_at)
       VALUES ($scope_key, $rule, $action, $target_id, $target_name, $message_id, $detail, $outcome, $error, $created_at) RETURNING id`,
    ).get({
      scope_key: action.scopeKey,
      rule: action.rule,
      action: action.action,
      target_id: action.targetId ?? null,
      target_name: (action.targetName ?? "").slice(0, 128),
      message_id: action.messageId ?? null,
      detail: (action.detail ?? "").slice(0, 128),
      outcome: action.outcome ?? "done",
      error: (action.error ?? "").slice(0, 300),
      created_at: now,
    });
    return row?.id ?? 0;
  }

  failureSummary(scopeKey: string, since: number, now: number) {
    return this.db.query<{ failures: number; latest: string | null }, [string, number, number]>(
      `SELECT COUNT(*) AS failures,
              (SELECT outcome FROM moderation_actions WHERE scope_key = ?1 AND created_at BETWEEN ?2 AND ?3
               ORDER BY created_at DESC, id DESC LIMIT 1) AS latest
       FROM moderation_actions WHERE scope_key = ?1 AND created_at BETWEEN ?2 AND ?3 AND outcome = 'failed'`,
    ).get(scopeKey, since, now)!;
  }

  /** The newest records of one conversation, newest first. */
  list(scopeKey: string, limit = 50, beforeId?: number): ModerationAction[] {
    return this.db.query<ActionRow, [string, number, number]>(
      "SELECT * FROM moderation_actions WHERE scope_key = ? AND id < ? ORDER BY id DESC LIMIT ?",
    ).all(scopeKey, beforeId ?? Number.MAX_SAFE_INTEGER, Math.max(1, Math.min(limit, 200))).map(toAction);
  }

  /** Drops records older than the retention; returns how many. */
  prune(now = Date.now()): number {
    const old = this.db.query("DELETE FROM moderation_actions WHERE created_at < ?").run(now - MODERATION_RETENTION_MS).changes;
    const stale = this.db.query("DELETE FROM scheduled_deletions WHERE created_at < ?").run(now - DELETION_GIVE_UP_MS).changes;
    return old + stale;
  }

  scheduleDeletion(scopeKey: string, messageId: string, dueAt: number, now = Date.now()): void {
    this.db.query("INSERT INTO scheduled_deletions (scope_key, message_id, due_at, created_at) VALUES (?, ?, ?, ?)").run(scopeKey, messageId, dueAt, now);
  }

  /** Deletions that are due, oldest first. A row stays until `dropDeletion` or `postponeDeletion`. */
  dueDeletions(now = Date.now(), limit = 50): ScheduledDeletion[] {
    return this.db.query<{ id: number; scope_key: string; message_id: string; due_at: number; created_at: number }, [number, number]>(
      "SELECT id, scope_key, message_id, due_at, created_at FROM scheduled_deletions WHERE due_at <= ? ORDER BY due_at LIMIT ?",
    ).all(now, limit).map((row) => ({ id: row.id, scopeKey: row.scope_key, messageId: row.message_id, dueAt: row.due_at, createdAt: row.created_at }));
  }

  dropDeletion(id: number): void {
    this.db.query("DELETE FROM scheduled_deletions WHERE id = ?").run(id);
  }

  postponeDeletion(id: number, dueAt: number): void {
    this.db.query("UPDATE scheduled_deletions SET due_at = ? WHERE id = ?").run(dueAt, id);
  }
}
