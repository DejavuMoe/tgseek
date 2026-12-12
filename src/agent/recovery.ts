/**
 * Restart recovery of stored tasks (DT-1, P6).
 *
 * A background task or a long-running sandbox job that had not ended when the service stopped is never resumed.
 * On the next start its row is marked `interrupted`, and its chat gets one notice naming it with a **Run again**
 * button that only the person who started it may press. A press looks the starter's capabilities up again: a
 * background task runs again only while they still hold `chat` and `task` or `code` (an owner while still an
 * owner), with no more than the task first had; a sandbox job only for an owner while the sandbox is on for them
 * there. Nothing about the earlier run grants anything.
 */
import type { ActionPort } from "../channels/action-port";
import type { DurableTask, DurableTasksRepo } from "../db/repo/durable-tasks";
import type { SandboxRunsRepo } from "../db/repo/sandbox-runs";
import type { ActionContext, ActionTokenStore } from "../format/action-tokens";
import { escapeHtml } from "../format/html";
import { t, type Locale } from "../i18n";
import type { Logger } from "../logger";
import { mdText } from "../playbooks/util";
import type { JobActor, SandboxJobManager } from "../sandbox/jobs";
import { SandboxError } from "../sandbox/runner";
import type { Capability, Scope } from "../scope";
import type { AuthService, OwnerDirectory } from "../auth";
import type { SettingsRepo } from "../db/repo/settings";
import { ToolError, type ToolContext, type ToolServices } from "../tools/types";
import type { BackgroundTaskManager } from "./background";

export const TASK_RERUN_ACTION = "task.rerun";
/** How long a "Run again" button works. */
export const TASK_RERUN_TTL_MS = 7 * 86_400_000;
/** A notice whose chat is not reachable yet is tried again this often, this many times (an hour). */
const NOTICE_RETRY_MS = 60_000;
const NOTICE_MAX_ATTEMPTS = 60;
/** Capabilities an event-started run never carries (as in `GoalEngine`). */
const EVENT_WITHHELD_CAPS: ReadonlySet<Capability> = new Set(["system", "acl", "code"]);

export interface TaskRecoveryDeps {
  tasks: Pick<DurableTasksRepo, "markInterruptedRunning" | "pendingNotices" | "noticeSent" | "get" | "claimRerun" | "settleRerun">;
  runs?: Pick<SandboxRunsRepo, "markRunningInterrupted">;
  settings: Pick<SettingsRepo, "getChat">;
  port: Pick<ActionPort, "sendRichMarkdown" | "sendHtml" | "localeOf"> & Partial<Pick<ActionPort, "isAvailable">>;
  actions: Pick<ActionTokenStore, "issue" | "registerKind">;
  owners: Pick<OwnerDirectory, "isOwner">;
  auth: Pick<AuthService, "capabilitiesFor">;
  background: Pick<BackgroundTaskManager, "spawn">;
  jobs?: Pick<SandboxJobManager, "start" | "refusal">;
  /** The tool services a task that runs again gets (resolved when pressed). */
  services: () => ToolServices;
  log: Logger;
}

interface RerunPayload {
  taskId: string;
}

function isPayload(value: unknown): value is RerunPayload {
  return !!value && typeof value === "object" && typeof (value as RerunPayload).taskId === "string";
}

export class TaskRecovery {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private attempts = 0;
  private stopped = false;

  constructor(private readonly deps: TaskRecoveryDeps) {}

  /** On startup, before any new task: every task that had not ended is interrupted (P6). Returns them. */
  markInterrupted(): DurableTask[] {
    const interrupted = this.deps.tasks.markInterruptedRunning();
    try {
      this.deps.runs?.markRunningInterrupted();
    } catch (err) {
      this.deps.log.warn("marking interrupted sandbox job records failed", { err });
    }
    if (interrupted.length) this.deps.log.info("tasks interrupted by the restart", { count: interrupted.length });
    return interrupted;
  }

  /** Registers the "Run again" button kind (persisted tokens resolve after a restart). */
  register(): () => void {
    return this.deps.actions.registerKind<RerunPayload>(TASK_RERUN_ACTION, (context) => this.rerun(context));
  }

