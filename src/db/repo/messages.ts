import type { Db } from "../client";
import { escapeLike } from "./acl";

export const MAX_STORED_CONTENT = 4000;

export type MessageKind = "text" | "caption" | "media" | "channel_post";

/** Thread id of the main conversation (outside forum topics and threads). */
export const MAIN_THREAD = "";

/** Metadata of something attached to a message; the bytes are never stored. */
export interface StoredAttachment {
  kind: string;
  name?: string;
  mime?: string;
  size?: number;
}

export interface StoredMessage {
  scopeKey: string;
  messageId: string;
  /** Platform thread or topic id; `""` for the main conversation. */
  threadId?: string;
  senderId: string | null;
  senderName: string;
  replyToId: string | null;
  kind: MessageKind;
  content: string;
  attachments?: StoredAttachment[];
  /** Epoch milliseconds. */
  createdAt: number;
}

interface MessageRow {
  scope_key: string;
  message_id: string;
  thread_id: string;
  sender_id: string | null;
  sender_name: string;
  reply_to_id: string | null;
  kind: string;
  content: string;
  attachments_json: string;
  created_at: number;
}

function parseAttachments(raw: string): StoredAttachment[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as StoredAttachment[]) : [];
  } catch {
    return [];
  }
}

function toMessage(row: MessageRow): StoredMessage {
  return {
    scopeKey: row.scope_key,
    messageId: row.message_id,
    threadId: row.thread_id,
    senderId: row.sender_id,
    senderName: row.sender_name,
    replyToId: row.reply_to_id,
    kind: row.kind as MessageKind,
    content: row.content,
    attachments: parseAttachments(row.attachments_json),
    createdAt: row.created_at,
  };
}

export interface MessageQuery {
  scopeKey: string;
  /** Epoch ms, inclusive. */
  from?: number;
  /** Epoch ms, exclusive. */
  to?: number;
  senderId?: string;
  /** Case-insensitive substring of the content or sender name. */
  keyword?: string;
  limit: number;
  /** Newest first (default oldest first); either way the result is returned oldest first. */
  newest?: boolean;
}

export function truncateContent(text: string): string {
  if (text.length <= MAX_STORED_CONTENT) return text;
  return `${text.slice(0, MAX_STORED_CONTENT - 1)}…`;
}

/** Thread ids are opaque non-empty strings; anything else is the main conversation. */
export function normalizeThreadId(threadId?: string | null): string {
  return typeof threadId === "string" && threadId !== "" ? threadId : MAIN_THREAD;
}

/**
 * Message ids are opaque platform strings, so chronology comes from
 * `created_at` with the insertion order (`rowid`) as the tie-breaker.
 */
export class MessagesRepo {
  constructor(private readonly db: Db) {}

  /** Inserts a message; an edit of an existing message only replaces its content. */
  upsert(m: StoredMessage): void {
    this.db
      .query(
        `INSERT INTO messages (scope_key, message_id, thread_id, sender_id, sender_name, reply_to_id, kind, content, attachments_json, created_at)
         VALUES ($scope_key, $message_id, $thread_id, $sender_id, $sender_name, $reply_to_id, $kind, $content, $attachments_json, $created_at)
         ON CONFLICT(scope_key, message_id) DO UPDATE SET content = excluded.content, attachments_json = excluded.attachments_json`,
      )
      .run({
        scope_key: m.scopeKey,
        message_id: m.messageId,
        thread_id: normalizeThreadId(m.threadId),
        sender_id: m.senderId,
        sender_name: m.senderName,
        reply_to_id: m.replyToId,
        kind: m.kind,
        content: truncateContent(m.content),
        attachments_json: JSON.stringify(m.attachments ?? []),
        created_at: m.createdAt,
      });
  }

  get(scopeKey: string, messageId: string): StoredMessage | null {
    const row = this.db
      .query<MessageRow, { scope_key: string; message_id: string }>(
        "SELECT * FROM messages WHERE scope_key = $scope_key AND message_id = $message_id",
      )
      .get({ scope_key: scopeKey, message_id: messageId });
    return row ? toMessage(row) : null;
  }

  /**
   * The latest `limit` messages of a conversation, oldest first. Inside a
   * thread only that thread's messages are returned, so topics never mix
   * histories; otherwise the whole conversation is used.
   */
  recent(scopeKey: string, limit = 20, threadId?: string | null): StoredMessage[] {
    const thread = normalizeThreadId(threadId);
    const topic = thread !== MAIN_THREAD ? "AND thread_id = $thread_id" : "";
    const params: Record<string, string | number> = { scope_key: scopeKey, limit };
    if (thread !== MAIN_THREAD) params.thread_id = thread;
    return this.db
      .query<MessageRow, Record<string, string | number>>(
        `SELECT * FROM (
           SELECT *, rowid AS seq FROM messages WHERE scope_key = $scope_key ${topic}
           ORDER BY created_at DESC, rowid DESC LIMIT $limit
         ) ORDER BY created_at ASC, seq ASC`,
      )
      .all(params)
      .map(toMessage);
  }

  /** Messages in a time window, oldest first (digest source). */
  between(scopeKey: string, fromMs: number, toMs: number, limit = 2000): StoredMessage[] {
    return this.db
      .query<MessageRow, { scope_key: string; from: number; to: number; limit: number }>(
        `SELECT * FROM messages WHERE scope_key = $scope_key AND created_at >= $from AND created_at < $to
         ORDER BY created_at ASC, rowid ASC LIMIT $limit`,
      )
      .all({ scope_key: scopeKey, from: fromMs, to: toMs, limit })
      .map(toMessage);
  }

