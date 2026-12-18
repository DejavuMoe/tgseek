import type { Db } from "../client";
import { normalizeThreadId } from "./messages";

/** How a conversation turn ended. */
export const TURN_STATUSES = ["ok", "failed", "timeout", "stopped"] as const;
export type TurnStatus = (typeof TURN_STATUSES)[number];

/**
 * Whose evidence something is. `owner` is a paired owner, `moderator`
 * someone who may manage the conversation, `member` anyone else. `autonomous`
 * marks a goal, background or scheduled run (it learns under its creator's
 * authority only) and `untrusted` text that came from a tool result or a page.
 */
export const LEARNING_ORIGINS = ["owner", "moderator", "member", "autonomous", "untrusted"] as const;
export type LearningOrigin = (typeof LEARNING_ORIGINS)[number];

export function toOrigin(raw: string | null | undefined, fallback: LearningOrigin = "member"): LearningOrigin {
  return (LEARNING_ORIGINS as readonly string[]).includes(raw ?? "") ? (raw as LearningOrigin) : fallback;
}

/**
 * What produced a turn outcome: a live conversation turn, or a run nobody typed
 * (a persistent goal, a scheduled agent job, a background task).
 */
export const RUN_KINDS = ["live", "goal", "job", "bg"] as const;
export type RunKind = (typeof RUN_KINDS)[number];

/** Where an explicit feedback signal came from. */
export type FeedbackSource = "reaction" | "message";

/** Outcomes older than this are pruned by daily housekeeping (the weekly figures look back a quarter at most). */
export const OUTCOME_RETENTION_MS = 90 * 86_400_000;
/** The reply → turn map follows the retention of the messages themselves. */
export const REPLY_RETENTION_MS = 30 * 86_400_000;

export interface TurnOutcome {
  turnId: string;
  scopeKey: string;
  threadId: string;
  laneKey: string;
  callerId: string | null;
  origin: LearningOrigin;
  triggerMessageId: string | null;
  status: TurnStatus;
  toolCalls: number;
  toolErrors: number;
  hitLimit: boolean;
  guardFired: boolean;
  /** -1 corrected or disliked, 0 no explicit feedback, 1 praised or liked. */
  feedback: -1 | 0 | 1;
  feedbackSource: FeedbackSource | null;
  /** The caller asked the same thing again right after this turn. */
  retried: boolean;
  /** Ids of the lessons the turn's prompt carried. */
  lessons: number[];
  /** Ids of the skills the turn read. */
  skills: string[];
  skillGenerations?: Record<string, string>;
  /** `live` for a conversation turn; otherwise the kind of autonomous run (`origin` is then `autonomous` or `untrusted`). */
  runKind: RunKind;
  /** The person an autonomous run belongs to (whoever created the goal, job or task); null for a live turn. */
  creatorUserId: string | null;
  /**
   * The authority the creator had when the run was created. Only a record: whether and how far the run teaches is decided
   * again, from the creator's current role, when something is learned from it (`LearningPipeline.autonomousEnded`).
   */
  creatorOrigin: LearningOrigin | null;
  startedAt: number;
  endedAt: number;
}

export type NewTurnOutcome = Omit<TurnOutcome, "feedback" | "feedbackSource" | "retried" | "threadId" | "runKind" | "creatorUserId" | "creatorOrigin"> & {
  threadId?: string;
  runKind?: RunKind;
  creatorUserId?: string | null;
  creatorOrigin?: LearningOrigin | null;
};

interface Row {
  turn_id: string;
  scope_key: string;
  thread_id: string;
  lane_key: string;
  caller_id: string | null;
  origin: string;
  trigger_message_id: string | null;
  status: string;
  tool_calls: number;
  tool_errors: number;
  hit_limit: number;
  guard_fired: number;
  feedback: number;
  feedback_source: string | null;
  retried: number;
  lessons_json: string;
  skills_json: string;
  run_kind: string;
  creator_user_id: string | null;
  creator_origin: string;
  started_at: number;
  ended_at: number;
}

function parseList<T>(raw: string, keep: (v: unknown) => v is T): T[] {
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter(keep) : [];
  } catch {
    return [];
  }
}

const isId = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0;

