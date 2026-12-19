/**
 * Restart recovery of stored tasks (DT-1, P6).
 *
 * A background task or a long-running sandbox job that had not ended when the service stopped is never resumed.
 * On the next start its row is marked `interrupted`, and its chat gets one notice naming it with a **Run again**
 * button that only the person who started it may press. A press looks the starter's capabilities up again: a
 * background task runs again only while they still hold `chat` and `task` or `code` (an owner while still an
 * owner), with no more than the task first had; a sandbox job only for an owner while the sandbox is on for them
 * there. A one-time scheduled job (DU-62) runs again only for its creator while they still hold `chat` and `task`
 * there (an owner while still an owner), and the run then checks the creator's capabilities like every job run.
 * Nothing about the earlier run grants anything.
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
import { EVENT_WITHHELD_CAPS } from "../goals/engine";
import type { AuthService, CallerAccess, OwnerDirectory } from "../auth";
import type { SettingsRepo } from "../db/repo/settings";
import { intersectAccess, ToolError, type Caller, type ToolContext, type ToolServices } from "../tools/types";
import type { BackgroundTaskManager } from "./background";

export const TASK_RERUN_ACTION = "task.rerun";
/** How long a "Run again" button works. */
export const TASK_RERUN_TTL_MS = 7 * 86_400_000;
/**
 * A notice whose chat is not reachable yet is tried again: after a minute, then twice as long each time up to half
 * an hour, and at once whenever a channel starts. A notice still undelivered when its button would have expired is
 * dropped (logged), never silently.
 */
const NOTICE_RETRY_MIN_MS = 60_000;
const NOTICE_RETRY_MAX_MS = 30 * 60_000;
const NOTICE_PAGE = 50;

export interface TaskRecoveryDeps {
  tasks: Pick<DurableTasksRepo, "markInterruptedRunning" | "pendingNotices" | "noticeSent" | "get" | "claimRerun" | "settleRerun" | "launchRerun" | "launchJob">;
  runs?: Pick<SandboxRunsRepo, "markRunningInterrupted">;
  settings: Pick<SettingsRepo, "getChat">;
  port: Pick<ActionPort, "sendRichMarkdown" | "sendHtml" | "localeOf"> & Partial<Pick<ActionPort, "isAvailable">>;
  actions: Pick<ActionTokenStore, "issue" | "registerKind">;
  owners: Pick<OwnerDirectory, "isOwner">;
  auth: Pick<AuthService, "accessFor"> | Pick<AuthService, "capabilitiesFor">;
  background: Pick<BackgroundTaskManager, "spawn">;
  jobs?: Pick<SandboxJobManager, "start" | "refusal">;
  /** Runs a closed one-time scheduled job again; false when it is gone, enabled or running. */
  scheduled?: { rerunOneShot(jobId: string, where: { scopeKey: string; createdBy: string }): boolean };
  /** The tool services a task that runs again gets (resolved when pressed). */
  services: () => ToolServices;
  log: Logger;
}

async function lookupAccess(
  auth: TaskRecoveryDeps["auth"],
  uid: string | null,
  scope: Scope,
): Promise<Pick<CallerAccess, "caps" | "tools">> {
  if ("accessFor" in auth && typeof auth.accessFor === "function") return auth.accessFor(uid, scope);
  return { caps: await (auth as Pick<AuthService, "capabilitiesFor">).capabilitiesFor(uid, scope), tools: {} };
}

interface RerunPayload {
  taskId: string;
}

function isPayload(value: unknown): value is RerunPayload {
  return !!value && typeof value === "object" && typeof (value as RerunPayload).taskId === "string";
}

/**
 * Whether "Run again" can repeat the task exactly. A sandbox job keeps its exact command only when redaction left it
 * unchanged (`rerunCommand`); one whose command carried a protected value, or was stored before that, never runs
 * again from a redacted or shortened copy.
 */
export function rerunnable(task: Pick<DurableTask, "kind" | "payload">): boolean {
  if (task.kind === "sandbox_job") return typeof task.payload.rerunCommand === "string" && task.payload.rerunCommand.trim() !== "";
  if (task.kind === "scheduled_job") return typeof task.payload.jobId === "string" && task.payload.jobId !== "";
  return task.kind === "background" && typeof task.payload.prompt === "string" && task.payload.prompt.trim() !== "";
}

export class TaskRecovery {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private retryMs = NOTICE_RETRY_MIN_MS;
  private started = false;
  private stopped = false;
  /** A delivery pass in progress, and whether another was asked for meanwhile. */
  private running: Promise<void> | null = null;
  private again = false;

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

