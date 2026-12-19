import { Cron } from "croner";
import type { OwnerDirectory } from "../auth";
import type { ActionPort } from "../channels/action-port";
import { escapeHtml } from "../format/html";
import { chatLocale, defaultLocale, errorParam, type Key, msg, t, td, type Param } from "../i18n";
import { PlaybookRegistry, TemplateUnavailableError } from "../playbooks/types";
import { paramText } from "../playbooks/util";
import type { Repos } from "../db/repo";
import { FAILURE_NOTICES_OFF, type JobPatch, type NewJob, type ScheduledJob } from "../db/repo/jobs";
import { redact, type Logger } from "../logger";
import { ADMIN_ACTOR, instanceIdOfScope, makeScope, scopeFromKey } from "../scope";
import type { TaskRunDetail, TaskRunStatus } from "../db/repo/task-states";
import { JobRunFailure, type RunFailureCode } from "./completion";
import { withJobAttribution } from "../util/attribution";
import type { TaskTracker } from "../util/tasks";
import { type CurfewAction, type JobOutcome, JobPermanentError, type JobRunner, type RunInitiator } from "./job-runner";
import { ACTIVE_CHAT_CHECK_CRON, CRON_OPTIONS, CurfewLockedError, dailyCron, inDailyWindow } from "./schedule";

export { CurfewLockedError };

/**
 * A playbook or one-time job is not moved to another conversation in the middle of its run (BUG-09): the stored record of that
 * run belongs to the conversation it started in, and "Run again" after a restart is checked there.
 */
export class JobRunningError extends Error {
  override name = "JobRunningError";
  constructor(readonly jobId: string) {
    super(`job ${jobId} is running: it cannot move to another conversation until the run ends`);
  }
}

/** A run may take at most this long (LLM calls, fetches) before it is aborted. */
export const JOB_TIMEOUT_MS = 5 * 60_000;
/** Playbooks page through every repository and may run a 12-round analysis loop. */
export const PLAYBOOK_TIMEOUT_MS = 15 * 60_000;
/** Consecutive failures after which a job pauses itself and the owner is told. */
export const MAX_CONSECUTIVE_FAILURES = 5;
/** Kinds of job whose failed runs are told to their creator in private (DU-114); a curfew and a playbook have their own notices. */
const NOTICE_KINDS = new Set<string>(["agent", "digest", "web_push", "active_chat"]);
/**
 * How a failed run is worded in a group an owner chose for failure notices (DU-118d): from its outcome code only. The
 * reason itself may quote a provider's or a tool's error text, which stays in the creator's private chat.
 */
const GROUP_NOTICE_REASONS: Record<RunFailureCode | "error", Key> = {
  missing_dependency: "jobs.notice.code.missingDependency",
  required_step_missing: "jobs.notice.code.requiredStepMissing",
  required_step_failed: "jobs.notice.code.requiredStepFailed",
  model_reported_failure: "jobs.notice.code.modelReportedFailure",
  model_unsuitable: "jobs.notice.code.modelUnsuitable",
  model_error: "jobs.notice.code.modelError",
  timeout: "jobs.notice.code.timeout",
  delivery_unavailable: "jobs.notice.code.deliveryUnavailable",
  delivery_failed: "jobs.notice.code.deliveryFailed",
  delivery_uncertain: "jobs.notice.code.deliveryUncertain",
  error: "jobs.notice.code.error",
};
/** A one-shot job missed while the bot was down still runs if it is at most this late. */
export const MISSED_ONE_SHOT_GRACE_MS = 6 * 3_600_000;

/** How often curfews that should have lifted their lock are looked at. */
export const CURFEW_RETRY_CHECK_MS = 60_000;
/** The waits before a failed unlock is tried again; the last one repeats. */
export const CURFEW_RETRY_DELAYS_MS: readonly number[] = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];

/**
 * What switching a job on did (DU-118c): it runs now (a one-time job inside the grace after its time), it was closed
 * because its time is too long past, it waits for its next time, or it was already on.
 */
export type SchedulingOutcome = "ran_now" | "closed_missed" | "scheduled" | "unchanged";

