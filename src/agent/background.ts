import { randomBytes } from "node:crypto";
import type { ActionPort } from "../channels/action-port";
import { chatLocale, t, td } from "../i18n";
import { runAgentLoop } from "../llm/agent-loop";
import { personaFor } from "../llm/persona";
import { ACTION_TRUTHFULNESS_RULE, FORMAT_RULES, SECURITY_RULES } from "../llm/prompts";
import { BudgetExhaustedError, callerKeyOf, type BudgetGate } from "../llm/budget";
import type { LlmClient } from "../llm/types";
import { redact, type Logger } from "../logger";
import { mdText } from "../playbooks/util";
import type { PrivacyGuard } from "../privacy";
import type { Capability } from "../scope";
import { parseFailMarker } from "../scheduler/completion";
import { BG_MAX_ITERATIONS_DEFAULT } from "../settings";
import type { ToolExecutor } from "../tools/executor";
import { isJobFinishCall, RunCompletion, withJobFinish } from "../tools/job-finish";
import { ToolError, type ToolContext } from "../tools/types";
import { TaskTracker } from "../util/tasks";
import { skillIdOfCall, type AutonomousRun } from "../learning/autonomous";
import { personOriginOf } from "../learning/safety";
import type { DurableTask, DurableTasksRepo } from "../db/repo/durable-tasks";
import { TurnTranscript } from "./transcript";

export const MAX_CONCURRENT_BG_TASKS = 4;
const MAX_TASKS_PER_SCOPE = 2;
const MAX_FINISHED_TASKS = 100;
const MAX_STEPS = 30;
const DEFAULT_TIMEOUT_MS = 600_000;

const BACKGROUND_TASK_RULES =
  "## Background task\nYou are running a separate background task; nobody is waiting on the chat for it. When you finish, summarize in Markdown what was actually achieved and what is still open. If you cannot complete the task (for example, a needed tool or permission is unavailable), begin your reply with [FAIL] followed by the reason, or call the job_finish tool with status=fail and the reason. Your reply is sent to the conversation that started the task: write it in the language of the task instruction.";

export interface BackgroundTask {
  id: string;
  scopeKey: string;
  instanceId: string;
  chatId: string;
  threadId?: string;
  title: string;
  prompt: string;
  caller: { id: string | null; name: string; isOwner: boolean; caps: Capability[]; tools?: { mod?: string[] } };
  /** `interrupted`: the service stopped while it ran (DT-1); it is never resumed, only run again on request. */
  status: "queued" | "running" | "done" | "failed" | "cancelled" | "interrupted";
  steps: string[];
  startedAt: number | null;
  finishedAt: number | null;
  resultSummary: string | null;
  error: string | null;
}

function cloneCallerTools(tools?: { mod?: readonly string[] | ReadonlySet<string> }): { mod?: string[] } | undefined {
  if (!tools?.mod) return undefined;
  const mod = [...tools.mod];
  return mod.length ? { mod } : undefined;
}

interface BackgroundTaskDeps {
  llm: LlmClient;
  port: Pick<ActionPort, "sendRichMarkdown">;
  executor: Pick<ToolExecutor, "runner">;
  privacy: Pick<PrivacyGuard, "hideServerDetails">;
  log: Logger;
  /** Runtime background tool-iteration cap (defaults to `BG_MAX_ITERATIONS_DEFAULT`). */
  maxIterations?: () => number;
  /** Live runtime snapshot injected into the background worker's system prompt. */
  snapshot?: (ctx: ToolContext) => string | null;
  /**
   * The lessons an autonomous run carries, as a complete prompt section: those of the conversation, of the
   * tools on offer and, when the run has an owner's authority, the global ones. Advice only; it grants nothing.
   */
  lessons?: (ctx: ToolContext, query: string) => string | null;
  /** Daily model budgets: a task is not started, and stops, once one is used up. */
  budget?: Pick<BudgetGate, "admit">;
  /** Told once when a task that ran ended (its outcome is recorded and it may teach under its creator's authority; LN-1). Must not throw. */
  autonomous?: (run: AutonomousRun) => void;
  /** `durable_tasks` (DT-1): every task is a row with its steps, so a restart can tell what was interrupted. */
  store?: Pick<DurableTasksRepo, "insert" | "update" | "get" | "list">;
}