  /** History search (§8.4): filters by time, sender and keyword; `total` counts every match. */
  search(q: MessageQuery): { total: number; messages: StoredMessage[] } {
    const where = ["scope_key = $scope_key"];
    const params: Record<string, string | number> = { scope_key: q.scopeKey };
    if (q.from !== undefined) {
      where.push("created_at >= $from");
      params.from = q.from;
    }
    if (q.to !== undefined) {
      where.push("created_at < $to");
      params.to = q.to;
    }
    if (q.senderId !== undefined) {
      where.push("sender_id = $sender_id");
      params.sender_id = q.senderId;
    }
    if (q.keyword) {
      where.push("(content LIKE $kw ESCAPE '\\' OR sender_name LIKE $kw ESCAPE '\\')");
      params.kw = `%${escapeLike(q.keyword)}%`;
    }
    const cond = where.join(" AND ");
    const total =
      this.db.query<{ n: number }, Record<string, string | number>>(`SELECT COUNT(*) AS n FROM messages WHERE ${cond}`).get(params)?.n ?? 0;
    const order = q.newest ? "DESC" : "ASC";
    const rows = this.db
      .query<MessageRow, Record<string, string | number>>(
        `SELECT * FROM messages WHERE ${cond} ORDER BY created_at ${order}, rowid ${order} LIMIT $limit`,
      )
      .all({ ...params, limit: q.limit })
      .map(toMessage);
    return { total, messages: q.newest ? rows.reverse() : rows };
  }

  /**
   * Messages of a conversation stored after `afterMessageId`, oldest first
   * (rolling-summary source). A thread only sees its own messages. When the
   * anchor row is gone (purged or deleted), messages newer than
   * `fallbackSinceMs` are returned instead; an empty anchor means "everything".
   */
  after(
    scopeKey: string,
    threadId: string | null | undefined,
    afterMessageId: string,
    limit = 500,
    fallbackSinceMs = 0,
  ): StoredMessage[] {
    const thread = normalizeThreadId(threadId);
    const topic = thread !== MAIN_THREAD ? "AND thread_id = $thread_id" : "";
    const params: Record<string, string | number> = { scope_key: scopeKey, limit };
    if (thread !== MAIN_THREAD) params.thread_id = thread;
    const anchor = afterMessageId
      ? this.db
          .query<{ created_at: number; seq: number }, { scope_key: string; message_id: string }>(
            "SELECT created_at, rowid AS seq FROM messages WHERE scope_key = $scope_key AND message_id = $message_id",
          )
          .get({ scope_key: scopeKey, message_id: afterMessageId })
      : null;
    let cond = "";
    if (anchor) {
      cond = "AND (created_at > $at OR (created_at = $at AND rowid > $seq))";
      params.at = anchor.created_at;
      params.seq = anchor.seq;
    } else if (afterMessageId) {
      cond = "AND created_at > $at";
      params.at = fallbackSinceMs;
    }
    return this.db
      .query<MessageRow, Record<string, string | number>>(
        `SELECT * FROM messages WHERE scope_key = $scope_key ${topic} ${cond}
         ORDER BY created_at ASC, rowid ASC LIMIT $limit`,
      )
      .all(params)
      .map(toMessage);
  }

  /** Time of the oldest stored message of a conversation (retention boundary), or null. */
  oldestAt(scopeKey: string): number | null {
    return (
      this.db
        .query<{ t: number | null }, { scope_key: string }>("SELECT MIN(created_at) AS t FROM messages WHERE scope_key = $scope_key")
        .get({ scope_key: scopeKey })?.t ?? null
    );
  }

  /** IDs of everything `userId` sent in the conversation since `sinceMs` (§7.4 flood cleanup). */
  userMessageIdsSince(scopeKey: string, userId: string, sinceMs: number): string[] {
    return this.db
      .query<{ message_id: string }, { scope_key: string; sender_id: string; since: number }>(
        `SELECT message_id FROM messages
         WHERE scope_key = $scope_key AND sender_id = $sender_id AND created_at >= $since
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all({ scope_key: scopeKey, sender_id: userId, since: sinceMs })
      .map((r) => r.message_id);
  }

  createdAtOf(scopeKey: string, messageIds: readonly string[]): Map<string, number> {
    const out = new Map<string, number>();
    const stmt = this.db.query<{ created_at: number }, { scope_key: string; message_id: string }>(
      "SELECT created_at FROM messages WHERE scope_key = $scope_key AND message_id = $message_id",
    );
    for (const id of messageIds) {
      const row = stmt.get({ scope_key: scopeKey, message_id: id });
      if (row) out.set(id, row.created_at);
    }
    return out;
  }

  deleteMany(scopeKey: string, messageIds: readonly string[]): number {
    const stmt = this.db.query("DELETE FROM messages WHERE scope_key = $scope_key AND message_id = $message_id");
    let n = 0;
    this.db.transaction(() => {
      for (const id of messageIds) n += stmt.run({ scope_key: scopeKey, message_id: id }).changes;
    })();
    return n;
  }

  countByScope(scopeKey: string): number {
    return (
      this.db
        .query<{ n: number }, { scope_key: string }>("SELECT COUNT(*) AS n FROM messages WHERE scope_key = $scope_key")
        .get({ scope_key: scopeKey })?.n ?? 0
    );
  }

  purgeOlderThan(cutoffMs: number): number {
    return this.db.query("DELETE FROM messages WHERE created_at < $cutoff").run({ cutoff: cutoffMs }).changes;
  }
}
