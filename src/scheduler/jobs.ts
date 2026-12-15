import { Cron } from "croner";
import type { OwnerDirectory } from "../auth";
import type { ActionPort } from "../channels/action-port";
import { escapeHtml } from "../format/html";
import { chatLocale, defaultLocale, errorParam, msg, t, td, type Param } from "../i18n";
import { PlaybookRegistry, TemplateUnavailableError } from "../playbooks/types";
import { paramText } from "../playbooks/util";
import type { Repos } from "../db/repo";
import type { JobPatch, NewJob, ScheduledJob } from "../db/repo/jobs";
import type { Logger } from "../logger";
import type { TaskTracker } from "../util/tasks";
import { type CurfewAction, type JobOutcome, JobPermanentError, type JobRunner } from "./job-runner";
import { ACTIVE_CHAT_CHECK_CRON, CRON_OPTIONS, CurfewLockedError, dailyCron, inDailyWindow } from "./schedule";

export { CurfewLockedError };

/** A run may take at most this long (LLM calls, fetches) before it is aborted. */
export const JOB_TIMEOUT_MS = 5 * 60_000;
/** Playbooks page through every repository and may run a 12-round analysis loop. */
export const PLAYBOOK_TIMEOUT_MS = 15 * 60_000;
/** Consecutive failures after which a job pauses itself and the owner is told. */
export const MAX_CONSECUTIVE_FAILURES = 5;
/** A one-shot job missed while the bot was down still runs if it is at most this late. */
export const MISSED_ONE_SHOT_GRACE_MS = 6 * 3_600_000;

/** How often curfews that should have lifted their lock are looked at. */
export const CURFEW_RETRY_CHECK_MS = 60_000;
/** The waits before a failed unlock is tried again; the last one repeats. */
export const CURFEW_RETRY_DELAYS_MS: readonly number[] = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];

/** Job lifecycle operations offered to tools (`job_manage`). */
export interface JobControl {
  create(job: NewJob): ScheduledJob;
  /** Changes a job in place and reschedules it (§7.8.1). Throws `CurfewLockedError` for a curfew whose lock cannot be lifted first. */
  update(id: string, patch: JobPatch): Promise<ScheduledJob | null>;
  setEnabled(id: string, enabled: boolean): Promise<ScheduledJob | null>;
  /** Throws `CurfewLockedError` for a curfew whose lock cannot be lifted first. */
  remove(id: string): Promise<boolean>;
  runNow(id: string): boolean;
  nextRun(id: string): number | null;
}

export interface JobSchedulerDeps {
  repos: Repos;
  playbooks?: PlaybookRegistry;
  runner: Pick<JobRunner, "run">;
  port: Pick<ActionPort, "sendHtml">;
  /** Owners are told when a job pauses itself. */
  owners: Pick<OwnerDirectory, "dmScopes">;
  tasks: TaskTracker;
  timeZone: string;
  shutdown: AbortSignal;
  log: Logger;
  now?: () => number;
}

/**
 * Drives `scheduled_jobs` with croner (§7.8): cron jobs, one-shot jobs, the
 * curfew's two daily edges and the cold-group check. Runs execute as tracked
 * background tasks (graceful shutdown waits for them), never overlap per job,
 * and failures are counted until the job pauses itself.
 */
export class JobScheduler implements JobControl {
  private readonly crons = new Map<string, Cron[]>();
  private readonly running = new Map<string, AbortController>();
  /** Resolves when the run of a job that is in progress has ended. */
  private readonly ended = new Map<string, Promise<void>>();
  private readonly now: () => number;
  /** Curfews whose unlock failed: how often, and when to try again. Not stored: after a restart the first look tries at once. */
  private readonly unlockRetries = new Map<string, { failures: number; nextAt: number }>();
  private retryTimer?: ReturnType<typeof setInterval>;
  private started = false;
  /** Stopped after having run: what fails from here on fails because the service is going down. */
  private stopped = false;

  constructor(private readonly deps: JobSchedulerDeps) {
    this.now = deps.now ?? Date.now;
  }

  private unsubscribe?: () => void;

  start(): void {
    if (this.started) return;
    this.unsubscribe = this.deps.playbooks?.onChange((id) => {
      for (const job of this.deps.repos.jobs.listEnabled()) if (job.playbookId === id) this.schedule(job);
    });
    this.started = true;
    this.stopped = false;
    const jobs = this.deps.repos.jobs.listEnabled();
    for (const job of jobs) this.schedule(job);
    this.retryTimer = setInterval(() => this.retryUnlocks(), CURFEW_RETRY_CHECK_MS);
    this.retryTimer.unref?.();
    // A curfew that was paused while the platform refused the unlock is not scheduled: it is looked at here.
    this.retryUnlocks();
    this.deps.log.info("job scheduler started", { jobs: jobs.length });
  }