function toOutcome(row: Row): TurnOutcome {
  // Older outcomes contain just the skill ids.
  const reads = parseList(row.skills_json, (v): v is string | [string, string] =>
    isText(v) || (Array.isArray(v) && isText(v[0]) && isText(v[1])));
  return {
    turnId: row.turn_id,
    scopeKey: row.scope_key,
    threadId: row.thread_id,
    laneKey: row.lane_key,
    callerId: row.caller_id,
    origin: toOrigin(row.origin),
    triggerMessageId: row.trigger_message_id,
    status: (TURN_STATUSES as readonly string[]).includes(row.status) ? (row.status as TurnStatus) : "failed",
    toolCalls: row.tool_calls,
    toolErrors: row.tool_errors,
    hitLimit: row.hit_limit === 1,
    guardFired: row.guard_fired === 1,
    feedback: row.feedback > 0 ? 1 : row.feedback < 0 ? -1 : 0,
    feedbackSource: row.feedback_source === "reaction" || row.feedback_source === "message" ? row.feedback_source : null,
    retried: row.retried === 1,
    lessons: parseList(row.lessons_json, isId),
    skills: reads.map(read => typeof read === "string" ? read : read[0]),
    skillGenerations: Object.fromEntries(reads.filter(read => typeof read !== "string")),
    runKind: (RUN_KINDS as readonly string[]).includes(row.run_kind) ? (row.run_kind as RunKind) : "live",
    creatorUserId: row.creator_user_id,
    creatorOrigin: row.creator_origin ? toOrigin(row.creator_origin) : null,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}

/** Figures of a period for the dashboard. Rates are derived by the caller. */
export interface OutcomeStats {
  turns: number;
  failed: number;
  corrected: number;
  praised: number;
  retried: number;
  toolErrorTurns: number;
  hitLimit: number;
  withLessons: number;
  withSkills: number;
}

/** `turn_outcomes` and `turn_replies`: how every turn ended and which message answered it. */
export class OutcomesRepo {
  constructor(private readonly db: Db) {}

  /** Stores the outcome of a finished turn; a turn is recorded once. */
  record(o: NewTurnOutcome): void {
    this.db
      .query(
        `INSERT OR IGNORE INTO turn_outcomes
           (turn_id, scope_key, thread_id, lane_key, caller_id, origin, trigger_message_id, status, tool_calls, tool_errors,
            hit_limit, guard_fired, lessons_json, skills_json, run_kind, creator_user_id, creator_origin, started_at, ended_at)
         VALUES ($turn_id, $scope_key, $thread_id, $lane_key, $caller_id, $origin, $trigger, $status, $tool_calls, $tool_errors,
            $hit_limit, $guard_fired, $lessons, $skills, $run_kind, $creator_user_id, $creator_origin, $started_at, $ended_at)`,
      )
      .run({
        turn_id: o.turnId,
        scope_key: o.scopeKey,
        thread_id: normalizeThreadId(o.threadId),
        lane_key: o.laneKey,
        caller_id: o.callerId,
        origin: o.origin,
        trigger: o.triggerMessageId,
        status: o.status,
        tool_calls: o.toolCalls,
        tool_errors: o.toolErrors,
        hit_limit: o.hitLimit ? 1 : 0,
        guard_fired: o.guardFired ? 1 : 0,
        lessons: JSON.stringify([...new Set(o.lessons)].slice(0, 50)),
        skills: JSON.stringify([...new Set(o.skills)].slice(0, 50).map(id =>
          o.skillGenerations?.[id] ? [id, o.skillGenerations[id]] : id)),
        run_kind: o.runKind ?? "live",
        creator_user_id: o.creatorUserId ?? null,
        creator_origin: o.creatorOrigin ?? "",
        started_at: o.startedAt,
        ended_at: o.endedAt,
      });
  }

  get(turnId: string): TurnOutcome | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM turn_outcomes WHERE turn_id = ?").get(turnId);
    return row ? toOutcome(row) : null;
  }

  /** The newest turn of a lane that ended before `before` (the turn a follow-up message answers). */
  previousInLane(laneKey: string, before: number, excludeTurnId?: string, caller?: { callerId: string | null; threadId?: string }): TurnOutcome | null {
    const row = this.db
      .query<Row, Record<string, string | number | null>>(
        `SELECT * FROM turn_outcomes WHERE lane_key = $lane AND ended_at <= $before AND turn_id <> $exclude
           AND run_kind = 'live' AND thread_id = $thread AND ($anyCaller OR caller_id IS $caller)
           AND started_at > COALESCE((
             SELECT MAX(created_at) FROM session_events
             WHERE lane_key = $lane AND kind = 'compaction' AND json_extract(meta_json, '$.fresh') = 1
               AND (thread_id = $thread OR json_extract(meta_json, '$.threadId') IS NULL)
           ), -1)
         ORDER BY ended_at DESC, rowid DESC LIMIT 1`,
      )
      .get({ lane: laneKey, before, exclude: excludeTurnId ?? "", thread: normalizeThreadId(caller?.threadId), anyCaller: caller ? 0 : 1, caller: caller?.callerId ?? null });
    return row ? toOutcome(row) : null;
  }

  /**
   * Sets the explicit feedback of a turn. Returns false when nothing changed
   * (the same value again), so a repeated reaction is recorded once.
   */
  setFeedback(turnId: string, feedback: -1 | 0 | 1, source: FeedbackSource | null): boolean {
    return this.db
      .query(`UPDATE turn_outcomes SET feedback = $feedback, feedback_source = $source WHERE turn_id = $id
              AND NOT ($feedback = 0 AND feedback_source = 'message' AND $reaction)
              AND (feedback <> $feedback OR ($source = 'message' AND feedback_source = 'reaction'))`)
      .run({ feedback, reaction: source === "reaction" ? 1 : 0, source: feedback === 0 ? null : source, id: turnId }).changes > 0;
  }

  /**
   * Claims the right to count a turn's feedback of one polarity on the lessons it carried (`lessons.corrected_count`
   * and `praised_count`). True once per turn and polarity, however often the turn's feedback flips back and forth.
   */
  claimFeedbackCount(turnId: string, feedback: -1 | 1): boolean {
    return this.claimBit(turnId, feedback < 0 ? 1 : 2);
  }

  /**
   * Claims the right to move the confidence of the lessons a turn carried for its feedback of one polarity. True once per
   * turn and polarity: taking a reaction back and giving it again never lowers or raises a lesson twice. It is kept apart
   * from the count, because a retry counts as corrected without touching confidence.
   */
  claimFeedbackAdjustment(turnId: string, feedback: -1 | 1): boolean {
    return this.claimBit(turnId, feedback < 0 ? 4 : 8);
  }

  /** Claims the one failure a turn's skills are charged for a thumbs-down, however often it is taken back and given again. */
  claimFeedbackSkillFailure(turnId: string): boolean {
    return this.claimBit(turnId, 16);
  }

  /** Claims the one trace a reaction of one polarity leaves for a turn. */
  claimFeedbackTrace(turnId: string, feedback: -1 | 1): boolean {
    return this.claimBit(turnId, feedback < 0 ? 32 : 64);
  }

  /**
   * `feedback_counted` bits: 1 corrected counted, 2 praised counted, 4 corrected confidence applied, 8 praised confidence
   * applied, 16 skill failure charged, 32 disliked trace written, 64 liked trace written.
   */
  private claimBit(turnId: string, bit: number): boolean {
    return this.db
      .query("UPDATE turn_outcomes SET feedback_counted = feedback_counted | ? WHERE turn_id = ? AND (feedback_counted & ?) = 0")
      .run(bit, turnId, bit).changes > 0;
  }

  /** Marks a turn as asked again; false when it already was. */
  markRetried(turnId: string): boolean {
    return this.db.query("UPDATE turn_outcomes SET retried = 1 WHERE turn_id = ? AND retried = 0").run(turnId).changes > 0;
  }

  /** Remembers which messages the agent sent for a turn. */
  linkReplies(scopeKey: string, turnId: string, messageIds: readonly string[], now = Date.now()): void {
    const insert = this.db.query(
      "INSERT OR REPLACE INTO turn_replies (scope_key, message_id, turn_id, created_at) VALUES (?, ?, ?, ?)",
    );
    for (const id of new Set(messageIds)) if (id) insert.run(scopeKey, id, turnId, now);
  }

  /** The turn a message of the agent belongs to, if it is still known. */
  turnOfReply(scopeKey: string, messageId: string): TurnOutcome | null {
    const row = this.db
      .query<Row, [string, string]>(
        `SELECT o.* FROM turn_replies r JOIN turn_outcomes o ON o.turn_id = r.turn_id
         WHERE r.scope_key = ? AND r.message_id = ?`,
      )
      .get(scopeKey, messageId);
    return row ? toOutcome(row) : null;
  }

  /**
   * Whom a message of the agent answered and when it was sent, if still known
   * (`self_delete`). Only the answer of a live turn counts: what a goal, a job
   * or a background task posted answers nobody.
   */
  replyOf(scopeKey: string, messageId: string): { callerId: string | null; createdAt: number } | null {
    const row = this.db
      .query<{ caller_id: string | null; created_at: number }, [string, string]>(
        `SELECT o.caller_id, r.created_at FROM turn_replies r JOIN turn_outcomes o ON o.turn_id = r.turn_id
         WHERE r.scope_key = ? AND r.message_id = ? AND o.origin IN ('owner', 'moderator', 'member')`,
      )
      .get(scopeKey, messageId);
    return row ? { callerId: row.caller_id, createdAt: row.created_at } : null;
  }

  /** The agent's messages that answered `callerId` since `since`, the newest first. */
  repliesFor(scopeKey: string, callerId: string, since: number, limit: number, thread = "", before = Date.now()): string[] {
    return this.db
      .query<{ message_id: string }, [string, string, number, string, number, number]>(
        `SELECT r.message_id FROM turn_replies r JOIN turn_outcomes o ON o.turn_id = r.turn_id
         WHERE r.scope_key = ? AND o.caller_id = ? AND r.created_at >= ? AND o.thread_id = ? AND r.created_at <= ? AND o.origin IN ('owner', 'moderator', 'member')
         ORDER BY r.created_at DESC, r.rowid DESC LIMIT ?`,
      )
      .all(scopeKey, callerId, since, thread, before, limit)
      .map((row) => row.message_id);
  }

  /** Newest outcomes of a conversation's turns inside an id range of the transcript are found through their turn ids. */
  byTurns(turnIds: readonly string[]): TurnOutcome[] {
    if (turnIds.length === 0) return [];
    const ids = [...new Set(turnIds)].slice(0, 200);
    return this.db
      .query<Row, string[]>(`SELECT * FROM turn_outcomes WHERE turn_id IN (${ids.map(() => "?").join(",")})`)
      .all(...ids)
      .map(toOutcome);
  }

  /** Turns that ended in `[since, until)`, optionally in one conversation. */
  stats(since: number, until: number, scopeKey?: string): OutcomeStats {
    const scoped = scopeKey === undefined ? "" : "AND scope_key = $scope";
    const row = this.db
      .query<Record<keyof OutcomeStats, number | null>, Record<string, string | number>>(
        `SELECT COUNT(*) AS turns,
           SUM(status <> 'ok') AS failed,
           SUM(feedback < 0) AS corrected,
           SUM(feedback > 0) AS praised,
           SUM(retried) AS retried,
           SUM(tool_errors > 0) AS toolErrorTurns,
           SUM(hit_limit) AS hitLimit,
           SUM(lessons_json <> '[]') AS withLessons,
           SUM(skills_json <> '[]') AS withSkills
         FROM turn_outcomes WHERE run_kind = 'live' AND ended_at >= $since AND ended_at < $until ${scoped}`,
      )
      .get({ since, until, ...(scopeKey === undefined ? {} : { scope: scopeKey }) });
    const n = (v: number | null | undefined) => v ?? 0;
    return {
      turns: n(row?.turns), failed: n(row?.failed), corrected: n(row?.corrected), praised: n(row?.praised), retried: n(row?.retried),
      toolErrorTurns: n(row?.toolErrorTurns), hitLimit: n(row?.hitLimit), withLessons: n(row?.withLessons), withSkills: n(row?.withSkills),
    };
  }

  /** Drops old outcomes and reply links; returns how many outcomes went. */
  prune(now = Date.now()): number {
    this.db.query("DELETE FROM turn_replies WHERE created_at < ?").run(now - REPLY_RETENTION_MS);
    return this.db.query("DELETE FROM turn_outcomes WHERE ended_at < ?").run(now - OUTCOME_RETENTION_MS).changes;
  }

  deleteScope(scopeKey: string): number {
    this.db.query("DELETE FROM turn_replies WHERE scope_key = ?").run(scopeKey);
    return this.db.query("DELETE FROM turn_outcomes WHERE scope_key = ?").run(scopeKey).changes;
  }
}
