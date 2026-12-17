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

/**
 * How a run ended. `uncertain`: the run's result may or may not have reached its target (a send that broke off
 * without a clear refusal); it is never retried on its own and its creator is asked to look (DU-110).
 */
export type TaskRunStatus = "success" | "failed" | "skipped" | "uncertain";

/** What a run's record says beyond its status (DU-110): bounded facts, never message text or tool output. */
export interface TaskRunDetail {
  /** Where the job ran and where its result was meant to go. */
  executionScopeKey?: string;
  deliveryScopeKey?: string;
  /** What happened to the result: sent, not sent (and why), possibly sent, sent by a tool of the run, or nothing to send. */
  delivery?: "sent" | "not_sent" | "uncertain" | "by_tool" | "none";
  /** Whether the creator was told about a failed or unconfirmed run, and where. */
  notice?: "sent" | "failed" | "suppressed" | "none";
  noticeScopeKey?: string;
  /** Declared requirements and whether each was met (tool names only). */
  requirements?: Array<{ tool: string; met: boolean; attempted: boolean }>;
  /** Tools that may have changed something before the run ended (names only). */
  sideEffects?: string[];
  /** Model calls and tool calls of the run. */
  llmCalls?: number;
  toolCalls?: number;
  toolErrors?: number;
  /** What the model gave as the reason when it reported the failure itself (masked, bounded): the console and the creator's private notice only. */
  modelSaid?: string;
}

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
  /** Why the run ended as it did (`done`, `required_step_missing`, `delivery_uncertain`, …); empty for older rows. */
  outcome: string;
  /** The run's transcript turn: its tool record (DU-112). Null for runs without one. */
  turnId: string | null;
  detail: TaskRunDetail;
}

type RunInput = Pick<TaskRunRecord, "jobId" | "startedAt" | "finishedAt"> &
  Partial<Pick<TaskRunRecord, "id" | "summary" | "coverageGaps" | "outcome" | "turnId" | "detail">>;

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
type RunRow = Omit<TaskRunRecord, "coverageGaps" | "prevState" | "detail"> & {
  gapsJson: string;
  prevStateJson: string | null;
  detailJson: string;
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
    { id = Bun.randomUUIDv7(), jobId, startedAt, finishedAt, summary = "", coverageGaps = [], outcome = "", turnId = null, detail = {} }: RunInput,
    status: TaskRunStatus,
    prevStateJson: string | null = null,
    error: string | null = null,
  ): void {
    this.db.query(
      `INSERT INTO task_runs (id, job_id, started_at, finished_at, status, summary, coverage_gaps_json, prev_state_json, error,
         outcome, turn_id, detail_json)
       VALUES ($id, $jobId, $startedAt, $finishedAt, $status, $summary, $gapsJson, $prevStateJson, $error, $outcome, $turnId, $detailJson)`,
    ).run({
      id, jobId, startedAt, finishedAt, status, summary, gapsJson: JSON.stringify(coverageGaps), prevStateJson, error,
      outcome, turnId, detailJson: JSON.stringify(detail),
    });
  }

  listRuns(jobId: string, limit = 20): TaskRunRecord[] {
    return this.db.query<RunRow, [string, number]>(
      `SELECT id, job_id AS jobId, started_at AS startedAt, finished_at AS finishedAt, status, summary,
        coverage_gaps_json AS gapsJson, prev_state_json AS prevStateJson, error, outcome, turn_id AS turnId, detail_json AS detailJson
       FROM task_runs WHERE job_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?`,
    ).all(jobId, limit).map(({ gapsJson, prevStateJson, detailJson, ...run }) => {
      const gaps = parseJson(gapsJson);
      const detail = parseJson(detailJson);
      return {
        ...run, coverageGaps: Array.isArray(gaps) ? gaps : [], prevState: prevStateJson === null ? null : parseState(prevStateJson),
        detail: detail && typeof detail === "object" && !Array.isArray(detail) ? detail as TaskRunDetail : {},
      };
    });
  }

  /** The newest run of a job, or null. */
  lastRun(jobId: string): TaskRunRecord | null {
    return this.listRuns(jobId, 1)[0] ?? null;
  }

  resetState(jobId: string): boolean {
    return this.db.query("DELETE FROM task_states WHERE job_id = ?").run(jobId).changes > 0;
  }

  /** Deletes runs completed before an epoch-millisecond cutoff. */
  pruneRuns(olderThanMs: number): number {
    return this.db.query("DELETE FROM task_runs WHERE finished_at < ?").run(olderThanMs).changes;
  }
}
