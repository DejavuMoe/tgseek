import type { Db } from "../client";
import { normalizeThreadId } from "./messages";

/**
 * `session_events` (schema v6): the transcript of every turn.
 *
 * A turn belongs to one lane (`turnQueueKey` of a chat turn, or `goal:<id>`,
 * `bg:<id>`, `job:<id>` for autonomous work). Tool events are private to their
 * lane: they are replayed only into later turns of the same lane. The reply
 * text itself stays shared through `messages`.
 */
export const SESSION_EVENT_KINDS = ["user", "assistant", "tool_call", "tool_result", "compaction"] as const;
export type SessionEventKind = (typeof SESSION_EVENT_KINDS)[number];

export interface SessionEvent {
  id: number;
  scopeKey: string;
  threadId: string;
  laneKey: string;
  turnId: string;
  callerId: string | null;
  seq: number;
  kind: SessionEventKind;
  /** Platform message id: the trigger for `user`, the sent reply for `assistant` when known. */
  messageId: string | null;
  toolName: string | null;
  content: string;
  meta: Record<string, unknown>;
  tokensEst: number;
  createdAt: number;
}

export type NewSessionEvent = Omit<SessionEvent, "id" | "threadId" | "meta" | "tokensEst" | "createdAt" | "messageId" | "toolName"> & {
  threadId?: string | null;
  messageId?: string | null;
  toolName?: string | null;
  meta?: Record<string, unknown>;
  tokensEst?: number;
  createdAt?: number;
};

/** The events of one turn, in order. */
export interface SessionTurn {
  turnId: string;
  laneKey: string;
  scopeKey: string;
  callerId: string | null;
  startedAt: number;
  events: SessionEvent[];
}

interface Row {
  id: number;
  scope_key: string;
  thread_id: string;
  lane_key: string;
  turn_id: string;
  caller_id: string | null;
  seq: number;
  kind: string;
  message_id: string | null;
  tool_name: string | null;
  content: string;
  meta_json: string;
  tokens_est: number;
  created_at: number;
}