  /** Sends the notices that are due once the channels are up, and keeps trying for an hour where a chat is not reachable yet. */
  start(): void {
    this.stopped = false;
    void this.tick();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    let left = 0;
    try {
      left = await this.deliverPending();
    } catch (err) {
      this.deps.log.warn("interrupted task notices failed", { err });
    }
    this.attempts++;
    if (left > 0 && !this.stopped && this.attempts < NOTICE_MAX_ATTEMPTS) {
      this.timer = setTimeout(() => void this.tick(), NOTICE_RETRY_MS);
      this.timer.unref?.();
    }
  }

  /** Sends one notice per interrupted task whose chat is reachable; returns how many are still waiting. */
  async deliverPending(): Promise<number> {
    let waiting = 0;
    for (const task of this.deps.tasks.pendingNotices()) {
      if (this.stopped) break;
      if (this.deps.port.isAvailable && !this.deps.port.isAvailable(task.scopeKey)) {
        waiting++;
        continue;
      }
      try {
        await this.notice(task);
        this.deps.tasks.noticeSent(task.id);
      } catch (err) {
        waiting++;
        this.deps.log.warn("interrupted task notice failed", { taskId: task.id, err });
      }
    }
    return waiting;
  }

  private async notice(task: DurableTask): Promise<void> {
    const locale = this.deps.port.localeOf(task.scopeKey);
    const kind = t(locale, task.kind === "sandbox_job" ? "chat.task.kind.job" : "chat.task.kind.background");
    const lines = [`**${t(locale, "chat.task.interrupted.heading")}** \`${task.id}\` · ${mdText(task.title)}`, t(locale, "chat.task.interrupted.body", { kind })];
    let buttons: Array<Array<{ text: string; data: string }>> | undefined;
    if (task.caller.id) {
      const data = this.deps.actions.issue<RerunPayload>({
        kind: TASK_RERUN_ACTION,
        scopeKey: task.scopeKey,
        // The handler checks the starter's live capabilities again; this is only the first gate.
        requiredCaps: task.caller.isOwner ? "owner" : ["chat"],
        allowedUserId: task.caller.id,
        payload: { taskId: task.id },
        ttlMs: TASK_RERUN_TTL_MS,
      });
      buttons = [[{ text: t(locale, "chat.task.rerun.button"), data }]];
      lines.push(t(locale, "chat.task.interrupted.who"));
    }
    await this.deps.port.sendRichMarkdown(task.scopeKey, lines.join("\n\n"), {
      ...(task.threadId ? { threadId: task.threadId } : {}),
      ...(buttons ? { buttons } : {}),
      record: false,
    });
  }

  private reply(scopeKey: string, locale: Locale, key: Parameters<typeof t>[1], params?: Parameters<typeof t>[2]): Promise<unknown> {
    return this.deps.port.sendHtml(scopeKey, escapeHtml(t(locale, key, params)), { record: false }).catch((err: unknown) =>
      this.deps.log.warn("task rerun reply failed", { err }));
  }

  /** A "Run again" press: the stored task, its starter's live authority, then a fresh task with the same title and work. */
  private async rerun({ scope, fromId, fromName, payload }: ActionContext<RerunPayload>): Promise<void> {
    const locale = this.deps.port.localeOf(scope.key);
    if (!isPayload(payload)) return;
    const task = this.deps.tasks.get(payload.taskId);
    if (!task || task.status !== "interrupted" || task.scopeKey !== scope.key || task.caller.id === null || task.caller.id !== fromId) {
      await this.reply(scope.key, locale, "chat.task.rerun.gone");
      return;
    }
    if (!this.deps.tasks.claimRerun(task.id)) {
      await this.reply(scope.key, locale, "chat.task.rerun.already");
      return;
    }
    let started: string | null = null;
    try {
      started = task.kind === "sandbox_job" ? await this.rerunJob(task, scope, fromId) : await this.rerunBackground(task, scope, fromId, fromName);
    } catch (err) {
      if (!(err instanceof ToolError) && !(err instanceof SandboxError)) this.deps.log.warn("running a task again failed", { taskId: task.id, err });
      started = null;
      this.deps.tasks.settleRerun(task.id, null);
      await this.reply(scope.key, locale, "chat.task.rerun.failed", { title: task.title });
      return;
    }
    if (started === null) {
      this.deps.tasks.settleRerun(task.id, null);
      await this.reply(scope.key, locale, "chat.task.rerun.denied", { title: task.title });
      return;
    }
    this.deps.tasks.settleRerun(task.id, started);
    await this.reply(scope.key, locale, "chat.task.rerun.started", { title: task.title, id: started });
  }

