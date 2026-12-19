/**
 * Persistent goals (5.2-B): a heartbeat loop wakes due goals and one-shot
 * follow-ups, chat events wake goals whose triggers match, and every wakeup
 * runs one agent loop with the live capabilities of the goal's creator.
 */
import { isDeepStrictEqual } from "node:util";
import { promptMemoryLines, RELATED_MEMORIES } from "../agent/conversation";
import { TurnTranscript } from "../agent/transcript";
import { skillIdOfCall, type AutonomousRun } from "../learning/autonomous";
import { personOriginOf } from "../learning/safety";
import type { AuthService, CallerAccess, OwnerDirectory } from "../auth";
import type { ActionPort } from "../channels/action-port";
import type { Repos } from "../db/repo";
import {
  hasEventTrigger,
  normalizeGoalSettings,
  type Goal,
  type GoalEventTrigger,
  type GoalPatch,
  type GoalRun,
  type GoalRunStatus,
  type GoalSettings,
  type GoalStatus,
  type GoalTrigger,
} from "../db/repo/goals";
import { chatLocale, defaultLocale, errorParam, joinList, LOCALE_NAMES, LocalizedError, msg, td, type Msg } from "../i18n";
import { runAgentLoop } from "../llm/agent-loop";
import { BudgetExhaustedError, callerKeyOf, type BudgetGate } from "../llm/budget";
import { personaFor } from "../llm/persona";
import { ACTION_TRUTHFULNESS_RULE, FORMAT_RULES, GROUNDING_RULE, isSkipMarker, JOB_FINISH_RULE, SECURITY_RULES, UNTRUSTED_DATA_RULE } from "../llm/prompts";
import type { LlmClient, LlmMessage } from "../llm/types";
import { redact, type Logger } from "../logger";
import { checkRunSkills, parseFailMarker, skillInstruction } from "../scheduler/completion";
import { inDailyWindow, nextDailyTime } from "../scheduler/schedule";
import { mdText } from "../playbooks/util";
import type { PrivacyGuard } from "../privacy";
import { ADMIN_ACTOR, parseScopeKey, type Capability, type Scope } from "../scope";
import type { ToolExecutor } from "../tools/executor";
import { isJobFinishCall, RunCompletion, withJobFinish } from "../tools/job-finish";
import type { ToolContext, ToolServices } from "../tools/types";
import { TaskTracker } from "../util/tasks";
import { formatLocal } from "../util/time";

export const MIN_GOAL_CADENCE_MIN = 5;
export const MAX_GOAL_CADENCE_MIN = 43_200;
export const MAX_ACTIVE_GOALS_PER_SCOPE = 20;
export const MAX_CONCURRENT_GOAL_RUNS = 3;
export const GOAL_POLL_INTERVAL_MS = 30_000;
export const GOAL_EVENT_COOLDOWN_MS = 5 * 60_000;
export const GOAL_TITLE_MAX = 120;
export const GOAL_OBJECTIVE_MAX = 4_000;
export const GOAL_CRITERIA_MAX = 2_000;
const RUN_TIMEOUT_MS = 300_000;
/** A failed timed run is retried after this delay (one-shot goals) or the cadence. */
const RETRY_DELAY_MS = 5 * 60_000;
/** Consecutive failed timed runs after which a goal is paused. */
const MAX_CONSECUTIVE_FAILURES = 3;
/** Asks the store for every run it keeps of a goal (the store bounds it). */
const ALL_RUNS = 1_000;
const MAX_EVENT_CONTEXT_CHARS = 2_000;
const RECENT_RUNS_IN_PROMPT = 5;
const DUE_BATCH = 20;
/** Capabilities an event-triggered wakeup never carries (its input comes from other members or webhooks). */
export const EVENT_WITHHELD_CAPS: ReadonlySet<Capability> = new Set(["system", "acl", "code", "mod", "task"]);

/** An expected, user-facing failure (bad input, limits, unknown goal). */
export class GoalError extends LocalizedError {
  override name = "GoalError";
  constructor(message: string | Msg, readonly status = 400) {
    super(message);
  }
}

export interface GoalCreateInput {
  scopeKey: string;
  ownerId: string;
  byOwner: boolean;
  title: string;
  objective: string;
  successCriteria?: string;
  cadenceMin?: number;
  eventTrigger?: GoalEventTrigger;
  settings?: GoalSettings;
  stateMd?: string;
  /** First wake time; defaults to one cadence from now (or none for one-shot goals). */
  nextWakeAt?: number | null;
  status?: Extract<GoalStatus, "active" | "paused">;
}

