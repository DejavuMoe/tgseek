import { redact } from "../../logger";
import type { Db } from "../client";

export const SANDBOX_RUN_KINDS = ["command", "job", "artifact"] as const;
export type SandboxRunKind = (typeof SANDBOX_RUN_KINDS)[number];

/** Whether the run happened in a live turn or in autonomous work (a goal wakeup, a scheduled job, a background task). */
export const SANDBOX_RUN_ORIGINS = ["live", "goal", "job", "bg"] as const;
export type SandboxRunOrigin = (typeof SANDBOX_RUN_ORIGINS)[number];

export const SANDBOX_RUN_STATUSES = ["running", "done", "failed", "timeout", "limit", "cancelled", "interrupted"] as const;
export type SandboxRunStatus = (typeof SANDBOX_RUN_STATUSES)[number];

/** D14: the first and the last 4 KiB of each output stream are kept. */
export const SANDBOX_RUN_OUTPUT_BYTES = 4096;
/** The command line kept, in characters. */
export const SANDBOX_RUN_COMMAND_CHARS = 2048;
/** DU-51: the files a command created or changed that a record lists; the rest is counted. */
export const SANDBOX_RUN_CHANGED_FILES = 50;
/** A listed file's path, in characters. */
export const SANDBOX_RUN_PATH_CHARS = 512;
/** D14: records are kept 30 days. */
export const SANDBOX_RUN_RETENTION_MS = 30 * 86_400_000;

/** One file a command left behind: where (relative to the workspace), how big, and whether it is new. */
export interface SandboxFileChange {
  path: string;
  bytes: number;
  change: "created" | "changed";
}

/** DU-51: what a command created or changed in its workspace. `unknown`: the workspace held too many files to compare. */
export interface SandboxRunChanges {
  files: SandboxFileChange[];
  /** Changed files beyond the listed ones. */
  more: number;
  unknown?: boolean;
}

export interface SandboxRun {
  id: number;
  kind: SandboxRunKind;
  scopeKey: string;
  callerId: string | null;
  callerIsOwner: boolean;
  runOrigin: SandboxRunOrigin;
  command: string;
  exitCode: number | null;
  status: SandboxRunStatus;
  limitExceeded: string | null;
  durationMs: number;
  stdoutHead: string;
  stdoutTail: string;
  stderrHead: string;
  stderrTail: string;
  artifactPath: string | null;
  artifactBytes: number | null;
  jobId: string | null;
  /** Null for a record without the comparison: a job, a file sent, a record made before schema v12. */
  changes: SandboxRunChanges | null;
  createdAt: number;
}

/**
 * A run to record. The recorder (`src/sandbox/records.ts`) redacts and splits output into head and tail; the
 * repository redacts once more and bounds every text field.
 */
export interface NewSandboxRun {
  kind: SandboxRunKind;
  scopeKey: string;
  callerId: string | null;
  callerIsOwner: boolean;
  runOrigin: SandboxRunOrigin;
  command: string;
  exitCode?: number | null;
  status: SandboxRunStatus;
  limitExceeded?: string | null;
  durationMs?: number;
  stdoutHead?: string;
  stdoutTail?: string;
  stderrHead?: string;
  stderrTail?: string;
  artifactPath?: string | null;
  artifactBytes?: number | null;
  jobId?: string | null;
  changes?: SandboxRunChanges | null;
}

export type SandboxRunPatch = Partial<Pick<NewSandboxRun, "exitCode" | "status" | "limitExceeded" | "durationMs" | "stdoutHead" | "stdoutTail" | "stderrHead" | "stderrTail">>;

export interface SandboxRunFilter {
  scopeKey?: string;
  callerId?: string;
  kind?: SandboxRunKind;
  status?: SandboxRunStatus;
  runOrigin?: SandboxRunOrigin;
  /** Only runs created at or after this time (epoch ms). */
  since?: number;
  /** Only runs created before this id (paging, newest first). */
  beforeId?: number;
  limit?: number;
}

interface Row {
  id: number;
  kind: string;
  scope_key: string;
  caller_id: string | null;
  caller_is_owner: number;
  run_origin: string;
  command: string;
  exit_code: number | null;
  status: string;
  limit_exceeded: string | null;
  duration_ms: number;
  stdout_head: string;
  stdout_tail: string;
  stderr_head: string;
  stderr_tail: string;
  artifact_path: string | null;
  artifact_bytes: number | null;
  job_id: string | null;
  changes_json: string;
  created_at: number;
}

