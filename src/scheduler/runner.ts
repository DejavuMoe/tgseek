import { join } from "node:path";
import type { VerificationService } from "../bot/verification";
import type { VerifyPool } from "../bot/verify-pool";
import type { Repos } from "../db/repo";
import type { LlmClient } from "../llm/types";
import type { Logger } from "../logger";
import { consolidateDeterministic, consolidateMemories } from "../memory/consolidator";
import { localDate, localParts } from "../util/time";

export const VERIFY_SWEEP_MS = 10_000;
export const HEARTBEAT_MS = 30_000;
const HOUSEKEEPING_CHECK_MS = 10 * 60_000;
export const MESSAGE_RETENTION_MS = 30 * 86_400_000;
/** Playbook run history (`task_runs`) is kept this long. */
export const TASK_RUN_RETENTION_MS = 90 * 86_400_000;
/** Local hour from which the daily cleanup may run (low-traffic window). */
const HOUSEKEEPING_HOUR = 4;

export const HEARTBEAT_FILE = ".heartbeat";

export interface RunnerDeps {
  repos: Repos;
  verification: Pick<VerificationService, "expireDue">;
  pool: Pick<VerifyPool, "refill">;
  dataDir: string;
  isHealthy?: () => boolean;
  timeZone: string;
  log: Logger;
  /**
   * Enables the LLM-assisted memory consolidation pass (digest slot) after the
   * daily housekeeping; without it only the deterministic pass runs.
   */
  memoryLlm?: LlmClient;
}

/**
 * Built-in background loops: verification timeout sweep (every 10 s), daily
 * message retention cleanup, and a heartbeat file for the container health
 * check. Persistent scheduled jobs run separately in `JobScheduler` (jobs.ts).
 */
export class Runner {
  private timers: Array<ReturnType<typeof setInterval>> = [];
  private sweeping = false;
  private consolidating = false;

  constructor(private readonly deps: RunnerDeps) {}

  start(): void {
    void this.sweep();
    this.housekeeping();
    void this.heartbeat();
    this.deps.pool.refill();
    this.timers.push(setInterval(() => void this.sweep(), VERIFY_SWEEP_MS));
    this.timers.push(setInterval(() => this.housekeeping(), HOUSEKEEPING_CHECK_MS));
    this.timers.push(setInterval(() => void this.heartbeat(), HEARTBEAT_MS));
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
    } finally {
      this.sweeping = false;
    }
  }

  /** Once per local day after 04:00: drop messages and usage older than 30 days and playbook runs older than 90, then checkpoint. */
  housekeeping(now = Date.now()): boolean {
    const { repos, timeZone, log } = this.deps;
    const today = localDate(now, timeZone);
    const last = repos.settings.get("last_housekeeping_date");
    if (last === today) return false;
    if (last !== null && localParts(now, timeZone).hour < HOUSEKEEPING_HOUR) return false;
    try {
      const purged = repos.messages.purgeOlderThan(now - MESSAGE_RETENTION_MS);
      const purgedUsage = repos.usage.purgeOlderThan(now - MESSAGE_RETENTION_MS);
      const purgedMemories = repos.memories.purgeExpired(now);
      const purgedTaskRuns = repos.taskStates.pruneRuns(now - TASK_RUN_RETENTION_MS);
      const purgedActionTokens = repos.actionTokens.purgeExpired(now);
      const memory = consolidateDeterministic(repos, { now });
      repos.db.run("PRAGMA optimize;");
      repos.db.run("PRAGMA wal_checkpoint(PASSIVE);");
      repos.settings.set("last_housekeeping_date", today);
      log.info("daily housekeeping done", {
        purgedMessages: purged,
        purgedUsage,
        purgedMemories,
        purgedTaskRuns,
        purgedActionTokens,
        dedupedMemories: memory.deduplicated,
      });
      if (this.deps.memoryLlm) void this.consolidateWithLlm(this.deps.memoryLlm, now);
      return true;
    } catch (err) {
      log.error("housekeeping failed", { err });
      return false;
    }
  }

  /** Background LLM consolidation pass; never overlaps itself and never throws. */
  private async consolidateWithLlm(llm: LlmClient, now: number): Promise<void> {
    if (this.consolidating) return;
    this.consolidating = true;
    try {
      const report = await consolidateMemories(this.deps.repos, { now, llm, log: this.deps.log });
      if (report.merged > 0) this.deps.log.info("memory consolidation done", { ...report });
    } catch (err) {
      this.deps.log.warn("memory consolidation failed", { err });
    } finally {
      this.consolidating = false;
    }
  }

  async heartbeat(): Promise<void> {
    try {
      if (this.deps.isHealthy?.() === false) {
        this.deps.log.warn("heartbeat skipped: polling is inactive");
        return;
      }
      await Bun.write(join(this.deps.dataDir, HEARTBEAT_FILE), String(Date.now()));
    } catch (err) {
      this.deps.log.warn("heartbeat write failed", { err });
    }
  }
}
