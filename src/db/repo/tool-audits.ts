import type { Db } from "../client";

/** Tool records are kept this long (DU-112): long enough to look into last week's runs, short enough to stay small. */
export const TOOL_AUDIT_RETENTION_MS = 14 * 86_400_000;

/** A stored record is cut to this many characters of JSON; a cut record says so. */
export const TOOL_AUDIT_MAX_CHARS = 16_000;

export interface ToolAuditRow {
  turnId: string;
  scopeKey: string;
  laneKey: string;
  runKind: string;
  jobId: string | null;
  createdAt: number;
  audit: Record<string, unknown>;
}

interface Row {
  turn_id: string;
  scope_key: string;
  lane_key: string;
  run_kind: string;
  job_id: string | null;
  created_at: number;
  audit_json: string;
}

function toRow(row: Row): ToolAuditRow {
  let audit: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.audit_json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) audit = parsed as Record<string, unknown>;
  } catch {
    // an unreadable record reads as empty
  }
  return {
    turnId: row.turn_id, scopeKey: row.scope_key, laneKey: row.lane_key, runKind: row.run_kind, jobId: row.job_id,
    createdAt: row.created_at, audit,
  };
}

/** `tool_audits`: per turn or run, which tools were there and what became of them (names and reasons only). */
export class ToolAuditsRepo {
  constructor(private readonly db: Db) {}

  save(row: ToolAuditRow): void {
    let json = JSON.stringify(row.audit);
    if (json.length > TOOL_AUDIT_MAX_CHARS) {
      // The large lists go first; what the turn did stays.
      const { excluded: _excluded, offeredSets: _sets, ...rest } = row.audit;
      if (rest.availability && typeof rest.availability === "object" && !Array.isArray(rest.availability)) {
        rest.availability = { ...rest.availability, excluded: {} };
      }
      json = JSON.stringify({ ...rest, truncated: true });
      if (json.length > TOOL_AUDIT_MAX_CHARS) json = JSON.stringify({ truncated: true, v: row.audit.v ?? 1 });
    }
    this.db.query(
      `INSERT INTO tool_audits (turn_id, scope_key, lane_key, run_kind, job_id, created_at, audit_json)
       VALUES ($turn, $scope, $lane, $kind, $job, $at, $json)
       ON CONFLICT(turn_id) DO UPDATE SET audit_json = excluded.audit_json`,
    ).run({ turn: row.turnId, scope: row.scopeKey, lane: row.laneKey, kind: row.runKind, job: row.jobId, at: row.createdAt, json });
  }

  get(turnId: string): ToolAuditRow | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM tool_audits WHERE turn_id = ?").get(turnId);
    return row ? toRow(row) : null;
  }

  /** The records of these turns, for a page of the transcript. */
  forTurns(turnIds: readonly string[]): Map<string, ToolAuditRow> {
    const out = new Map<string, ToolAuditRow>();
    if (!turnIds.length) return out;
    const ids = turnIds.slice(0, 200);
    const rows = this.db.query<Row, string[]>(`SELECT * FROM tool_audits WHERE turn_id IN (${ids.map(() => "?").join(",")})`).all(...ids);
    for (const row of rows) out.set(row.turn_id, toRow(row));
    return out;
  }

  pruneOlderThan(cutoff: number): number {
    return this.db.query("DELETE FROM tool_audits WHERE created_at < ?").run(cutoff).changes;
  }
}
