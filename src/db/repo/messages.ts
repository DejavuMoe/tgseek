import type { Db } from "../client";
import { parseScopeKey } from "../../scope";
import { escapeLike } from "./acl";
import { cjkBigramsOf } from "./memories";
import type { MessageKind, StoredAttachment } from "../../sdk/contract/channel";

export const MAX_STORED_CONTENT = 4000;

export type { MessageKind, StoredAttachment } from "../../sdk/contract/channel";

/** Thread id of the main conversation (outside forum topics and threads). */
export const MAIN_THREAD = "";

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

/** A main DM has its own history. The main view of a group still covers all topics. */
function contextThread(scopeKey: string, threadId?: string | null): string | null {
  return threadId || (parseScopeKey(scopeKey)?.type === "dm" ? MAIN_THREAD : null);
}

export interface MessageTextQuery {
  /** The one conversation searched. */
  scopeKey: string;
  /** Free text; several words separated by spaces, CJK works without spaces. */
  text: string;
  /** Inside a thread only that thread is searched; otherwise the whole conversation (as in `recent`). */
  threadId?: string | null;
  senderId?: string;
  /** Epoch ms, inclusive; also bounds the LIKE pass. */
  from?: number;
  limit: number;
}

export interface MessageMatch {
  message: StoredMessage;
  /** Query terms the content contains (lower-cased), longest first: the snippet anchors. */
  terms: string[];
}

/** The trigram tokenizer only indexes 3-character windows. */
const TRIGRAM_MIN_CHARS = 3;
const MAX_PHRASES = 16;
const MAX_LIKE_TERMS = 24;
/** The LIKE pass scores at most this many of the newest rows in the window. */
const MAX_LIKE_SCAN = 5000;

