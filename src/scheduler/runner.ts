import type { VerificationService } from "../features/verify";
import type { VerifyPool } from "../features/verify-pool";
import type { Repos } from "../db/repo";
import type { LlmClient } from "../llm/types";
import type { Logger } from "../logger";
import { TRACE_RETENTION_MS } from "../db/repo/traces";
import { DURABLE_TASK_RETENTION_MS } from "../db/repo/durable-tasks";
import { SANDBOX_RUN_RETENTION_MS } from "../db/repo/sandbox-runs";
import { TOOL_AUDIT_RETENTION_MS } from "../db/repo/tool-audits";
import { ConsolidationCoordinator } from "../memory/consolidator";
import type { ReflectionService } from "../learning/reflection";
import { localDate, localParts } from "../util/time";
import type { TemporaryPruneResult } from "../sandbox/files";

export const VERIFY_SWEEP_MS = 10_000;
const HOUSEKEEPING_CHECK_MS = 10 * 60_000;
export const MESSAGE_RETENTION_MS = 30 * 86_400_000;
/** Playbook run history (`task_runs`) is kept this long. */
export const TASK_RUN_RETENTION_MS = 90 * 86_400_000;
/** Local hour from which the daily cleanup may run (low-traffic window). */
const HOUSEKEEPING_HOUR = 4;

export interface RunnerDeps {
  repos: Repos;
  verification: Pick<VerificationService, "expireDue">;
  pool: Pick<VerifyPool, "refill">;
  timeZone: string;
  log: Logger;
  /**
   * Enables the LLM-assisted memory consolidation pass (digest slot) after the
   * daily housekeeping; without it only the deterministic pass runs.
   */
  memoryLlm?: LlmClient;
  consolidation?: ConsolidationCoordinator;
  /** Refreshes the summaries of active conversations in the background after housekeeping (context compaction). */
  compaction?: { startNightly(now: number): void };
  /** Daily deep reflection, started in the background after housekeeping (when `reflectionEnabled`). */
  reflection?: Pick<ReflectionService, "startNightly">;
  /** Learning housekeeping: retention of outcomes and ledger entries, skill retirement, the weekly summary. */
  learning?: { nightly(now?: number): void };
  /** Removes the logs of sandbox jobs whose record is gone. */
  sandboxJobs?: { pruneLogs(now?: number): number };
  pruneTemporary?: (now: number) => Promise<TemporaryPruneResult | { deletedFiles: number; freedBytes: number } | null>;
  /** Removes the bot's welcomes and notices whose time came (group rules, DU-92). */
  groupRules?: { sweepDeletions(): Promise<number> };
}

/**
 * Built-in background loops: verification timeout sweep (every 10 s) and the
 * daily retention cleanup. Persistent scheduled jobs run separately in
 * `JobScheduler` (jobs.ts); liveness is the Web Admin `/api/healthz` endpoint.
 */
export class Runner {
  private timers: Array<ReturnType<typeof setInterval>> = [];
  private sweeping = false;
  private tmpPrunePendingDate: string | undefined;
  private tmpPruneInFlight: Promise<void> | undefined;
  private readonly consolidation: ConsolidationCoordinator;

  constructor(private readonly deps: RunnerDeps) {
    this.consolidation = deps.consolidation ?? new ConsolidationCoordinator(deps.repos, { llm: deps.memoryLlm, log: deps.log });
  }

  private startTemporaryPrune(now: number, today: string): void {
    if (!this.deps.pruneTemporary || this.tmpPruneInFlight) return;
    this.tmpPruneInFlight = (async () => {
      try {
        const result = await this.deps.pruneTemporary!(now);
        if (result && "status" in result && result.status === "busy") {
          this.tmpPrunePendingDate = today;
          return;
        }
        this.tmpPrunePendingDate = undefined;
        if (result && (!('status' in result) || result.status === "pruned")) {
          this.deps.log.info("temporary sandbox files removed", { deletedFiles: result.deletedFiles, freedBytes: result.freedBytes });
        }
      } catch {
        this.deps.log.warn("removing temporary sandbox files failed");
      } finally {
        this.tmpPruneInFlight = undefined;
      }
    })();
  }

