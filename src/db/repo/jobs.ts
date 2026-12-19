import { instanceIdOfScope } from "../../scope";
import type { Db } from "../client";

/**
 * Persistence for natural-language scheduled jobs (§7.6 / §7.8). The croner
 * scheduler in `scheduler/jobs.ts` drives them; this repository only stores.
 */

export const JOB_KINDS = ["digest", "web_push", "mod_curfew", "active_chat", "agent", "playbook"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

/** An ended one-time job or goal leaves the default lists at once and is archived this long after it ended (DU-95). */
export const ENDED_ARCHIVE_MS = 7 * 86_400_000;

/**
 * When a one-time job ended: it is switched off and its time has passed (it ran, was missed, or was closed after a
 * restart). Null for a job that may still run: a recurring job, a curfew, or a one-time job still waiting for its time.
 * Nothing is run again because of this; the record stays for the interrupted-task rule.
 */
export function jobEndedAt(
  job: Pick<ScheduledJob, "jobKind" | "cronExpr" | "runAt" | "enabled" | "lastRunAt">,
  now: number,
): number | null {
  if (job.enabled || job.cronExpr || job.runAt === null || job.jobKind === "mod_curfew" || job.jobKind === "active_chat") return null;
  if (job.runAt > now) return null;
  return Math.max(job.runAt, job.lastRunAt ?? 0);
}

export type JobParams = Record<string, unknown>;

/**
 * A tool an agent job declares it needs (DU-109). Before a run the tool must be in the job's tools and usable
 * by its creator where the job runs; after it, at least one call of it must have succeeded, with `args` (when
 * given) among the call's arguments. Declared by a person (the creator, an owner, the console); a model's guess
 * is only ever offered as a suggestion.
 */
export interface JobRequirement {
  tool: string;
  args?: Record<string, string | number | boolean>;
}

/** Declared requirements a job keeps at most. */
export const MAX_JOB_REQUIREMENTS = 8;
/** `failure_scope_key` value of a job whose failures are told nowhere but the console (DU-114). */
export const FAILURE_NOTICES_OFF = "off";

export function parseRequirements(raw: unknown): JobRequirement[] {
  if (!Array.isArray(raw)) return [];
  const out: JobRequirement[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const tool = (item as { tool?: unknown }).tool;
    if (typeof tool !== "string" || !tool) continue;
    const rawArgs = (item as { args?: unknown }).args;
    const args: Record<string, string | number | boolean> = {};
    if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
      for (const [k, v] of Object.entries(rawArgs)) if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") args[k] = v;
    }
    out.push(Object.keys(args).length ? { tool, args } : { tool });
    if (out.length >= MAX_JOB_REQUIREMENTS) break;
  }
  return out;
}
export type JobState = Record<string, unknown>;

export interface ScheduledJob {
  id: string;
  title: string;
  /**
   * The conversation the job belongs to and runs in: its creator's authority is checked here, and an agent job
   * gets this conversation's tools, memory, workspace and transcript lane. Every job reports here unless an agent
   * job names `deliveryScopeKey`.
   */
  scopeKey: string;
  /**
   * Agent jobs only: where the job's result is posted while it keeps running in `scopeKey` (DU-108). Null: where it
   * runs. Always on the same channel instance; set only by an owner (or the console).
   */
  deliveryScopeKey: string | null;
  /** Where a failed or unconfirmed run is reported (DU-114). Null: the creator's own private chat. Never a channel. */
  failureScopeKey: string | null;
  /** Tools the job declared it needs (DU-109); empty for a job that declared none. */
  requires: JobRequirement[];
  /** Channel instance of `scopeKey` (kept in its own column for per-instance queries). */
  channelInstanceId: string;
  jobKind: JobKind;
  playbookId: string | null;
  /** 5-field cron expression in the configured time zone; null for one-shot or built-in cadences. */
  cronExpr: string | null;
  /** One-shot run time (epoch ms). */
  runAt: number | null;
  instructionPrompt: string;
  /** Tool names frozen from the creator's permissions at creation time (agent jobs). */
  allowedTools: string[];
  params: JobParams;
  state: JobState;
  enabled: boolean;
  lastRunAt: number | null;
  lastError: string | null;
  failCount: number;
  /** Platform user id of the creator, or `ADMIN_ACTOR` for the Web Admin Console. */
  createdBy: string;
  createdAt: number;
}

export type NewJob = Pick<
  ScheduledJob,
  "title" | "scopeKey" | "jobKind" | "cronExpr" | "runAt" | "instructionPrompt" | "allowedTools" | "params" | "createdBy"
> & Partial<Pick<ScheduledJob, "playbookId" | "deliveryScopeKey" | "failureScopeKey" | "requires">>;

