import type { Db } from "../client";
import { toOrigin, type LearningOrigin } from "./outcomes";

/**
 * Kinds of compact self-learning traces (`agent_traces`, schema v4; v8 adds
 * the last three and the turn, caller and origin of every trace):
 * - `tool_error`: a tool call that threw or was rejected for bad arguments;
 * - `correction`: the caller corrected the assistant in plain language;
 * - `workflow`: a turn that chained several tools successfully;
 * - `feedback`: a reaction on the assistant's reply, or praise (`ok` says which way);
 * - `retry`: the caller asked the same thing again right after a turn;
 * - `success`: a turn that worked after the one before it had failed.
 */
export const TRACE_KINDS = ["tool_error", "correction", "workflow", "feedback", "retry", "success"] as const;
export type TraceKind = (typeof TRACE_KINDS)[number];
/** Traces that say something went wrong: they count toward an early reflection. */
export const SIGNAL_TRACE_KINDS: readonly TraceKind[] = ["tool_error", "correction", "retry"];
/** Only what the member said can enter that member's reflection group. */
export const MEMBER_TRACE_KINDS: readonly TraceKind[] = ["correction", "retry", "feedback"];
/** Early checks and reflection read the same recent evidence. */
export const REFLECTION_WINDOW_MS = 72 * 3_600_000;
export const MAX_RECENT_TRACES = 500;
/** Signals required from one member in one conversation before a review. */
export const MEMBER_MIN_SIGNALS = 2;

/** Traces older than this are pruned by daily housekeeping and the reflection job. */
export const TRACE_RETENTION_MS = 30 * 86_400_000;
/** Window within which repeated identical `tool_error` traces from the same caller are deduplicated. */
export const TRACE_DEDUP_WINDOW_MS = 10 * 60_000;
/** Longest stored summary, in characters. */
export const MAX_TRACE_SUMMARY_CHARS = 400;
const MAX_TOOL_NAME_CHARS = 64;

export interface AgentTrace {
  id: number;
  scopeKey: string;
  callerIsOwner: boolean;
  kind: TraceKind;
  summary: string;
  toolName: string | null;
  ok: boolean;
  /** The transcript turn the trace belongs to, when it came from a conversation turn. */
  turnId: string | null;
  callerId: string | null;
  /** Whose evidence it is; decides how far anything learned from it may reach. */
  origin: LearningOrigin;
  createdAt: number;
}

export interface NewAgentTrace {
  scopeKey: string;
  callerIsOwner?: boolean;
  turnId?: string | null;
  callerId?: string | null;
  /** Defaults to `owner` or `member` after `callerIsOwner`. */
  origin?: LearningOrigin;
  kind: TraceKind;
  /** Already redacted by the caller; trimmed and capped here. */
  summary: string;
  toolName?: string | null;
  ok?: boolean;
  createdAt?: number;
}

export interface TraceQuery {
  /** Only traces created at or after this epoch ms. */
  since?: number;
  kind?: TraceKind;
  /** Any of these kinds. */
  kinds?: readonly TraceKind[];
  scopeKey?: string;
  /** Only traces with an id above this one (what a reflection has not read yet). */
  afterId?: number;
  /** Only traces of these origins. */
  origins?: readonly LearningOrigin[];
  callerId?: string;
  limit?: number;
}

interface TraceRow {
  id: number;
  scope_key: string;
  caller_is_owner: number;
  kind: string;
  summary: string;
  tool_name: string | null;
  ok: number;
  turn_id: string | null;
  caller_id: string | null;
  origin: string;
  created_at: number;
}

function toTrace(row: TraceRow): AgentTrace {
  return {
    id: row.id,
    scopeKey: row.scope_key,
    callerIsOwner: row.caller_is_owner === 1,
    kind: (TRACE_KINDS as readonly string[]).includes(row.kind) ? (row.kind as TraceKind) : "tool_error",
    summary: row.summary,
    toolName: row.tool_name,
    ok: row.ok === 1,
    turnId: row.turn_id,
    callerId: row.caller_id,
    origin: toOrigin(row.origin, row.caller_is_owner === 1 ? "owner" : "member"),
    createdAt: row.created_at,
  };
}

function clip(text: string, max: number): string {
  const chars = [...text.replace(/\s+/g, " ").trim()];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
}