/** A stored row as the console and `manage_background_task` read a task. */
function fromStored(row: DurableTask): BackgroundTask {
  const tools = cloneCallerTools(row.caller.tools);
  return {
    id: row.id,
    scopeKey: row.scopeKey,
    instanceId: row.instanceId,
    chatId: row.chatId,
    ...(row.threadId ? { threadId: row.threadId } : {}),
    title: row.title,
    prompt: typeof row.payload.prompt === "string" ? row.payload.prompt : "",
    caller: {
      id: row.caller.id,
      name: row.caller.name,
      isOwner: row.caller.isOwner,
      caps: row.caller.caps as Capability[],
      ...(tools ? { tools } : {}),
    },
    status: row.status === "timeout" ? "failed" : row.status,
    steps: row.steps,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    resultSummary: row.resultSummary,
    error: row.error,
  };
}

export class BackgroundTaskManager {
  private readonly active = new Map<string, { task: BackgroundTask; controller: AbortController }>();
  private readonly finished: BackgroundTask[] = [];
  private readonly work = new TaskTracker();
  /** Set by `drain`: a task ended by the shutdown keeps its stored `running` row, so the next start marks it interrupted. */
  private closing = false;

  constructor(private readonly deps: BackgroundTaskDeps) {}

  /** Writes a task's state to its row. A row that cannot be written never stops the task. */
  private persist(task: BackgroundTask, log?: Pick<Logger, "warn">, pendingDelivery?: string | null): void {
    const store = this.deps.store;
    if (!store) return;
    try {
      store.update(task.id, {
        status: task.status,
        pendingDelivery,
        steps: task.steps,
        resultSummary: task.resultSummary,
        error: task.error,
        startedAt: task.startedAt,
        finishedAt: task.status === "queued" || task.status === "running" ? null : task.finishedAt,
      });
    } catch (err) {
      (log ?? this.deps.log).warn("storing a background task failed", { taskId: task.id, err });
    }
  }

