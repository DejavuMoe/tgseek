import { AsyncLocalStorage } from "node:async_hooks";
import type { Db } from "../client";

/**
 * What a stored task is: a background task (`BackgroundTaskManager`), a media job, a long-running sandbox job (`SandboxJobManager`)
 * or the single run of a one-time scheduled job (`JobScheduler`; `payload.jobId` names the job).
 */
export const DURABLE_TASK_KINDS = ["background", "sandbox_job", "scheduled_job", "media_job"] as const;
export type DurableTaskKind = (typeof DURABLE_TASK_KINDS)[number];

export const DURABLE_TASK_STATUSES = ["queued", "running", "done", "failed", "timeout", "cancelled", "interrupted"] as const;
export type DurableTaskStatus = (typeof DURABLE_TASK_STATUSES)[number];

/** Statuses of a task that has not ended: after a restart such a row is interrupted (P6). */
const OPEN_STATUSES: readonly DurableTaskStatus[] = ["queued", "running"];
/** Steps kept per task; older ones are dropped. */
export const DURABLE_TASK_MAX_STEPS = 30;
/** Finished tasks are kept this long (the console's history), then dropped by the daily housekeeping. */
export const DURABLE_TASK_RETENTION_MS = 30 * 86_400_000;

/** Who started a task, as it was when the task started. Checked again before a task runs again. */
export interface DurableTaskCaller {
  id: string | null;
  name: string;
  isOwner: boolean;
  caps: string[];
  /** Scoped tools granted by limited access rules (e.g. `acl_rules.limits_json` mod tools) when the task started. */
  tools?: { mod?: string[] };
  /** The run that started it was a goal wakeup, a scheduled job or an event: a task run again keeps these marks. */
  goalId?: string;
  jobId?: string;
  untrustedInput?: boolean;
}

export interface DurableTask {
  id: string;
  kind: DurableTaskKind;
  scopeKey: string;
  instanceId: string;
  chatId: string;
  threadId: string | null;
  title: string;
  /** What runs: the instruction of a background task, the command of a job. */
  payload: Record<string, unknown>;
  caller: DurableTaskCaller;
  status: DurableTaskStatus;
  steps: string[];
  resultSummary: string | null;
  error: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  createdAt: number;
  updatedAt: number;
  /** An interruption notice or saved result awaiting recovery. */
  noticePending: boolean;
}

export interface NewDurableTask {
  id: string;
  kind: DurableTaskKind;
  scopeKey: string;
  instanceId: string;
  chatId: string;
  threadId?: string | null;
  title: string;
  payload: Record<string, unknown>;
  caller: DurableTaskCaller;
  status?: DurableTaskStatus;
  startedAt?: number | null;
  /** The first steps of the log (bounded like `appendStep`). */
  steps?: string[];
}

export interface DurableTaskPatch {
  /** Exact scrubbed Markdown awaiting delivery. Cleared when the send settles. */
  pendingDelivery?: string | null;
  status?: DurableTaskStatus;
  /** Replaces the payload (a job's outcome beside its command). */
  payload?: Record<string, unknown>;
  steps?: string[];
  resultSummary?: string | null;
  error?: string | null;
  startedAt?: number | null;
  finishedAt?: number | null;
}

export interface DurableTaskFilter {
  kind?: DurableTaskKind;
  scopeKey?: string;
  callerId?: string;
  status?: DurableTaskStatus;
  limit?: number;
}

interface Row {
  id: string;
  kind: string;
  scope_key: string;
  instance_id: string;
  chat_id: string;
  thread_id: string;
  title: string;
  payload_json: string;
  caller_json: string;
  status: string;
  steps_json: string;
  result_summary: string | null;
  error: string | null;
  started_at: number | null;
  finished_at: number | null;
  created_at: number;
  updated_at: number;
}

