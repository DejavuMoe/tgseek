import type { ChatAction } from "../channels/types";
import type { Repos } from "../db/repo";
import type { ActionTokenStore } from "../format/action-tokens";
import { t } from "../i18n";
import { DEFAULT_RUNTIME_SETTINGS } from "../settings";
import { ANONYMOUS_ADMIN_ACTOR, toolBudget, ToolError, type ToolContext } from "../tools/types";
import { localDate } from "../util/time";

export const MEDIA_CANCEL_ACTION = "media_job:cancel";
export const mediaLimitKeys = { image: "mediaDailyLimitImage", music: "mediaDailyLimitMusic", video: "mediaDailyLimitVideo" } as const;
type MediaKind = keyof typeof mediaLimitKeys;
interface MediaJobOptions {
  concurrency?: number | (() => number);
  dailyLimit?: (kind: MediaKind) => number;
  ownersExempt?: boolean;
}

export function mediaSessionReplyAnnotation(
  repos: Pick<Repos, "mediaSessions">, scopeKey: string, replyToMessageId: string | null | undefined, callerId: string | null,
) {
  if (!replyToMessageId || !callerId) return null;
  const session = repos.mediaSessions.getByMessage(scopeKey, replyToMessageId);
  if (!session || session.ownerUserId !== callerId || !["image", "music", "video"].includes(session.mediaKind)
    || !["generateContent", "interactions"].includes(session.transport)) return null;
  const subject = session.mediaKind === "image" ? "a generated image" : session.mediaKind === "music" ? "generated music" : "a generated video";
  return `[Reply to ${subject}. For an edit, call media_generate_${session.mediaKind} with session_id=${session.id}.]`;
}

const managers = new WeakMap<Repos, MediaJobManager>();

/** Share limits across conversations and tool contexts. Register the inbound ActionTokenStore once on startup. */
export function mediaJobsFor(repos: Repos, options?: MediaJobOptions): MediaJobManager {
  let manager = managers.get(repos);
  if (!manager) managers.set(repos, manager = new MediaJobManager(options));
  return manager;
}

export class MediaJobManager {
  private readonly active = new Map<string, {
    id: string; controller: AbortController; ctx: ToolContext; delivering: boolean; cancelled: boolean;
    actions?: ActionTokenStore; token?: string;
  }>();
  private actions?: ActionTokenStore;

  constructor(private readonly options: MediaJobOptions = {}) {}

  register(actions: ActionTokenStore) {
    const unregister = actions.registerKind<{ id: string }>(MEDIA_CANCEL_ACTION, async ({ scope, fromId, payload }) => {
      const job = [...this.active.values()].find((entry) => entry.id === payload.id);
      if (!job || job.delivering || job.ctx.scope.key !== scope.key) return;
      const { port, owners } = job.ctx.services;
      if (fromId !== job.ctx.caller.id && !owners.isOwner(scope.instanceId, fromId)) {
        await port.sendHtml(scope.key, t(port.localeOf(scope.key), "chat.action.denied"), { record: false, threadId: job.ctx.turn?.threadId });
        return;
      }
      this.abort(job);
    });
    this.actions = actions;
    return () => {
      unregister();
      this.actions = undefined;
    };
  }

  hasLive(id: string): boolean {
    return [...this.active.values()].some((job) => job.id === id && !job.delivering && !job.cancelled);
  }

  cancelById(id: string): boolean {
    const job = [...this.active.values()].find((entry) => entry.id === id);
    return job ? this.abort(job) : false;
  }

  private abort(job: { controller: AbortController; delivering: boolean; cancelled: boolean; actions?: ActionTokenStore; token?: string }): boolean {
    if (job.delivering || job.cancelled) return false;
    job.cancelled = true;
    job.controller.abort();
    if (job.token) {
      try { job.actions?.revoke(job.token); } catch { /* cleanup is best effort */ }
    }
    return true;
  }