function parseMeta(json: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(json);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function toEvent(row: Row): SessionEvent {
  return {
    id: row.id,
    scopeKey: row.scope_key,
    threadId: row.thread_id,
    laneKey: row.lane_key,
    turnId: row.turn_id,
    callerId: row.caller_id,
    seq: row.seq,
    kind: (SESSION_EVENT_KINDS as readonly string[]).includes(row.kind) ? (row.kind as SessionEventKind) : "tool_result",
    messageId: row.message_id,
    toolName: row.tool_name,
    content: row.content,
    meta: parseMeta(row.meta_json),
    tokensEst: row.tokens_est,
    createdAt: row.created_at,
  };
}

function groupTurns(events: SessionEvent[]): SessionTurn[] {
  const turns = new Map<string, SessionTurn>();
  for (const e of events) {
    let turn = turns.get(e.turnId);
    if (!turn) {
      turn = { turnId: e.turnId, laneKey: e.laneKey, scopeKey: e.scopeKey, callerId: e.callerId, startedAt: e.createdAt, events: [] };
      turns.set(e.turnId, turn);
    }
    turn.events.push(e);
  }
  return [...turns.values()];
}

// Before DM topics had lanes, their events shared the chat key. Only include them on a topic-filtered read.
function legacyLane(laneKey: string, threadId?: string): string {
  const suffix = `:t:${threadId}`;
  return threadId && laneKey.includes(":dm:") && laneKey.endsWith(suffix) ? laneKey.slice(0, -suffix.length) : laneKey;
}

export class SessionEventsRepo {
  constructor(private readonly db: Db) {}

  append(e: NewSessionEvent): number {
    const result = this.db
      .query(
        `INSERT INTO session_events
           (scope_key, thread_id, lane_key, turn_id, caller_id, seq, kind, message_id, tool_name, content, meta_json, tokens_est, created_at)
         VALUES ($scope_key, $thread_id, $lane_key, $turn_id, $caller_id, $seq, $kind, $message_id, $tool_name, $content, $meta_json, $tokens_est, $created_at)`,
      )
      .run({
        scope_key: e.scopeKey,
        thread_id: normalizeThreadId(e.threadId),
        lane_key: e.laneKey,
        turn_id: e.turnId,
        caller_id: e.callerId,
        seq: e.seq,
        kind: e.kind,
        message_id: e.messageId ?? null,
        tool_name: e.toolName ?? null,
        content: e.content,
        meta_json: JSON.stringify(e.meta ?? {}),
        tokens_est: e.tokensEst ?? 0,
        created_at: e.createdAt ?? Date.now(),
      });
    return Number(result.lastInsertRowid);
  }

  /** Events of one turn, in order. */
  turn(turnId: string): SessionEvent[] {
    return this.db
      .query<Row, [string]>("SELECT * FROM session_events WHERE turn_id = ? ORDER BY seq ASC, id ASC")
      .all(turnId)
      .map(toEvent);
  }

  /**
   * The latest `limit` turns of a lane that happened after event `afterId`
   * (exclusive), oldest turn first. Only this lane is ever read, which is what
   * keeps one caller's tool traces out of another caller's prompt.
   */
  /**
   * The newest turns of a lane with events after `afterId`, oldest first. Only the events after `afterId` come back:
   * a turn that was running across a cut (`/new`) keeps nothing it recorded before it.
   */
  laneTurns(laneKey: string, limit = 20, afterId = 0, threadId?: string): SessionTurn[] {
    const legacy = legacyLane(laneKey, threadId);
    const turnIds = this.db
      .query<{ turn_id: string }, [string, string, number, string | null, number]>(
        `SELECT turn_id FROM session_events WHERE lane_key IN (?, ?) AND id > ? AND kind != 'compaction'
         AND (?4 IS NULL OR thread_id = ?4)
         GROUP BY turn_id ORDER BY MAX(id) DESC LIMIT ?`,
      )
      .all(laneKey, legacy, afterId, threadId ?? null, limit)
      .map((r) => r.turn_id);
    if (turnIds.length === 0) return [];
    const marks = turnIds.map(() => "?").join(",");
    const events = this.db
      .query<Row, Array<string | number | null>>(`SELECT * FROM session_events WHERE lane_key IN (?, ?) AND id > ?
         AND (?4 IS NULL OR thread_id = ?4) AND turn_id IN (${marks}) ORDER BY id ASC`)
      .all(laneKey, legacy, afterId, threadId ?? null, ...turnIds)
      .map(toEvent);
    return groupTurns(events);
  }

  /**
   * Turns of a lane whose events lie in `(afterId, throughId]`, oldest first,
   * at most `limit` turns. Used to write and to re-read an episode.
   */
  laneRange(laneKey: string, afterId: number, throughId = Number.MAX_SAFE_INTEGER, limit = 200): SessionTurn[] {
    const turnIds = this.db
      .query<{ turn_id: string }, [string, number, number, number]>(
        `SELECT turn_id FROM session_events WHERE lane_key = ? AND id > ? AND id <= ? AND kind != 'compaction'
         GROUP BY turn_id ORDER BY MIN(id) ASC LIMIT ?`,
      )
      .all(laneKey, afterId, throughId, limit)
      .map((r) => r.turn_id);
    if (turnIds.length === 0) return [];
    const marks = turnIds.map(() => "?").join(",");
    const events = this.db
      .query<Row, Array<string | number>>(
        `SELECT * FROM session_events WHERE lane_key = ? AND id > ? AND id <= ? AND kind != 'compaction' AND turn_id IN (${marks}) ORDER BY id ASC`,
      )
      .all(laneKey, afterId, throughId, ...turnIds)
      .map(toEvent);
    return groupTurns(events);
  }

  /** The id of the newest event of a lane; 0 when it has none. */
  lastId(laneKey: string, threadId?: string): number {
    return this.db.query<{ id: number | null }, [string, string, string | null]>(
      "SELECT MAX(id) AS id FROM session_events WHERE lane_key IN (?, ?) AND (?3 IS NULL OR thread_id = ?3)",
    ).get(laneKey, legacyLane(laneKey, threadId), threadId ?? null)?.id ?? 0;
  }

  /** The newest compaction event of a lane, if any: the digest of tool work older than it. */
  latestCompaction(laneKey: string, threadId?: string): SessionEvent | null {
    // Old resets had no topic marker in their metadata and applied to the whole DM.
    const row = this.db
      .query<Row, [string, string, string | null]>(
        `SELECT * FROM session_events WHERE lane_key IN (?, ?) AND kind = 'compaction'
         AND (?3 IS NULL OR thread_id = ?3 OR (json_extract(meta_json, '$.fresh') = 1
              AND json_extract(meta_json, '$.threadId') IS NULL))
         ORDER BY id DESC LIMIT 1`,
      )
      .get(laneKey, legacyLane(laneKey, threadId), threadId ?? null);
    return row ? toEvent(row) : null;
  }

  /**
   * Turns of a conversation for the console, newest first by their last
   * event. `beforeId` pages on that same key (a turn's last event id), so
   * turns whose events interleave are neither skipped nor shown twice.
   */
  scopeTurns(scopeKey: string, limit = 30, beforeId?: number): SessionTurn[] {
    const turnIds = this.db
      .query<{ turn_id: string }, [string, number, number]>(
        `SELECT turn_id FROM session_events WHERE scope_key = ?
         GROUP BY turn_id HAVING MAX(id) < ? ORDER BY MAX(id) DESC LIMIT ?`,
      )
      .all(scopeKey, beforeId ?? Number.MAX_SAFE_INTEGER, limit)
      .map((r) => r.turn_id);
    if (turnIds.length === 0) return [];
    const marks = turnIds.map(() => "?").join(",");
    const events = this.db
      .query<Row, string[]>(`SELECT * FROM session_events WHERE scope_key = ? AND turn_id IN (${marks}) ORDER BY id ASC`)
      .all(scopeKey, ...turnIds)
      .map(toEvent);
    const byTurn = new Map(groupTurns(events).map((turn) => [turn.turnId, turn]));
    return turnIds.map((id) => byTurn.get(id)!);
  }

  /** Conversations that have a transcript, most recently active first. */
  scopes(limit = 200): Array<{ scopeKey: string; turns: number; lastAt: number }> {
    return this.db
      .query<{ scope_key: string; turns: number; last_at: number }, [number]>(
        `SELECT scope_key, COUNT(DISTINCT turn_id) AS turns, MAX(created_at) AS last_at
         FROM session_events GROUP BY scope_key ORDER BY last_at DESC LIMIT ?`,
      )
      .all(limit)
      .map((r) => ({ scopeKey: r.scope_key, turns: r.turns, lastAt: r.last_at }));
  }

  purgeOlderThan(cutoffMs: number): number {
    return this.db.query("DELETE FROM session_events WHERE created_at < ?").run(cutoffMs).changes;
  }

  deleteScope(scopeKey: string): number {
    return this.db.query("DELETE FROM session_events WHERE scope_key = ?").run(scopeKey).changes;
  }
}
