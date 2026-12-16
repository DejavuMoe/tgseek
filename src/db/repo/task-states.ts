import type { Db } from "../client";
import type { JobState } from "./jobs";

export interface TaskStateRecord {
  jobId: string;
  playbookId: string;
  schemaVersion: number;
  state: JobState;
  lastSuccessfulRunAt: number | null;
  updatedAt: number;
}

export type TaskRunStatus = "success" | "failed" | "skipped";

export interface TaskRunRecord {
  id: string;
  jobId: string;
  startedAt: number;
  finishedAt: number;
  status: TaskRunStatus;
  summary: string;
  coverageGaps: unknown[];
  prevState: JobState | null;
  error: string | null;
}

type RunInput = Pick<TaskRunRecord, "jobId" | "startedAt" | "finishedAt"> &
  Partial<Pick<TaskRunRecord, "id" | "summary" | "coverageGaps">>;

export interface CommitSuccessInput {
  jobId: string;
  playbookId: string;
  schemaVersion: number;
  nextState: JobState;
  lastSuccessfulRunAt: number;
  run: Omit<RunInput, "jobId" | "summary" | "coverageGaps"> &
    Pick<TaskRunRecord, "summary" | "coverageGaps"> & { status: "success" };
}

type StateRow = Omit<TaskStateRecord, "state"> & { stateJson: string };
type RunRow = Omit<TaskRunRecord, "coverageGaps" | "prevState"> & {
  gapsJson: string;
  prevStateJson: string | null;
};

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parseState(raw: string): JobState {
  const value = parseJson(raw);
  return value && typeof value === "object" && !Array.isArray(value) ? value as JobState : {};
}

export class TaskStatesRepo {
  constructor(private readonly db: Db) {}

  getState(jobId: string): TaskStateRecord | null {
    const row = this.db.query<StateRow, [string]>(
      `SELECT job_id AS jobId, playbook_id AS playbookId, schema_version AS schemaVersion, state_json AS stateJson,
        last_successful_run_at AS lastSuccessfulRunAt, updated_at AS updatedAt FROM task_states WHERE job_id = ?`,
    ).get(jobId);
    if (!row) return null;
    const { stateJson, ...state } = row;
    return { ...state, state: parseState(stateJson) };
  }

  commitSuccess({ jobId, playbookId, schemaVersion, nextState, lastSuccessfulRunAt, run }: CommitSuccessInput): void {
    this.db.transaction(() => {
      const previous = this.db.query<{ state_json: string }, [string]>(
        "SELECT state_json FROM task_states WHERE job_id = ?",
      ).get(jobId);
      this.db.query(
        `INSERT INTO task_states (job_id, playbook_id, schema_version, state_json, last_successful_run_at, updated_at)
         VALUES ($jobId, $playbookId, $schemaVersion, $stateJson, $lastSuccessfulRunAt, $updatedAt)
         ON CONFLICT(job_id) DO UPDATE SET playbook_id = excluded.playbook_id, schema_version = excluded.schema_version,
           state_json = excluded.state_json, last_successful_run_at = excluded.last_successful_run_at,
           updated_at = excluded.updated_at`,
      ).run({ jobId, playbookId, schemaVersion, stateJson: JSON.stringify(nextState), lastSuccessfulRunAt, updatedAt: Date.now() });
      this.insertRun({ ...run, jobId }, "success", previous?.state_json ?? null);
    }).immediate();
  }

  recordFailure(input: RunInput & { error: string }): void {
    this.insertRun(input, "failed", null, input.error);
  }

  recordSkipped(input: RunInput & { summary: string }): void {
    this.insertRun(input, "skipped");
  }

  /** A run of a job without a stored state (a digest, an agent job, …): its outcome only, for the run history (DU-94). */
  recordOutcome(input: RunInput & { status: TaskRunStatus; error?: string | null }): void {
    this.insertRun(input, input.status, null, input.error ?? null);
  }

  private insertRun(
    { id = Bun.randomUUIDv7(), jobId, startedAt, finishedAt, summary = "", coverageGaps = [] }: RunInput,
    status: TaskRunStatus,
    prevStateJson: string | null = null,
    error: string | null = null,
  ): void {
    this.db.query(
      `INSERT INTO task_runs (id, job_id, started_at, finished_at, status, summary, coverage_gaps_json, prev_state_json, error)
       VALUES ($id, $jobId, $startedAt, $finishedAt, $status, $summary, $gapsJson, $prevStateJson, $error)`,
    ).run({ id, jobId, startedAt, finishedAt, status, summary, gapsJson: JSON.stringify(coverageGaps), prevStateJson, error });
  }

  listRuns(jobId: string, limit = 20): TaskRunRecord[] {
    return this.db.query<RunRow, [string, number]>(
      `SELECT id, job_id AS jobId, started_at AS startedAt, finished_at AS finishedAt, status, summary,
        coverage_gaps_json AS gapsJson, prev_state_json AS prevStateJson, error
       FROM task_runs WHERE job_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?`,
    ).all(jobId, limit).map(({ gapsJson, prevStateJson, ...run }) => {
      const gaps = parseJson(gapsJson);
      return { ...run, coverageGaps: Array.isArray(gaps) ? gaps : [], prevState: prevStateJson === null ? null : parseState(prevStateJson) };
    });
  }

  resetState(jobId: string): boolean {
    return this.db.query("DELETE FROM task_states WHERE job_id = ?").run(jobId).changes > 0;
  }

  /** Deletes runs completed before an epoch-millisecond cutoff. */
  pruneRuns(olderThanMs: number): number {
    return this.db.query("DELETE FROM task_runs WHERE finished_at < ?").run(olderThanMs).changes;
  }
}