function parseObject(text: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function parseCaller(text: string): DurableTaskCaller {
  const raw = parseObject(text);
  const caller: DurableTaskCaller = {
    id: typeof raw.id === "string" ? raw.id : null,
    name: typeof raw.name === "string" ? raw.name : "",
    isOwner: raw.isOwner === true,
    caps: Array.isArray(raw.caps) ? raw.caps.filter((c): c is string => typeof c === "string") : [],
  };
  if (raw.tools && typeof raw.tools === "object" && !Array.isArray(raw.tools)) {
    const rawMod = (raw.tools as { mod?: unknown }).mod;
    if (Array.isArray(rawMod)) {
      const mod = [...new Set(rawMod.filter((name): name is string => typeof name === "string" && name.length > 0))];
      if (mod.length) caller.tools = { mod };
    }
  }
  if (typeof raw.goalId === "string") caller.goalId = raw.goalId;
  if (typeof raw.jobId === "string") caller.jobId = raw.jobId;
  if (raw.untrustedInput === true) caller.untrustedInput = true;
  return caller;
}

function parseSteps(text: string): string[] {
  try {
    const value = JSON.parse(text) as unknown;
    return Array.isArray(value) ? value.filter((s): s is string => typeof s === "string") : [];
  } catch {
    return [];
  }
}

function toTask(row: Row): DurableTask {
  const payload = parseObject(row.payload_json);
  const noticePending = payload.noticePending === true;
  delete payload.noticePending;
  return {
    id: row.id,
    kind: (DURABLE_TASK_KINDS as readonly string[]).includes(row.kind) ? row.kind as DurableTaskKind : "background",
    scopeKey: row.scope_key,
    instanceId: row.instance_id,
    chatId: row.chat_id,
    threadId: row.thread_id || null,
    title: row.title,
    payload,
    caller: parseCaller(row.caller_json),
    status: (DURABLE_TASK_STATUSES as readonly string[]).includes(row.status) ? row.status as DurableTaskStatus : "failed",
    steps: parseSteps(row.steps_json),
    resultSummary: row.result_summary,
    error: row.error,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    noticePending,
  };
}

/**
 * `durable_tasks`: background tasks and sandbox jobs with their steps (DT-1, P6). A row is written when the
 * work starts and updated as it runs; after a restart a row that had not ended is marked `interrupted`, and its
 * chat is told once (`noticePending`). Nothing resumes in the middle.
 */
export class DurableTasksRepo {
  private readonly jobAttempt = new AsyncLocalStorage<{ id: string; token: string }>();

  constructor(private readonly db: Db) {}

  insert(task: NewDurableTask, now = Date.now()): DurableTask {
    const claim = task.kind === "sandbox_job" && this.jobAttempt.getStore();
    if (!claim) return this.insertRow(task, now);
    // The sandbox allocates its own id asynchronously. Bind it in the same commit as the job row.
    return this.db.transaction(() => {
      const row = this.insertRow(task, now);
      this.settleRerun(claim.id, task.id, now, claim.token);
      return row;
    })();
  }

  private insertRow(task: NewDurableTask, now: number): DurableTask {
    const row = this.db
      .query<Row, Record<string, string | number | null>>(
        `INSERT INTO durable_tasks (id, kind, scope_key, instance_id, chat_id, thread_id, title, payload_json, caller_json, status,
           steps_json, started_at, created_at, updated_at)
         VALUES ($id, $kind, $scope_key, $instance_id, $chat_id, $thread_id, $title, $payload_json, $caller_json, $status,
           $steps_json, $started_at, $now, $now) RETURNING *`,
      )
      .get({
        id: task.id,
        kind: task.kind,
        scope_key: task.scopeKey,
        instance_id: task.instanceId,
        chat_id: task.chatId,
        thread_id: task.threadId ?? "",
        title: task.title,
        payload_json: JSON.stringify(task.payload),
        caller_json: JSON.stringify(task.caller),
        status: task.status ?? "queued",
        started_at: task.startedAt ?? null,
        steps_json: JSON.stringify((task.steps ?? []).slice(-DURABLE_TASK_MAX_STEPS)),
        now,
      });
    if (!row) throw new Error("durable task was not saved");
    return toTask(row);
  }

  get(id: string): DurableTask | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM durable_tasks WHERE id = ?").get(id);
    return row ? toTask(row) : null;
  }

  update(id: string, patch: DurableTaskPatch, now = Date.now()): void {
    const sets: string[] = [];
    const params: Record<string, string | number | null> = { id, now };
    if (patch.status !== undefined) {
      sets.push("status = $status");
      params.status = patch.status;
    }
    const payload = patch.payload === undefined ? "payload_json" : "$payload";
    if (patch.payload !== undefined) params.payload = JSON.stringify(patch.payload);
    if (patch.pendingDelivery === null) {
      sets.push(`payload_json = json_remove(${payload}, '$.pendingDelivery')`);
    } else if (patch.pendingDelivery !== undefined) {
      sets.push(`payload_json = json_set(${payload}, '$.pendingDelivery', $delivery)`);
      params.delivery = patch.pendingDelivery;
    } else if (patch.payload !== undefined) {
      sets.push("payload_json = $payload");
    }
    if (patch.steps !== undefined) {
      sets.push("steps_json = $steps");
      params.steps = JSON.stringify(patch.steps.slice(-DURABLE_TASK_MAX_STEPS));
    }
    if (patch.resultSummary !== undefined) {
      sets.push("result_summary = $result_summary");
      params.result_summary = patch.resultSummary;
    }
    if (patch.error !== undefined) {
      sets.push("error = $error");
      params.error = patch.error;
    }
    if (patch.startedAt !== undefined) {
      sets.push("started_at = $started_at");
      params.started_at = patch.startedAt;
    }
    if (patch.finishedAt !== undefined) {
      sets.push("finished_at = $finished_at");
      params.finished_at = patch.finishedAt;
    }
    if (!sets.length) return;
    this.db.query(`UPDATE durable_tasks SET ${sets.join(", ")}, updated_at = $now WHERE id = $id`).run(params);
  }

  updateStatus(id: string, status: DurableTaskStatus, patch: Omit<DurableTaskPatch, "status"> = {}, now = Date.now()): void {
    this.update(id, { ...patch, status }, now);
  }

  /** Adds one step to a task's log, keeping the last `DURABLE_TASK_MAX_STEPS`. */
  appendStep(id: string, step: string, now = Date.now()): void {
    const row = this.db.query<{ steps_json: string }, [string]>("SELECT steps_json FROM durable_tasks WHERE id = ?").get(id);
    if (!row) return;
    this.update(id, { steps: [...parseSteps(row.steps_json), step] }, now);
  }

  /**
   * On startup: every task that had not ended (queued or running) was cut off by the stop. Marks each one
   * `interrupted`, with its notice still to send, and returns them.
   */
  markInterruptedRunning(now = Date.now()): DurableTask[] {
    return this.db.transaction(() => {
      // A claim waiting for authority has launched nothing. Legacy empty rerunAs and an in-flight
      // sandbox launch are ambiguous, so neither is safe to release automatically.
      this.db.run(`UPDATE durable_tasks SET payload_json = json_remove(payload_json, '$.rerunAttempt')
        WHERE status = 'interrupted' AND json_valid(payload_json)
          AND json_type(payload_json, '$.rerunAttempt') = 'text' AND json_type(payload_json, '$.rerunAs') IS NULL`);
      // Only boot promotes unfinished delivery to the retry queue. A live send may still be in flight.
      this.db.run(`UPDATE durable_tasks SET payload_json = json_set(payload_json, '$.noticePending', json('true'))
        WHERE kind = 'background' AND status IN ('done', 'failed') AND json_valid(payload_json)
          AND json_type(payload_json, '$.pendingDelivery') = 'text'`);
      const rows = this.db
        .query<Row, [string, string]>("SELECT * FROM durable_tasks WHERE status IN (?, ?) ORDER BY created_at")
        .all(OPEN_STATUSES[0]!, OPEN_STATUSES[1]!);
      const mark = this.db.query(
        `UPDATE durable_tasks SET status = 'interrupted', finished_at = $now, updated_at = $now,
           payload_json = json_set(CASE WHEN json_valid(payload_json) THEN payload_json ELSE '{}' END, '$.noticePending', json('true'))
         WHERE id = $id`,
      );
      for (const row of rows) mark.run({ id: row.id, now });
      return rows.map((row) => ({ ...toTask(row), status: "interrupted" as const, finishedAt: now, updatedAt: now, noticePending: true }));
    })();
  }

  /**
   * Interruption notices and saved results awaiting recovery, the oldest first, one page at a time: pass the last task of
   * a page as `after` to read the next one, so tasks still waiting for their channel never hide newer ones.
   */
  pendingNotices(limit = 50, after?: Pick<DurableTask, "createdAt" | "id">): DurableTask[] {
    return this.db
      .query<Row, [number, string, number]>(
        `SELECT * FROM durable_tasks WHERE (status = 'interrupted' OR (kind = 'background' AND status IN ('done', 'failed'))) AND json_valid(payload_json)
           AND json_extract(payload_json, '$.noticePending') = 1
           AND (created_at > ?1 OR (created_at = ?1 AND id > ?2))
         ORDER BY created_at, id LIMIT ?3`,
      )
      .all(after?.createdAt ?? -1, after?.id ?? "", Math.max(1, Math.floor(limit)))
      .map(toTask);
  }

  /** The interruption notice was sent (or will never be): it is not sent again. */
  noticeSent(id: string, now = Date.now()): void {
    this.db
      .query(
        `UPDATE durable_tasks SET payload_json = json_remove(payload_json, '$.noticePending', '$.pendingDelivery'), updated_at = ?
         WHERE id = ? AND json_valid(payload_json)`,
      )
      .run(now, id);
  }

  /**
   * Claims an interrupted task for one "Run again" press: true for the first claim only, so two presses never start
   * it twice. `rerunAs` names the new task once it started (or is released when it could not start).
   */
  claimRerun(id: string, now = Date.now(), token: string = crypto.randomUUID()): boolean {
    return this.db.query(
      `UPDATE durable_tasks SET payload_json = json_set(payload_json, '$.rerunAttempt', ?), updated_at = ?
       WHERE id = ? AND status = 'interrupted' AND json_valid(payload_json)
         AND json_type(payload_json, '$.rerunAs') IS NULL AND json_type(payload_json, '$.rerunAttempt') IS NULL`,
    ).run(token, now, id).changes > 0;
  }

  /** Bind the replacement row or schedule claim in the same SQLite transaction as its launch. */
  launchRerun(id: string, token: string, launch: () => string | null): string | null {
    return this.db.transaction(() => {
      if (this.get(id)?.payload.rerunAttempt !== token) return null;
      const started = launch();
      this.settleRerun(id, started, Date.now(), token);
      return started;
    })();
  }

  /** The process can start before its job row exists. Fence that interval before yielding to the launcher. */
  async launchJob(id: string, token: string, start: () => Promise<{ id: string }>): Promise<string | null> {
    const marked = this.db.query(
      `UPDATE durable_tasks SET payload_json = json_set(payload_json, '$.rerunAs', '')
       WHERE id = ? AND json_extract(payload_json, '$.rerunAttempt') = ? AND json_type(payload_json, '$.rerunAs') IS NULL`,
    ).run(id, token);
    if (!marked.changes) return null;
    const job = await this.jobAttempt.run({ id, token }, start);
    // A launcher without a durable store still returns its id.
    this.settleRerun(id, job.id, Date.now(), token);
    return job.id;
  }

  /** A delayed completion must never release another press or an already bound replacement. */
  settleRerun(id: string, rerunAs: string | null, now = Date.now(), token?: string): void {
    this.db.query(
      `UPDATE durable_tasks SET payload_json = CASE WHEN ?1 IS NULL
         THEN json_remove(payload_json, '$.rerunAttempt', '$.rerunAs')
         ELSE json_set(json_remove(payload_json, '$.rerunAttempt'), '$.rerunAs', ?1) END, updated_at = ?2
       WHERE id = ?3 AND json_valid(payload_json) AND json_type(payload_json, '$.rerunAttempt') = 'text'
         AND (?4 IS NULL OR json_extract(payload_json, '$.rerunAttempt') = ?4)`,
    ).run(rerunAs, now, id, token ?? null);
  }

  list(filter: DurableTaskFilter = {}): DurableTask[] {
    const where: string[] = [];
    const params: Record<string, string | number> = { limit: Math.min(500, Math.max(1, Math.floor(filter.limit ?? 100))) };
    if (filter.kind) {
      where.push("kind = $kind");
      params.kind = filter.kind;
    }
    if (filter.scopeKey) {
      where.push("scope_key = $scope_key");
      params.scope_key = filter.scopeKey;
    }
    if (filter.callerId !== undefined) {
      where.push("json_extract(caller_json, '$.id') = $caller_id");
      params.caller_id = filter.callerId;
    }
    if (filter.status) {
      where.push("status = $status");
      params.status = filter.status;
    }
    return this.db
      .query<Row, Record<string, string | number>>(
        `SELECT * FROM durable_tasks ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, rowid DESC LIMIT $limit`,
      )
      .all(params)
      .map(toTask);
  }

  /** Drops tasks that ended before `cutoffMs`; a task that has not ended is kept whatever its age. */
  pruneOlderThan(cutoffMs: number): number {
    return this.db
      .query("DELETE FROM durable_tasks WHERE status NOT IN ('queued', 'running') AND COALESCE(finished_at, updated_at) < ?")
      .run(cutoffMs).changes;
  }
}