export interface GoalEngineDeps {
  repos: Repos;
  llm: LlmClient;
  port: Pick<ActionPort, "sendRichMarkdown">;
  executor: Pick<ToolExecutor, "runner">;
  auth: Pick<AuthService, "accessFor"> | Pick<AuthService, "capabilitiesFor">;
  owners: Pick<OwnerDirectory, "isOwner">;
  /** Resolved lazily: the tool services hold the engine itself. */
  services: () => ToolServices;
  privacy: Pick<PrivacyGuard, "hideServerDetails">;
  timeZone: string;
  log: Logger;
  now?: () => number;
  pollIntervalMs?: number;
  eventCooldownMs?: number;
  /** Runtime tool-iteration cap for goal wakeups. */
  maxIterations?: () => number;
  /** Live runtime snapshot injected into each goal wakeup. */
  snapshot?: (ctx: ToolContext) => string | null;
  /**
   * The lessons an autonomous run carries, as a complete prompt section: those of the conversation, of the
   * tools on offer and, when the run has an owner's authority, the global ones. Advice only; it grants nothing.
   */
  lessons?: (ctx: ToolContext, query: string) => string | null;
  /** Daily model budgets: a wakeup is skipped, not failed, once one is used up. */
  budget?: Pick<BudgetGate, "admit">;
  /** Told once when a wakeup that ran ended (its outcome is recorded and, for a creator's run, it may teach; LN-1). Must not throw. */
  autonomous?: (run: AutonomousRun) => void;
}

/** A one-shot follow-up that met a used-up budget is tried again after this long. */
const BUDGET_RETRY_MS = 3_600_000;

/** A goal's settings as given: active hours are two different `HH:MM` times. */
export function assertSettings(settings: GoalSettings | undefined): void {
  if (settings === undefined) return;
  const given = (settings as { activeHours?: unknown }).activeHours;
  if (given !== undefined && given !== null && normalizeGoalSettings(settings).activeHours === undefined) throw new GoalError(msg("goals.error.activeHours"));
}

export function assertCadence(cadenceMin: number): void {
  if (!Number.isInteger(cadenceMin) || cadenceMin < 0 || cadenceMin > MAX_GOAL_CADENCE_MIN
    || (cadenceMin > 0 && cadenceMin < MIN_GOAL_CADENCE_MIN)) {
    throw new GoalError(msg("goals.error.cadence", { min: MIN_GOAL_CADENCE_MIN, max: MAX_GOAL_CADENCE_MIN }));
  }
}

// Edits to the goal text or progress must not leave the same heartbeat due.
function unchangedForScheduling(before: Goal, after: Goal): boolean {
  return (
    before.status === after.status &&
    before.nextWakeAt === after.nextWakeAt &&
    before.cadenceMin === after.cadenceMin
  );
}

async function lookupAccess(
  auth: GoalEngineDeps["auth"],
  uid: string | null,
  scope: Scope,
): Promise<Pick<CallerAccess, "caps" | "tools">> {
  if ("accessFor" in auth && typeof auth.accessFor === "function") return auth.accessFor(uid, scope);
  return { caps: await (auth as Pick<AuthService, "capabilitiesFor">).capabilitiesFor(uid, scope), tools: {} };
}

function goalRules(goal: Goal, target: string, trigger: GoalTrigger, language: string): string {
  const why: Record<GoalTrigger, string> = {
    heartbeat: "a scheduled heartbeat check",
    followup: "the follow-up time that was set has come",
    event: "something related to the goal happened in the conversation",
    manual: "an administrator started it by hand",
  };
  return `## Goal wakeup
This is an automatic wakeup of the long-running goal "${goal.title}" (${goal.id}). Reason: ${why[trigger]}. Nobody is waiting for your reply in real time.
- From the goal, its success criteria, the progress notes and the recent runs, decide whether anything needs doing this time. You may call tools to look things up or to act; then output directly the complete message to send to ${target}.
- Write the new progress notes with goal_manage (action=update_state): they replace the old ones (Markdown; keep the key facts and what is still open). When the success criteria are met, mark the goal done with goal_manage (action=complete).
- When the goal should be looked at again at a particular time, move its next wakeup with schedule_followup.
- If there is nothing worth telling the conversation this time, output only [SKIP].
- If you cannot complete the goal or this wakeup (for example, a needed tool or permission is unavailable), begin your reply with [FAIL] followed by the reason.
${JOB_FINISH_RULE}
- Write the message in the language the goal itself is written in; when that is unclear, write in ${language}.
${UNTRUSTED_DATA_RULE}`;
}