const CJK_CHARS = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}";
const SCRIPT_RUNS = new RegExp(`[${CJK_CHARS}]+|[^${CJK_CHARS}]+`, "gu");
const STARTS_CJK = new RegExp(`^[${CJK_CHARS}]`, "u");
/** Whitespace and punctuation split words, except characters that join one (`node.js`, `#123`, `10:30`). */
const WORD_SEPARATORS = /[\s\p{Cc}\p{Cf}]+|[^\P{P}.\-_#@\/'&:]+/u;
const EDGE_JOINERS = /^[.\-_\/'&:]+|[.\-_\/'&:]+$/gu;

function charLength(s: string): number {
  return [...s].length;
}

export function ftsPhrase(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

/**
 * Terms of a free-text query: substrings of 3+ characters for the trigram
 * index, and shorter words plus CJK 2-character words (which the trigram
 * index cannot see) for a LIKE pass. A word mixing scripts also contributes
 * its parts, for example (i18n-exempt: a Chinese example follows)
 * "用Docker部署".
 */
export function searchTermsOf(text: string): { phrases: string[]; likes: string[] } {
  const phrases = new Set<string>();
  const likes = new Set<string>();
  for (const raw of text.toLowerCase().split(WORD_SEPARATORS)) {
    const word = raw.replace(EDGE_JOINERS, "");
    if (!word) continue;
    if (charLength(word) < TRIGRAM_MIN_CHARS) {
      likes.add(word);
      continue;
    }
    phrases.add(word);
    const runs = word.match(SCRIPT_RUNS) ?? [];
    if (runs.length < 2) continue;
    for (const run of runs) {
      const n = charLength(run);
      if (n >= TRIGRAM_MIN_CHARS) phrases.add(run);
      else if (n === 2 && !STARTS_CJK.test(run)) likes.add(run); // CJK pairs come from the bigrams below
    }
  }
  for (const gram of cjkBigramsOf(text)) likes.add(gram);
  if (phrases.size === 0 && likes.size === 0) {
    // Punctuation only ("???"): search for it as typed.
    const whole = text.trim().toLowerCase();
    if (whole) (charLength(whole) >= TRIGRAM_MIN_CHARS ? phrases : likes).add(whole);
  }
  return { phrases: [...phrases].slice(0, MAX_PHRASES), likes: [...likes].slice(0, MAX_LIKE_TERMS) };
}

/**
 * Message ids are opaque platform strings, so chronology comes from
 * `created_at` with the insertion order (`rowid`) as the tie-breaker.
 */
export class MessagesRepo {
  constructor(private readonly db: Db) {}

  /**
   * Inserts a message; an edit of an existing message only replaces its content.
   *
   * A message can arrive late with an older platform timestamp (a retried
   * webhook, a slow relay). When it would sort at or before the point the
   * conversation's summary already covers, it is stored right behind that
   * point instead, so it is still shown and folded into the next summary
   * rather than lost between the two. Its place in the history is then its
   * arrival, not the platform's clock.
   */
  upsert(m: StoredMessage): void {
    this.db
      .query(
        `INSERT INTO messages (scope_key, message_id, thread_id, sender_id, sender_name, reply_to_id, kind, content, attachments_json, sent_at, created_at)
         VALUES ($scope_key, $message_id, $thread_id, $sender_id, $sender_name, $reply_to_id, $kind, $content, $attachments_json, $created_at,
           MAX($created_at, COALESCE((
             SELECT MAX(COALESCE(w.created_at, s.updated_at)) + 1 FROM chat_summaries s
             LEFT JOIN messages w ON w.scope_key = s.scope_key AND w.message_id = s.last_msg_id
             WHERE s.scope_key = $scope_key AND s.last_msg_id <> '' AND s.thread_id IN ('', $thread_id)
           ), 0)))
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
    return this.readRecent(scopeKey, limit, threadId || null);
  }

  recentForContext(scopeKey: string, limit: number, threadId?: string | null): StoredMessage[] {
    return this.readRecent(scopeKey, limit, contextThread(scopeKey, threadId));
  }

  private readRecent(scopeKey: string, limit: number, thread: string | null): StoredMessage[] {
    const topic = thread !== null ? "AND thread_id = $thread_id" : "";
    const params: Record<string, string | number> = { scope_key: scopeKey, limit };
    if (thread !== null) params.thread_id = thread;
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

  /** The latest `limit` messages in a time window, oldest first (digest source): a busy window keeps its recent end. */
  latestBetween(scopeKey: string, fromMs: number, toMs: number, limit = 2000): StoredMessage[] {
    return this.db
      .query<MessageRow, { scope_key: string; from: number; to: number; limit: number }>(
        `SELECT * FROM messages WHERE scope_key = $scope_key AND created_at >= $from AND created_at < $to
         ORDER BY created_at DESC, rowid DESC LIMIT $limit`,
      )
      .all({ scope_key: scopeKey, from: fromMs, to: toMs, limit })
      .reverse()
      .map(toMessage);
  }

  /** Messages in a time window, oldest first. */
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
   * Keyword search inside one conversation (`chat_history_search`). Terms of
   * 3+ characters are matched as substrings through the trigram index
   * (`messages_fts`), ranked by BM25 then newest. When that leaves room,
   * shorter words and CJK 2-character words score the newest rows of the
   * window with LIKE, most terms then newest first. Rows never leave
   * `scopeKey` (the index column is UNINDEXED, so the joined row is filtered).
   */
  searchText(q: MessageTextQuery): MessageMatch[] {
    const { phrases, likes } = searchTermsOf(q.text);
    const where = ["m.scope_key = $scope_key"];
    const params: Record<string, string | number> = { scope_key: q.scopeKey, limit: q.limit };
    const thread = contextThread(q.scopeKey, q.threadId);
    if (thread !== null) {
      where.push("m.thread_id = $thread_id");
      params.thread_id = thread;
    }
    if (q.senderId !== undefined) {
      where.push("m.sender_id = $sender_id");
      params.sender_id = q.senderId;
    }
    if (q.from !== undefined) {
      where.push("m.created_at >= $from");
      params.from = q.from;
    }
    const cond = where.join(" AND ");
    const rows: MessageRow[] = [];
    const seen = new Set<string>();
    const add = (found: MessageRow[]) => {
      for (const row of found) {
        if (rows.length >= q.limit) return;
        if (!seen.has(row.message_id)) {
          seen.add(row.message_id);
          rows.push(row);
        }
      }
    };
    if (phrases.length > 0) {
      add(
        this.db
          .query<MessageRow, Record<string, string | number>>(
            `SELECT m.* FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid
             WHERE messages_fts MATCH $match AND ${cond}
             ORDER BY bm25(messages_fts), m.created_at DESC, m.rowid DESC LIMIT $limit`,
          )
          .all({ ...params, match: phrases.map(ftsPhrase).join(" OR ") }),
      );
    }
    if (rows.length < q.limit && likes.length > 0) {
      const likeParams: Record<string, string | number> = { ...params, scan: MAX_LIKE_SCAN };
      const score = likes.map((term, i) => {
        likeParams[`p${i}`] = `%${escapeLike(term)}%`;
        return `(content LIKE $p${i} ESCAPE '\\')`;
      });
      add(
        this.db
          .query<MessageRow, Record<string, string | number>>(
            `SELECT * FROM (
               SELECT *, (${score.join(" + ")}) AS score FROM (
                 SELECT m.*, m.rowid AS seq FROM messages m WHERE ${cond}
                 ORDER BY m.created_at DESC, m.rowid DESC LIMIT $scan
               )
             ) WHERE score > 0 ORDER BY score DESC, created_at DESC, seq DESC LIMIT $limit`,
          )
          .all(likeParams),
      );
    }
    const terms = [...new Set([...phrases, ...likes])].sort((a, b) => charLength(b) - charLength(a));
    return rows.map((row) => {
      const lower = row.content.toLowerCase();
      return { message: toMessage(row), terms: terms.filter((t) => lower.includes(t)) };
    });
  }

  /**
   * Moves messages right behind `anchorMessageId` in the conversation's order.
   * Compaction uses it for a message that arrived while a summary was being
   * written and sorts inside the part that summary covers without having been
   * read for it. Returns how many were moved.
   */
  moveBehind(scopeKey: string, anchorMessageId: string, messageIds: readonly string[]): number {
    if (messageIds.length === 0) return 0;
    const stmt = this.db.query<unknown, { scope_key: string; anchor: string; message_id: string }>(
      `UPDATE messages SET created_at = (
         SELECT created_at + 1 FROM messages WHERE scope_key = $scope_key AND message_id = $anchor
       )
       WHERE scope_key = $scope_key AND message_id = $message_id
         AND EXISTS (SELECT 1 FROM messages WHERE scope_key = $scope_key AND message_id = $anchor)`,
    );
    let moved = 0;
    for (const id of messageIds) {
      if (id !== anchorMessageId) moved += stmt.run({ scope_key: scopeKey, anchor: anchorMessageId, message_id: id }).changes;
    }
    return moved;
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
    const thread = contextThread(scopeKey, threadId);
    const topic = thread !== null ? "AND thread_id = $thread_id" : "";
    const params: Record<string, string | number> = { scope_key: scopeKey, limit };
    if (thread !== null) params.thread_id = thread;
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

  /** Walk the sender/time index backwards and stop as soon as the requested messages are found. */
  newestUserIds(scope: string, sender: string, since: number, trigger: string | null, count: number, thread = "", before = Date.now()): string[] {
    return this.db.query<{ message_id: string }, (string | number | null)[]>(
      `SELECT message_id FROM messages
       WHERE scope_key = ? AND sender_id = ? AND thread_id = ? AND sent_at BETWEEN ? AND ?
         AND COALESCE(rowid < (SELECT rowid FROM messages WHERE scope_key = ? AND message_id = ?), sent_at < ?)
       ORDER BY sent_at DESC, rowid DESC LIMIT ?`,
    ).all(scope, sender, thread, since, before, scope, trigger, before, count).map((row) => row.message_id);
  }

  /** IDs of everything the user sent in this conversation since the cutoff (flood cleanup). */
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

  /** Deletion checks need the platform time and sender, never bodies or attachments. */
  deletionFacts(scopeKey: string, ids: readonly string[]) {
    type Fact = { id: string; senderId: string | null; sentAt: number | null };
    const facts = new Map<string, Fact>();
    if (ids.length === 0) return facts;
    const rows = this.db.query<Fact, [string, string]>(
      `SELECT message_id AS id, sender_id AS senderId, sent_at AS sentAt
       FROM messages WHERE scope_key = ? AND message_id IN (SELECT value FROM json_each(?))`,
    ).all(scopeKey, JSON.stringify(ids));
    for (const row of rows) facts.set(row.id, row);
    return facts;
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