/** Normalizes a trace summary for deduplication (width, case and whitespace). */
export function normalizeTraceSummary(summary: string): string {
  return summary.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** `agent_traces`: bounded, redacted execution traces for the reflection job. */
export class TracesRepo {
  constructor(private readonly db: Db) {}

  record(t: NewAgentTrace): AgentTrace | null {
    const summary = clip(t.summary, MAX_TRACE_SUMMARY_CHARS);
    if (!summary) return null;
    const at = t.createdAt ?? Date.now();
    const origin = t.origin ?? (t.callerIsOwner ? "owner" : "member");
    const caller = t.callerId ?? null;
    const tool = t.toolName ? clip(t.toolName, MAX_TOOL_NAME_CHARS) : null;
    const turn = t.turnId ?? null;
    if (t.kind === "tool_error") {
      const recent = this.db
        .query<TraceRow, Record<string, string | number | null>>(
          `SELECT * FROM agent_traces
           WHERE kind = 'tool_error'
             AND scope_key = $scope_key
             AND caller_id IS $caller
             AND origin = $origin
             AND tool_name IS $tool
             AND created_at > $since
             AND created_at <= $until
           ORDER BY created_at DESC, id DESC LIMIT 20`,
        )
        .all({
          scope_key: t.scopeKey,
          caller,
          origin,
          tool,
          since: at - TRACE_DEDUP_WINDOW_MS,
          until: at,
        });
      const wanted = normalizeTraceSummary(summary);
      const existing = recent.find((row) => normalizeTraceSummary(row.summary) === wanted);
      if (existing) return toTrace(existing);
    }
    const row = this.db
      .query<TraceRow, Record<string, string | number | null>>(
        `INSERT INTO agent_traces (scope_key, caller_is_owner, kind, summary, tool_name, ok, turn_id, caller_id, origin, created_at)
         VALUES ($scope_key, $owner, $kind, $summary, $tool, $ok, $turn, $caller, $origin, $at) RETURNING *`,
      )
      .get({
        scope_key: t.scopeKey,
        owner: t.callerIsOwner ? 1 : 0,
        turn,
        caller,
        origin,
        kind: t.kind,
        summary,
        tool,
        ok: t.ok === false ? 0 : 1,
        at,
      });
    return row ? toTrace(row) : null;
  }

  /** The traces with these ids (at most 100), oldest first; ids that no longer exist are skipped. */
  byIds(ids: readonly number[]): AgentTrace[] {
    const wanted = [...new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0))].slice(0, 100);
    if (wanted.length === 0) return [];
    return this.db
      .query<TraceRow, number[]>(`SELECT * FROM agent_traces WHERE id IN (${wanted.map(() => "?").join(",")}) ORDER BY id ASC`)
      .all(...wanted)
      .map(toTrace);
  }

  /** Newest first. */
  recent(q: TraceQuery = {}): AgentTrace[] {
    const where: string[] = [];
    const params: Record<string, string | number> = { n: Math.max(1, Math.min(q.limit ?? 100, MAX_RECENT_TRACES)) };
    if (q.since !== undefined) {
      where.push("created_at >= $since");
      params.since = q.since;
    }
    if (q.kind) {
      where.push("kind = $kind");
      params.kind = q.kind;
    }
    if (q.scopeKey) {
      where.push("scope_key = $scope");
      params.scope = q.scopeKey;
    }
    if (q.afterId !== undefined) {
      where.push("id > $after");
      params.after = q.afterId;
    }
    if (q.callerId !== undefined) {
      where.push("caller_id = $caller");
      params.caller = q.callerId;
    }
    // Kinds and origins come from the fixed lists above, never from a request.
    const kinds = (q.kinds ?? []).filter((k) => (TRACE_KINDS as readonly string[]).includes(k));
    if (kinds.length) where.push(`kind IN (${kinds.map((k) => `'${k}'`).join(",")})`);
    const origins = (q.origins ?? []).filter((o) => /^[a-z]+$/.test(o));
    if (origins.length) where.push(`origin IN (${origins.map((o) => `'${o}'`).join(",")})`);
    return this.db
      .query<TraceRow, Record<string, string | number>>(
        `SELECT * FROM agent_traces ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT $n`,
      )
      .all(params)
      .map(toTrace);
  }

  /** The full window qualifies a member, but only unread signals count toward the trigger and idle timer. */
  pendingSignals(afterId: number, now = Date.now()): Array<{ scopeKey: string; signals: number; lastAt: number; maxId: number }> {
    return this.db
      .query<{ scopeKey: string; signals: number; lastAt: number; maxId: number }, [number, number]>(
        `WITH recent AS (
           SELECT id, scope_key, origin, caller_id, kind, ok, created_at FROM agent_traces
           WHERE created_at >= ? ORDER BY created_at DESC, id DESC LIMIT ${MAX_RECENT_TRACES}
         ), signals AS (
           SELECT id, scope_key, origin, created_at,
                  COUNT(*) OVER (PARTITION BY origin, scope_key, caller_id) AS caller_signals
           FROM recent
           WHERE (origin IN ('owner', 'moderator') OR
                  (origin = 'member' AND caller_id <> '' AND kind IN (${MEMBER_TRACE_KINDS.map((k) => `'${k}'`).join(",")})))
             AND (kind IN (${SIGNAL_TRACE_KINDS.map((k) => `'${k}'`).join(",")}) OR (kind = 'feedback' AND ok = 0))
         )
         SELECT scope_key AS scopeKey, COUNT(*) AS signals, MAX(created_at) AS lastAt, MAX(id) AS maxId
         FROM signals
         WHERE id > ? AND (origin <> 'member' OR caller_signals >= ${MEMBER_MIN_SIGNALS})
         GROUP BY scope_key`,
      )
      .all(now - REFLECTION_WINDOW_MS, afterId);
  }

  /** The highest trace id (0 when there is none). */
  maxId(): number {
    return this.db.query<{ id: number | null }, []>("SELECT MAX(id) AS id FROM agent_traces").get()?.id ?? 0;
  }

  deleteScope(scopeKey: string): number {
    return this.db.query("DELETE FROM agent_traces WHERE scope_key = ?").run(scopeKey).changes;
  }

  /** Deletes traces created before `cutoff`; returns how many were removed. */
  pruneOlderThan(cutoff: number): number {
    return this.db.query("DELETE FROM agent_traces WHERE created_at < ?").run(cutoff).changes;
  }
}
