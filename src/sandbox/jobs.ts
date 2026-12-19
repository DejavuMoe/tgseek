/**
 * Long-running sandbox jobs (SB-7, D12, D16).
 *
 * A job is an owner's command that may run for up to an hour beside ordinary commands, through the same launcher
 * and limits (`SandboxRunner.startJob`), with its output in `.jobs/<id>.log` of the owner workspace. At most two
 * run at a time. Only an owner starts one, and only from a live turn or the owner's own background task: never from
 * a goal wakeup, a scheduled job or work an event started. When a job ends, the chat that started it is told how it
 * ended with the last lines of its output. Every job is a `durable_tasks` row (DT-1: after a restart a job that was
 * running is interrupted, never resumed) and a `sandbox_runs` row (SB-8).
 */
import { randomBytes } from "node:crypto";
import type { ActionPort } from "../channels/action-port";
import type { DurableTask, DurableTasksRepo, DurableTaskStatus } from "../db/repo/durable-tasks";
import type { SandboxRunsRepo, SandboxRunStatus } from "../db/repo/sandbox-runs";
import { t, type Locale } from "../i18n";
import type { Logger } from "../logger";
import { mdText } from "../playbooks/util";
import { recordedCommand, runOriginOf, scrubbed } from "./records";
import {
  SANDBOX_JOB_TIMEOUT_MAX_SEC,
  SANDBOX_JOB_TIMEOUT_MIN_SEC,
  SandboxError,
  type SandboxActor,
  type SandboxJobExit,
  type SandboxJobProcess,
  type SandboxRunner,
} from "./runner";

export const SANDBOX_JOB_MAX_CONCURRENT = 2;
export const SANDBOX_JOB_TIMEOUT_DEFAULT_SEC = 600;
export { SANDBOX_JOB_TIMEOUT_MAX_SEC, SANDBOX_JOB_TIMEOUT_MIN_SEC };
export const SANDBOX_JOB_ID_RE = /^job_[0-9a-f]{8}$/;
/** Bytes of a log read back for a record (the first and the last 4 KiB) and for `sandbox_job_tail`. */
const RECORD_BYTES = 4096;
export const SANDBOX_JOB_TAIL_MAX_BYTES = 16_384;
/** Lines of output a chat notice carries, at most this many characters. */
const NOTICE_LINES = 15;
const NOTICE_CHARS = 1_500;
const MAX_FINISHED = 20;

/**
 * Who starts a job: the trusted context of a tool call (`ToolContext`). The marks of autonomous work are what D16
 * is judged by; a model never sets them.
 */
export interface JobActor extends SandboxActor {
  caller: SandboxActor["caller"] & { displayName?: string };
  goalId?: string;
  backgroundTaskId?: string;
  untrustedInput?: boolean;
  turn?: { threadId?: string };
}