  spawn(input: { title: string; instruction: string; timeoutSec?: number }, ctx: ToolContext): string {
    if (this.work.isClosed) throw new ToolError("The service is shutting down; a background task cannot be started.");
    if (this.active.size >= MAX_CONCURRENT_BG_TASKS) throw new ToolError("The global limit of concurrent background tasks is reached; try again later.");
    const { scope, caller } = ctx;
    // Autonomous work is never exempt from a budget, whoever started it.
    if (this.deps.budget?.admit({ scope, callerId: caller.id, isOwner: false })) {
      throw new ToolError("Today's model budget is used up; a background task cannot be started before tomorrow. Tell the user so.");
    }
    if ([...this.active.values()].filter(({ task }) => task.scopeKey === scope.key).length >= MAX_TASKS_PER_SCOPE) {
      throw new ToolError("This conversation already has two background tasks; wait for one or cancel one.");
    }

    let id: string;
    do {
      id = `bg_${randomBytes(4).toString("hex")}`;
    } while (this.active.has(id) || this.finished.some((task) => task.id === id) || this.deps.store?.get(id));
    const callerTools = cloneCallerTools(caller.tools);
    const task: BackgroundTask = {
      id,
      scopeKey: scope.key,
      instanceId: scope.instanceId,
      chatId: scope.chatId,
      threadId: ctx.turn?.threadId,
      title: this.scrub(input.title),
      prompt: this.scrub(input.instruction),
      caller: {
        id: caller.id,
        name: this.scrub(caller.displayName),
        isOwner: caller.isOwner,
        caps: [...caller.caps],
        ...(callerTools ? { tools: callerTools } : {}),
      },
      status: "queued",
      steps: [],
      startedAt: null,
      finishedAt: null,
      resultSummary: null,
      error: null,
    };
    const controller = new AbortController();
    const timeout = Math.min(1_800_000, Math.max(30_000, (input.timeoutSec ?? DEFAULT_TIMEOUT_MS / 1_000) * 1_000));
    const taskCtx: ToolContext = {
      ...ctx,
      caller: {
        ...caller,
        caps: new Set(task.caller.caps),
        tools: callerTools?.mod ? { mod: new Set(callerTools.mod) } : undefined,
      },
      scope: { ...scope },
      turn: ctx.turn && { ...ctx.turn },
      limits: undefined,
      // The task's own cancellation, not the turn's that started it.
      cancelled: () => controller.signal.aborted,
      backgroundTaskId: id,
      log: this.deps.log.child({ taskId: id, scopeKey: scope.key }),
    };
    try {
      this.deps.store?.insert({
        id,
        kind: "background",
        scopeKey: task.scopeKey,
        instanceId: task.instanceId,
        chatId: task.chatId,
        threadId: task.threadId ?? null,
        title: task.title,
        payload: { prompt: task.prompt, timeoutSec: Math.round(timeout / 1_000) },
        // The marks of the run that started it: a task run again after a restart keeps them (DT-1).
        caller: {
          ...task.caller,
          ...(ctx.goalId ? { goalId: ctx.goalId } : {}),
          ...(ctx.job ? { jobId: ctx.job.id } : {}),
          ...(ctx.untrustedInput ? { untrustedInput: true } : {}),
        },
        status: "queued",
      });
    } catch (err) {
      this.deps.log.warn("storing a background task failed", { taskId: id, err });
    }
    this.active.set(id, { task, controller });
    this.work.spawn(async () => {
      try {
        await Bun.sleep(0);
        await this.run(task, taskCtx, controller.signal, timeout);
      } finally {
        task.finishedAt ??= Date.now();
        // A task the shutdown ended stays `running` in its row: the next start marks it interrupted (P6).
        if (!(this.closing && task.status === "cancelled")) this.persist(task, taskCtx.log, null);
        this.active.delete(id);
        this.finished.push(task);
        if (this.finished.length > MAX_FINISHED_TASKS) this.finished.shift();
      }
    }, () => taskCtx.log.error("background task cleanup failed"));
    return id;
  }

  /** Running tasks first, then the history: the stored rows (interrupted ones included) or, without a store, the last finished ones. */
  list(scopeKey?: string, limit = MAX_FINISHED_TASKS): BackgroundTask[] {
    const active = Array.from(this.active.values(), ({ task }) => task);
    const ids = new Set(active.map((task) => task.id));
    const history = this.deps.store
      ? this.storedHistory(scopeKey, limit).filter((task) => !ids.has(task.id))
      : this.finished.toReversed();
    return [...active, ...history]
      .filter((task) => scopeKey === undefined || task.scopeKey === scopeKey)
      .slice(0, Math.max(limit, active.length))
      .map((task) => this.view(task));
  }

  get(id: string, scopeKey?: string): BackgroundTask | undefined {
    let task = this.active.get(id)?.task ?? this.finished.find((candidate) => candidate.id === id);
    if (!task && this.deps.store) {
      try {
        const row = this.deps.store.get(id);
        if (row?.kind === "background") task = fromStored(row);
      } catch {
        // no stored history
      }
    }
    return task && (scopeKey === undefined || task.scopeKey === scopeKey) ? this.view(task) : undefined;
  }

  private storedHistory(scopeKey: string | undefined, limit: number): BackgroundTask[] {
    try {
      return this.deps.store!.list({ kind: "background", ...(scopeKey ? { scopeKey } : {}), limit }).map(fromStored);
    } catch {
      return this.finished.toReversed();
    }
  }

  cancel(id: string, scopeKey?: string): boolean {
    const entry = this.active.get(id);
    if (!entry || (scopeKey !== undefined && entry.task.scopeKey !== scopeKey)) return false;
    if (entry.task.status !== "queued" && entry.task.status !== "running") return false;
    entry.task.status = "cancelled";
    entry.controller.abort();
    if (!this.closing) this.persist(entry.task);
    return true;
  }

  drain(timeoutMs = 10_000): Promise<boolean> {
    this.closing = true;
    const drained = this.work.drain(timeoutMs);
    for (const id of this.active.keys()) this.cancel(id);
    return drained;
  }

