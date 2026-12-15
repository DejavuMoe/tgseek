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
import { ACTIVE_CHAT_CHECK_CRON, CRON_OPTIONS, dailyCron } from "./schedule";

/** A run may take at most this long (LLM calls, fetches) before it is aborted. */
export const JOB_TIMEOUT_MS = 5 * 60_000;
/** Playbooks page through every repository and may run a 12-round analysis loop. */
export const PLAYBOOK_TIMEOUT_MS = 15 * 60_000;
/** Consecutive failures after which a job pauses itself and the owner is told. */
export const MAX_CONSECUTIVE_FAILURES = 5;
/** A one-shot job missed while the bot was down still runs if it is at most this late. */
export const MISSED_ONE_SHOT_GRACE_MS = 6 * 3_600_000;

/** Job lifecycle operations offered to tools (`job_manage`). */
export interface JobControl {
  create(job: NewJob): ScheduledJob;
  /** Changes a job in place and reschedules it (§7.8.1). */
  update(id: string, patch: JobPatch): Promise<ScheduledJob | null>;
  setEnabled(id: string, enabled: boolean): Promise<ScheduledJob | null>;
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
  /** How long after a failed unlock the curfew is tried again (tests shorten it). */
  curfewRetryMs?: number;
}

/** A group a curfew still holds locked after a failed run is tried again this often, this many times. */
const CURFEW_RETRY_MS = 5 * 60_000;
const CURFEW_RETRY_MAX = 12;

/**
 * Drives `scheduled_jobs` with croner (§7.8): cron jobs, one-shot jobs, the
 * curfew's two daily edges and the cold-group check. Runs execute as tracked
 * background tasks (graceful shutdown waits for them), never overlap per job,
 * and failures are counted until the job pauses itself.
 */
export class JobScheduler implements JobControl {
  private readonly crons = new Map<string, Cron[]>();
  private readonly running = new Map<string, AbortController>();
  private readonly curfewRetries = new Map<string, { attempts: number; timer?: ReturnType<typeof setTimeout> }>();
  private readonly now: () => number;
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
    // A paused curfew that still holds its group locked (the unlock failed before a restart) is tried again.
    for (const job of this.deps.repos.jobs.list()) if (!job.enabled && job.jobKind === "mod_curfew" && job.state.locked === true) this.retryCurfew(job.id);
    this.deps.log.info("job scheduler started", { jobs: jobs.length });
  }

  stop(): void {
    if (this.started) this.stopped = true;
    this.started = false;
    this.unsubscribe?.();
    for (const id of [...this.crons.keys()]) this.unschedule(id);
    for (const retry of this.curfewRetries.values()) clearTimeout(retry.timer);
    this.curfewRetries.clear();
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
      await this.releaseCurfew(before);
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
    await this.releaseCurfew(job);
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
      // A run cut short by shutdown is not a failure: nothing is recorded, so a one-shot job runs after the restart
      // (within its grace) and a recurring one does not move towards its automatic pause.
      // The scheduler is stopped before the channels' last work is drained, so a failure after that is the shutdown's too.
      if (controller.signal.aborted || (!outcome && (this.deps.shutdown.aborted || this.stopped))) return;
      if (outcome) {
        repos.jobs.recordRun(id, started, null);
        this.settleCurfew(id);
        log.info("job run finished", { jobId: id, kind: job.jobKind, action, status: outcome.status, detail: outcome.detail });
      } else {
        // The stored error is written in the installation's default locale; the owner notice words it per reader.
        const reason: Param = (failure as { description?: string } | null)?.description ?? errorParam(failure);
        const failures = repos.jobs.recordRun(id, started, paramText(defaultLocale(), reason));
        log.warn("job run failed", { jobId: id, kind: job.jobKind, action, failures, err: failure });
        // A curfew that is paused already only retries its unlock: it is not paused, and its owner not told, again.
        if (job.enabled && (failure instanceof JobPermanentError || failures >= MAX_CONSECUTIVE_FAILURES)) {
          await this.autoPause(job, failure instanceof JobPermanentError ? reason : msg("jobs.pause.repeated", { n: failures, error: reason }));
        }
        if (job.jobKind === "mod_curfew" && !(failure instanceof JobPermanentError)) this.retryCurfew(id);
      }
      if (job.jobKind !== "mod_curfew" && job.jobKind !== "active_chat" && !job.cronExpr && job.runAt !== null) {
        this.finishOneShot(id, null);
      }
    } finally {
      this.running.delete(id);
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
    try {
      await this.deps.runner.run({ ...job, enabled: false }, { action: "unlock" });
    } catch (err) {
      this.deps.log.error("failed to lift curfew while removing job", { jobId: job.id, err });
      this.retryCurfew(job.id);
    }
  }

  /**
   * A curfew run failed while the group is still locked (the platform was unreachable when the curfew should have
   * ended): without another try the group would stay muted until the next day's edge. Tried again a bounded number
   * of times; a paused curfew is only ever unlocked.
   */
  private retryCurfew(id: string): void {
    if (!this.started || this.deps.repos.jobs.get(id)?.state.locked !== true) return;
    const retry = this.curfewRetries.get(id) ?? { attempts: 0 };
    // One try is already waiting (a pause and the failed run both ask), or every try is used up: the count stays
    // until the group is restored or the service restarts.
    if (retry.timer !== undefined) return;
    this.curfewRetries.set(id, retry);
    if (retry.attempts >= CURFEW_RETRY_MAX) {
      if (retry.attempts === CURFEW_RETRY_MAX) this.deps.log.error("curfew could not restore the group; giving up until its next edge", { jobId: id });
      retry.attempts++;
      return;
    }
    retry.attempts++;
    retry.timer = setTimeout(() => {
      retry.timer = undefined;
      const job = this.deps.repos.jobs.get(id);
      if (!job || job.state.locked !== true) return void this.curfewRetries.delete(id);
      // Another curfew of the same group holds it locked now: this one's stored permissions are not put back over it.
      if (!job.enabled && this.deps.repos.jobs.list(job.scopeKey).some((other) => other.id !== id && other.jobKind === "mod_curfew" && other.enabled && other.state.locked === true)) {
        return void this.curfewRetries.delete(id);
      }
      this.fire(id, job.enabled ? "reconcile" : "unlock");
    }, this.deps.curfewRetryMs ?? CURFEW_RETRY_MS);
    (retry.timer as { unref?: () => void }).unref?.();
    this.curfewRetries.set(id, retry);
  }

  private settleCurfew(id: string): void {
    const retry = this.curfewRetries.get(id);
    if (!retry) return;
    clearTimeout(retry.timer);
    this.curfewRetries.delete(id);
  }
}
