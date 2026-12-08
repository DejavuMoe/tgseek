import type { Db } from "../client";

export type ConsolidationSource = "manual" | "nightly";
export type ConsolidationMode = "deterministic" | "full";
export type ConsolidationStatus = "running" | "success" | "failed";

/** One memory consolidation pass (`consolidation_runs`). */
export interface ConsolidationRun {
  runId: string;
  source: ConsolidationSource;
  mode: ConsolidationMode;
  /** Scope the run was limited to; null for every scope. */
  scopeKey: string | null;
  status: ConsolidationStatus;
  startedAt: number;
  finishedAt: number | null;
  /** The JSON report as stored; null while running or after a crash. */
  reportJson: string | null;
}

const SELECT = `SELECT id AS runId, source, mode, scope_key AS scopeKey, status,
  started_at AS startedAt, finished_at AS finishedAt, report_json AS reportJson FROM consolidation_runs`;

export class ConsolidationRunsRepo {
  constructor(private readonly db: Db) {}

  start(run: Pick<ConsolidationRun, "runId" | "source" | "mode" | "scopeKey" | "startedAt">): void {
    this.db
      .query("INSERT INTO consolidation_runs (id, source, mode, scope_key, status, started_at) VALUES (?, ?, ?, ?, 'running', ?)")
      .run(run.runId, run.source, run.mode, run.scopeKey, run.startedAt);
  }

  finish(runId: string, status: Exclude<ConsolidationStatus, "running">, reportJson: string | null, at = Date.now()): void {
    this.db
      .query("UPDATE consolidation_runs SET status = ?, finished_at = ?, report_json = ? WHERE id = ?")
      .run(status, at, reportJson, runId);
  }

  /** Marks runs left `running` by a previous process as failed; returns how many. */
  failInterrupted(at = Date.now()): number {
    return this.db
      .query("UPDATE consolidation_runs SET status = 'failed', finished_at = ? WHERE status = 'running'")
      .run(at).changes;
  }

  get(runId: string): ConsolidationRun | null {
    return this.db.query<ConsolidationRun, [string]>(`${SELECT} WHERE id = ?`).get(runId);
  }

  list(limit = 20): ConsolidationRun[] {
    return this.db.query<ConsolidationRun, [number]>(`${SELECT} ORDER BY started_at DESC LIMIT ?`).all(limit);
  }

  pruneOlderThan(cutoffMs: number): number {
    return this.db.query("DELETE FROM consolidation_runs WHERE status <> 'running' AND started_at < ?").run(cutoffMs).changes;
  }
}