/** A job as `setEnabled` leaves it, with what switching it on did (absent when it was switched off). */
export type EnabledJob = ScheduledJob & { scheduling?: SchedulingOutcome };

/** How `update` writes a change. */
export interface JobUpdateOptions {
  /**
   * Called with the job as it is right before the change is written, after anything `update` waits for (a curfew's
   * lock being lifted); a throw refuses the change. Nothing else runs between it and the write.
   */
  check?: (job: ScheduledJob) => void;
  /** Switch the job on in the same write (a job already on stays as it is). */
  enable?: boolean;
}

/** Job lifecycle operations offered to tools (`job_manage`). */
export interface JobControl {
  create(job: NewJob): ScheduledJob;
  /**
   * Changes a job in place and reschedules it (§7.8.1). Throws `CurfewLockedError` for a curfew whose lock cannot be
   * lifted first, and `JobRunningError` for a playbook or one-time job moved to another conversation in the middle of its run.
   */
  update(id: string, patch: JobPatch, opts?: JobUpdateOptions): Promise<EnabledJob | null>;
  setEnabled(id: string, enabled: boolean): Promise<EnabledJob | null>;
  /** Throws `CurfewLockedError` for a curfew whose lock cannot be lifted first. */
  remove(id: string): Promise<boolean>;
  /** Starts a run; false when the job is off, blocked, already running or the service is going down. */
  runNow(id: string): boolean;
  /** True while a run of the job is in progress (a "run now" then starts nothing). */
  isRunning?(id: string): boolean;
  nextRun(id: string): number | null;
}

export interface JobSchedulerDeps {
  repos: Repos;
  playbooks?: PlaybookRegistry;
  runner: Pick<JobRunner, "run">;
  port: Pick<ActionPort, "sendHtml">;
  /** Owners are told when a job pauses itself. */
  owners: Pick<OwnerDirectory, "dmScopes"> & Partial<Pick<OwnerDirectory, "isOwner">>;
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
    let enabled = 0;
    for (const job of this.deps.repos.jobs.list()) {
      if (!this.running.has(job.id) && job.state.runStartedAt !== undefined && !interrupted(job)) {
        this.clearMark(job.id, job);
      }
      if (job.enabled) {
        enabled++;
        this.schedule(job);
      } else if (oneShot(job) && job.state.runStartedAt !== undefined && !this.running.has(job.id)) {
        // A plain resume must see this time as served. Only Run again may repeat the interrupted run.
        this.finishOneShot(job.id, td("jobs.run.interrupted"));
      }
    }
    this.retryTimer = setInterval(() => this.retryUnlocks(), CURFEW_RETRY_CHECK_MS);
    this.retryTimer.unref?.();
    // A curfew that was paused while the platform refused the unlock is not scheduled: it is looked at here.
    this.retryUnlocks();
    this.deps.log.info("job scheduler started", { jobs: enabled });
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

  async update(id: string, patch: JobPatch, opts: JobUpdateOptions = {}): Promise<EnabledJob | null> {
    const first = this.deps.repos.jobs.get(id);
    if (!first) return null;
    // A curfew that moves or changes its window first lifts the lock it holds.
    let unscheduled = false;
    if (first.jobKind === "mod_curfew" && ((patch.scopeKey !== undefined && patch.scopeKey !== first.scopeKey) || patch.params !== undefined)) {
      this.unschedule(id);
      unscheduled = true;
      await this.releaseIdle(id);
      this.refuseWhileLocked(id);
    }
    try {
      return this.write(id, patch, opts);
    } catch (err) {
      // Refused (or the write failed) after its timers were taken down: the job stays as it was, on its schedule.
      const live = unscheduled ? this.deps.repos.jobs.get(id) : null;
      if (live) this.schedule(live);
      throw err;
    }
  }

