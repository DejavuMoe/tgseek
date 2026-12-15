/**
 * Sandbox records (SB-8, D10, D14, D15): what is written to `sandbox_runs` for every command, long-running job and
 * file sent, and who may read which rows. Output is redacted before it is split into the first and the last 4 KiB.
 */
import { capBytes, capBytesEnd, SANDBOX_RUN_COMMAND_CHARS, SANDBOX_RUN_OUTPUT_BYTES, type NewSandboxRun, type SandboxRun, type SandboxRunChanges, type SandboxRunFilter, type SandboxRunOrigin, type SandboxRunsRepo, type SandboxRunStatus } from "../db/repo/sandbox-runs";
import { redact } from "../logger";
import type { Scope } from "../scope";

/** The trusted facts of a run's context (a `ToolContext`), never what a model said. */
export interface RecordActor {
  caller: { id: string | null; isOwner: boolean };
  scope: Pick<Scope, "key">;
  goalId?: string;
  job?: { id: string };
  backgroundTaskId?: string;
}

/** A goal wakeup, a scheduled job, a background task, or a live turn. */
export function runOriginOf(actor: Pick<RecordActor, "goalId" | "job" | "backgroundTaskId">): SandboxRunOrigin {
  if (actor.goalId) return "goal";
  if (actor.job) return "job";
  if (actor.backgroundTaskId) return "bg";
  return "live";
}

/** The first and the last 4 KiB of already redacted text; the two parts never overlap. */
export function headTail(text: string, bytes = SANDBOX_RUN_OUTPUT_BYTES): { head: string; tail: string } {
  const head = capBytes(text, bytes);
  if (head.length >= text.length) return { head, tail: "" };
  return { head, tail: capBytesEnd(text.slice(head.length), bytes) };
}

/** Redacts the whole text first, so a protected value can never be split across the cut. */
export function scrubbed(text: string, scrub?: (text: string) => string): string {
  const out = redact(text);
  return scrub ? scrub(out) : out;
}

export interface CommandRecord {
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  limitExceeded?: string;
  durationMs: number;
  stdout: string;
  stderr: string;
  /** The caller stopped the command (`/stop`, a cancelled task) before it ended. */
  stopped?: boolean;
  /** The redacted real end of each stream when the output passed the budget (`ExecResult.recordTail`). */
  recordTail?: { stdout: string; stderr: string };
  /** The files the command created or changed in its workspace (`ExecResult.changes`). */
  changes?: SandboxRunChanges;
}

/** How a finished command is filed. */
export function commandStatus(r: Pick<CommandRecord, "exitCode" | "timedOut" | "limitExceeded" | "stopped">): SandboxRunStatus {
  if (r.stopped) return "cancelled";
  if (r.limitExceeded) return "limit";
  if (r.timedOut) return "timeout";
  return r.exitCode === 0 ? "done" : "failed";
}

function base(actor: RecordActor): Pick<NewSandboxRun, "scopeKey" | "callerId" | "callerIsOwner" | "runOrigin"> {
  return { scopeKey: actor.scope.key, callerId: actor.caller.id, callerIsOwner: actor.caller.isOwner, runOrigin: runOriginOf(actor) };
}

/** The bounded command line of a record. */
export function recordedCommand(command: string, scrub?: (text: string) => string): string {
  return scrubbed(command, scrub).slice(0, SANDBOX_RUN_COMMAND_CHARS);
}