  start(): void {
    if (this.timers.length) return;
    void this.sweep();
    this.housekeeping();
    this.deps.pool.refill();
    this.timers.push(setInterval(() => void this.sweep(), VERIFY_SWEEP_MS));
    this.timers.push(setInterval(() => this.housekeeping(), HOUSEKEEPING_CHECK_MS));
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  async sweep(now = Date.now()): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const n = await this.deps.verification.expireDue(now);
      if (n > 0) this.deps.log.info("expired verifications", { count: n });
    } catch (err) {
      this.deps.log.error("verification sweep failed", { err });
    }
    try {
      await this.deps.groupRules?.sweepDeletions();
    } catch (err) {
      this.deps.log.error("message removal sweep failed", { err });
    } finally {
      this.sweeping = false;
    }
  }

  /**
   * Once per local day after 04:00: drop messages, usage and self-learning traces
   * older than 30 days, playbook runs and resolved skill drafts older than
   * 90 days, checkpoint, then start the daily reflection pass.
   */
  housekeeping(now = Date.now()): boolean {
    const { repos, timeZone, log } = this.deps;
    const today = localDate(now, timeZone);
    const last = repos.settings.get("last_housekeeping_date");
    if (last === today) {
      if (this.tmpPrunePendingDate === today) this.startTemporaryPrune(now, today);
      return false;
    }
    if (last !== null && localParts(now, timeZone).hour < HOUSEKEEPING_HOUR) return false;
    try {
      if (!this.consolidation.start("nightly", this.deps.memoryLlm ? "full" : "deterministic", undefined, now)) return false;
      const purged = repos.messages.purgeOlderThan(now - MESSAGE_RETENTION_MS);
      // The transcript follows the retention of the messages it belongs to.
      const purgedSessionEvents = repos.sessionEvents.purgeOlderThan(now - MESSAGE_RETENTION_MS);
      const purgedUsage = repos.usage.purgeOlderThan(now - MESSAGE_RETENTION_MS);
      const purgedTaskRuns = repos.taskStates.pruneRuns(now - TASK_RUN_RETENTION_MS);
      const purgedActionTokens = repos.actionTokens.purgeExpired(now);
      const purgedSessions = repos.adminSessions.purgeExpired(now);
      const purgedMediaSessions = repos.mediaSessions.pruneExpired(now);
      const purgedTraces = repos.traces.pruneOlderThan(now - TRACE_RETENTION_MS);
      // D14: sandbox records are kept 30 days; finished background tasks and jobs as long (DT-1).
      const purgedSandboxRuns = repos.sandboxRuns.pruneOlderThan(now - SANDBOX_RUN_RETENTION_MS);
      const purgedTasks = repos.durableTasks.pruneOlderThan(now - DURABLE_TASK_RETENTION_MS);
      // DU-92: moderation records are kept 30 days; a removal more than a day overdue is given up.
      const purgedModeration = repos.moderation.prune(now);
      // DU-112: the tool records of turns and runs are kept two weeks.
      const purgedToolAudits = repos.toolAudits.pruneOlderThan(now - TOOL_AUDIT_RETENTION_MS);
      let purgedSkillDrafts = 0;
      try {
        purgedSkillDrafts = repos.skillDrafts.pruneResolved(now - 90 * 86_400_000);
      } catch (err) {
        log.warn("removing old skill drafts failed", { err });
      }
      let purgedJobLogs = 0;
      try {
        purgedJobLogs = this.deps.sandboxJobs?.pruneLogs(now) ?? 0;
      } catch (err) {
        log.warn("removing old sandbox job logs failed", { err });
      }
      this.startTemporaryPrune(now, today);
      repos.pairingCodes.purgeExpired(now);
      repos.db.run("PRAGMA optimize;");
      repos.db.run("PRAGMA wal_checkpoint(PASSIVE);");
      repos.settings.set("last_housekeeping_date", today);
      log.info("daily housekeeping done", {
        purgedMessages: purged,
        purgedSessionEvents,
        purgedUsage,
        purgedTaskRuns,
        purgedActionTokens,
        purgedSessions,
        purgedMediaSessions,
        purgedTraces,
        purgedSandboxRuns,
        purgedTasks,
        purgedModeration,
        purgedToolAudits,
        purgedSkillDrafts,
        purgedJobLogs,
      });
      this.deps.compaction?.startNightly(now);
      this.deps.learning?.nightly(now);
      this.deps.reflection?.startNightly(now);
      return true;
    } catch (err) {
      log.error("housekeeping failed", { err });
      return false;
    }
  }
}