  stop(): void {
    if (this.started) this.stopped = true;
    this.started = false;
    this.unsubscribe?.();
    if (this.retryTimer) clearInterval(this.retryTimer);
    this.retryTimer = undefined;
    for (const id of [...this.crons.keys()]) this.unschedule(id);
  }

  // ---- JobControl -------------------------------------------------------------

  create(input: NewJob): ScheduledJob {
    const job = this.deps.repos.jobs.create(input);
    this.schedule(job);
    return job;
  }

  async update(id: string, patch: JobPatch): Promise<ScheduledJob | null> {
    const before = this.deps.repos.jobs.get(id);
    if (!before) return null;
    const moved = patch.scopeKey !== undefined && patch.scopeKey !== before.scopeKey;
    // A curfew that moves or changes its window first lifts the lock it holds.
    if (before.jobKind === "mod_curfew" && (moved || patch.params !== undefined)) {
      this.unschedule(id);
      await this.releaseIdle(id);
      this.refuseWhileLocked(id);
    }
    const after = this.deps.repos.jobs.update(id, moved && patch.state === undefined ? { ...patch, state: {} } : patch);
    const paramsOnly = before.jobKind === "playbook" && patch.params !== undefined && Object.keys(patch).length === 1;
    if (after && !paramsOnly) this.schedule(after);
    return after;
  }

  async setEnabled(id: string, enabled: boolean): Promise<ScheduledJob | null> {
    const job = this.deps.repos.jobs.get(id);
    if (!job) return null;
    if (!enabled) {
      this.unschedule(id);
      this.deps.repos.jobs.setEnabled(id, false);
      await this.releaseCurfew(job);
    } else {
      this.deps.repos.jobs.setEnabled(id, true);
      const fresh = this.deps.repos.jobs.get(id);
      if (fresh) this.schedule(fresh);
    }
    return this.deps.repos.jobs.get(id);
  }

  async remove(id: string): Promise<boolean> {
    const job = this.deps.repos.jobs.get(id);
    if (!job) return false;
    this.unschedule(id);
    if (job.jobKind === "mod_curfew") {
      await this.releaseIdle(id);
      this.refuseWhileLocked(id);
    }
    this.unlockRetries.delete(id);
    return this.deps.repos.jobs.delete(id);
  }

  /** Stops scheduling a job whose row has already been deleted by chat purge. */
  detachPurgedJob(id: string): void {
    this.unschedule(id);
    this.running.get(id)?.abort();
  }

  runNow(id: string): boolean {
    const job = this.deps.repos.jobs.get(id);
    if (!job?.enabled || this.blocked(job)) return false;
    this.fire(id, job.jobKind === "mod_curfew" ? "reconcile" : undefined);
    return true;
  }

  nextRun(id: string): number | null {
    const times = (this.crons.get(id) ?? [])
      .map((c) => c.nextRun()?.getTime())
      .filter((t): t is number => typeof t === "number");
    return times.length ? Math.min(...times) : null;
  }

  // ---- scheduling -------------------------------------------------------------

  private blocked(job: ScheduledJob): boolean {
    return job.jobKind === "playbook" && this.deps.playbooks !== undefined && !this.deps.playbooks.has(job.playbookId ?? "");
  }

  private schedule(job: ScheduledJob): void {
    this.unschedule(job.id);
    if (!this.started || !job.enabled || this.blocked(job)) return;
    const opts = { ...CRON_OPTIONS, timezone: this.deps.timeZone, catch: true };
    const crons: Cron[] = [];
    try {
      switch (job.jobKind) {
        case "mod_curfew": {
          const start = String(job.params.start ?? "");
          const end = String(job.params.end ?? "");
          crons.push(new Cron(dailyCron(start), opts, () => this.fire(job.id, "lock")));
          crons.push(new Cron(dailyCron(end), opts, () => this.fire(job.id, "unlock")));
          // Restarted inside the window (or outside it while locked): converge now.
          this.fire(job.id, "reconcile");
          break;
        }
        case "active_chat":
          crons.push(new Cron(ACTIVE_CHAT_CHECK_CRON, opts, () => this.fire(job.id)));
          break;
        default:
          if (job.cronExpr) {
            crons.push(new Cron(job.cronExpr, opts, () => this.fire(job.id)));
          } else if (job.runAt !== null) {
            const late = this.now() - job.runAt;
            if (late >= 0) {
              if (job.lastRunAt === null && late <= MISSED_ONE_SHOT_GRACE_MS) this.fire(job.id);
              else this.finishOneShot(job.id, job.lastRunAt === null ? td("jobs.run.missed") : null);
            } else {
              crons.push(new Cron(new Date(job.runAt), { timezone: this.deps.timeZone, catch: true }, () => this.fire(job.id)));
            }
          }
      }
    } catch (err) {
      for (const c of crons) c.stop();
      this.deps.log.error("could not schedule job", { jobId: job.id, err });
      this.deps.repos.jobs.recordRun(job.id, this.now(), td("jobs.run.unschedulable", { error: errorParam(err) }));
      return;
    }
    if (crons.length) this.crons.set(job.id, crons);
  }

