import type { Db } from "../client";
import type { ToolAudit } from "../../tools/audit";

/** Tool records are kept this long (DU-112): long enough to look into last week's runs, short enough to stay small. */
export const TOOL_AUDIT_RETENTION_MS = 14 * 86_400_000;

/** Maximum UTF-8 size of the JSON stored per turn. */
export const MAX_AUDIT_JSON_BYTES = 16_000;

export interface ToolAuditRow {
  turnId: string;
  scopeKey: string;
  laneKey: string;
  runKind: string;
  jobId: string | null;
  createdAt: number;
  audit: ToolAudit | null;
}

type AuditWrite = ToolAuditRow & { audit: ToolAudit };

interface Row {
  turn_id: string;
  scope_key: string;
  lane_key: string;
  run_kind: string;
  job_id: string | null;
  created_at: number;
  audit_json: string;
}

function emptyAudit(kind: string, scopeKey: string): ToolAudit {
  return {
    v: 1, runKind: kind === "job" || kind === "goal" || kind === "bg" ? kind : "live",
    initiator: "", identity: { callerId: null, role: "none" }, executionScope: scopeKey, slot: "",
    availability: { offered: [], deferred: [], excluded: {}, missing: [] },
    offeredSets: [], requests: [], loaded: [], calls: [],
  };
}

function auditJson(row: AuditWrite): string {
  const full = JSON.stringify(row.audit);
  if (Buffer.byteLength(full) <= MAX_AUDIT_JSON_BYTES) return full;

  // Keep the arrays the console indexes even when their contents must go.
  const empty = emptyAudit(row.runKind, row.scopeKey);
  const audit = { ...empty, ...row.audit, truncated: true, offeredSets: [] };
  audit.availability = { ...empty.availability, ...audit.availability, excluded: {} };
  let json = JSON.stringify(audit);
  if (Buffer.byteLength(json) <= MAX_AUDIT_JSON_BYTES) return json;
  audit.availability = empty.availability;
  json = JSON.stringify(audit);
  if (Buffer.byteLength(json) <= MAX_AUDIT_JSON_BYTES) return json;

  // Reserve space for the overflow count before adding back complete calls in order.
  const minimal = {
    ...empty, truncated: true, initiator: audit.initiator, identity: audit.identity, slot: audit.slot,
    moreCalls: (audit.moreCalls ?? 0) + audit.calls.length,
  };
  if (Buffer.byteLength(JSON.stringify(minimal)) > MAX_AUDIT_JSON_BYTES) Object.assign(minimal, empty);
  let remaining = MAX_AUDIT_JSON_BYTES - Buffer.byteLength(JSON.stringify(minimal));
  for (const call of audit.calls) {
    remaining -= Buffer.byteLength(JSON.stringify(call)) + (minimal.calls.length ? 1 : 0);
    if (remaining < 0) break;
    minimal.calls.push(call);
    minimal.moreCalls--;
  }
  return JSON.stringify(minimal);
}

function toRow(row: Row): ToolAuditRow {
  let audit: ToolAudit | null = null;
  try {
    const parsed: unknown = JSON.parse(row.audit_json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) audit = parsed as ToolAudit;
    if (audit?.truncated === true) {
      const empty = emptyAudit(row.run_kind, row.scope_key);
      audit = { ...empty, ...audit, availability: { ...empty.availability, ...(audit.availability ?? {}) } };
    }
  } catch {
    // Keep the turn metadata even when the record is unreadable.
  }
  return {
    turnId: row.turn_id, scopeKey: row.scope_key, laneKey: row.lane_key, runKind: row.run_kind, jobId: row.job_id,
    createdAt: row.created_at, audit,
  };
}

/** `tool_audits`: per turn or run, which tools were there and what became of them (names and reasons only). */
export class ToolAuditsRepo {
  constructor(private readonly db: Db) {}

  save(row: AuditWrite): void {
    const json = auditJson(row);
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