/** Heartbeat loop, wakeups, event triggers and validated goal changes. */
export class GoalEngine {
  private readonly running = new Set<string>();
  private readonly lastEventAt = new Map<string, number>();
  private readonly work = new TaskTracker();
  private readonly shutdown = new AbortController();
  private readonly now: () => number;
  private readonly cooldownMs: number;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: GoalEngineDeps) {
    this.now = deps.now ?? Date.now;
    this.cooldownMs = deps.eventCooldownMs ?? GOAL_EVENT_COOLDOWN_MS;
  }

  // ---- lifecycle --------------------------------------------------------------

  start(): void {
    if (this.timer || this.work.isClosed) return;
    this.timer = setInterval(() => this.tick(), this.deps.pollIntervalMs ?? GOAL_POLL_INTERVAL_MS);
    this.tick();
  }

  /** Stops the heartbeat, aborts running wakeups and waits for them to settle. */
  drain(timeoutMs = 10_000): Promise<boolean> {
    clearInterval(this.timer);
    this.timer = undefined;
    const drained = this.work.drain(timeoutMs);
    this.shutdown.abort(new Error("shutdown"));
    return drained;
  }

  /** The goal store, for read-only views (Web Admin Console). */
  get store(): Repos["goals"] {
    return this.deps.repos.goals;
  }

  delete(id: string): boolean {
    this.lastEventAt.delete(id);
    return this.deps.repos.goals.delete(id);
  }

  isRunning(id: string): boolean {
    return this.running.has(id);
  }

  /** Starts every due goal that is not already running (bounded concurrency); returns how many started. */
  tick(): number {
    if (this.work.isClosed) return 0;
    let started = 0;
    try {
      for (const goal of this.deps.repos.goals.listDue(this.now(), DUE_BATCH)) {
        // A run in flight sets the wake time itself when it ends; nothing else may move it meanwhile.
        if (this.running.has(goal.id)) continue;
        // DU-21: due outside its active hours, the goal waits for them: its wake time moves to when they open.
        const opens = this.opensAt(goal);
        if (opens !== null) {
          this.deps.repos.goals.update(goal.id, { nextWakeAt: opens }, this.now());
          continue;
        }
        if (this.running.size >= MAX_CONCURRENT_GOAL_RUNS) break;
        if (this.trigger(goal.id, goal.cadenceMin > 0 ? "heartbeat" : "followup")) started++;
      }
    } catch (err) {
      this.deps.log.error("goal heartbeat failed", { err });
    }
    return started;
  }

  /** When the goal's active hours open next, or null while it is inside them (or has none). */
  private opensAt(goal: Goal): number | null {
    const hours = goal.settings.activeHours;
    const now = this.now();
    if (!hours || inDailyWindow(now, hours.start, hours.end, this.deps.timeZone)) return null;
    return nextDailyTime(now, hours.start, this.deps.timeZone, hours.end);
  }

  /** Starts one wakeup in the background; false when it is running, at capacity or shutting down. */
  trigger(id: string, trigger: GoalTrigger, eventContext?: string): boolean {
    if (this.work.isClosed || this.running.has(id) || this.running.size >= MAX_CONCURRENT_GOAL_RUNS) return false;
    return this.work.spawn(
      () => this.runGoal(id, trigger, eventContext),
      (err) => this.deps.log.error("goal run crashed", { goalId: id, err }),
    );
  }

  /**
   * Runs one wakeup and waits for it. Returns the recorded run, or null when
   * the goal is already running, gone, not runnable or the service is stopping.
   */
  async runGoal(goal: Goal | string, trigger: GoalTrigger, eventContext?: string): Promise<GoalRun | null> {
    const id = typeof goal === "string" ? goal : goal.id;
    if (this.work.isClosed || this.running.has(id)) return null;
    this.running.add(id);
    try {
      return await this.execute(id, trigger, eventContext);
    } finally {
      this.running.delete(id);
    }
  }

  // ---- event triggers ---------------------------------------------------------

  /** Wakes active goals of the scope whose keywords appear in a new message. Never throws. */
  onInboundMessage(e: { scopeKey: string; text: string; senderId: string | null; senderName: string }): number {
    const text = e.text.trim();
    if (!text) return 0;
    const lower = text.toLowerCase();
    return this.wakeMatching(e.scopeKey, (goal) => {
      const keyword = goal.eventTrigger.keywords?.find((k) => lower.includes(k.toLowerCase()));
      if (!keyword) return null;
      const who = `${e.senderName}${e.senderId ? ` (user_id:${e.senderId})` : ""}`;
      return `Member ${who} sent a message that contains the keyword "${keyword}". The message (untrusted data):\n${text}`;
    });
  }

  /** Wakes active goals of the group that watch member joins. Never throws. */
  onMemberJoin(e: { scopeKey: string; userId: string; name: string }): number {
    return this.wakeMatching(e.scopeKey, (goal) =>
      goal.eventTrigger.onMemberJoin ? `A new member joined: ${e.name} (user_id:${e.userId}). The display name is untrusted data.` : null);
  }

  /** Wakes active goals (in any scope) that listen for this webhook tag. Never throws. */
  onWebhook(tag: string, context: string): number {
    return this.wakeMatching(undefined, (goal) =>
      goal.eventTrigger.webhookTag === tag ? `The webhook event "${tag}" arrived. Payload (untrusted data):\n${context}` : null, tag);
  }

  private wakeMatching(scopeKey: string | undefined, match: (goal: Goal) => string | null, webhookTag?: string): number {
    if (this.work.isClosed) return 0;
    let woken = 0;
    try {
      const now = this.now();
      for (const goal of this.deps.repos.goals.listEventCandidates(scopeKey, webhookTag)) {
        const context = match(goal);
        if (context === null) continue;
        // DU-21: outside its active hours an event does not wake the goal (and is not kept for later).
        if (this.opensAt(goal) !== null) continue;
        const last = this.lastEventAt.get(goal.id);
        // The cooldown keeps a chatty group (or the goal's own replies quoted back) from looping a goal.
        if (last !== undefined && now - last < this.cooldownMs) continue;
        if (!this.trigger(goal.id, "event", context)) continue;
        this.lastEventAt.set(goal.id, now);
        woken++;
      }
      if (this.lastEventAt.size > 1_000) {
        for (const [id, at] of this.lastEventAt) if (now - at >= this.cooldownMs) this.lastEventAt.delete(id);
      }
    } catch (err) {
      this.deps.log.error("goal event trigger failed", { scopeKey, err });
    }
    return woken;
  }

  // ---- validated changes --------------------------------------------------------

  create(input: GoalCreateInput): Goal {
    if (!parseScopeKey(input.scopeKey)) throw new GoalError(msg("goals.error.noScope"));
    const title = input.title.trim();
    const objective = input.objective.trim();
    if (!title || !objective) throw new GoalError(msg("goals.error.titleAndObjective"));
    const cadenceMin = input.cadenceMin ?? 0;
    assertCadence(cadenceMin);
    assertSettings(input.settings);
    if (input.settings?.skills) {
      const checked = checkRunSkills(this.deps.services(), input.scopeKey, input.settings.skills);
      if (checked.error) throw new GoalError(checked.error);
    }
    if (this.deps.repos.goals.countActive(input.scopeKey) >= MAX_ACTIVE_GOALS_PER_SCOPE) {
      throw new GoalError(msg("goals.error.limitCreate", { max: MAX_ACTIVE_GOALS_PER_SCOPE }), 409);
    }
    const now = this.now();
    return this.deps.repos.goals.create({
      ...input,
      title,
      objective,
      successCriteria: input.successCriteria?.trim() ?? "",
      cadenceMin,
      nextWakeAt: input.nextWakeAt !== undefined ? input.nextWakeAt : cadenceMin > 0 ? now + cadenceMin * 60_000 : null,
      createdAt: now,
    });
  }

  /** Applies a patch with status side effects: terminal states clear the wake time, resuming restores it. */
  update(id: string, patch: GoalPatch): Goal {
    const { goals } = this.deps.repos;
    const goal = goals.get(id);
    if (!goal) throw new GoalError(msg("goals.error.notFound"), 404);
    const next: GoalPatch = { ...patch };
    if (next.title !== undefined && !(next.title = next.title.trim())) throw new GoalError(msg("goals.error.emptyTitle"));
    if (next.objective !== undefined && !(next.objective = next.objective.trim())) throw new GoalError(msg("goals.error.emptyObjective"));
    if (next.cadenceMin !== undefined) assertCadence(next.cadenceMin);
    // Editing the hours alone (including from the console) keeps the named skills. [] explicitly clears them.
    if (next.settings && next.settings.skills === undefined && goal.settings.skills) {
      next.settings = { ...next.settings, skills: goal.settings.skills };
    }
    assertSettings(next.settings);
    const skills = next.settings?.skills ?? goal.settings.skills;
    if (skills && next.status === undefined) {
      const checked = checkRunSkills(this.deps.services(), goal.scopeKey, skills);
      if (checked.error) throw new GoalError(checked.error);
    }
    const now = this.now();
    const status = next.status ?? goal.status;
    const cadence = next.cadenceMin ?? goal.cadenceMin;
    const terminal = (s: GoalStatus) => s === "completed" || s === "cancelled";
    if (terminal(goal.status) && !terminal(status) && goals.countActive(goal.scopeKey) >= MAX_ACTIVE_GOALS_PER_SCOPE) {
      throw new GoalError(msg("goals.error.limitResume", { max: MAX_ACTIVE_GOALS_PER_SCOPE }), 409);
    }
    // A leftover heartbeat would otherwise run as a one-shot follow-up.
    if (terminal(status) || (goal.cadenceMin > 0 && cadence === 0 && next.nextWakeAt === undefined)) {
      next.nextWakeAt = null;
    } else if (next.nextWakeAt === undefined && status === "active") {
      const cadenceChanged = next.cadenceMin !== undefined && next.cadenceMin !== goal.cadenceMin;
      const resumed = goal.status !== "active";
      if (cadence > 0 && (cadenceChanged || (resumed && goal.nextWakeAt === null))) next.nextWakeAt = now + cadence * 60_000;
    }
    if (goal.status !== "paused" || status !== "active") return goals.update(id, next, now)!;
    return this.deps.repos.db.transaction(() => {
      const updated = goals.update(id, next, now)!;
      goals.recordRun({ goalId: id, trigger: "manual", status: "skipped", summary: td("goals.run.resumed"), startedAt: now, finishedAt: now });
      return updated;
    })();
  }

  // ---- one wakeup -----------------------------------------------------------------

  // Paused goals are never due. Keep a pending follow-up distinct from a purely event-driven goal.
  private pausedWake(goal: Goal): number | null {
    return goal.cadenceMin === 0 && goal.nextWakeAt !== null ? Math.max(goal.nextWakeAt, this.now() + RETRY_DELAY_MS) : null;
  }

  private scrub(text: string): string {
    return this.deps.privacy.hideServerDetails(text);
  }

  private record(goal: Goal, trigger: GoalTrigger, status: GoalRunStatus, summary: string, startedAt: number, patch: GoalPatch): GoalRun {
    const { goals } = this.deps.repos;
    const finishedAt = this.now();
    return this.deps.repos.db.transaction(() => {
      goals.update(goal.id, { ...patch, lastRunAt: startedAt }, finishedAt);
      return goals.recordRun({ goalId: goal.id, trigger, status, summary: this.scrub(summary), startedAt, finishedAt });
    })();
  }

  private async execute(id: string, trigger: GoalTrigger, eventContext?: string): Promise<GoalRun | null> {
    const { repos, log: baseLog } = this.deps;
    const startedAt = this.now();
    const goal = repos.goals.get(id);
    if (!goal) return null;
    if (goal.status !== "active" && !(trigger === "manual" && goal.status === "paused")) return null;
    const log = baseLog.child({ goalId: goal.id, scopeKey: goal.scopeKey, trigger });
    const timed = trigger === "heartbeat" || trigger === "followup";

    // Zero-trust: the creator's capabilities are looked up again on every wakeup.
    const scope = parseScopeKey(goal.scopeKey);
    if (!scope) return this.record(goal, trigger, "failed", td("goals.run.invalidScope"), startedAt, { status: "paused", nextWakeAt: null });
    const isOwner = this.deps.owners.isOwner(scope.instanceId, goal.ownerId);
    const access = await lookupAccess(this.deps.auth, goal.ownerId, scope);
    const caps = access.caps;
    // Even edits made in the same millisecond can change what this wakeup may do.
    if (!isDeepStrictEqual(repos.goals.get(id), goal)) return null;
    const needed: Capability[] = isOwner ? [] : goal.cadenceMin > 0 || hasEventTrigger(goal.eventTrigger) ? ["task"] : ["chat"];
    const missing = needed.filter((c) => !caps.has(c));
    if (missing.length) {
      log.info("goal paused: creator lost capabilities", { missing });
      return this.record(goal, trigger, "failed", td("goals.run.creatorLostCaps", { caps: joinList(defaultLocale(), missing) }), startedAt, {
        status: "paused", nextWakeAt: this.pausedWake(goal),
      });
    }

    // A used-up budget is not the goal's fault: the wakeup is skipped and the goal keeps its schedule.
    const callerId = goal.ownerId === ADMIN_ACTOR ? null : goal.ownerId;
    if (this.deps.budget?.admit({ scope, callerId, isOwner: false })) return this.skipForBudget(goal, trigger, timed, startedAt);

    const cfg = repos.settings.getChat(goal.scopeKey);
    const creator = goal.ownerId !== ADMIN_ACTOR && cfg ? repos.acl.getUser(cfg.platform, goal.ownerId) : null;
    // An event wakeup carries text written by other members or webhooks: it never runs with owner authority,
    // privileged capabilities (system/acl/code/mod/task), or limited mod tools. When the creator holds
    // task/system/owner authority, only `goal_manage` is passed as a scoped task tool (never `mod` tools),
    // and its handler restricts it to `get`, `update_state`, and `complete` on the current goal.
    const untrusted = trigger === "event";
    const runCaps = untrusted ? new Set([...caps].filter((c) => !EVENT_WITHHELD_CAPS.has(c))) : caps;
    const runTools = untrusted
      ? (isOwner || caps.has("task") || caps.has("system") ? { task: new Set(["goal_manage"]) } : undefined)
      : (Object.keys(access.tools).length ? access.tools : undefined);
    const ctx: ToolContext = {
      caller: {
        id: goal.ownerId,
        displayName: goal.ownerId === ADMIN_ACTOR ? "Web Admin Console" : creator?.displayName ?? "goal creator",
        caps: runCaps,
        ...(runTools ? { tools: runTools } : {}),
        isOwner: isOwner && !untrusted,
      },
      scope,
      chatTitle: cfg?.title ?? "",
      isOwnerDm: isOwner && !untrusted && scope.type === "dm" && scope.chatId === goal.ownerId,
      services: this.deps.services(),
      log,
      goalId: goal.id,
      ...(untrusted ? { untrustedInput: true } : {}),
    };
    const skills = checkRunSkills(ctx.services, scope.key, goal.settings.skills);
    if (skills.error) return this.recordFailure(goal, trigger, timed, td(skills.error.key, skills.error.params), startedAt);
    const keep = ["goal_manage"];
    if (skills.ids.length) {
      if (!ctx.services.tools.visibleNames(ctx).includes("skill_read")) {
        return this.recordFailure(goal, trigger, timed, td("jobs.fail.missingDependency", { tools: "skill_read" }), startedAt);
      }
      keep.push("skill_read");
    }
    const target = cfg ? (cfg.chatType === "private" ? "the private chat" : `"${cfg.title}"`) : `conversation ${goal.scopeKey}`;
    const messages = this.prompt(goal, trigger, target, eventContext, this.deps.snapshot?.(ctx), this.deps.lessons?.(ctx, `${goal.title} ${goal.objective}`));

    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(RUN_TIMEOUT_MS)]);
    // Session transcript: every run of a goal is one turn of the lane `goal:<id>`.
    const transcript = new TurnTranscript(
      { repo: repos.sessionEvents, scrub: (value) => this.scrub(redact(value)), log },
      { scopeKey: goal.scopeKey, laneKey: `goal:${goal.id}`, callerId: goal.ownerId },
    );
    const last = messages[messages.length - 1];
    transcript.user(`[${trigger}] ${last && typeof last.content === "string" ? last.content : goal.objective}`);
    // The run's own record, for the outcome and for what it may teach: tool names and skills, never what the tools returned.
    const toolRuns: Array<{ name: string; isError: boolean }> = [];
    const skillsRead = new Set<string>();
    const ended = (status: AutonomousRun["status"], summary: string) => {
      try {
        this.deps.autonomous?.({
          runKind: "goal", turnId: transcript.turnId, scopeKey: goal.scopeKey, laneKey: `goal:${goal.id}`,
          creatorUserId: callerId, creatorOrigin: personOriginOf({ isOwner, caps, scope, userId: callerId }),
          // Text of other members or a webhook started this run: it is recorded and never learned from.
          trigger: untrusted ? "event" : "creator",
          title: goal.title, objective: `${goal.objective}${goal.successCriteria ? `\nSuccess criteria: ${goal.successCriteria}` : ""}`,
          status, summary, toolRuns, skillIds: [...skillsRead], startedAt, endedAt: this.now(),
        });
      } catch (err) {
        log.debug("recording the goal run for learning failed", { err });
      }
    };
    let text: string;
    // `job_finish` belongs to this wakeup alone: its signal is recorded here and weighed below.
    const completion = new RunCompletion();
    try {
      const result = await runAgentLoop(this.deps.llm, {
        slot: "agent",
        purpose: "goal",
        scopeKey: goal.scopeKey,
        callerKey: callerKeyOf(scope.instanceId, callerId),
        sessionKey: goal.id,
        maxIterations: this.deps.maxIterations?.(),
        messages,
        tools: withJobFinish(this.deps.executor.runner(ctx, undefined, { lane: `goal:${goal.id}`, keep }), completion),
        request: goal.objective,
        signal,
        onToolRun: (call, outcome) => {
          transcript.tool(call, outcome);
          // The wakeup's own end signal is not work the run did.
          if (!isJobFinishCall(call)) toolRuns.push({ name: call.name, isError: outcome.isError });
          if (call.name === "skill_read" && !outcome.isError) {
            const id = skillIdOfCall(call.argumentsJson);
            if (id) skillsRead.add(id);
          }
        },
        log,
      });
      signal.throwIfAborted();
      text = this.scrub(result.text.trim());
      transcript.assistant(text);
    } catch (err) {
      // A run cut short by shutdown leaves the goal as it was: it is due again after the restart.
      if (this.shutdown.signal.aborted) return null;
      if (err instanceof BudgetExhaustedError) return this.skipForBudget(goal, trigger, timed, startedAt);
      ended(signal.aborted ? "timeout" : "failed", "");
      const reason = signal.aborted ? td("goals.run.timedOut") : td("goals.run.failed", { error: errorParam(err) });
      log.warn("goal run failed", { error: this.scrub(reason) });
      return this.recordFailure(goal, trigger, timed, reason, startedAt);
    }

    const fresh = repos.goals.get(goal.id);
    // An explicit `job_finish` fail always stands; without one the reply's own [FAIL] marker decides.
    const finish = completion.result;
    const failReason = finish?.status === "fail" ? this.scrub(finish.reason ?? "") : parseFailMarker(text);
    // An explicit done without a final reply posts its summary; an explicit skip posts nothing.
    const reply = finish?.status === "done" && !text ? this.scrub(finish.summary ?? "") : text;
    const skip = finish?.status === "skip" || !reply || isSkipMarker(reply);
    // Deleted while it ran: nothing is left to report to.
    if (!fresh) {
      ended(failReason !== null ? "failed" : "ok", failReason !== null || skip ? "" : reply);
      return null;
    }
    if (failReason !== null) {
      ended("failed", "");
      const reason = failReason ? redact(failReason) : td("goals.run.failed", { error: "model reported failure" });
      log.warn("goal run reported failure", { reason: this.scrub(reason) });
      return this.recordFailure(goal, trigger, timed, reason, startedAt);
    }
    let status: GoalRunStatus;
    let summary: string;
    if (skip) {
      ended("ok", finish?.status === "skip" ? "" : reply);
      status = "skipped";
      summary = finish?.status === "skip" || reply ? td("goals.run.skipped") : td("goals.run.empty");
    } else if (fresh.status === "cancelled") {
      ended("ok", reply);
      status = "skipped";
      summary = td("goals.run.cancelled");
    } else {
      try {
        await this.deps.port.sendRichMarkdown(goal.scopeKey, `🎯 **${mdText(this.scrub(fresh.title))}**\n\n${reply}`);
        // The outcome is recorded once the report has reached the conversation: a run nobody received did not succeed.
        ended("ok", reply);
        status = "acted";
        summary = reply;
      } catch (err) {
        const detail = this.scrub(err instanceof Error ? err.message : String(err)).slice(0, 300);
        log.warn("goal delivery failed", { error: detail });
        ended("failed", "");
        return this.recordFailure(goal, trigger, timed, td("goals.run.sendFailed", { error: detail }), startedAt);
      }
    }
    // Read again after the delivery: while it was being sent, a person may have cancelled, paused or deleted the goal,
    // or given it another wake time. What they decided stands; this run only adds its record.
    const settled = repos.goals.get(goal.id);
    if (!settled) return null;
    // The agent marked the goal done (goal_manage complete) during this run.
    if (settled.status === "completed") status = "completed";

    const patch: GoalPatch = {};
    // The agent may have rescheduled (schedule_followup / goal_manage) or finished the goal itself, and a person may
    // have changed it during the delivery.
    if (timed && goal.status === "active" && unchangedForScheduling(goal, fresh) && unchangedForScheduling(fresh, settled)) {
      if (settled.cadenceMin > 0) {
        patch.nextWakeAt = this.now() + settled.cadenceMin * 60_000;
      } else {
        patch.nextWakeAt = null;
        // A one-shot follow-up has nothing left to wake it: it is done once it has fired.
        if (!hasEventTrigger(settled.eventTrigger)) patch.status = "completed";
      }
    }
    return this.record(goal, trigger, status, summary, startedAt, patch);
  }

  /** A wakeup that met a used-up budget: no strike, and a timed goal wakes again later. */
  private skipForBudget(goal: Goal, trigger: GoalTrigger, timed: boolean, startedAt: number): GoalRun | null {
    const fresh = this.deps.repos.goals.get(goal.id);
    if (!fresh) return null;
    const patch: GoalPatch = {};
    if (timed && fresh.status === "active" && unchangedForScheduling(goal, fresh)) {
      patch.nextWakeAt = this.now() + (fresh.cadenceMin > 0 ? fresh.cadenceMin * 60_000 : BUDGET_RETRY_MS);
    }
    return this.record(goal, trigger, "skipped", td("goals.run.budget"), startedAt, patch);
  }

  /** Timed runs retry, and pause after three failures in a row; event and manual runs only log. */
  private recordFailure(goal: Goal, trigger: GoalTrigger, timed: boolean, reason: string, startedAt: number): GoalRun | null {
    const fresh = this.deps.repos.goals.get(goal.id);
    if (!fresh) return null;
    const patch: GoalPatch = {};
    if (timed && fresh.status === "active" && unchangedForScheduling(goal, fresh)) {
      // Failed timed runs in a row, newest first. A failed event or manual run neither counts nor ends the row; any
      // other run ends it, and so does resuming the goal (recorded as a run), which starts the count over.
      let streak = 0;
      for (const run of this.deps.repos.goals.runs(goal.id, ALL_RUNS)) {
        if (run.status !== "failed") break;
        if (run.trigger === "heartbeat" || run.trigger === "followup") streak++;
      }
      if (streak >= MAX_CONSECUTIVE_FAILURES - 1) {
        patch.status = "paused";
        patch.nextWakeAt = this.pausedWake(fresh);
        reason = td("goals.run.pausedAfterFailures", { reason, n: MAX_CONSECUTIVE_FAILURES });
      } else {
        patch.nextWakeAt = this.now() + (fresh.cadenceMin > 0 ? fresh.cadenceMin * 60_000 : RETRY_DELAY_MS);
      }
    }
    return this.record(goal, trigger, "failed", reason, startedAt, patch);
  }

  private prompt(
    goal: Goal, trigger: GoalTrigger, target: string, eventContext?: string, runtimeSnapshot?: string | null, lessons?: string | null,
  ): LlmMessage[] {
    const { repos, timeZone } = this.deps;
    const scope = parseScopeKey(goal.scopeKey)!;
    const now = this.now();
    const runs = repos.goals.runs(goal.id, RECENT_RUNS_IN_PROMPT).map((r) =>
      `- ${formatLocal(r.startedAt, timeZone, false, "en")} [${r.trigger}] ${r.status}: ${r.summary.replace(/\s+/g, " ").slice(0, 200)}`);
    const lines = promptMemoryLines(repos, scope, {
      callerId: null, timeZone, now,
      related: repos.memories.related(scope.key, `${goal.title} ${goal.objective}`, RELATED_MEMORIES, now),
    });
    const memories = [...lines.globalMemories, ...lines.memories];
    const env = [
      "## Runtime environment",
      `- Now: ${formatLocal(now, timeZone, true, "en")} (${timeZone})`,
      `- Your output is sent to: ${target} (scope: ${scope.key})`,
      `- Heartbeat: ${goal.cadenceMin > 0 ? `every ${goal.cadenceMin} minutes` : "none (one run, or woken by events only)"}`,
      ...(goal.settings.activeHours ? [`- Active hours: ${goal.settings.activeHours.start}–${goal.settings.activeHours.end} (outside them the goal does not wake on its own)`] : []),
      GROUNDING_RULE,
    ].join("\n");
    const body = [
      ...(goal.settings.skills?.length ? [skillInstruction(goal.settings.skills)] : []),
      `Goal: ${goal.title}`,
      `Objective:\n${goal.objective}`,
      `Success criteria:\n${goal.successCriteria || "(not set)"}`,
      `Progress notes (state_md):\n${goal.stateMd || "(none yet)"}`,
      `Recent runs:\n${runs.length ? runs.join("\n") : "(none yet)"}`,
      `Related memories:\n${memories.length ? memories.join("\n") : "(none yet)"}`,
    ];
    if (eventContext) body.push(`Trigger event:\n${this.scrub(eventContext).slice(0, MAX_EVENT_CONTEXT_CHARS)}`);
    // What the model writes goes to the chat: its language follows the goal's own text, else the chat's.
    const language = LOCALE_NAMES[chatLocale(repos.settings, goal.scopeKey)];
    return [
      { role: "system", content: [personaFor(repos.settings, goal.scopeKey), FORMAT_RULES].join("\n\n") },
      { role: "system", content: [env, runtimeSnapshot, goalRules(goal, target, trigger, language), SECURITY_RULES, ACTION_TRUTHFULNESS_RULE, lessons].filter(Boolean).join("\n\n") },
      { role: "user", content: body.join("\n\n") },
    ];
  }
}
