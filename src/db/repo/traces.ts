import type { Db } from "../client";

/**
 * Kinds of compact self-learning traces (`agent_traces`, schema v4):
 * - `tool_error`: a tool call that threw or was rejected for bad arguments;
 * - `correction`: an owner corrected the assistant (found by auto-extract);
 * - `workflow`: a turn that chained several tools successfully.
 */
export const TRACE_KINDS = ["tool_error", "correction", "workflow"] as const;
export type TraceKind = (typeof TRACE_KINDS)[number];

/** Traces older than this are pruned by daily housekeeping and the reflection job. */
export const TRACE_RETENTION_MS = 30 * 86_400_000;
/** Longest stored summary, in characters. */
export const MAX_TRACE_SUMMARY_CHARS = 400;
const MAX_TOOL_NAME_CHARS = 64;
const MAX_LIST = 500;

export interface AgentTrace {
  id: number;
  scopeKey: string;
  callerIsOwner: boolean;
  kind: TraceKind;
  summary: string;
  toolName: string | null;
  ok: boolean;
  createdAt: number;
}

export interface NewAgentTrace {
  scopeKey: string;
  callerIsOwner?: boolean;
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
  scopeKey?: string;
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
    createdAt: row.created_at,
  };
}

function clip(text: string, max: number): string {
  const chars = [...text.replace(/\s+/g, " ").trim()];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
}

/** `agent_traces`: bounded, redacted execution traces for the reflection job. */
export class TracesRepo {
  constructor(private readonly db: Db) {}

  record(t: NewAgentTrace): AgentTrace | null {
    const summary = clip(t.summary, MAX_TRACE_SUMMARY_CHARS);
    if (!summary) return null;
    const row = this.db
      .query<TraceRow, Record<string, string | number | null>>(
        `INSERT INTO agent_traces (scope_key, caller_is_owner, kind, summary, tool_name, ok, created_at)
         VALUES ($scope_key, $owner, $kind, $summary, $tool, $ok, $at) RETURNING *`,
      )
      .get({
        scope_key: t.scopeKey,
        owner: t.callerIsOwner ? 1 : 0,
        kind: t.kind,
        summary,
        tool: t.toolName ? clip(t.toolName, MAX_TOOL_NAME_CHARS) : null,
        ok: t.ok === false ? 0 : 1,
        at: t.createdAt ?? Date.now(),
      });
    return row ? toTrace(row) : null;
  }

  /** Newest first. */
  recent(q: TraceQuery = {}): AgentTrace[] {
    const where: string[] = [];
    const params: Record<string, string | number> = { n: Math.max(1, Math.min(q.limit ?? 100, MAX_LIST)) };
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
    return this.db
      .query<TraceRow, Record<string, string | number>>(
        `SELECT * FROM agent_traces ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT $n`,
      )
      .all(params)
      .map(toTrace);
  }

  /** Deletes traces created before `cutoff`; returns how many were removed. */
  pruneOlderThan(cutoff: number): number {
    return this.db.query("DELETE FROM agent_traces WHERE created_at < ?").run(cutoff).changes;
  }
}