  /** Sends the notices that are due once the channels are up, and keeps trying where a chat is not reachable yet. */
  start(): void {
    this.started = true;
    this.stopped = false;
    this.poke();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Tries the waiting notices now (a channel started); a pass already running runs once more afterwards. */
  poke(): void {
    if (!this.started || this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    clearTimeout(this.timer);
    this.timer = undefined;
    this.running = this.pass().finally(() => {
      this.running = null;
      if (this.again && !this.stopped) {
        this.again = false;
        this.poke();
      }
    });
  }

  /** The pass behind `poke`; resolves once it and any pass asked for meanwhile have run (for tests). */
  async settled(): Promise<void> {
    while (this.running) await this.running;
  }

  private async pass(): Promise<void> {
    let left = 0;
    try {
      left = await this.deliverPending();
    } catch (err) {
      left = 1;
      this.deps.log.warn("interrupted task notices failed", { err });
    }
    if (this.stopped) return;
    if (left === 0) {
      this.retryMs = NOTICE_RETRY_MIN_MS;
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.poke();
    }, this.retryMs);
    this.timer.unref?.();
    this.retryMs = Math.min(NOTICE_RETRY_MAX_MS, this.retryMs * 2);
  }

  /**
   * Sends one notice per interrupted task whose chat is reachable, page by page so tasks still waiting for their
   * channel never hide newer ones; returns how many are still waiting.
   */
  async deliverPending(now = Date.now()): Promise<number> {
    let waiting = 0;
    let after: DurableTask | undefined;
    for (;;) {
      const page = this.deps.tasks.pendingNotices(NOTICE_PAGE, after);
      for (const task of page) {
        if (this.stopped) return waiting + 1;
        if ((task.finishedAt ?? task.updatedAt) + TASK_RERUN_TTL_MS < now) {
          this.deps.log.warn("interrupted task notice dropped: its chat stayed unreachable", { taskId: task.id, scopeKey: task.scopeKey });
          this.deps.tasks.noticeSent(task.id);
          continue;
        }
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
      if (page.length < NOTICE_PAGE) return waiting;
      after = page[page.length - 1];
    }
  }

  private async notice(task: DurableTask): Promise<void> {
    if (task.status !== "interrupted") {
      if (typeof task.payload.pendingDelivery !== "string") throw new Error("Missing saved background result");
      await this.deps.port.sendRichMarkdown(task.scopeKey, task.payload.pendingDelivery, { threadId: task.threadId ?? undefined });
      return;
    }
    const locale = this.deps.port.localeOf(task.scopeKey);
    const kind = t(locale, ({
      sandbox_job: "chat.task.kind.job",
      scheduled_job: "chat.task.kind.scheduled",
      media_job: "chat.task.kind.media",
      background: "chat.task.kind.background",
    } as const)[task.kind]);
    const lines = [`**${t(locale, "chat.task.interrupted.heading")}** \`${task.id}\` · ${mdText(task.title)}`, t(locale, "chat.task.interrupted.body", { kind })];
    let buttons: Array<Array<{ text: string; data: string }>> | undefined;
    // Keep the original run's details in its own chat. A moved job cannot be rerun from there.
    const job = task.kind === "scheduled_job" && typeof task.payload.jobId === "string"
      ? this.deps.services().repos.jobs.get(task.payload.jobId) : null;
    if (task.caller.id && task.kind === "scheduled_job" && (job?.scopeKey !== task.scopeKey || job.createdBy !== task.caller.id)) {
      lines.push(t(locale, "chat.task.interrupted.noRerun"));
    } else if (!rerunnable(task)) {
      if (task.caller.id && task.kind !== "media_job") lines.push(t(locale, "chat.task.interrupted.protectedCommand"));
    } else if (task.caller.id) {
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

  /** Answers a press, in the topic the task's notice was posted in when the task is known. */
  private reply(scopeKey: string, locale: Locale, key: Parameters<typeof t>[1], params?: Parameters<typeof t>[2], threadId?: string | null): Promise<unknown> {
    return this.deps.port.sendHtml(scopeKey, escapeHtml(t(locale, key, params)), { record: false, ...(threadId ? { threadId } : {}) }).catch((err: unknown) =>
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
    if (!rerunnable(task)) {
      await this.reply(scope.key, locale, "chat.task.rerun.unavailable", { title: task.title }, task.threadId);
      return;
    }
    const token = crypto.randomUUID();
    if (!this.deps.tasks.claimRerun(task.id, Date.now(), token)) {
      await this.reply(scope.key, locale, "chat.task.rerun.already", undefined, task.threadId);
      return;
    }
    let started: string | null = null;
    try {
      started = task.kind === "sandbox_job" ? await this.rerunJob(task, scope, fromId, token)
        : task.kind === "scheduled_job" ? await this.rerunScheduled(task, scope, fromId, token)
        : await this.rerunBackground(task, scope, fromId, token, fromName);
    } catch (err) {
      if (!(err instanceof ToolError) && !(err instanceof SandboxError)) this.deps.log.warn("running a task again failed", { taskId: task.id, err });
      this.deps.tasks.settleRerun(task.id, null, Date.now(), token);
      await this.reply(scope.key, locale, "chat.task.rerun.failed", { title: task.title }, task.threadId);
      return;
    }
    if (started === null) {
      this.deps.tasks.settleRerun(task.id, null, Date.now(), token);
      await this.reply(scope.key, locale, "chat.task.rerun.denied", { title: task.title }, task.threadId);
      return;
    }
    await this.reply(scope.key, locale, "chat.task.rerun.started", { title: task.title, id: started }, task.threadId);
  }

  /** The starter's authority now: null when it is gone. Never more than the task first had. */
  private async authority(
    task: DurableTask,
    scope: Scope,
    fromId: string,
  ): Promise<{ isOwner: boolean; caps: Set<Capability>; tools?: Partial<Record<Capability, ReadonlySet<string>>> } | null> {
    const liveOwner = this.deps.owners.isOwner(scope.instanceId, fromId);
    if (task.caller.isOwner && !liveOwner) return null;
    const live = await lookupAccess(this.deps.auth, fromId, scope);
    const isOwner = task.caller.isOwner && liveOwner && !task.caller.untrustedInput;
    const first: Pick<Caller, "caps" | "tools"> = {
      caps: new Set(task.caller.caps as Capability[]),
      ...(task.caller.tools?.mod?.length ? { tools: { mod: new Set(task.caller.tools.mod) } } : {}),
    };
    const intersected = intersectAccess(first, live);
    let caps = intersected.caps;
    if (task.caller.untrustedInput) caps = new Set([...caps].filter((c) => !EVENT_WITHHELD_CAPS.has(c)));
    const modTools = !task.caller.untrustedInput && intersected.tools.mod?.size ? intersected.tools.mod : undefined;
    return { isOwner, caps, ...(modTools ? { tools: { mod: modTools } } : {}) };
  }

  private async rerunBackground(task: DurableTask, scope: Scope, fromId: string, token: string, fromName?: string): Promise<string | null> {
    const prompt = typeof task.payload.prompt === "string" ? task.payload.prompt : "";
    if (!prompt.trim()) return null;
    const who = await this.authority(task, scope, fromId);
    if (!who) return null;
    // The rule of `spawn_background_task`: `task`, `code` or ownership; and `chat` to be served here at all.
    if (!who.isOwner && !(who.caps.has("chat") && (who.caps.has("task") || who.caps.has("code")))) return null;
    const timeoutSec = typeof task.payload.timeoutSec === "number" ? task.payload.timeoutSec : undefined;
    const ctx: ToolContext = {
      caller: {
        id: fromId,
        displayName: task.caller.name || fromName || fromId,
        caps: who.caps,
        ...(who.tools ? { tools: who.tools } : {}),
        isOwner: who.isOwner,
      },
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
    return this.deps.tasks.launchRerun(task.id, token, () =>
      this.deps.background.spawn({ title: task.title, instruction: prompt, ...(timeoutSec ? { timeoutSec } : {}) }, ctx));
  }

  /**
   * A one-time scheduled job: its creator (the only one the button answers) must still be served here and still may
   * have jobs (`task`), or still be the owner they were. The job is then run by the scheduler as itself, which looks
   * the creator's capabilities up again for what that kind of job needs.
   */
  private async rerunScheduled(task: DurableTask, scope: Scope, fromId: string, token: string): Promise<string | null> {
    const jobId = typeof task.payload.jobId === "string" ? task.payload.jobId : "";
    if (!jobId || !this.deps.scheduled) return null;
    const liveOwner = this.deps.owners.isOwner(scope.instanceId, fromId);
    if (task.caller.isOwner && !liveOwner) return null;
    if (!liveOwner) {
      const live = await lookupAccess(this.deps.auth, fromId, scope);
      if (!live.caps.has("chat") || !live.caps.has("task")) return null;
    }
    // Only while it is still the job of this conversation and of the person pressing.
    return this.deps.tasks.launchRerun(task.id, token, () =>
      this.deps.scheduled?.rerunOneShot(jobId, { scopeKey: task.scopeKey, createdBy: fromId }) ? jobId : null);
  }

  private async rerunJob(task: DurableTask, scope: Scope, fromId: string, token: string): Promise<string | null> {
    const jobs = this.deps.jobs;
    // Only the exact command, never the redacted or shortened one shown in records (see `rerunnable`).
    const command = typeof task.payload.rerunCommand === "string" ? task.payload.rerunCommand : "";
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
    return this.deps.tasks.launchJob(task.id, token, () => jobs.start({
      title: task.title,
      command,
      ...(typeof task.payload.cwd === "string" ? { cwd: task.payload.cwd } : {}),
      ...(typeof task.payload.timeoutSec === "number" ? { timeoutSec: task.payload.timeoutSec } : {}),
    }, actor));
  }
}