  /** The synchronous part of `update`: nothing is awaited between the caller's check and the write it guards. */
  private write(id: string, patch: JobPatch, opts: JobUpdateOptions): EnabledJob | null {
    // The job is read again, and the caller's check sees it as it is written.
    const before = this.deps.repos.jobs.get(id);
    if (!before) return null;
    opts.check?.(before);
    const moved = patch.scopeKey !== undefined && patch.scopeKey !== before.scopeKey;
    // A running playbook can still commit its old conversation's baseline.
    const playbookMove = moved && before.jobKind === "playbook";
    if (moved && this.running.has(id) && (playbookMove || before.state.runStartedAt !== undefined)) throw new JobRunningError(id);
    const retimed = (patch.cronExpr !== undefined && patch.cronExpr !== before.cronExpr) || (patch.runAt !== undefined && patch.runAt !== before.runAt);
    let next: JobPatch = patch;
    if (moved && patch.state === undefined) {
      // A job that moves starts over in its new conversation; only the mark of a run an unclean stop cut goes with it
      // unless it is given a new time, so that switching it on closes that run instead of repeating it (§3).
      const mark = before.state.runStartedAt;
      next = { ...patch, state: mark !== undefined && !retimed ? { runStartedAt: mark, runStartedFor: before.state.runStartedFor } : {} };
    } else if (this.running.has(id) && before.state.runStartedAt !== undefined && patch.state !== undefined) {
      // A state replacement during delivery must not erase the crash guard.
      next = { ...patch, state: { ...patch.state, runStartedAt: before.state.runStartedAt, runStartedFor: before.state.runStartedFor } };
    } else if (retimed && !this.running.has(id)) {
      // A mark left by a run that an unclean stop cut is about the old time: given a new time, the job is an ordinary
      // one again, and is not closed as interrupted when it is switched on (BUG-21). Its stored run record stays.
      const state = patch.state ?? before.state;
      if (state.runStartedAt !== undefined) {
        const { runStartedAt: _started, runStartedFor: _for, ...rest } = state;
        next = { ...patch, state: rest };
      }
    }
    // Switched on in the same write as the change (BUG-13): the check above held for both, and a write that fails
    // leaves neither the change nor the switch behind.
    const enabling = opts.enable === true && !before.enabled;
    const { db, jobs, taskStates } = this.deps.repos;
    const write = () => jobs.update(id, next, enabling ? { enable: true } : {});
    const after = playbookMove ? db.transaction(() => {
      taskStates.resetState(id);
      return write();
    })() : write();
    if (!after) return null;
    if (enabling) return this.scheduleEnabled(id, false);
    const paramsOnly = before.jobKind === "playbook" && patch.params !== undefined && Object.keys(patch).length === 1;
    if (!paramsOnly) this.schedule(after);
    return after;
  }

  async setEnabled(id: string, enabled: boolean): Promise<EnabledJob | null> {
    const job = this.deps.repos.jobs.get(id);
    if (!job) return null;
    if (!enabled) {
      this.unschedule(id);
      this.deps.repos.jobs.setEnabled(id, false);
      await this.releaseCurfew(job);
      return this.deps.repos.jobs.get(id);
    }
    return this.enable(job);
  }

  /**
   * Switches a job on and schedules it, reporting what that did. A job that is already on is only scheduled again (a
   * reload): its failure count stays, and the change is reported as none.
   */
  private enable(job: ScheduledJob): EnabledJob | null {
    if (!job.enabled) this.deps.repos.jobs.setEnabled(job.id, true);
    return this.scheduleEnabled(job.id, job.enabled);
  }

  /** Schedules a job that has just been written as enabled, reporting what that did. */
  private scheduleEnabled(id: string, wasEnabled: boolean): EnabledJob | null {
    const fresh = this.deps.repos.jobs.get(id);
    const outcome = fresh ? this.schedule(fresh) : null;
    const saved = this.deps.repos.jobs.get(id);
    if (!saved) return null;
    const scheduling: SchedulingOutcome | null = wasEnabled && (outcome === "scheduled" || outcome === null) ? "unchanged" : outcome;
    return scheduling ? { ...saved, scheduling } : saved;
  }