export interface SandboxJobView {
  id: string;
  title: string;
  command: string;
  cwd: string | null;
  status: DurableTaskStatus;
  scopeKey: string;
  threadId: string | null;
  callerId: string | null;
  timeoutSec: number;
  outputPath: string;
  exitCode: number | null;
  limitExceeded: string | null;
  durationMs: number | null;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface SandboxJobInput {
  title: string;
  command: string;
  cwd?: string;
  timeoutSec?: number;
}

interface ActiveJob {
  view: SandboxJobView;
  proc?: SandboxJobProcess;
  runId: number | null;
}

export interface SandboxJobManagerDeps {
  runner: Pick<SandboxRunner, "canUse" | "startJob" | "jobLog"> & Partial<Pick<SandboxRunner, "pruneJobLogs">>;
  /** `durable_tasks` (DT-1). Without it jobs are kept in memory only (the in-image test). */
  tasks?: Pick<DurableTasksRepo, "insert" | "update" | "get" | "list">;
  /** `sandbox_runs` (SB-8). */
  runs?: Pick<SandboxRunsRepo, "record" | "update">;
  /** Where the end of a job is told. Without it nobody is told (the in-image test). */
  port?: Pick<ActionPort, "sendRichMarkdown" | "localeOf">;
  /** Extra scrubbing after `redact()` (the privacy guard). */
  scrub?: (text: string) => string;
  log?: Pick<Logger, "warn" | "info" | "debug">;
}

/**
 * Whether a caller may start a long-running job here (D12, D16). Used for the tool's visibility and checked again
 * when the job starts. Returns the reason when not.
 */
export function jobRefusal(actor: JobActor | undefined, runner: Pick<SandboxRunner, "canUse">): string | null {
  if (!actor) return runner.canUse() ? null : "The sandbox is disabled.";
  if (!actor.caller.isOwner) return "Long-running jobs are for owners only.";
  if (actor.goalId || actor.job || actor.untrustedInput) {
    return "A long-running job starts only from an owner's live turn or the owner's background task, never from a goal, a scheduled job or work an event started.";
  }
  if (!runner.canUse(actor)) return "The sandbox is disabled for this caller or conversation.";
  return null;
}

function statusOf(exit: SandboxJobExit): { task: DurableTaskStatus; run: SandboxRunStatus } {
  if (exit.stopped) return { task: "cancelled", run: "cancelled" };
  if (exit.limitExceeded) return { task: "failed", run: "limit" };
  if (exit.timedOut) return { task: "timeout", run: "timeout" };
  return exit.exitCode === 0 ? { task: "done", run: "done" } : { task: "failed", run: "failed" };
}

function viewOf(task: DurableTask): SandboxJobView {
  const p = task.payload;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    id: task.id,
    title: task.title,
    command: typeof p.command === "string" ? p.command : "",
    cwd: typeof p.cwd === "string" ? p.cwd : null,
    status: task.status,
    scopeKey: task.scopeKey,
    threadId: task.threadId,
    callerId: task.caller.id,
    timeoutSec: num(p.timeoutSec) ?? SANDBOX_JOB_TIMEOUT_DEFAULT_SEC,
    outputPath: typeof p.outputPath === "string" ? p.outputPath : "",
    exitCode: num(p.exitCode),
    limitExceeded: typeof p.limitExceeded === "string" ? p.limitExceeded : null,
    durationMs: num(p.durationMs),
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
  };
}