/** At most `max` bytes of UTF-8, cut at a character boundary. */
export function capBytes(text: string, max: number): string {
  if (Buffer.byteLength(text, "utf8") <= max) return text;
  const bytes = Buffer.from(text, "utf8");
  let end = max;
  // Step back over continuation bytes so no character is cut in half.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

/** The last `max` bytes of UTF-8, starting at a character boundary. */
export function capBytesEnd(text: string, max: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= max) return text;
  let start = bytes.length - max;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
}

/** Redacted again here (the recorder already did), then bounded: nothing reaches the table unredacted or unbounded. */
const out = (text: string | undefined) => capBytes(redact(text ?? ""), SANDBOX_RUN_OUTPUT_BYTES);
const outEnd = (text: string | undefined) => capBytesEnd(redact(text ?? ""), SANDBOX_RUN_OUTPUT_BYTES);
const pick = <T extends string>(value: string, allowed: readonly T[], fallback: T): T => (allowed as readonly string[]).includes(value) ? value as T : fallback;

/** The stored form of a record's changes: paths redacted and bounded, the list bounded, nothing else kept. */
function changesJson(changes: SandboxRunChanges | null | undefined): string {
  if (!changes) return "{}";
  const files = changes.files.slice(0, SANDBOX_RUN_CHANGED_FILES).map((f) => ({
    // A name may hold anything: control characters would let it pass for another line where the list is shown.
    path: redact(f.path).replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, SANDBOX_RUN_PATH_CHARS),
    bytes: Math.max(0, Math.round(f.bytes)),
    change: f.change === "created" ? "created" : "changed",
  }));
  const more = Math.max(0, Math.round(changes.more)) + Math.max(0, changes.files.length - files.length);
  return JSON.stringify({ files, more, ...(changes.unknown ? { unknown: true } : {}) });
}

function parseChanges(text: string): SandboxRunChanges | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || !Array.isArray((value as { files?: unknown }).files)) return null;
  const raw = value as { files: unknown[]; more?: unknown; unknown?: unknown };
  const files: SandboxFileChange[] = [];
  for (const f of raw.files.slice(0, SANDBOX_RUN_CHANGED_FILES)) {
    if (typeof f !== "object" || f === null) continue;
    const { path, bytes, change } = f as { path?: unknown; bytes?: unknown; change?: unknown };
    if (typeof path !== "string" || !path) continue;
    files.push({ path, bytes: typeof bytes === "number" && Number.isFinite(bytes) ? bytes : 0, change: change === "created" ? "created" : "changed" });
  }
  return { files, more: typeof raw.more === "number" && Number.isFinite(raw.more) ? Math.max(0, raw.more) : 0, ...(raw.unknown === true ? { unknown: true } : {}) };
}

function toRun(row: Row): SandboxRun {
  return {
    id: row.id,
    kind: pick(row.kind, SANDBOX_RUN_KINDS, "command"),
    scopeKey: row.scope_key,
    callerId: row.caller_id,
    callerIsOwner: row.caller_is_owner === 1,
    runOrigin: pick(row.run_origin, SANDBOX_RUN_ORIGINS, "live"),
    command: row.command,
    exitCode: row.exit_code,
    status: pick(row.status, SANDBOX_RUN_STATUSES, "failed"),
    limitExceeded: row.limit_exceeded,
    durationMs: row.duration_ms,
    stdoutHead: row.stdout_head,
    stdoutTail: row.stdout_tail,
    stderrHead: row.stderr_head,
    stderrTail: row.stderr_tail,
    artifactPath: row.artifact_path,
    artifactBytes: row.artifact_bytes,
    jobId: row.job_id,
    changes: parseChanges(row.changes_json),
    createdAt: row.created_at,
  };
}

/**
 * `sandbox_runs`: one row per sandbox command, long-running job and file sent (SB-8, D10, D14). Who may read
 * which rows is decided by the caller (`sandbox_history`, the console), never here.
 */
export class SandboxRunsRepo {
  constructor(private readonly db: Db) {}