/** Fields `job_manage update` may change in place (§7.8.1). */
export type JobPatch = Partial<
  Pick<ScheduledJob, "title" | "scopeKey" | "playbookId" | "cronExpr" | "runAt" | "instructionPrompt" | "allowedTools" | "params" | "state" |
    "deliveryScopeKey" | "failureScopeKey" | "requires">
>;

const PATCH_COLUMNS: Record<keyof JobPatch, { column: string; encode: (v: never) => unknown }> = {
  title: { column: "title", encode: (v: string) => v },
  scopeKey: { column: "scope_key", encode: (v: string) => v },
  playbookId: { column: "playbook_id", encode: (v: string | null) => v },
  cronExpr: { column: "cron_expr", encode: (v: string | null) => v },
  runAt: { column: "run_at", encode: (v: number | null) => v },
  instructionPrompt: { column: "instruction_prompt", encode: (v: string) => v },
  allowedTools: { column: "allowed_tools_json", encode: (v: string[]) => JSON.stringify(v) },
  params: { column: "params_json", encode: (v: JobParams) => JSON.stringify(v) },
  state: { column: "state_json", encode: (v: JobState) => JSON.stringify(v) },
  deliveryScopeKey: { column: "delivery_scope_key", encode: (v: string | null) => v },
  failureScopeKey: { column: "failure_scope_key", encode: (v: string | null) => v },
  requires: { column: "requires_json", encode: (v: JobRequirement[]) => JSON.stringify(v) },
};

interface Row {
  id: string;
  title: string;
  scope_key: string;
  job_kind: string;
  playbook_id: string | null;
  cron_expr: string | null;
  run_at: number | null;
  instruction_prompt: string;
  allowed_tools_json: string;
  params_json: string;
  state_json: string;
  delivery_scope_key: string | null;
  failure_scope_key: string | null;
  requires_json: string;
  channel_instance_id: string;
  enabled: number;
  last_run_at: number | null;
  last_error: string | null;
  fail_count: number;
  created_by: string;
  created_at: number;
}