  async remove(id: string): Promise<boolean> {
    const job = this.deps.repos.jobs.get(id);
    if (!job) return false;
    this.unschedule(id);
    if (job.jobKind === "mod_curfew") {
      await this.releaseIdle(id);
      this.refuseWhileLocked(id);
    } else {
      // A run in progress stops with its job: nothing is posted for a job that no longer exists.
      this.running.get(id)?.abort();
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
    // A run in progress would make this one a no-op (BUG-25): nothing is acknowledged that will not happen.
    if (this.running.has(id)) return false;
    return this.fire(id, job.jobKind === "mod_curfew" ? "reconcile" : undefined, "manual");
  }

  /**
   * Runs a one-time job again that a restart interrupted (DU-62), for a "Run again" press: only a job that is closed
   * and not running, and with `where` only while it is still the job of that conversation and that creator. The run
   * itself checks its creator's capabilities like any other run.
   */
  rerunOneShot(id: string, where?: { scopeKey: string; createdBy: string }): boolean {
    const job = this.deps.repos.jobs.get(id);
    if (!this.started || !job || !oneShot(job) || job.enabled || this.running.has(id) || this.blocked(job)) return false;
    if (where && (job.scopeKey !== where.scopeKey || job.createdBy !== where.createdBy)) return false;
    this.clearMark(id, job);
    this.deps.repos.jobs.setEnabled(id, true);
    this.fire(id, undefined, "rerun");
    return true;
  }

  isRunning(id: string): boolean {
    return this.running.has(id);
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

  /** Puts a job on its timers; says whether it was run at once, closed, or left waiting (null: not scheduled). */
  private schedule(job: ScheduledJob): SchedulingOutcome | null {
    this.unschedule(job.id);
    if (!this.started || !job.enabled || this.blocked(job)) return null;
    let outcome: SchedulingOutcome | null = "scheduled";
    const opts = { ...CRON_OPTIONS, timezone: this.deps.timeZone, catch: true };
    const crons: Cron[] = [];
    try {
      switch (job.jobKind) {
        case "mod_curfew": {
          const start = String(job.params.start ?? "");
          const end = String(job.params.end ?? "");
          crons.push(new Cron(dailyCron(start), opts, () => void this.fire(job.id, "lock")));
          crons.push(new Cron(dailyCron(end), opts, () => void this.fire(job.id, "unlock")));
          // Restarted inside the window (or outside it while locked): converge now.
          this.fire(job.id, "reconcile");
          break;
        }
        case "active_chat":
          crons.push(new Cron(ACTIVE_CHAT_CHECK_CRON, opts, () => void this.fire(job.id)));
          break;
        default:
          if (job.cronExpr) {
            crons.push(new Cron(job.cronExpr, opts, () => void this.fire(job.id)));
          } else if (job.runAt !== null && interrupted(job) && !this.running.has(job.id)) {
            // Its run had started when the service died: at most once, so it is closed, never run again on its
            // own. The stored run record becomes the notice with "Run again" for its creator (`TaskRecovery`).
            // The mark goes with it, so the job can be given a new time later.
            this.finishOneShot(job.id, td("jobs.run.interrupted"));
            outcome = "closed_missed";
          } else if (job.runAt !== null) {
            const late = this.now() - job.runAt;
            if (late >= 0) {
              // DU-66: whether this time was served is read against the time itself. A last run from before it
              // (the job was recurring then, or had another time, or was run by hand) does not count.
              const served = job.lastRunAt !== null && job.lastRunAt >= job.runAt;
              if (!served && late <= MISSED_ONE_SHOT_GRACE_MS) {
                // A run of it still in progress serves this time: a second one would be skipped, so none is claimed.
                outcome = !this.running.has(job.id) && this.fire(job.id) ? "ran_now" : null;
              } else {
                this.finishOneShot(job.id, served ? null : td("jobs.run.missed"));
                outcome = "closed_missed";
              }
            } else {
              crons.push(new Cron(new Date(job.runAt), { timezone: this.deps.timeZone, catch: true }, () => void this.fire(job.id)));
            }
          }
      }
    } catch (err) {
      for (const c of crons) c.stop();
      this.deps.log.error("could not schedule job", { jobId: job.id, err });
      this.deps.repos.jobs.recordRun(job.id, this.now(), td("jobs.run.unschedulable", { error: errorParam(err) }));
      return null;
    }
    if (crons.length) this.crons.set(job.id, crons);
    return outcome;
  }

  private unschedule(id: string): void {
    for (const c of this.crons.get(id) ?? []) c.stop();
    this.crons.delete(id);
  }

  /**
   * One line of the run history for a job that keeps no state of its own (a playbook writes its own runs). A check that
   * found nothing to do (a curfew settling, an idle-chat check) is not a run worth a line. Beside the status it keeps
   * why the run ended (DU-110) and what was told to whom (DU-114).
   */
  private recordHistory(job: ScheduledJob, started: number, outcome: JobOutcome | null, failure: unknown, notice: TaskRunDetail): void {
    if (job.jobKind === "playbook") return;
    if (outcome?.status === "skipped" && (job.jobKind === "mod_curfew" || job.jobKind === "active_chat")) return;
    try {
      const reason: Param | null = outcome ? null : (failure as { description?: string } | null)?.description ?? errorParam(failure);
      const run = failure instanceof JobRunFailure ? failure : null;
      const status: TaskRunStatus = outcome ? (outcome.status === "done" ? "success" : "skipped") : run?.uncertain ? "uncertain" : "failed";
      this.deps.repos.taskStates.recordOutcome({
        jobId: job.id, startedAt: started, finishedAt: this.now(), status,
        summary: "",
        // Kept for weeks and shown in the console: masked like a log line.
        error: reason === null ? null : redact(paramText(defaultLocale(), reason)),
        outcome: outcome ? (outcome.outcome ?? outcome.status) : run?.code ?? (failure instanceof JobPermanentError ? "stopped" : "error"),
        turnId: outcome?.turnId ?? run?.turnId ?? null,
        detail: { ...(outcome?.facts ?? run?.facts ?? {}), ...notice },
      });
    } catch (err) {
      if (oneShot(job)) throw err;
      this.deps.log.warn("job run history could not be written", { jobId: job.id, err });
    }
  }

  /**
   * Where the creator of a job hears that a run failed (DU-114): the place an owner chose, else the creator's own
   * private chat on that instance (an owner's, or a member's the bot already talks with); a job made in the console
   * tells every owner. Never a channel, never a conversation of another instance. Empty when there is nowhere safe.
   */
  private noticeTargets(job: ScheduledJob): Array<{ key: string; private: boolean }> {
    const { repos, owners } = this.deps;
    const instance = job.channelInstanceId;
    const owner = job.createdBy !== ADMIN_ACTOR && (owners.isOwner?.(instance, job.createdBy) ?? false);
    const ownerDms = () => owners.dmScopes(instance).map((scope) => scope.key);
    const chosen = job.failureScopeKey;
    // The place an owner chose, while it is still a known group or an owner's own private chat; else the default.
    if (chosen && chosen !== FAILURE_NOTICES_OFF && (owner || job.createdBy === ADMIN_ACTOR) && instanceIdOfScope(chosen) === instance
      && repos.settings.getChat(chosen)) {
      const type = scopeFromKey(chosen).type;
      if (type === "chat") return [{ key: chosen, private: false }];
      if (type === "dm" && ownerDms().includes(chosen)) return [{ key: chosen, private: true }];
    }
    if (job.createdBy === ADMIN_ACTOR) return ownerDms().map((key) => ({ key, private: true }));
    let own: string;
    try {
      own = makeScope(instance, "dm", job.createdBy).key;
    } catch {
      return [];
    }
    if (owner) {
      const dms = ownerDms();
      return (dms.includes(own) ? [own] : dms).map((key) => ({ key, private: true }));
    }
    // A member is told only where the bot already talks with them in private.
    return repos.settings.getChat(own) ? [{ key: own, private: true }] : [];
  }

  /**
   * Tells a job's creator that a run did not finish, or may have posted without confirmation (DU-114): on the first
   * failure of a streak and on every uncertain run, never for a run that pauses the job (that has its own notice). A
   * notice that cannot be sent is logged and recorded, never retried or reported through another notice.
   */
  private async failureNotice(job: ScheduledJob, failure: unknown, failures: number, pausing: boolean): Promise<TaskRunDetail> {
    const run = failure instanceof JobRunFailure ? failure : null;
    if (!NOTICE_KINDS.has(job.jobKind)) return {};
    if (job.failureScopeKey === FAILURE_NOTICES_OFF) return { notice: "none" };
    if (pausing) return {};
    // The first failure of a streak is told; a run whose result may have arrived does not start one, so the first real
    // failure after it is told too.
    const first = failures === 1 || this.deps.repos.taskStates.lastRun(job.id)?.status === "uncertain";
    if (!run?.uncertain && !first) return { notice: "suppressed" };
    const targets = this.noticeTargets(job);
    if (!targets.length) return { notice: "none" };
    const reason: Param = (failure as { description?: Param } | null)?.description ?? errorParam(failure);
    const facts = run?.facts ?? {};
    let sent: string | undefined;
    let failed = false;
    for (const target of targets) {
      const locale = chatLocale(this.deps.repos.settings, target.key);
      const title = escapeHtml(job.title || job.jobKind);
      // A group hears what kind of failure it was; the reason's own words stay in a private chat.
      const why = escapeHtml(target.private ? paramText(locale, reason) : t(locale, GROUP_NOTICE_REASONS[run?.code ?? "error"]));
      const lines = [run?.uncertain
        ? t(locale, "jobs.notice.uncertain", {
          title, id: escapeHtml(job.id), reason: why,
          chat: escapeHtml(this.deps.repos.settings.getChat(facts.deliveryScopeKey ?? job.scopeKey)?.title || (facts.deliveryScopeKey ?? job.scopeKey)),
        })
        : t(locale, "jobs.notice.failed", { title, id: escapeHtml(job.id), reason: why })];
      // What the model said and what the run's tools did stay in a private chat.
      if (target.private && facts.modelSaid) lines.push(t(locale, "jobs.notice.modelSaid", { text: escapeHtml(facts.modelSaid) }));
      if (target.private && facts.sideEffects?.length) lines.push(t(locale, "jobs.notice.sideEffects", { tools: escapeHtml(facts.sideEffects.join(", ")) }));
      lines.push(t(locale, "jobs.notice.more"));
      try {
        await this.deps.port.sendHtml(target.key, lines.join("\n"), { record: false });
        sent ??= target.key;
      } catch (err) {
        failed = true;
        this.deps.log.warn("could not tell the creator about a failed job run", { jobId: job.id, target: target.key, err });
      }
    }
    return sent ? { notice: "sent", noticeScopeKey: sent } : { notice: failed ? "failed" : "none" };
  }

  /** Starts a run in the background; false when the service is going down and nothing was started. */
  private fire(id: string, action?: CurfewAction, initiator: RunInitiator = "schedule"): boolean {
    const accepted = this.deps.tasks.spawn(
      () => this.execute(id, action, initiator),
      (err) => this.deps.log.error("job execution crashed", { jobId: id, err }),
    );
    if (!accepted) this.deps.log.info("shutting down; job run skipped", { jobId: id });
    return accepted;
  }

  private async execute(id: string, action?: CurfewAction, initiator: RunInitiator = "schedule"): Promise<void> {
    if (this.running.has(id)) {
      this.deps.log.info("previous run still in progress; skipping", { jobId: id });
      return;
    }
    const { repos, log } = this.deps;
    const job = repos.jobs.get(id);
    if (!job || this.blocked(job) || (!job.enabled && action !== "unlock")) return;
    const controller = new AbortController();
    this.running.set(id, controller);
    let end!: () => void;
    this.ended.set(id, new Promise<void>((resolve) => (end = resolve)));
    try {
      const timeout = job.jobKind === "playbook" ? PLAYBOOK_TIMEOUT_MS : JOB_TIMEOUT_MS;
      const signal = AbortSignal.any([this.deps.shutdown, AbortSignal.timeout(timeout), controller.signal]);
      const started = this.now();
      let outcome: JobOutcome | null = null;
      let failure: unknown = null;
      // A one-time job is marked before it runs, so that a stop in the middle is seen after the restart.
      const once = oneShot(job);
      const record = once ? this.openRun(job, started) : null;
      if (once) {
        job.state = { ...job.state, runStartedAt: started, runStartedFor: job.runAt };
        repos.jobs.saveState(id, job.state);
      }
      try {
        // Every model call of the run is recorded with the job's id, for its run history and its cost (DU-94).
        outcome = await withJobAttribution(id, () => this.deps.runner.run(job, { signal, action, initiator }));
      } catch (err) {
        if (err instanceof TemplateUnavailableError) {
          this.cancelRun(id, record);
          return;
        }
        failure = err;
      }
      if (controller.signal.aborted) {
        // Its row went with its chat: nobody is told about a run that was cut on purpose.
        this.cancelRun(id, record);
        return;
      }
      // A recurring job cut short by the service going down (the scheduler is stopped before the last work is drained)
      // did not fail: it is not counted towards its automatic pause. A one-time job is still closed as before, since
      // running it again after the restart could repeat what it had already done.
      const stopping = !outcome && (this.deps.shutdown.aborted || this.stopped);
      if (stopping && !once) return;
      // Keep the start mark until the served time, durable result and disable can all commit together.
      const commit = (error: string | null, notice: TaskRunDetail) => {
        if (!once) {
          if (outcome) repos.jobs.recordRun(id, started, null, { preserveFailures: outcome.status === "skipped" });
          this.recordHistory(job, started, outcome, failure, notice);
          return;
        }
        repos.db.transaction(() => {
          repos.jobs.recordRun(id, started, error);
          if (!stopping) this.recordHistory(job, started, outcome, failure, notice);
          const live = repos.jobs.get(id);
          if (live && !rescheduled(job, live)) {
            this.unschedule(id);
            repos.jobs.setEnabled(id, false);
          }
          this.clearMark(id, live);
          // Shutdown leaves the durable record open for TaskRecovery.
          if (!stopping && record) {
            const finishedAt = this.now();
            repos.durableTasks.updateStatus(record, outcome ? "done" : "failed", { finishedAt, ...(error === null ? {} : { error }) }, finishedAt);
          }
        })();
      };
      if (outcome) {
        commit(null, {});
        log.info("job run finished", { jobId: id, kind: job.jobKind, action, status: outcome.status, detail: outcome.detail });
      } else {
        // The stored error is written in the installation's default locale; the owner notice words it per reader.
        const reason: Param = (failure as { description?: string } | null)?.description ?? errorParam(failure);
        const lockHeld = repos.jobs.get(id);
        const error = paramText(defaultLocale(), reason);
        const failures = once ? (lockHeld?.failCount ?? 0) + 1 : repos.jobs.recordRun(id, started, error);
        log.warn("job run failed", { jobId: id, kind: job.jobKind, action, failures, err: failure });
        // An unlock that was refused is tried again on its own schedule and has its own notice (`curfewSettled`):
        // it does not pause the curfew, which would take a group's nightly curfew away after an hour's outage.
        const unlockRefused = lockHeld !== null && this.unlockDue(lockHeld);
        // A schedule a person put in place while this run went on is not paused for what the old one did: the run is
        // recorded, and the replacement keeps its time.
        const replaced = lockHeld !== null && rescheduled(job, lockHeld);
        const pausing = job.enabled && !unlockRefused && !replaced && (failure instanceof JobPermanentError || failures >= MAX_CONSECUTIVE_FAILURES);
        // A run cut by the stop is told about after the restart (TaskRecovery), not here.
        let notice: TaskRunDetail = {};
        if (!stopping) {
          try {
            notice = await this.failureNotice(job, failure, failures, pausing);
          } catch (err) {
            // A notice that could not even be written never stops the run's record or the pause.
            log.warn("could not prepare the failure notice of a job run", { jobId: id, err });
            notice = { notice: "failed" };
          }
        }
        // Read again after the notice was awaited: a schedule put in place, or a pause, meanwhile stands (the pause
        // is for what the old schedule did).
        const live = pausing ? repos.jobs.get(id) : null;
        commit(error, notice);
        if (live?.enabled && !rescheduled(job, live)) {
          await this.autoPause(job, failure instanceof JobPermanentError ? reason : msg("jobs.pause.repeated", { n: failures, error: reason }));
        }
      }
      if (job.jobKind === "mod_curfew") await this.curfewSettled(id, failure);
    } finally {
      this.running.delete(id);
      this.ended.delete(id);
      end();
      // A replacement timer may have fired while this job was busy, even if it started as a cron job.
      const fresh = repos.jobs.get(id);
      if (fresh && oneShot(fresh) && rescheduled(job, fresh)) this.schedule(fresh);
    }
  }

  /** The stored record of a one-time job's run: left open by a stop, it is what the restart finds (`TaskRecovery`). */
  private openRun(job: ScheduledJob, started: number): string | null {
    const scope = scopeFromKey(job.scopeKey);
    const creator = job.createdBy === ADMIN_ACTOR ? null : job.createdBy;
    const recordId = `sj-${job.id}-${started.toString(36)}`;
    try {
      this.deps.repos.durableTasks.insert({
        id: recordId,
        kind: "scheduled_job",
        scopeKey: job.scopeKey,
        instanceId: job.channelInstanceId,
        chatId: scope.chatId,
        title: job.title || job.jobKind,
        payload: { jobId: job.id },
        // Who may press "Run again": the creator, whose capabilities are looked up again then and by the run itself.
        caller: { id: creator, name: "", isOwner: creator !== null && (this.deps.owners.isOwner?.(job.channelInstanceId, creator) ?? false), caps: [] },
        status: "running",
        startedAt: started,
      }, started);
      return recordId;
    } catch (err) {
      this.deps.log.warn("could not store the run of a one-time job", { jobId: job.id, err });
      return null;
    }
  }

  private cancelRun(id: string, record: string | null): void {
    this.deps.repos.db.transaction(() => {
      this.clearMark(id);
      if (!record) return;
      const finishedAt = this.now();
      this.deps.repos.durableTasks.updateStatus(record, "cancelled", { finishedAt }, finishedAt);
    })();
  }

  private finishOneShot(id: string, error: string | null): void {
    this.unschedule(id);
    const { db, jobs } = this.deps.repos;
    db.transaction(() => {
      jobs.setEnabled(id, false);
      if (error) jobs.recordRun(id, this.now(), error);
      this.clearMark(id);
    })();
  }

  /** Removes the mark of a one-time job's run from its state. */
  private clearMark(id: string, job = this.deps.repos.jobs.get(id)): void {
    if (!job || job.state.runStartedAt === undefined) return;
    delete job.state.runStartedAt;
    delete job.state.runStartedFor;
    this.deps.repos.jobs.saveState(id, job.state);
  }

  private async autoPause(job: ScheduledJob, reason: Param): Promise<void> {
    if (!oneShot(job)) await this.setEnabled(job.id, false);
    // A member who made the job hears it in their own private chat too (never what the run did: the reason only).
    const owner = job.createdBy === ADMIN_ACTOR || (this.deps.owners.isOwner?.(job.channelInstanceId, job.createdBy) ?? false);
    const member = !owner && NOTICE_KINDS.has(job.jobKind) && job.failureScopeKey !== FAILURE_NOTICES_OFF
      ? this.noticeTargets(job).filter((target) => target.private)
      : [];
    for (const owner of [...this.deps.owners.dmScopes(job.channelInstanceId), ...member.map((target) => ({ key: target.key }))]) {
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

/** Old unqualified marks conservatively apply to the current time. */
function interrupted(job: ScheduledJob): boolean {
  return job.state.runStartedAt !== undefined && (typeof job.state.runStartedFor !== "number" || job.state.runStartedFor === job.runAt);
}

/** Whether a job was given another schedule (a new cron or a new one-time time) since `before` was read. */
function rescheduled(before: Pick<ScheduledJob, "cronExpr" | "runAt">, now: Pick<ScheduledJob, "cronExpr" | "runAt">): boolean {
  return now.cronExpr !== before.cronExpr || now.runAt !== before.runAt;
}

/** A job that runs once at a set time (not a curfew, a cold-group check or a cron job). */
function oneShot(job: Pick<ScheduledJob, "jobKind" | "cronExpr" | "runAt">): boolean {
  return job.jobKind !== "mod_curfew" && job.jobKind !== "active_chat" && !job.cronExpr && job.runAt !== null;
}
