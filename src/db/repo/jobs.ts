import type { Db } from "../client";

/**
 * Persistence for natural-language scheduled jobs (§7.6). Phase 1 ships the
 * table and this repository only; Phase 2/3 attach the croner scheduler.
 */

export const JOB_KINDS = ["digest", "web_push", "mod_curfew", "active_chat"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export interface ScheduledJob {
  id: string;
  scopeKey: string;
  jobKind: JobKind;
  cronExpr: string | null;
  runAt: number | null;
  instructionPrompt: string;
  /** Tool names frozen from the creator's permissions at creation time. */
  allowedTools: string[];
  targetChatId: number;
  enabled: boolean;
  lastRunAt: number | null;
  lastError: string | null;
  createdBy: number;
  createdAt: number;
}

interface Row {
  id: string;
  scope_key: string;
  job_kind: string;
  cron_expr: string | null;
  run_at: number | null;
  instruction_prompt: string;
  allowed_tools_json: string;
  target_chat_id: number;
  enabled: number;
  last_run_at: number | null;
  last_error: string | null;
  created_by: number;
  created_at: number;
}

function toJob(row: Row): ScheduledJob {
  let tools: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.allowed_tools_json);
    if (Array.isArray(parsed)) tools = parsed.filter((t): t is string => typeof t === "string");
  } catch {
    tools = [];
  }
  return {
    id: row.id,
    scopeKey: row.scope_key,
    jobKind: row.job_kind as JobKind,
    cronExpr: row.cron_expr,
    runAt: row.run_at,
    instructionPrompt: row.instruction_prompt,
    allowedTools: tools,
    targetChatId: row.target_chat_id,
    enabled: row.enabled === 1,
    lastRunAt: row.last_run_at,
    lastError: row.last_error,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

export class JobsRepo {
  constructor(private readonly db: Db) {}

  create(j: Omit<ScheduledJob, "id" | "createdAt" | "lastRunAt" | "lastError">): ScheduledJob {
    const id = Bun.randomUUIDv7();
    this.db
      .query(
        `INSERT INTO scheduled_jobs (id, scope_key, job_kind, cron_expr, run_at, instruction_prompt,
           allowed_tools_json, target_chat_id, enabled, created_by, created_at)
         VALUES ($id, $scope_key, $job_kind, $cron_expr, $run_at, $instruction_prompt,
           $allowed_tools_json, $target_chat_id, $enabled, $created_by, $now)`,
      )
      .run({
        id,
        scope_key: j.scopeKey,
        job_kind: j.jobKind,
        cron_expr: j.cronExpr,
        run_at: j.runAt,
        instruction_prompt: j.instructionPrompt,
        allowed_tools_json: JSON.stringify(j.allowedTools),
        target_chat_id: j.targetChatId,
        enabled: j.enabled ? 1 : 0,
        created_by: j.createdBy,
        now: Date.now(),
      });
    const saved = this.get(id);
    if (!saved) throw new Error("job was not saved");
    return saved;
  }

  get(id: string): ScheduledJob | null {
    const row = this.db.query<Row, { id: string }>("SELECT * FROM scheduled_jobs WHERE id = $id").get({ id });
    return row ? toJob(row) : null;
  }

  list(scopeKey?: string): ScheduledJob[] {
    const rows = scopeKey
      ? this.db
          .query<Row, { scope_key: string }>(
            "SELECT * FROM scheduled_jobs WHERE scope_key = $scope_key ORDER BY created_at",
          )
          .all({ scope_key: scopeKey })
      : this.db.query<Row, []>("SELECT * FROM scheduled_jobs ORDER BY created_at").all();
    return rows.map(toJob);
  }

  listEnabled(): ScheduledJob[] {
    return this.db
      .query<Row, []>("SELECT * FROM scheduled_jobs WHERE enabled = 1 ORDER BY created_at")
      .all()
      .map(toJob);
  }

  setEnabled(id: string, enabled: boolean): boolean {
    return (
      this.db
        .query("UPDATE scheduled_jobs SET enabled = $enabled WHERE id = $id")
        .run({ id, enabled: enabled ? 1 : 0 }).changes > 0
    );
  }

  recordRun(id: string, at: number, error: string | null): void {
    this.db
      .query("UPDATE scheduled_jobs SET last_run_at = $at, last_error = $error WHERE id = $id")
      .run({ id, at, error });
  }

  delete(id: string): boolean {
    return this.db.query("DELETE FROM scheduled_jobs WHERE id = $id").run({ id }).changes > 0;
  }
}