  record(run: NewSandboxRun, now = Date.now()): SandboxRun {
    const row = this.db
      .query<Row, Record<string, string | number | null>>(
        `INSERT INTO sandbox_runs (kind, scope_key, caller_id, caller_is_owner, run_origin, command, exit_code, status, limit_exceeded,
           duration_ms, stdout_head, stdout_tail, stderr_head, stderr_tail, artifact_path, artifact_bytes, job_id, changes_json, created_at)
         VALUES ($kind, $scope_key, $caller_id, $caller_is_owner, $run_origin, $command, $exit_code, $status, $limit_exceeded,
           $duration_ms, $stdout_head, $stdout_tail, $stderr_head, $stderr_tail, $artifact_path, $artifact_bytes, $job_id, $changes_json, $now) RETURNING *`,
      )
      .get({
        kind: run.kind,
        scope_key: run.scopeKey,
        caller_id: run.callerId,
        caller_is_owner: run.callerIsOwner ? 1 : 0,
        run_origin: run.runOrigin,
        command: redact(run.command).slice(0, SANDBOX_RUN_COMMAND_CHARS),
        exit_code: run.exitCode ?? null,
        status: run.status,
        limit_exceeded: run.limitExceeded ?? null,
        duration_ms: Math.max(0, Math.round(run.durationMs ?? 0)),
        stdout_head: out(run.stdoutHead),
        stdout_tail: outEnd(run.stdoutTail),
        stderr_head: out(run.stderrHead),
        stderr_tail: outEnd(run.stderrTail),
        artifact_path: run.artifactPath ? redact(run.artifactPath).slice(0, 1024) : null,
        artifact_bytes: run.artifactBytes ?? null,
        job_id: run.jobId ?? null,
        changes_json: changesJson(run.changes),
        now,
      });
    if (!row) throw new Error("sandbox run was not saved");
    return toRun(row);
  }

  /** Updates a job's row when it ends. */
  update(id: number, patch: SandboxRunPatch): void {
    const sets: string[] = [];
    const params: Record<string, string | number | null> = { id };
    const set = (column: string, value: string | number | null) => {
      sets.push(`${column} = $${column}`);
      params[column] = value;
    };
    if (patch.exitCode !== undefined) set("exit_code", patch.exitCode);
    if (patch.status !== undefined) set("status", patch.status);
    if (patch.limitExceeded !== undefined) set("limit_exceeded", patch.limitExceeded);
    if (patch.durationMs !== undefined) set("duration_ms", Math.max(0, Math.round(patch.durationMs)));
    if (patch.stdoutHead !== undefined) set("stdout_head", out(patch.stdoutHead));
    if (patch.stdoutTail !== undefined) set("stdout_tail", outEnd(patch.stdoutTail));
    if (patch.stderrHead !== undefined) set("stderr_head", out(patch.stderrHead));
    if (patch.stderrTail !== undefined) set("stderr_tail", outEnd(patch.stderrTail));
    if (!sets.length) return;
    this.db.query(`UPDATE sandbox_runs SET ${sets.join(", ")} WHERE id = $id`).run(params);
  }

  get(id: number): SandboxRun | null {
    const row = this.db.query<Row, [number]>("SELECT * FROM sandbox_runs WHERE id = ?").get(id);
    return row ? toRun(row) : null;
  }

  /** The job row of a long-running job. */
  byJob(jobId: string): SandboxRun | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM sandbox_runs WHERE job_id = ? AND kind = 'job' ORDER BY id DESC LIMIT 1").get(jobId);
    return row ? toRun(row) : null;
  }

  /** Newest first. */
  list(filter: SandboxRunFilter = {}): SandboxRun[] {
    const where: string[] = [];
    const params: Record<string, string | number> = { limit: Math.min(500, Math.max(1, Math.floor(filter.limit ?? 50))) };
    const add = (clause: string, key: string, value: string | number) => {
      where.push(clause);
      params[key] = value;
    };
    if (filter.scopeKey) add("scope_key = $scope_key", "scope_key", filter.scopeKey);
    if (filter.callerId) add("caller_id = $caller_id", "caller_id", filter.callerId);
    if (filter.kind) add("kind = $kind", "kind", filter.kind);
    if (filter.status) add("status = $status", "status", filter.status);
    if (filter.runOrigin) add("run_origin = $run_origin", "run_origin", filter.runOrigin);
    if (filter.since !== undefined) add("created_at >= $since", "since", filter.since);
    if (filter.beforeId !== undefined) add("id < $before_id", "before_id", filter.beforeId);
    return this.db
      .query<Row, Record<string, string | number>>(
        `SELECT * FROM sandbox_runs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT $limit`,
      )
      .all(params)
      .map(toRun);
  }

  /** Job rows still marked running (after a restart they were interrupted). */
  markRunningInterrupted(): number {
    return this.db.query("UPDATE sandbox_runs SET status = 'interrupted' WHERE status = 'running'").run().changes;
  }

  /** D14: drops runs recorded before `cutoffMs`. */
  pruneOlderThan(cutoffMs: number): number {
    return this.db.query("DELETE FROM sandbox_runs WHERE created_at < ?").run(cutoffMs).changes;
  }
}