  private scrub(text: string): string {
    return this.deps.privacy.hideServerDetails(text);
  }

  private view(task: BackgroundTask): BackgroundTask {
    const tools = cloneCallerTools(task.caller.tools);
    return {
      ...task,
      title: this.scrub(task.title),
      prompt: this.scrub(task.prompt),
      caller: { ...task.caller, name: this.scrub(task.caller.name), caps: [...task.caller.caps], ...(tools ? { tools } : {}) },
      steps: task.steps.map((step) => this.scrub(step)),
      resultSummary: task.resultSummary === null ? null : this.scrub(task.resultSummary),
      error: task.error === null ? null : this.scrub(task.error),
    };
  }

  private step(task: BackgroundTask, text: string): void {
    task.steps.push(this.scrub(text).slice(0, 160));
    if (task.steps.length > MAX_STEPS) task.steps.shift();
    this.persist(task);
  }

  private async run(task: BackgroundTask, ctx: ToolContext, cancelled: AbortSignal, timeoutMs: number): Promise<void> {
    if (cancelled.aborted) return;
    task.status = "running";
    task.startedAt = Date.now();
    this.step(task, td("chat.background.stepStart"));
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([cancelled, timeout]);
    // A tool asks this before a step that cannot be taken back: cancelled or out of time, both end the task.
    ctx.cancelled = () => signal.aborted;
    let body: string;
    // The run's own record, for the outcome and for what it may teach: tool names and skills, never what the tools returned.
    const toolRuns: Array<{ name: string; isError: boolean }> = [];
    const skillsRead = new Set<string>();
    let turnId = "";
    const ended = (status: AutonomousRun["status"], summary: string) => {
      if (!turnId) return;
      try {
        this.deps.autonomous?.({
          runKind: "bg", turnId, scopeKey: task.scopeKey, threadId: task.threadId, laneKey: `bg:${task.id}`,
          creatorUserId: ctx.caller.id,
          creatorOrigin: personOriginOf({ isOwner: task.caller.isOwner, caps: ctx.caller.caps, scope: ctx.scope, userId: ctx.caller.id }),
          // A task an event-triggered goal run started inherits the mark: text of other members is behind it.
          trigger: ctx.untrustedInput ? "event" : "creator",
          title: task.title, objective: task.prompt, status, summary, toolRuns, skillIds: [...skillsRead],
          startedAt: task.startedAt ?? Date.now(), endedAt: Date.now(),
        });
      } catch (err) {
        ctx.log.debug("recording the background task for learning failed", { taskId: task.id, err });
      }
    };
    // Whether the outcome is already known (the run failed); a finished run is recorded once its result has been delivered.
    let settled = false;
    // The result is posted to the conversation that started the task, in its language.
    const locale = chatLocale(ctx.services.repos.settings, task.scopeKey);
    try {
      // `job_finish` belongs to this task alone: its signal is recorded here and weighed below.
      const completion = new RunCompletion();
      const runner = withJobFinish(this.deps.executor.runner(ctx, undefined, { lane: `bg:${task.id}` }), completion);
      const persona = personaFor(ctx.services.repos.settings, task.scopeKey);
      const runtimeSnap = this.deps.snapshot?.(ctx);
      const lessons = this.deps.lessons?.(ctx, task.prompt);
      // Session transcript: a background task is one turn of its own lane `bg:<id>`.
      const transcript = new TurnTranscript(
        { repo: ctx.services.repos.sessionEvents, scrub: (value) => this.scrub(redact(value)), log: ctx.log },
        { scopeKey: task.scopeKey, threadId: task.threadId, laneKey: `bg:${task.id}`, callerId: ctx.caller.id },
      );
      transcript.user(task.prompt);
      turnId = transcript.turnId;
      const result = await runAgentLoop(this.deps.llm, {
        slot: "agent",
        purpose: "background",
        scopeKey: task.scopeKey,
        callerKey: callerKeyOf(ctx.scope.instanceId, ctx.caller.id),
        sessionKey: task.id,
        maxIterations: this.deps.maxIterations?.() ?? BG_MAX_ITERATIONS_DEFAULT,
        messages: [
          // Fixed text first, the live runtime state last, so a provider's prefix cache keeps hitting.
          { role: "system", content: [persona, FORMAT_RULES, SECURITY_RULES, `## Ground rules\n${ACTION_TRUTHFULNESS_RULE}`, BACKGROUND_TASK_RULES, runtimeSnap, lessons].filter(Boolean).join("\n\n") },
          { role: "user", content: this.scrub(task.prompt) },
        ],
        signal,
        log: ctx.log,
        request: task.prompt,
        tools: {
          definitions: runner.definitions,
          readOnly: (name) => runner.readOnly?.(name) ?? false,
          ...(runner.correctDenial ? { correctDenial: runner.correctDenial } : {}),
          run: async (call, limits) => {
            signal.throwIfAborted();
            this.step(task, td("chat.background.stepRun", { tool: call.name }));
            const outcome = await runner.run(call, limits);
            transcript.tool(call, outcome);
            // The task's own end signal is not work the run did.
            if (!isJobFinishCall(call)) toolRuns.push({ name: call.name, isError: outcome.isError });
            if (call.name === "skill_read" && !outcome.isError) {
              const id = skillIdOfCall(call.argumentsJson);
              if (id) skillsRead.add(id);
            }
            signal.throwIfAborted();
            this.step(task, td(outcome.isError ? "chat.background.stepFailed" : "chat.background.stepDone", { tool: call.name }));
            return outcome;
          },
        },
      });
      signal.throwIfAborted();
      const finish = completion.result;
      // An explicit done (or skip) without a final reply reports its summary (or reason): a task always reports back.
      const declared = finish?.status === "done" ? finish.summary : finish?.status === "skip" ? finish.reason : undefined;
      const raw = this.scrub(result.text.trim() || declared || "");
      // An explicit `job_finish` fail always stands; without one the reply's own [FAIL] marker decides.
      const failReason = finish?.status === "fail" ? this.scrub(finish.reason ?? "") : parseFailMarker(raw);
      if (failReason !== null) {
        // A failed task never reports back an empty message: without a reason or a reply, the fixed failure text stands.
        body = failReason || raw || t(locale, "chat.background.failed");
        transcript.assistant(raw);
        task.resultSummary = raw.length > 2_000 ? `${raw.slice(0, 2_000)}…` : raw;
        task.error = body.slice(0, 500);
        task.status = "failed";
        settled = true;
        ended("failed", "");
      } else {
        body = raw || t(locale, "chat.background.noText");
        transcript.assistant(body);
        task.resultSummary = body.length > 2_000 ? `${body.slice(0, 2_000)}…` : body;
        task.status = "done";
      }
    } catch (err) {
      if (cancelled.aborted) return;
      settled = true;
      if (!(err instanceof BudgetExhaustedError)) ended(timeout.aborted ? "timeout" : "failed", "");
      body = t(locale, timeout.aborted ? "chat.background.timeout" : err instanceof BudgetExhaustedError ? "chat.background.budget" : "chat.background.failed");
      task.error = timeout.aborted ? body : this.scrub(err instanceof Error ? err.message : String(err)).slice(0, 500);
      task.status = "failed";
    }

    const heading = t(locale, task.status === "done" ? "chat.background.headingDone" : "chat.background.headingFailed");
    const message = `**${heading}** \`${task.id}\` · ${mdText(this.scrub(task.title))}\n\n${body}`;
    task.finishedAt = Date.now();
    this.persist(task, ctx.log, message);
    try {
      await this.deps.port.sendRichMarkdown(task.scopeKey, message, { threadId: task.threadId });
    } catch (err) {
      task.status = "failed";
      const detail = this.scrub(err instanceof Error ? err.message : String(err)).slice(0, 300);
      const failed = td("chat.background.deliveryFailed", { detail });
      task.error = task.error ? `${task.error}\n${failed}` : failed;
      ctx.log.warn("background task delivery failed", { error: detail });
      if (!settled) ended("failed", "");
      return;
    }
    // A result nobody received is not a success: the outcome follows the delivery.
    if (!settled) ended("ok", body);
  }
}