  private unschedule(id: string): void {
    for (const c of this.crons.get(id) ?? []) c.stop();
    this.crons.delete(id);
  }

  private fire(id: string, action?: CurfewAction): void {
    const accepted = this.deps.tasks.spawn(
      () => this.execute(id, action),
      (err) => this.deps.log.error("job execution crashed", { jobId: id, err }),
    );
    if (!accepted) this.deps.log.info("shutting down; job run skipped", { jobId: id });
  }

  private async execute(id: string, action?: CurfewAction): Promise<void> {
    if (this.running.has(id)) {
      this.deps.log.info("previous run still in progress; skipping", { jobId: id });
      return;
    }
    const controller = new AbortController();
    this.running.set(id, controller);
    let end!: () => void;
    this.ended.set(id, new Promise<void>((resolve) => (end = resolve)));
    const { repos, log } = this.deps;
    try {
      const job = repos.jobs.get(id);
      if (!job || this.blocked(job) || (!job.enabled && action !== "unlock")) return;
      const timeout = job.jobKind === "playbook" ? PLAYBOOK_TIMEOUT_MS : JOB_TIMEOUT_MS;
      const signal = AbortSignal.any([this.deps.shutdown, AbortSignal.timeout(timeout), controller.signal]);
      const started = this.now();
      let outcome: JobOutcome | null = null;
      let failure: unknown = null;
      try {
        outcome = await this.deps.runner.run(job, { signal, action });
      } catch (err) {
        if (err instanceof TemplateUnavailableError) return;
        failure = err;
      }
      if (controller.signal.aborted) return;
      // A recurring job cut short by the service going down (the scheduler is stopped before the last work is drained)
      // did not fail: it is not counted towards its automatic pause. A one-time job is still closed as before, since
      // running it again after the restart could repeat what it had already done.
      const oneShot = job.jobKind !== "mod_curfew" && job.jobKind !== "active_chat" && !job.cronExpr && job.runAt !== null;
      if (!outcome && !oneShot && (this.deps.shutdown.aborted || this.stopped)) return;
      if (outcome) {
        repos.jobs.recordRun(id, started, null);
        log.info("job run finished", { jobId: id, kind: job.jobKind, action, status: outcome.status, detail: outcome.detail });
      } else {
        // The stored error is written in the installation's default locale; the owner notice words it per reader.
        const reason: Param = (failure as { description?: string } | null)?.description ?? errorParam(failure);
        const failures = repos.jobs.recordRun(id, started, paramText(defaultLocale(), reason));
        log.warn("job run failed", { jobId: id, kind: job.jobKind, action, failures, err: failure });
        // An unlock that was refused is tried again on its own schedule and has its own notice (`curfewSettled`):
        // it does not pause the curfew, which would take a group's nightly curfew away after an hour's outage.
        const lockHeld = repos.jobs.get(id);
        const unlockRefused = lockHeld !== null && this.unlockDue(lockHeld);
        if (job.enabled && !unlockRefused && (failure instanceof JobPermanentError || failures >= MAX_CONSECUTIVE_FAILURES)) {
          await this.autoPause(job, failure instanceof JobPermanentError ? reason : msg("jobs.pause.repeated", { n: failures, error: reason }));
        }
      }
      if (job.jobKind !== "mod_curfew" && job.jobKind !== "active_chat" && !job.cronExpr && job.runAt !== null) {
        this.finishOneShot(id, null);
      }
      if (job.jobKind === "mod_curfew") await this.curfewSettled(id, failure);
    } finally {
      this.running.delete(id);
      this.ended.delete(id);
      end();
    }
  }

  private finishOneShot(id: string, error: string | null): void {
    this.unschedule(id);
    this.deps.repos.jobs.setEnabled(id, false);
    if (error) this.deps.repos.jobs.recordRun(id, this.now(), error);
  }