function parseObject(raw: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function parseJsonValue(raw: string | null | undefined): unknown {
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function parseStringArray(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((t): t is string => typeof t === "string") : [];
  } catch {
    return [];
  }
}

function toJob(row: Row): ScheduledJob {
  return {
    id: row.id,
    title: row.title,
    scopeKey: row.scope_key,
    deliveryScopeKey: row.delivery_scope_key ?? null,
    failureScopeKey: row.failure_scope_key ?? null,
    requires: parseRequirements(parseJsonValue(row.requires_json)),
    channelInstanceId: row.channel_instance_id,
    jobKind: row.job_kind as JobKind,
    playbookId: row.playbook_id,
    cronExpr: row.cron_expr,
    runAt: row.run_at,
    instructionPrompt: row.instruction_prompt,
    allowedTools: parseStringArray(row.allowed_tools_json),
    params: parseObject(row.params_json),
    state: parseObject(row.state_json),
    enabled: row.enabled === 1,
    lastRunAt: row.last_run_at,
    lastError: row.last_error,
    failCount: row.fail_count,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

export class JobsRepo {
  constructor(private readonly db: Db) {}

  create(j: NewJob): ScheduledJob {
    const id = Bun.randomUUIDv7();
    this.db
      .query(
        `INSERT INTO scheduled_jobs (id, title, scope_key, channel_instance_id, job_kind, playbook_id, cron_expr, run_at,
           instruction_prompt, allowed_tools_json, params_json, enabled, created_by, created_at,
           delivery_scope_key, failure_scope_key, requires_json)
         VALUES ($id, $title, $scope_key, $channel_instance_id, $job_kind, $playbook_id, $cron_expr, $run_at,
           $instruction_prompt, $allowed_tools_json, $params_json, 1, $created_by, $now,
           $delivery_scope_key, $failure_scope_key, $requires_json)`,
      )
      .run({
        id,
        title: j.title,
        scope_key: j.scopeKey,
        channel_instance_id: instanceIdOfScope(j.scopeKey) ?? "",
        job_kind: j.jobKind,
        playbook_id: j.playbookId ?? null,
        cron_expr: j.cronExpr,
        run_at: j.runAt,
        instruction_prompt: j.instructionPrompt,
        allowed_tools_json: JSON.stringify(j.allowedTools),
        params_json: JSON.stringify(j.params),
        created_by: j.createdBy,
        now: Date.now(),
        delivery_scope_key: j.deliveryScopeKey ?? null,
        failure_scope_key: j.failureScopeKey ?? null,
        requires_json: JSON.stringify(j.requires ?? []),
      });
    const saved = this.get(id);
    if (!saved) throw new Error("job was not saved");
    return saved;
  }

  get(id: string): ScheduledJob | null {
    const row = this.db.query<Row, { id: string }>("SELECT * FROM scheduled_jobs WHERE id = $id").get({ id });
    return row ? toJob(row) : null;
  }

  /**
   * Finds a job by full id or by a unique id suffix of at least 6 characters
   * (ids are UUIDv7, whose tail is random). Returns null when absent or ambiguous.
   */
  find(ref: string): ScheduledJob | null {
    const r = ref.trim().toLowerCase();
    const exact = this.get(r);
    if (exact) return exact;
    if (r.length < 6 || !/^[0-9a-f-]+$/.test(r)) return null;
    const rows = this.db
      .query<Row, { suffix: string }>("SELECT * FROM scheduled_jobs WHERE id LIKE '%' || $suffix LIMIT 2")
      .all({ suffix: r });
    return rows.length === 1 ? toJob(rows[0]!) : null;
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

  /** Page on both keys so equal creation times and deleted previous rows do not move the cursor. */
  reviewPage(after: { createdAt: number; id: string } | undefined, limit: number): ScheduledJob[] {
    return this.db.query<Row, [number, string, number]>(
      "SELECT * FROM scheduled_jobs WHERE (created_at, id) > (?, ?) ORDER BY created_at, id LIMIT ?",
    ).all(after?.createdAt ?? -1, after?.id ?? "", limit).map(toJob);
  }

  listEnabled(): ScheduledJob[] {
    return this.db
      .query<Row, []>("SELECT * FROM scheduled_jobs WHERE enabled = 1 ORDER BY created_at")
      .all()
      .map(toJob);
  }

  countEnabled(scopeKey?: string): number {
    const row = scopeKey
      ? this.db
          .query<{ n: number }, { scope_key: string }>(
            "SELECT COUNT(*) AS n FROM scheduled_jobs WHERE enabled = 1 AND scope_key = $scope_key",
          )
          .get({ scope_key: scopeKey })
      : this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM scheduled_jobs WHERE enabled = 1").get();
    return row?.n ?? 0;
  }

  setEnabled(id: string, enabled: boolean): boolean {
    return (
      this.db
        .query("UPDATE scheduled_jobs SET enabled = $enabled, fail_count = CASE WHEN $enabled = 1 THEN 0 ELSE fail_count END WHERE id = $id")
        .run({ id, enabled: enabled ? 1 : 0 }).changes > 0
    );
  }

  /**
   * Updates the given fields only (column names come from a fixed map, never from input). With `enable` the job is
   * switched on in the same statement (as `setEnabled` does it), so that the change and the switch land together or
   * not at all.
   */
  update(id: string, patch: JobPatch, opts: { enable?: boolean } = {}): ScheduledJob | null {
    const sets: string[] = [];
    const values: Record<string, string | number | null> = { id };
    for (const [key, value] of Object.entries(patch) as Array<[keyof JobPatch, unknown]>) {
      if (value === undefined) continue;
      const col = PATCH_COLUMNS[key];
      sets.push(`${col.column} = $${col.column}`);
      values[col.column] = col.encode(value as never) as string | number | null;
    }
    if (patch.scopeKey !== undefined) {
      sets.push("channel_instance_id = $channel_instance_id");
      values.channel_instance_id = instanceIdOfScope(patch.scopeKey) ?? "";
    }
    if (opts.enable) sets.push("enabled = 1", "fail_count = 0");
    if (sets.length) this.db.query(`UPDATE scheduled_jobs SET ${sets.join(", ")} WHERE id = $id`).run(values);
    return this.get(id);
  }

  saveState(id: string, state: JobState): void {
    this.db.query("UPDATE scheduled_jobs SET state_json = $state WHERE id = $id").run({ id, state: JSON.stringify(state) });
  }

  /**
   * Records a run; errors increment the consecutive-failure counter, success resets it.
   * When `error === null && opts?.preserveFailures` (e.g. a skipped run), only `last_run_at` is updated,
   * preserving any existing `fail_count` and `last_error`. Returns the current count.
   */
  recordRun(id: string, at: number, error: string | null, opts?: { preserveFailures?: boolean }): number {
    if (error === null && opts?.preserveFailures) {
      const row = this.db
        .query<{ fail_count: number }, { id: string; at: number }>(
          "UPDATE scheduled_jobs SET last_run_at = $at WHERE id = $id RETURNING fail_count",
        )
        .get({ id, at });
      return row?.fail_count ?? 0;
    }
    const row = this.db
      .query<{ fail_count: number }, { id: string; at: number; error: string | null; failed: number }>(
        `UPDATE scheduled_jobs SET last_run_at = $at, last_error = $error,
           fail_count = CASE WHEN $failed = 1 THEN fail_count + 1 ELSE 0 END
         WHERE id = $id RETURNING fail_count`,
      )
      .get({ id, at, error, failed: error === null ? 0 : 1 });
    return row?.fail_count ?? 0;
  }

  delete(id: string): boolean {
    return this.db.query("DELETE FROM scheduled_jobs WHERE id = $id").run({ id }).changes > 0;
  }
}