function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${s % 60} s`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

export class SandboxJobManager {
  private readonly active = new Map<string, ActiveJob>();
  /** Starts that passed the checks and are still being launched: they hold a slot. */
  private starting = 0;
  /** Those starts themselves, so a shutdown waits for them and stops what they launched (no job slips past it). */
  private readonly launches = new Set<Promise<unknown>>();
  private readonly finished: SandboxJobView[] = [];
  private closing = false;

  constructor(private readonly deps: SandboxJobManagerDeps) {}

  /** Reason the caller may not start a job here, or null. */
  refusal(actor?: JobActor): string | null {
    return jobRefusal(actor, this.deps.runner);
  }

  get running(): number {
    return this.active.size + this.starting;
  }

  /**
   * Starts a job. Throws `SandboxError` when the caller may not (D16), when two jobs already run, or when the
   * runner refuses the command. The job's record says who started it and where.
   */
  async start(input: SandboxJobInput, actor?: JobActor): Promise<SandboxJobView> {
    if (this.closing) throw new SandboxError("The service is shutting down; a job cannot be started.");
    const refused = this.refusal(actor);
    if (refused) throw new SandboxError(refused);
    if (this.running >= SANDBOX_JOB_MAX_CONCURRENT) {
      throw new SandboxError(`${SANDBOX_JOB_MAX_CONCURRENT} long-running jobs are already running; wait for one to end or stop one.`);
    }
    const title = this.clean(input.title).trim().slice(0, 120) || "job";
    const timeoutSec = Math.min(SANDBOX_JOB_TIMEOUT_MAX_SEC, Math.max(SANDBOX_JOB_TIMEOUT_MIN_SEC, Math.floor(input.timeoutSec ?? SANDBOX_JOB_TIMEOUT_DEFAULT_SEC)));
    let id: string;
    do {
      id = `job_${randomBytes(4).toString("hex")}`;
    } while (this.active.has(id) || this.deps.tasks?.get(id));
    this.starting++;
    let proc: SandboxJobProcess | null;
    const startedAt = Date.now();
    // The launch, and when a shutdown began meanwhile, the stop of what it launched: a shutdown waits for all of it,
    // so no job slips past it, and such a job is never recorded as started.
    const launch = (async () => {
      const launched = await this.deps.runner.startJob(input.command, { jobId: id, cwd: input.cwd, timeoutSec }, actor);
      if (!this.closing) return launched;
      launched.stop();
      await launched.done.catch(() => undefined);
      return null;
    })();
    this.launches.add(launch);
    try {
      proc = await launch;
    } finally {
      this.launches.delete(launch);
      this.starting--;
    }
    if (proc && this.closing) {
      proc.stop();
      proc = null;
    }
    if (!proc) throw new SandboxError("The service is shutting down; a job cannot be started.");
    const scope = actor?.scope;
    const view: SandboxJobView = {
      id,
      title,
      command: recordedCommand(input.command, this.deps.scrub),
      cwd: input.cwd ?? null,
      status: "running",
      scopeKey: scope?.key ?? "",
      threadId: actor?.turn?.threadId ?? null,
      callerId: actor?.caller.id ?? null,
      timeoutSec,
      outputPath: proc.logPath,
      exitCode: null,
      limitExceeded: null,
      durationMs: null,
      startedAt,
      finishedAt: null,
    };
    const entry: ActiveJob = { view, proc, runId: null };
    this.active.set(id, entry);
    // Run again after a restart (DT-1) only with the exact command: kept only when redaction leaves it unchanged
    // (so no protected value is ever stored), never the redacted or shortened text shown in records.
    const exact = scrubbed(input.command, this.deps.scrub) === input.command ? input.command : null;
    try {
      if (scope && this.deps.tasks) {
        this.deps.tasks.insert({
          id,
          kind: "sandbox_job",
          scopeKey: scope.key,
          instanceId: scope.instanceId,
          chatId: scope.chatId,
          threadId: view.threadId,
          title,
          // `command` is what is shown (redacted and bounded); `rerunCommand` what "Run again" runs, when exact.
          payload: { command: view.command, ...(exact !== null ? { rerunCommand: exact } : {}), cwd: view.cwd, timeoutSec, outputPath: proc.logPath },
          steps: [this.stepText(`started (time limit ${timeoutSec} s)`)],
          caller: {
            id: actor!.caller.id,
            name: this.clean(actor!.caller.displayName ?? ""),
            isOwner: actor!.caller.isOwner,
            caps: [...actor!.caller.caps],
          },
          status: "running",
          startedAt,
        });
      }
      if (actor && this.deps.runs) {
        entry.runId = this.deps.runs.record({
          kind: "job",
          scopeKey: actor.scope.key,
          callerId: actor.caller.id,
          callerIsOwner: actor.caller.isOwner,
          runOrigin: runOriginOf(actor),
          command: view.command,
          status: "running",
          jobId: id,
        }).id;
      }
    } catch (err) {
      this.deps.log?.warn("recording a sandbox job failed", { jobId: id, err });
    }
    void proc.done.then((exit) => this.ended(entry, exit), (err) => {
      this.deps.log?.warn("sandbox job ended abnormally", { jobId: id, err });
      this.ended(entry, { exitCode: null, timedOut: false, stopped: false, durationMs: Date.now() - startedAt });
    });
    return { ...view };
  }

  /**
   * Daily housekeeping: removes the logs of jobs whose record is gone (kept 30 days after the job ended). A job that
   * is running or still has its row keeps its log. Without stored jobs nothing is removed.
   */
  pruneLogs(now = Date.now()): number {
    const { tasks, runner } = this.deps;
    if (!tasks || !runner.pruneJobLogs) return 0;
    return runner.pruneJobLogs((id) => this.active.has(id) || tasks.get(id) !== null, now);
  }

  /** A job as `reader` may see it (owner in their direct chat: any; elsewhere only their own jobs of this conversation). */
  get(id: string, reader?: Pick<JobActor, "caller" | "scope" | "isOwnerDm">): SandboxJobView | null {
    if (!SANDBOX_JOB_ID_RE.test(id)) return null;
    const live = this.active.get(id)?.view;
    const stored = live ?? this.finished.find((job) => job.id === id) ?? (() => {
      const task = this.deps.tasks?.get(id);
      return task && task.kind === "sandbox_job" ? viewOf(task) : null;
    })();
    if (!stored || !this.mayRead(reader, stored)) return null;
    return { ...stored };
  }

  /** Running jobs first, then recent ones, as `reader` may see them. */
  list(reader?: Pick<JobActor, "caller" | "scope" | "isOwnerDm">, limit = 20): SandboxJobView[] {
    const running = [...this.active.values()].map((job) => ({ ...job.view }));
    const ids = new Set(running.map((job) => job.id));
    const recent = this.deps.tasks
      ? this.deps.tasks.list({
        kind: "sandbox_job", limit: Math.max(100, limit),
        ...(reader && !reader.isOwnerDm && reader.caller.id !== null ? { scopeKey: reader.scope.key, callerId: reader.caller.id } : {}),
      }).map(viewOf)
      : [...this.finished].reverse();
    return [...running, ...recent.filter((job) => !ids.has(job.id))]
      .filter((job) => this.mayRead(reader, job))
      .slice(0, limit);
  }

  /** The redacted end of a job's output. */
  tail(id: string, maxBytes: number, reader?: Pick<JobActor, "caller" | "scope" | "isOwnerDm">): (SandboxJobView & { output: string; outputBytes: number }) | null {
    const job = this.get(id, reader);
    if (!job) return null;
    const bytes = Math.min(SANDBOX_JOB_TAIL_MAX_BYTES, Math.max(256, Math.floor(maxBytes)));
    const log = this.deps.runner.jobLog(id, 0, bytes);
    const durationMs = job.status === "running" && job.startedAt ? Date.now() - job.startedAt : job.durationMs;
    return { ...job, durationMs, output: log ? this.clean(log.tail) : "", outputBytes: log?.size ?? 0 };
  }

  /** Stops a running job and everything it started. False when it is not running (or not the reader's to see). */
  stop(id: string, reader?: Pick<JobActor, "caller" | "scope" | "isOwnerDm">): boolean {
    const entry = this.active.get(id);
    if (!entry || !this.mayRead(reader, entry.view)) return false;
    entry.proc?.stop();
    return true;
  }

  /**
   * Shutdown: ends every job without recording an outcome, so the rows stay `running` and the next start marks
   * them interrupted and tells their chats (P6).
   */
  async shutdown(): Promise<void> {
    this.closing = true;
    // Starts still launching: each stops what it launched once it returns (see `start`).
    await Promise.allSettled([...this.launches]);
    const jobs = [...this.active.values()];
    for (const job of jobs) job.proc?.stop();
    await Promise.allSettled(jobs.map((job) => job.proc?.done));
  }

  private mayRead(reader: Pick<JobActor, "caller" | "scope" | "isOwnerDm"> | undefined, job: Pick<SandboxJobView, "scopeKey" | "callerId">): boolean {
    // The rule of the records (D15, `mayReadRun`): any job in the owner's own direct chat, elsewhere only the
    // reader's own jobs of this conversation. No reader: the console, behind the admin session.
    if (!reader) return true;
    if (!reader.caller.isOwner) return false;
    if (reader.isOwnerDm) return true;
    return reader.caller.id !== null && job.scopeKey === reader.scope.key && job.callerId === reader.caller.id;
  }

  private clean(text: string): string {
    return this.deps.scrub ? this.deps.scrub(text) : text;
  }

  /** One line of a job's step log (DT-1), redacted and bounded like a background task's. */
  private stepText(text: string): string {
    return scrubbed(text, this.deps.scrub).slice(0, 160);
  }

  private ended(entry: ActiveJob, exit: SandboxJobExit): void {
    const { view } = entry;
    this.active.delete(view.id);
    if (this.closing) return;
    const status = statusOf(exit);
    const finishedAt = Date.now();
    Object.assign(view, {
      status: status.task,
      exitCode: exit.exitCode,
      limitExceeded: exit.limitExceeded ?? null,
      durationMs: exit.durationMs,
      finishedAt,
    });
    this.finished.push({ ...view });
    if (this.finished.length > MAX_FINISHED) this.finished.shift();
    const log = this.deps.runner.jobLog(view.id, RECORD_BYTES, RECORD_BYTES);
    // The log is one stream of stdout and stderr: recorded as stdout, the first and the last 4 KiB (D14).
    const head = log ? this.clean(log.head) : "";
    const tail = log ? this.clean(log.tail) : "";
    const how = exit.logFailed ? "log write failed" : exit.stopped ? "stopped"
      : exit.limitExceeded ? `stopped at the ${exit.limitExceeded} limit`
      : exit.timedOut ? "timed out"
      : exit.exitCode === 0 ? "finished (exit 0)" : `failed (exit ${exit.exitCode ?? "none"})`;
    try {
      const task = this.deps.tasks?.get(view.id);
      if (task) {
        this.deps.tasks!.update(view.id, {
          status: status.task,
          steps: [...task.steps, this.stepText(`${how} after ${formatDuration(exit.durationMs)}`)],
          finishedAt,
          resultSummary: exit.notice ? this.clean(exit.notice).slice(0, 2_000) : null,
          error: status.task === "done" ? null : status.run,
          // The outcome beside the command, for the console and `sandbox_job_list`.
          payload: { ...task.payload, exitCode: exit.exitCode, limitExceeded: exit.limitExceeded ?? null, durationMs: exit.durationMs },
        });
      }
      if (entry.runId !== null) {
        this.deps.runs?.update(entry.runId, {
          status: status.run,
          exitCode: exit.exitCode,
          limitExceeded: exit.limitExceeded ?? null,
          durationMs: exit.durationMs,
          stdoutHead: head,
          stdoutTail: tail,
        });
      }
    } catch (err) {
      this.deps.log?.warn("recording the end of a sandbox job failed", { jobId: view.id, err });
    }
    // The end of the output for the notice: read on its own, so a short log is not lost between head and tail.
    const last = this.deps.runner.jobLog(view.id, 0, NOTICE_CHARS * 4)?.tail ?? "";
    void this.notify(view, last).catch((err) => this.deps.log?.warn("sandbox job notice failed", { jobId: view.id, err }));
  }

  private async notify(view: SandboxJobView, tail: string): Promise<void> {
    const port = this.deps.port;
    if (!port || !view.scopeKey) return;
    const locale: Locale = port.localeOf(view.scopeKey);
    const heading = t(locale, view.status === "done" ? "chat.sandboxJob.done" : view.status === "timeout" ? "chat.sandboxJob.timeout"
      : view.status === "cancelled" ? "chat.sandboxJob.stopped" : view.limitExceeded ? "chat.sandboxJob.limit" : "chat.sandboxJob.failed");
    const lines = [`**${heading}** \`${view.id}\` · ${mdText(this.clean(view.title))}`];
    const facts = [
      view.exitCode !== null ? t(locale, "chat.sandboxJob.exitCode", { code: view.exitCode }) : null,
      view.limitExceeded ? t(locale, "chat.sandboxJob.limitName", { limit: view.limitExceeded }) : null,
      t(locale, "chat.sandboxJob.duration", { duration: formatDuration(view.durationMs ?? 0) }),
    ].filter(Boolean);
    lines.push(facts.join(" · "));
    const last = this.clean(tail).split("\n").filter((line, i, all) => line.trim() || i < all.length - 1).slice(-NOTICE_LINES).join("\n").slice(-NOTICE_CHARS).trim();
    if (last) lines.push(`${t(locale, "chat.sandboxJob.lastLines")}\n\`\`\`\n${last.replaceAll("```", "ʼʼʼ")}\n\`\`\``);
    else lines.push(t(locale, "chat.sandboxJob.noOutput"));
    await port.sendRichMarkdown(view.scopeKey, lines.join("\n\n"), view.threadId ? { threadId: view.threadId } : {});
  }
}