  private async autoPause(job: ScheduledJob, reason: Param): Promise<void> {
    await this.setEnabled(job.id, false);
    for (const owner of this.deps.owners.dmScopes(job.channelInstanceId)) {
      const locale = chatLocale(this.deps.repos.settings, owner.key);
      const html = t(locale, "jobs.pause.notice", {
        title: escapeHtml(job.title || job.jobKind),
        id: escapeHtml(job.id),
        reason: escapeHtml(paramText(locale, reason)),
      });
      try {
        await this.deps.port.sendHtml(owner.key, html, { record: false });
      } catch (err) {
        this.deps.log.warn("could not notify owner about a paused job", { jobId: job.id, err });
      }
    }
  }

  /** Disabling or deleting a curfew while it holds a group locked restores the group first. */
  private async releaseCurfew(job: ScheduledJob): Promise<void> {
    if (job.jobKind !== "mod_curfew" || job.state.locked !== true) return;
    let failure: unknown = null;
    try {
      await this.deps.runner.run({ ...job, enabled: false }, { action: "unlock" });
    } catch (err) {
      failure = err;
      this.deps.log.error("failed to lift curfew while removing job", { jobId: job.id, err });
    }
    await this.curfewSettled(job.id, failure);
  }

  /**
   * Lifts a curfew's lock before it is deleted or moved, with no run of it in progress before or after: a run that
   * is still locking the group when its row goes would leave the group locked with no record of what to restore.
   */
  private async releaseIdle(id: string): Promise<void> {
    const idle = async () => {
      for (let run = this.ended.get(id); run; run = this.ended.get(id)) await run;
    };
    await idle();
    const job = this.deps.repos.jobs.get(id);
    if (job) await this.releaseCurfew(job);
    await idle();
  }

  /** A curfew that still holds its lock is neither deleted nor moved: it goes back on its schedule and the caller is told. */
  private refuseWhileLocked(id: string): void {
    const job = this.deps.repos.jobs.get(id);
    if (!job || job.jobKind !== "mod_curfew" || job.state.locked !== true) return;
    this.schedule(job);
    throw new CurfewLockedError(id);
  }

  /** True while a curfew holds a lock it should have lifted: it is paused, or its window is over. */
  private unlockDue(job: ScheduledJob): boolean {
    if (job.jobKind !== "mod_curfew" || job.state.locked !== true) return false;
    return !job.enabled || !inDailyWindow(this.now(), String(job.params.start ?? ""), String(job.params.end ?? ""), this.deps.timeZone);
  }

  /**
   * After a curfew ran: a lock that should be gone and is still held is tried again later, with growing waits, and
   * the owners are told once, the first time it fails. Without this a refused unlock waited for the next daily edge
   * (the group stayed muted for a day), and a paused curfew was never tried again.
   */
  private async curfewSettled(id: string, failure: unknown): Promise<void> {
    const job = this.deps.repos.jobs.get(id);
    if (!job || !this.unlockDue(job)) {
      this.unlockRetries.delete(id);
      return;
    }
    if (!failure) return;
    const failures = (this.unlockRetries.get(id)?.failures ?? 0) + 1;
    const wait = CURFEW_RETRY_DELAYS_MS[Math.min(failures, CURFEW_RETRY_DELAYS_MS.length) - 1]!;
    this.unlockRetries.set(id, { failures, nextAt: this.now() + wait });
    if (failures !== 1) return;
    const reason: Param = (failure as { description?: string } | null)?.description ?? errorParam(failure);
    const chat = this.deps.repos.settings.getChat(job.scopeKey)?.title || job.scopeKey;
    for (const owner of this.deps.owners.dmScopes(job.channelInstanceId)) {
      const locale = chatLocale(this.deps.repos.settings, owner.key);
      const html = t(locale, "jobs.curfew.unlockFailed", {
        title: escapeHtml(job.title || job.jobKind),
        chat: escapeHtml(chat),
        reason: escapeHtml(paramText(locale, reason)),
      });
      try {
        await this.deps.port.sendHtml(owner.key, html, { record: false });
      } catch (err) {
        this.deps.log.warn("could not notify owner about a curfew that stays locked", { jobId: id, err });
      }
    }
  }

  /** Tries again to lift every lock that should be gone and whose wait is over. Runs on a timer while the scheduler does. */
  retryUnlocks(): void {
    if (!this.started) return;
    for (const job of this.deps.repos.jobs.list()) {
      if (!this.unlockDue(job)) {
        // Its record went to another curfew, or its lock is right again: an old count must not hide a later notice.
        this.unlockRetries.delete(job.id);
        continue;
      }
      if (this.running.has(job.id)) continue;
      if (this.now() < (this.unlockRetries.get(job.id)?.nextAt ?? 0)) continue;
      this.fire(job.id, "unlock");
    }
  }
}