  async run<T, R>(
    ctx: ToolContext, kind: MediaKind, generate: (signal: AbortSignal) => Promise<T>, deliver: (media: T) => Promise<R>,
    chatAction?: ChatAction,
  ): Promise<R> {
    const { scope, caller, services } = ctx;
    const { repos, port, llm } = services;
    const settings = services.runtimeSettings?.values ?? DEFAULT_RUNTIME_SETTINGS;
    const { concurrency } = this.options;
    const maxActive = typeof concurrency === "function" ? concurrency() : concurrency ?? settings.mediaConcurrency;
    // One music or video generation per member across groups, independent of the existing image lock.
    const key = kind === "image" ? JSON.stringify([scope.key, caller.id, kind]) : JSON.stringify([scope.instanceId, caller.id]);
    if (this.active.has(key)) throw new ToolError("You already have a media job running. Do not retry.");
    if (this.active.size >= maxActive) throw new ToolError("All media slots are busy. Try later.");
    ctx.limits?.signal?.throwIfAborted();
    const subject = toolBudget(ctx);
    llm.budget?.assert(subject);
    const day = localDate(Date.now(), services.timeZone);
    const limit = this.options.dailyLimit?.(kind) ?? settings[mediaLimitKeys[kind]];
    const exempt = subject.exempt && (this.options.ownersExempt ?? settings.budgetOwnersExempt);
    if (!exempt && limit > 0) {
      // Reserve pending calls across chats. Failed delivery still consumes the upstream generation.
      const count = repos.db.query<{ n: number }, (string | null)[]>(`
        SELECT count(*) AS n FROM durable_tasks WHERE kind = 'media_job' AND instance_id = ?
          AND json_extract(caller_json, '$.id') IS ? AND json_extract(payload_json, '$.mediaKind') = ?
          AND json_extract(payload_json, '$.day') = ?
          AND (status IN ('queued', 'running', 'done') OR json_extract(payload_json, '$.generated') = 1)
      `).get(scope.instanceId, caller.id, kind, day);
      if (count && count.n >= limit) throw new ToolError("Your daily generation limit for this media kind has been reached.");
    }

    const id = crypto.randomUUID();
    const controller = new AbortController();
    const signal = ctx.limits?.signal ? AbortSignal.any([controller.signal, ctx.limits.signal]) : controller.signal;
    const actions = port.capabilities(scope.key).supportsButtons ? this.actions : undefined;
    const locale = port.localeOf(scope.key);
    const payload = { mediaKind: kind, day };
    const steps = ["queued"];
    repos.durableTasks.insert({
      id, kind: "media_job", scopeKey: scope.key, instanceId: scope.instanceId, chatId: scope.chatId,
      title: t(locale, "chat.task.kind.media"), threadId: ctx.turn?.threadId, payload, steps,
      caller: { id: caller.id, name: "", isOwner: caller.isOwner, caps: [] },
    });
    const job = { id, controller, ctx, delivering: false, cancelled: false, actions: undefined as ActionTokenStore | undefined, token: undefined as string | undefined };
    this.active.set(key, job);
    let refresh: ReturnType<typeof setInterval> | undefined;
    let card: string | undefined;
    let token: string | undefined;
    let outcome: "failed" | "cancelled" | "delivered" = "failed";
    try {
      token = actions?.issue({
        kind: MEDIA_CANCEL_ACTION, scopeKey: scope.key, requiredCaps: [], payload: { id },
        createdBy: caller.id ?? ANONYMOUS_ADMIN_ACTOR,
      });
      job.actions = actions;
      job.token = token;
      [card] = await port.sendHtml(scope.key, t(locale, kind === "image" ? "media.job.running" : `media.job.${kind}`), {
        record: false, threadId: ctx.turn?.threadId,
        buttons: token ? [[{ text: t(locale, "media.job.cancel"), data: token }]] : undefined,
      });
      if (ctx.cancelled?.()) controller.abort();
      signal.throwIfAborted();
      steps.push("running");
      repos.durableTasks.updateStatus(id, "running", { startedAt: Date.now(), steps });
      if (chatAction) {
        const send = () => {
          if (!signal.aborted) void port.sendChatAction(scope.key, chatAction, ctx.turn?.threadId);
        };
        send();
        refresh = setInterval(send, 4_500);
      }
      const media = await generate(signal);
      steps.push("postprocessing");
      repos.durableTasks.update(id, { steps, payload: { ...payload, generated: true } });
      if (ctx.cancelled?.()) controller.abort();
      signal.throwIfAborted();
      job.delivering = true;
      const result = await deliver(media);
      outcome = "delivered";
      return result;
    } catch (err) {
      if (!job.delivering && signal.aborted) {
        outcome = "cancelled";
        throw new ToolError("Media generation was cancelled. Do not retry.");
      }
      if (job.delivering) throw new ToolError("Media was generated but delivery could not be confirmed. Do not regenerate or retry automatically.");
      throw err;
    } finally {
      if (refresh) clearInterval(refresh);
      this.active.delete(key);
      steps.push(outcome);
      try {
        repos.durableTasks.updateStatus(id, outcome === "delivered" ? "done" : outcome, { finishedAt: Date.now(), steps });
      } catch {
        ctx.log.warn("could not finalize media task", { id, outcome });
      }
      if (token) {
        try { actions?.revoke(token); } catch { ctx.log.warn("could not revoke media cancel token", { id }); }
      }
      if (card) {
        const messageId = card;
        try {
          try {
            await port.editHtml(scope.key, messageId, t(locale, `media.job.${outcome}`), { buttons: [] });
          } catch {
            await port.deleteMessage(scope.key, messageId);
          }
        } catch {
          ctx.log.warn("could not clean up media status", { id, outcome });
        }
      }
    }
  }
}