/** Records one finished `sandbox_exec` command. */
export function recordCommand(
  repo: Pick<SandboxRunsRepo, "record"> | undefined,
  actor: RecordActor,
  r: CommandRecord,
  scrub?: (text: string) => string,
): SandboxRun | null {
  if (!repo) return null;
  const out = headTail(scrubbed(r.stdout, scrub));
  const err = headTail(scrubbed(r.stderr, scrub));
  // Output past the budget: the tail is the command's real end, redacted as a whole and only then cut (D14).
  if (r.recordTail) {
    out.tail = capBytesEnd(scrubbed(r.recordTail.stdout, scrub), SANDBOX_RUN_OUTPUT_BYTES);
    err.tail = capBytesEnd(scrubbed(r.recordTail.stderr, scrub), SANDBOX_RUN_OUTPUT_BYTES);
  }
  return repo.record({
    kind: "command",
    ...base(actor),
    command: recordedCommand(r.command, scrub),
    exitCode: r.timedOut || r.stopped ? null : r.exitCode,
    status: commandStatus(r),
    limitExceeded: r.stopped ? null : r.limitExceeded ?? null,
    durationMs: r.durationMs,
    stdoutHead: out.head,
    stdoutTail: out.tail,
    stderrHead: err.head,
    stderrTail: err.tail,
    // A file's name is the command's own data: scrubbed like its output before it is kept.
    ...(r.changes ? { changes: { ...r.changes, files: r.changes.files.map((f) => ({ ...f, path: scrubbed(f.path, scrub) })) } } : {}),
  });
}

/** Records a file the sandbox sent to the conversation (`sandbox_send_file`). */
export function recordArtifact(
  repo: Pick<SandboxRunsRepo, "record"> | undefined,
  actor: RecordActor,
  file: { path: string; bytes: number; ok: boolean },
  scrub?: (text: string) => string,
): SandboxRun | null {
  if (!repo) return null;
  const shown = recordedCommand(file.path, scrub);
  return repo.record({
    kind: "artifact",
    ...base(actor),
    command: `send ${shown}`,
    status: file.ok ? "done" : "failed",
    artifactPath: shown,
    artifactBytes: file.bytes,
  });
}

/** The trusted facts a reader of records is judged by (`sandbox_history`). */
export interface RecordReader {
  caller: { id: string | null; isOwner: boolean };
  scope: Pick<Scope, "key">;
  isOwnerDm: boolean;
}

/**
 * Who may read which sandbox records (D15, `AGENTS.md` invariant 3):
 * - an owner in their own direct chat: any run, with the filters they asked for;
 * - everyone else, an owner outside their own direct chat included (a group, another person's chat): only their own
 *   runs of this conversation. Nobody sees another person's run outside the owner's own direct chat, and an owner's
 *   runs elsewhere (their direct chat included) are never shown in another conversation.
 * Returns the filters to query with; `null` when the reader may read nothing (no id, or asking for someone else's
 * runs or another conversation).
 */
export function historyFilters(reader: RecordReader, asked: Omit<SandboxRunFilter, "limit" | "beforeId">): SandboxRunFilter[] | null {
  const { caller, scope } = reader;
  if (caller.isOwner && reader.isOwnerDm) return [{ ...asked }];
  if (caller.id === null) return null;
  if ((asked.scopeKey && asked.scopeKey !== scope.key) || (asked.callerId && asked.callerId !== caller.id)) return null;
  return [{ ...asked, scopeKey: scope.key, callerId: caller.id }];
}

/** Whether `reader` may see one given run (the same rule as `historyFilters`). */
export function mayReadRun(reader: RecordReader, run: Pick<SandboxRun, "scopeKey" | "callerId">): boolean {
  if (reader.caller.isOwner && reader.isOwnerDm) return true;
  if (reader.caller.id === null) return false;
  return run.scopeKey === reader.scope.key && run.callerId === reader.caller.id;
}

/** Reads the runs `reader` may see, newest first, merged across the allowed slices. */
export function readHistory(
  repo: Pick<SandboxRunsRepo, "list">,
  reader: RecordReader,
  asked: Omit<SandboxRunFilter, "limit" | "beforeId">,
  limit: number,
): SandboxRun[] {
  const filters = historyFilters(reader, asked);
  if (!filters) return [];
  const seen = new Map<number, SandboxRun>();
  for (const filter of filters) {
    for (const run of repo.list({ ...filter, limit })) if (mayReadRun(reader, run)) seen.set(run.id, run);
  }
  return [...seen.values()].sort((a, b) => b.id - a.id).slice(0, limit);
}