  /** The starter's authority now: null when it is gone. Never more than the task first had. */
  private async authority(task: DurableTask, scope: Scope, fromId: string): Promise<{ isOwner: boolean; caps: Set<Capability> } | null> {
    const liveOwner = this.deps.owners.isOwner(scope.instanceId, fromId);
    if (task.caller.isOwner && !liveOwner) return null;
    const live = await this.deps.auth.capabilitiesFor(fromId, scope);
    const isOwner = task.caller.isOwner && liveOwner && !task.caller.untrustedInput;
    const first = new Set(task.caller.caps as Capability[]);
    let caps = new Set([...live].filter((c) => first.has(c)));
    if (task.caller.untrustedInput) caps = new Set([...caps].filter((c) => !EVENT_WITHHELD_CAPS.has(c)));
    return { isOwner, caps };
  }

  private async rerunBackground(task: DurableTask, scope: Scope, fromId: string, fromName?: string): Promise<string | null> {
    const prompt = typeof task.payload.prompt === "string" ? task.payload.prompt : "";
    if (!prompt.trim()) return null;
    const who = await this.authority(task, scope, fromId);
    if (!who) return null;
    // The rule of `spawn_background_task`: `task`, `code` or ownership; and `chat` to be served here at all.
    if (!who.isOwner && !(who.caps.has("chat") && (who.caps.has("task") || who.caps.has("code")))) return null;
    const timeoutSec = typeof task.payload.timeoutSec === "number" ? task.payload.timeoutSec : undefined;
    const ctx: ToolContext = {
      caller: { id: fromId, displayName: task.caller.name || fromName || fromId, caps: who.caps, isOwner: who.isOwner },
      scope,
      chatTitle: this.deps.settings.getChat(scope.key)?.title ?? "",
      isOwnerDm: who.isOwner && scope.type === "dm" && scope.chatId === fromId,
      services: this.deps.services(),
      log: this.deps.log.child({ rerunOf: task.id }),
      ...(task.threadId ? { turn: { threadId: task.threadId } } : {}),
      // The marks of the run that first started it stay: a goal's or an event's task runs again as one.
      ...(task.caller.goalId ? { goalId: task.caller.goalId } : {}),
      ...(task.caller.jobId ? { job: { id: task.caller.jobId, title: "" } } : {}),
      ...(task.caller.untrustedInput ? { untrustedInput: true } : {}),
    };
    return this.deps.background.spawn({ title: task.title, instruction: prompt, ...(timeoutSec ? { timeoutSec } : {}) }, ctx);
  }

  private async rerunJob(task: DurableTask, scope: Scope, fromId: string): Promise<string | null> {
    const jobs = this.deps.jobs;
    const command = typeof task.payload.command === "string" ? task.payload.command : "";
    if (!jobs || !command.trim() || !task.caller.isOwner || task.caller.goalId || task.caller.jobId || task.caller.untrustedInput) return null;
    const who = await this.authority(task, scope, fromId);
    if (!who?.isOwner) return null;
    const actor: JobActor = {
      caller: { id: fromId, isOwner: true, caps: who.caps, displayName: task.caller.name },
      scope,
      isOwnerDm: scope.type === "dm" && scope.chatId === fromId,
      ...(task.threadId ? { turn: { threadId: task.threadId } } : {}),
    };
    // D16 and the sandbox mode, checked again by `start` too.
    if (jobs.refusal(actor)) return null;
    const view = await jobs.start({
      title: task.title,
      command,
      ...(typeof task.payload.cwd === "string" ? { cwd: task.payload.cwd } : {}),
      ...(typeof task.payload.timeoutSec === "number" ? { timeoutSec: task.payload.timeoutSec } : {}),
    }, actor);
    return view.id;
  }
}
