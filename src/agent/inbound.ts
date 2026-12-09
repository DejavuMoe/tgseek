/**
 * Inbound pipeline: the one place where normalized channel events enter the
 * core. It archives every message, decides whether a message wakes the bot,
 * checks the caller's capabilities in code, and runs the conversation turn in
 * the background. Member events drive join verification; button presses are
 * routed to verification answers and scoped action tokens.
 *
 * Nothing here knows a platform SDK: events arrive as `InboundEvent`s from a
 * channel plugin and replies leave through `ActionPort`.
 */
import type { AdminCache, AuthService } from "../auth";
import type { OwnerPairing } from "../auth/pairing";
import type { ActionPort } from "../channels/action-port";
import type {
  ChannelIdentity,
  InboundAction,
  InboundAttachment,
  InboundEvent,
  InboundForward,
  InboundMemberEvent,
  InboundMessage,
  InboundSender,
} from "../channels/types";
import type { Repos } from "../db/repo";
import type { StoredAttachment, StoredMessage } from "../db/repo/messages";
import type { VerificationService } from "../features/verify";
import type { ActionTokenStore } from "../format/action-tokens";
import { DraftStreamer } from "../format/draft";
import { escapeHtml, mention } from "../format/html";
import { collectInboundDocuments, collectInboundImages } from "../llm/media";
import { MAX_TRANSCRIPTION_BYTES } from "../llm/multimodal";
import type { SandboxActor, SandboxRunner } from "../sandbox/runner";
import { modelSupportsVision, PROVIDER_PRESETS } from "../llm/presets";
import { personaFor } from "../llm/persona";
import type { LlmClient, LlmImagePart } from "../llm/types";
import { redact, type Logger } from "../logger";
import type { AutoExtractService } from "../memory/auto-extract";
import type { ReflectionService } from "../memory/reflection";
import type { GoalEngine } from "../goals/engine";
import { searchMemoriesHybrid } from "../memory/search";
import { RollingSummaryService } from "../memory/summaries";
import { isValidRawId, scopeForChat, type Capability, type Scope } from "../scope";
import type { ToolExecutor } from "../tools/executor";
import type { ToolContext, ToolServices } from "../tools/types";
import type { ChatRateLimiter } from "../util/ratelimit";
import type { TaskTracker } from "../util/tasks";
import {
  buildChatPrompt,
  decideWake,
  globalMemoryLines,
  HISTORY_WINDOW,
  indentBody,
  MAX_CONCURRENT_TURNS,
  MAX_QUEUED_PER_CHAT,
  memoryLines,
  RELATED_MEMORIES,
  runConversationTurn,
  turnQueueKey,
  TurnScheduler,
  turnSessionKey,
  type PromptInput,
  type PromptRuntime,
  type WakeReason,
} from "./conversation";

const FLOOD_WINDOW_MS = 10 * 60_000;
const TYPING_INTERVAL_MS = 4_500;
const THINKING_HTML = "<i>思考中…</i>";
const MODEL_UNAVAILABLE_HTML = "⚠️ 模型暂时不可用，请稍后再试。";
const TRANSCRIPTION_TIMEOUT_MS = 30_000;
const MAX_AUDIO_PER_TURN = 4;

function isAudio(attachment: InboundAttachment): boolean {
  return attachment.kind === "voice" || attachment.kind === "audio";
}

async function loadAudio(attachment: InboundAttachment, signal: AbortSignal): Promise<Uint8Array> {
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const canceled = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([attachment.load(signal), canceled]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * One "typing…" indicator per (conversation, thread), shared by every turn
 * running there. Each turn holds a reference; the indicator stops only when
 * the last turn releases it, so concurrent turns in one group neither cancel
 * each other's indicator nor multiply the calls.
 */
export class TypingKeeper {
  private readonly active = new Map<string, { refs: number; timer: ReturnType<typeof setInterval>; inFlight: boolean }>();
  private stopped = false;

  /**
   * `send` may be async: while one call for a thread is still in flight, ticks
   * for that thread are skipped, so a slow API never piles up calls. Aborting
   * `signal` (shutdown) clears every timer and refuses new indicators.
   */
  constructor(
    private readonly send: (scopeKey: string, threadId?: string) => void | Promise<void>,
    private readonly intervalMs = TYPING_INTERVAL_MS,
    signal?: AbortSignal,
  ) {
    if (signal?.aborted) this.stopped = true;
    else signal?.addEventListener("abort", () => this.stopAll(), { once: true });
  }

  /** Starts (or joins) the indicator; the returned release is idempotent. */
  acquire(scopeKey: string, threadId?: string): () => void {
    if (this.stopped) return () => undefined;
    const key = `${scopeKey}\n${threadId ?? ""}`;
    let entry = this.active.get(key);
    if (entry) {
      entry.refs++;
    } else {
      const created: { refs: number; timer: ReturnType<typeof setInterval>; inFlight: boolean } = {
        refs: 1,
        inFlight: false,
        timer: setInterval(() => this.tick(created, scopeKey, threadId), this.intervalMs),
      };
      entry = created;
      this.active.set(key, entry);
      this.tick(entry, scopeKey, threadId);
    }
    const held = entry;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--held.refs > 0) return;
      clearInterval(held.timer);
      if (this.active.get(key) === held) this.active.delete(key);
    };
  }

  /** Clears every indicator immediately (shutdown); later `acquire` calls are no-ops. */
  stopAll(): void {
    this.stopped = true;
    for (const entry of this.active.values()) clearInterval(entry.timer);
    this.active.clear();
  }

  private tick(entry: { inFlight: boolean }, scopeKey: string, threadId?: string): void {
    if (entry.inFlight) return;
    entry.inFlight = true;
    const done = () => {
      entry.inFlight = false;
    };
    try {
      const res = this.send(scopeKey, threadId);
      if (res && typeof (res as Promise<void>).then === "function") (res as Promise<void>).then(done, done);
      else done();
    } catch {
      done();
    }
  }

  /** Indicators currently running (diagnostics/tests). */
  get size(): number {
    return this.active.size;
  }
}

// ---------------------------------------------------------------------------
// Forward tags: a trusted one-line label stored in front of a forwarded message

/** Titles and names come from strangers: keep them on one line and out of the tag syntax. */
function tagText(s: string | undefined, fallback: string): string {
  const clean = (s ?? "")
    .replace(/[\r\n[\]|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64);
  return clean || fallback;
}

/** E.g. `[转发自频道: 博客 | chat_id=-100… | @blog]`. */
export function forwardTag(o: InboundForward): string {
  const at = o.username ? ` | @${o.username}` : "";
  switch (o.kind) {
    case "channel":
      return `[转发自频道: ${tagText(o.title, "未命名频道")} | chat_id=${o.chatId ?? "未知"}${at}]`;
    case "chat":
      return `[转发自群: ${tagText(o.title, "未命名群")} | chat_id=${o.chatId ?? "未知"}${at}]`;
    case "user":
      return `[转发自${o.isBot ? "机器人" : "用户"}: ${tagText(o.name, "无名")} | user_id=${o.userId ?? "未知"}${at}]`;
    case "hidden_user":
      return `[转发自用户: ${tagText(o.name, "无名")}（隐藏了账号）]`;
  }
}

const CHAT_TAG_RE = /^\[转发自(频道|群): (.*?) \| chat_id=([A-Za-z0-9_.@!+=-]+)(?: \| @([A-Za-z0-9_]+))?\]/;

/** Reads the source chat back out of a stored forward tag (first line of the content). */
export function parseForwardTag(content: string): { kind: "channel" | "chat"; title: string; chatId: string; username: string | null } | null {
  const m = CHAT_TAG_RE.exec(content);
  if (!m || m[3] === "未知") return null;
  return { kind: m[1] === "频道" ? "channel" : "chat", title: m[2] ?? "", chatId: m[3] as string, username: m[4] ?? null };
}

/** The stored form of a message: its text, prefixed by the forward tag when it is a forward. */
export function storedContent(msg: Pick<InboundMessage, "text" | "forwardedFrom">): string {
  const tag = msg.forwardedFrom ? forwardTag(msg.forwardedFrom) : null;
  const body = msg.text.trim() ? msg.text : "";
  return tag ? (body ? `${tag}\n${body}` : tag) : body;
}

/**
 * Metadata of inbound files for the history table: the lazy loader is never
 * stored. Older drivers reported plain `{ kind, name }` objects; those are kept.
 */
export function storedAttachments(list: readonly unknown[] | undefined): StoredAttachment[] | undefined {
  if (!Array.isArray(list) || list.length === 0) return undefined;
  const out: StoredAttachment[] = [];
  for (const item of list.slice(0, 20)) {
    if (!item || typeof item !== "object") continue;
    const a = item as { kind?: unknown; filename?: unknown; name?: unknown; mime?: unknown; size?: unknown };
    if (typeof a.kind !== "string" || !a.kind) continue;
    const name = typeof a.filename === "string" ? a.filename : typeof a.name === "string" ? a.name : undefined;
    out.push({
      kind: a.kind.slice(0, 32),
      ...(name ? { name: name.slice(0, 200) } : {}),
      ...(typeof a.mime === "string" ? { mime: a.mime.slice(0, 100) } : {}),
      ...(typeof a.size === "number" && Number.isFinite(a.size) ? { size: a.size } : {}),
    });
  }
  return out.length ? out : undefined;
}

function isPerson(sender: InboundSender): boolean {
  return (sender.kind ?? "user") === "user";
}

/**
 * Silent archive: every message a channel delivers is stored — whether or not
 * it wakes the bot — together with the sender's identity, so moderation and
 * digests have complete data. A forward keeps a tag naming its source, and the
 * source chat is remembered so "post it there" can resolve.
 */
export function recordInbound(repos: Pick<Repos, "db" | "settings" | "acl" | "messages">, msg: InboundMessage): Scope {
  const scope = scopeForChat(msg.instanceId, msg.chatId, msg.chatType);
  const content = storedContent(msg) || (msg.attachments?.some(isAudio) ? "[语音]" : "");
  const { sender } = msg;
  repos.db.transaction(() => {
    repos.settings.ensureChat({
      instanceId: msg.instanceId,
      platform: msg.platform,
      chatId: msg.chatId,
      chatType: msg.chatType,
      title: msg.chatTitle,
      username: msg.chatUsername ?? null,
    });
    const origin = msg.forwardedFrom;
    if ((origin?.kind === "channel" || origin?.kind === "chat") && origin.chatId) {
      try {
        repos.settings.rememberChat({
          instanceId: msg.instanceId,
          platform: msg.platform,
          chatId: origin.chatId,
          chatType: origin.kind === "channel" ? "channel" : "group",
          title: origin.title ?? "",
          username: origin.username ?? null,
        });
      } catch {
        // a source chat with an id we cannot address is simply not remembered
      }
    } else if (origin?.kind === "user" && origin.userId) {
      repos.acl.upsertUser({
        platform: msg.platform,
        userId: origin.userId,
        username: origin.username ?? null,
        displayName: origin.name ?? "",
        isBot: origin.isBot ?? false,
      });
    }
    if (isPerson(sender) && msg.kind !== "channel_post") {
      repos.acl.upsertUser({
        platform: msg.platform,
        userId: sender.id,
        username: sender.username ?? null,
        displayName: sender.name,
        isBot: sender.isBot,
        lastSeenScope: scope.key,
      });
    }
    repos.settings.touchLastMessage(scope.key, msg.timestampMs);
    if (content) {
      repos.messages.upsert({
        scopeKey: scope.key,
        messageId: msg.messageId,
        threadId: msg.threadId,
        senderId: isPerson(sender) && msg.kind !== "channel_post" ? sender.id : null,
        senderName: sender.name,
        replyToId: msg.replyTo?.messageId ?? null,
        kind: msg.kind,
        content,
        attachments: storedAttachments(msg.attachments),
        createdAt: msg.timestampMs,
      });
    }
  })();
  return scope;
}

function replyAnnotations(
  repos: Pick<Repos, "messages">,
  msg: InboundMessage,
  scope: Scope,
  caps: ReadonlySet<Capability>,
  history: StoredMessage[],
  now: number,
): string[] {
  const out: string[] = [];
  if (msg.forwardedFrom) out.push(`[本条消息是转发的] ${forwardTag(msg.forwardedFrom)}`);
  const replied = msg.replyTo;
  if (!replied) return out;
  if (!history.some((m) => m.messageId === replied.messageId)) {
    const body = replied.text?.trim() || "[非文本消息]";
    out.push(`[被回复的消息 msg_id=${replied.messageId}，作者 ${replied.sender?.name ?? "未知"}]: ${indentBody(body.slice(0, 500))}`);
  }
  // "Post it there" while replying to a forward: the source chat id is right here.
  if (replied.forwardedFrom) out.push(`[被回复的消息 msg_id=${replied.messageId} 是转发的] ${forwardTag(replied.forwardedFrom)}`);
  const target = replied.sender;
  if (caps.has("mod") && scope.type === "chat" && target && isPerson(target) && !replied.fromSelf) {
    const recentIds = repos.messages.userMessageIdsSince(scope.key, target.id, now - FLOOD_WINDOW_MS);
    out.push(
      [
        "[管理辅助信息（系统生成，可信）]",
        `被回复者：target_user_id=${target.id}，username=${target.username ? `@${target.username}` : "无"}，display_name=${target.name}`,
        `被回复消息：replied_msg_id=${replied.messageId}`,
        `该用户过去 10 分钟在本群发送的消息 msg_ids=${JSON.stringify(recentIds)}`,
      ].join("\n"),
    );
  }
  return out;
}

/** The user a message replies to, when the platform names one (not the bot, not a chat). */
function replyTargetUser(msg: InboundMessage): string | undefined {
  const sender = msg.replyTo?.sender;
  if (!sender || msg.replyTo?.fromSelf || (sender.kind && sender.kind !== "user")) return undefined;
  return sender.id;
}

// ---------------------------------------------------------------------------
// Pipeline

export interface InboundDeps {
  timeZone: string;
  repos: Repos;
  port: ActionPort;
  llm: LlmClient;
  auth: AuthService;
  admins: Pick<AdminCache, "isAdmin" | "invalidate">;
  executor: ToolExecutor;
  services: ToolServices;
  verification: Pick<
    VerificationService,
    "startMemberVerification" | "startJoinRequestVerification" | "cancelOnLeave" | "handleAnswer"
  >;
  tasks: TaskTracker;
  shutdown: AbortSignal;
  log: Logger;
  /** Scoped `act:*` button tokens. */
  actions?: Pick<ActionTokenStore, "get">;
  /** Owner pairing codes redeemed in a direct message. */
  pairing?: Pick<OwnerPairing, "redeem">;
  /** Version, current chat-slot model and capability flags for the self-description line. */
  runtime?: () => PromptRuntime;
  /** Live authoritative runtime snapshot (sandbox, budgets, active goals/tasks, KB index). */
  runtimeSnapshot?: (ctx: {
    scope: Scope;
    caller: { id: string | null; isOwner: boolean; caps: ReadonlySet<Capability> };
    isOwnerDm: boolean;
  }) => string | null;
  /** Runtime foreground tool-iteration limit (defaults to `MAX_TOOL_ITERATIONS`). */
  chatMaxIterations?: () => number;
  /** Per-conversation / per-user rate limiter; null disables limiting. */
  rateLimiter?: Pick<ChatRateLimiter, "check"> | null;
  /** L1 rolling conversation summary. Defaults to a service on the `digest` slot; null disables it. */
  summaries?: Pick<RollingSummaryService, "schedule" | "summaryFor"> | null;
  /** Catalog of the `SKILL.md` skills active in a scope (progressive disclosure through `skill_read`). */
  skills?: { catalogFor(scopeKey: string): string | null } | null;
  /** Saves uploaded files into the caller's sandbox workspace (`.inbox/`) when the caller may use the sandbox. */
  sandbox?: Pick<SandboxRunner, "canUse" | "stageUpload"> | null;
  /** Post-turn background extraction of facts and preferences (self-learning stage 1). */
  autoExtract?: Pick<AutoExtractService, "schedule"> | null;
  /** Records multi-step tool workflows as traces for the daily reflection (self-learning stage 2). */
  reflection?: Pick<ReflectionService, "recordWorkflow"> | null;
  /** Event triggers of persistent goals (keywords, member joins); evaluated off the turn path. */
  goals?: Pick<GoalEngine, "onInboundMessage" | "onMemberJoin"> | null;
}

interface TurnInput {
  msg: InboundMessage;
  me: ChannelIdentity;
  scope: Scope;
  caps: ReadonlySet<Capability>;
  wake: WakeReason;
  chatTitle: string;
  caller: PromptInput["caller"];
}

/**
 * Turns are serialized per lane (`turnQueueKey`: per DM, or per caller and
 * thread in groups) and globally bounded, so one member's long turn never
 * blocks other members of the same group. Every turn owns its lifecycle: its
 * own placeholder or draft, reply target (its trigger message), upstream
 * session key and a reference on the shared typing indicator.
 */
export class InboundPipeline {
  private readonly lastRandomAt = new Map<string, number>();
  private readonly typing: TypingKeeper;
  private readonly summaries: Pick<RollingSummaryService, "schedule" | "summaryFor"> | null;
  readonly scheduler: TurnScheduler;

  constructor(private readonly deps: InboundDeps) {
    const { port, repos, log } = deps;
    this.typing = new TypingKeeper((scopeKey, threadId) => port.sendTyping(scopeKey, threadId), TYPING_INTERVAL_MS, deps.shutdown);
    this.summaries =
      deps.summaries === undefined
        ? new RollingSummaryService({ repos, llm: deps.llm, log: log.child({ component: "summary" }), tasks: deps.tasks })
        : deps.summaries;
    this.scheduler = new TurnScheduler({
      tasks: deps.tasks,
      maxConcurrent: MAX_CONCURRENT_TURNS,
      maxQueuedPerScope: MAX_QUEUED_PER_CHAT,
      rateLimiter: deps.rateLimiter ?? null,
    });
  }

  /** Entry point handed to `ChannelRegistry.startAll()`; never throws. */
  readonly handle = async (event: InboundEvent): Promise<void> => {
    try {
      // Ids become scope keys and ACL subjects: one that is not a plain raw id never enters the core.
      const actor = event.type === "message" ? event.message.sender : event.type === "member" ? event.event.user : event.action.user;
      if (!isValidRawId(actor.id) || (event.type === "member" && event.event.actor && !isValidRawId(event.event.actor.id))) {
        this.deps.log.warn("dropping inbound event with a malformed user id", { type: event.type });
        return;
      }
      if (event.type === "message") await this.onMessage(event.message);
      else if (event.type === "member") await this.onMember(event.event);
      else await this.onAction(event.action);
    } catch (err) {
      this.deps.log.error("inbound event failed", { type: event.type, err });
    }
  };

  private background(fn: () => Promise<unknown>, what: string): void {
    this.deps.tasks.spawn(fn, (err) => this.deps.log.error(`${what} failed`, { err }));
  }

  // -------------------------------------------------------------------------
  // Messages

  private async onMessage(msg: InboundMessage): Promise<void> {
    const { repos, auth, port, log } = this.deps;
    const { sender } = msg;
    const anonymousAdmin = sender.kind === "anonymous_admin";
    const uid = anonymousAdmin ? null : sender.id;
    let scope: Scope;
    let dmCaps: Set<Capability> | undefined;
    try {
      scope = scopeForChat(msg.instanceId, msg.chatId, msg.chatType);
      // Inbound gate: a direct message from someone without access is dropped before anything is
      // stored, so strangers can neither reach the model nor fill the database. The one thing a
      // stranger may send is a pairing code, and that is never archived either.
      if (scope.type === "dm") {
        if (uid !== null && isPerson(sender) && !sender.isBot && !msg.isEdit && this.deps.pairing) {
          const paired = this.deps.pairing.redeem(
            { instanceId: msg.instanceId, platform: msg.platform, userId: uid, displayName: sender.name },
            msg.text,
          );
          if (paired) {
            const notice =
              paired === "paired"
                ? "✅ 配对成功：你已成为该通道的所有者。"
                : paired === "throttled"
                  ? "⚠️ 尝试次数过多，请稍后再试。"
                  : "❌ 配对码无效或已过期，请在管理后台重新生成。";
            if (paired === "paired") log.info("owner identity paired", { instanceId: msg.instanceId, userId: uid });
            this.background(() => port.sendHtml(scope.key, notice, { replyTo: msg.messageId, record: false }), "pairing notice");
            return;
          }
        }
        dmCaps = await auth.capabilitiesFor(uid, scope);
        if (!dmCaps.has("chat")) {
          log.debug("direct message from a caller without chat capability dropped", { scopeKey: scope.key });
          return;
        }
      }
      recordInbound(repos, msg);
    } catch (err) {
      log.error("recording inbound message failed", { instanceId: msg.instanceId, chatId: msg.chatId, messageId: msg.messageId, err });
      return;
    }
    // Edits refresh the archive only; channels and non-person senders never wake the bot.
    if (msg.isEdit || msg.chatType === "channel" || msg.kind === "channel_post") return;
    if (sender.isBot || sender.kind === "chat") return;
    const hasText = Boolean(msg.text.trim());
    const goals = this.deps.goals;
    if (goals && hasText) {
      const event = { scopeKey: scope.key, text: msg.text, senderId: uid, senderName: sender.name };
      this.background(async () => goals.onInboundMessage(event), "goal event trigger");
    }
    if (!hasText && !(this.deps.services.multimodal?.configured("stt")
      && (msg.attachments?.some(isAudio) || msg.replyTo?.attachments?.some(isAudio)))) return;
    const me = port.identity(msg.instanceId);
    if (!me) return;

    const now = Date.now();
    const cfg = repos.settings.getChat(scope.key);
    const wake = decideWake(
      { chatType: msg.chatType, mentioned: msg.mentionsSelf === true, repliedToBot: msg.replyTo?.fromSelf === true, text: msg.text },
      cfg,
      { now, timeZone: this.deps.timeZone, lastRandomAt: this.lastRandomAt.get(scope.key) ?? 0 },
    );
    // Media without words can wake the bot in DMs or by replying to it, never at random.
    if (!wake || (wake === "random" && (msg.kind === "media" || !hasText))) return;

    const caps = dmCaps ?? (await auth.capabilitiesFor(uid, scope));
    if (!caps.has("chat")) {
      log.debug("woken by caller without chat capability; ignoring", { scopeKey: scope.key, uid, wake });
      return;
    }
    const lane = turnQueueKey(scope, uid, msg.threadId);
    // A full lane drops the turn before it is charged: one flooding member must not burn the group's shared rate budget.
    if (this.scheduler.depth(lane) >= MAX_QUEUED_PER_CHAT) {
      log.warn("chat queue full; dropping message", { scopeKey: scope.key, uid, lane, messageId: msg.messageId });
      return;
    }
    const isOwner = auth.isOwner(scope.instanceId, uid);
    const verdict = this.scheduler.admit(scope.key, uid === null ? null : `${scope.instanceId}:${uid}`, isOwner);
    if (!verdict.allowed) {
      log.warn("chat rate limit exceeded; ignoring", { scopeKey: scope.key, uid, wake, retryAfterMs: verdict.retryAfterMs });
      return;
    }
    if (wake === "random") this.lastRandomAt.set(scope.key, now);

    const isAdmin = scope.type === "chat" && uid !== null ? await this.deps.admins.isAdmin(scope, uid) : uid === null;
    const input: TurnInput = {
      msg,
      me,
      scope,
      caps,
      wake,
      chatTitle: msg.chatType === "private" ? sender.name : msg.chatTitle,
      caller: {
        id: uid,
        name: anonymousAdmin ? `${msg.chatTitle || "群"}（匿名管理员）` : sender.name,
        username: anonymousAdmin ? undefined : sender.username,
        isOwner,
        isAdmin,
      },
    };
    // Typing starts only once the turn holds a global slot, so queued turns never show it early.
    const turn = async () => {
      const release = this.typing.acquire(scope.key, msg.threadId);
      try {
        await this.respond(input);
      } finally {
        release();
      }
    };
    const submitted = this.scheduler.submit(lane, turn, {
      onDropped: () => log.warn("chat queue full; dropping message", { scopeKey: scope.key, uid, lane, messageId: msg.messageId }),
      onError: (err) => log.error("chat turn crashed", { scopeKey: scope.key, uid, lane, err }),
    });
    if (submitted === "shutdown") log.info("shutting down; message not processed", { scopeKey: scope.key, uid });
  }

  private supportsVision(): boolean {
    const { providers } = this.deps.repos;
    const slot = providers.getSlot("chat");
    const provider = slot ? providers.get(slot.providerId) : null;
    if (!slot || !provider) return true;
    const saved = providers.getModel(provider.id, slot.modelId);
    return modelSupportsVision(
      provider.id in PROVIDER_PRESETS ? provider.id : (saved?.protocol ?? provider.protocol),
      slot.modelId,
      saved?.supportsVision ?? undefined,
    );
  }

  private async respond(t: TurnInput): Promise<void> {
    const { deps } = this;
    const { repos, port, log } = deps;
    // Work that waited for a slot across a shutdown must not send a placeholder it can never finish.
    if (deps.shutdown.aborted) return;
    const { msg, scope } = t;
    const now = Date.now();
    const cfg =
      repos.settings.getChat(scope.key) ??
      repos.settings.ensureChat({
        instanceId: msg.instanceId,
        platform: msg.platform,
        chatId: msg.chatId,
        chatType: msg.chatType,
        title: t.chatTitle,
      });
    const history = repos.messages.recent(scope.key, HISTORY_WINDOW, msg.threadId);
    const trigger: StoredMessage = history.find((m) => m.messageId === msg.messageId) ?? {
      scopeKey: scope.key,
      messageId: msg.messageId,
      threadId: msg.threadId,
      senderId: t.caller.id,
      senderName: t.caller.name,
      replyToId: msg.replyTo?.messageId ?? null,
      kind: "text",
      content: storedContent(msg),
      createdAt: msg.timestampMs,
    };
    const isOwnerDm = scope.type === "dm" && t.caller.isOwner;
    const persona = personaFor(repos.settings, scope.key);
    const annotations = replyAnnotations(repos, msg, scope, t.caps, history, now);
    let images: LlmImagePart[] = [];
    const candidates = [...(msg.images ?? []), ...(msg.replyTo?.images ?? [])];
    if (candidates.length) {
      const vision = await collectInboundImages(candidates, { supportsVision: this.supportsVision() });
      images = vision.images;
      if (vision.notes.length) annotations.push(...vision.notes);
    }
    const attachments = [...(msg.attachments ?? []), ...(msg.replyTo?.attachments ?? [])];
    const documents = attachments.filter((a) => a.kind === "document");
    if (documents.length) {
      const actor: SandboxActor = { caller: { id: t.caller.id, isOwner: t.caller.isOwner, caps: t.caps }, scope, isOwnerDm };
      const sandbox = deps.sandbox?.canUse(actor) ? deps.sandbox : null;
      annotations.push(
        ...(await collectInboundDocuments(documents, {
          scrub: (text) => deps.services.privacy.forModel(redact(text), isOwnerDm),
          ...(sandbox ? { stage: (filename: string, bytes: Uint8Array) => sandbox.stageUpload(filename, bytes, actor) } : {}),
        })),
      );
    }
    const multimodal = deps.services.multimodal;
    if (multimodal?.configured("stt")) {
      const signal = AbortSignal.any([deps.shutdown, AbortSignal.timeout(TRANSCRIPTION_TIMEOUT_MS)]);
      const audio = [...new Set(attachments.filter(isAudio))];
      for (const attachment of audio.slice(0, MAX_AUDIO_PER_TURN)) {
        if (signal.aborted) break;
        if ((attachment.size ?? 0) > MAX_TRANSCRIPTION_BYTES) {
          annotations.push("[提示：语音文件超过 10 MiB，已跳过]");
          continue;
        }
        try {
          const bytes = await loadAudio(attachment, signal);
          if (bytes.byteLength > MAX_TRANSCRIPTION_BYTES) {
            annotations.push("[提示：语音文件超过 10 MiB，已跳过]");
            continue;
          }
          const result = await multimodal.transcribe(bytes, { mime: attachment.mime, filename: attachment.filename, signal });
          if (result?.text) {
            const text = deps.services.privacy.forModel(redact(result.text), isOwnerDm).slice(0, 8_000);
            const quoted = msg.attachments?.includes(attachment) ? "" : "（被回复消息的语音，仅作引用）";
            annotations.push(`[语音转写]: ${quoted}${indentBody(text)}`);
          }
        } catch {
          annotations.push("[提示：语音转写失败，已跳过]");
        }
      }
      if (audio.length > MAX_AUDIO_PER_TURN) annotations.push(`[提示：本次最多转写 ${MAX_AUDIO_PER_TURN} 个语音文件]`);
    }
    const embedder = deps.services.memoryEmbedder;
    const related = await searchMemoriesHybrid(repos, {
      scopeKey: scope.key,
      query: msg.text,
      limit: RELATED_MEMORIES,
      related: true,
      model: embedder?.model,
      embed: embedder ? (query) => embedder.embed(deps.services.privacy.forModel(query, false)) : undefined,
    });
    const messages = buildChatPrompt({
      persona,
      now,
      timeZone: deps.timeZone,
      scope,
      chatTitle: t.chatTitle,
      me: t.me,
      caller: t.caller,
      caps: t.caps,
      wake: t.wake,
      isOwnerDm,
      memories: memoryLines(repos, scope, msg.text, t.caller.id, deps.timeZone, related),
      globalMemories: globalMemoryLines(repos, deps.timeZone),
      summary: this.summaries?.summaryFor(scope.key, msg.threadId) ?? null,
      history,
      trigger,
      annotations,
      skills: deps.skills?.catalogFor(scope.key) ?? null,
      runtime: deps.runtime?.(),
      runtimeSnapshot: deps.runtimeSnapshot?.({
        scope,
        caller: { id: t.caller.id, isOwner: t.caller.isOwner, caps: t.caps },
        isOwnerDm,
      }) ?? null,
      images,
    });
    // Concurrent turns in one group interleave in the log; tag each with its caller and trigger.
    const turnLog = log.child({ scopeKey: scope.key, callerId: t.caller.id, messageId: msg.messageId });
    const toolCtx: ToolContext = {
      caller: { id: t.caller.id, displayName: t.caller.name, caps: t.caps, isOwner: t.caller.isOwner },
      scope,
      chatTitle: t.chatTitle,
      isOwnerDm,
      services: deps.services,
      log: turnLog,
      turn: {
        replyToUserId: replyTargetUser(msg),
        replyToMessageId: msg.replyTo?.messageId,
        triggerMessageId: msg.messageId,
        ...(msg.threadId ? { threadId: msg.threadId } : {}),
      },
    };
    const replyOpts = { replyTo: msg.messageId, threadId: msg.threadId };
    // Streaming previews exist in direct chats; a port that cannot show one falls back to "typing…".
    const draft = scope.type === "dm" ? new DraftStreamer(port, scope.key, replyOpts) : null;
    if (draft) void draft.update(THINKING_HTML).catch(() => undefined);
    // In groups a temporary placeholder is edited into the final reply.
    const placeholderPromise: Promise<string | undefined> =
      !draft && scope.type === "chat" && t.wake !== "random" && this.canEdit(scope.key)
        ? port
            .sendHtml(scope.key, THINKING_HTML, { ...replyOpts, record: false })
            .then((ids) => ids[0])
            .catch(() => undefined)
        : Promise.resolve(undefined);
    const turnSignal = draft ? AbortSignal.any([deps.shutdown, draft.signal]) : deps.shutdown;
    try {
      const { reply, result } = await runConversationTurn(
        { llm: deps.llm, log: turnLog },
        {
          sessionKey: turnSessionKey(cfg.sessionUuid, scope, t.caller.id, msg.threadId),
          messages,
          tools: deps.executor.runner(toolCtx),
          signal: turnSignal,
          maxIterations: deps.chatMaxIterations?.(),
        },
      );
      const placeholderId = await placeholderPromise;
      if (reply) {
        if (draft) await draft.finish(reply);
        else if (placeholderId !== undefined) await port.replaceHtml(scope.key, placeholderId, reply, replyOpts);
        else await port.sendHtml(scope.key, reply, replyOpts);
      } else {
        draft?.abort();
        if (placeholderId !== undefined) void port.deleteMessage(scope.key, placeholderId).catch(() => false);
      }
      this.summaries?.schedule(scope.key, msg.threadId);
      this.learnFrom(t, reply, result.toolRuns);
      turnLog.info("chat turn done", {
        wake: t.wake,
        llmCalls: result.llmCalls,
        tools: result.toolRuns.map((r) => `${r.name}${r.isError ? "!" : ""}`),
        images: images.length || undefined,
        usage: result.usage,
        hitLimit: result.hitIterationLimit,
      });
    } catch (err) {
      // Read before aborting the preview below: only a preview cancelled earlier silences the notice.
      const cancelled = draft?.signal.aborted ?? false;
      draft?.abort();
      const placeholderId = await placeholderPromise;
      turnLog.error("chat turn failed", { wake: t.wake, err });
      if (t.wake !== "random" && !deps.shutdown.aborted && !cancelled) {
        try {
          if (placeholderId !== undefined) {
            await port.replaceHtml(scope.key, placeholderId, MODEL_UNAVAILABLE_HTML, { ...replyOpts, record: false });
          } else {
            await port.sendHtml(scope.key, MODEL_UNAVAILABLE_HTML, { ...replyOpts, record: false });
          }
        } catch {
          // nothing more to do
        }
      } else if (placeholderId !== undefined) {
        void port.deleteMessage(scope.key, placeholderId).catch(() => false);
      }
    }
  }

  /** Self-learning hooks after a completed turn; both only queue or record, never block the reply. */
  private learnFrom(t: TurnInput, reply: string, toolRuns: readonly { name: string; isError: boolean }[]): void {
    const { scope, msg, caller } = t;
    try {
      this.deps.reflection?.recordWorkflow(scope.key, caller.isOwner, toolRuns);
      this.deps.autoExtract?.schedule({
        scopeKey: scope.key,
        callerId: caller.id,
        callerIsOwner: caller.isOwner,
        isOwnerDm: scope.type === "dm" && caller.isOwner,
        wake: t.wake,
        userText: msg.text,
        reply,
      });
    } catch (err) {
      this.deps.log.debug("self-learning hooks failed", { scopeKey: scope.key, err });
    }
  }

  private canEdit(scopeKey: string): boolean {
    try {
      return this.deps.port.capabilities(scopeKey).supportsEdit;
    } catch {
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Membership

  private async onMember(ev: InboundMemberEvent): Promise<void> {
    const { repos, admins, auth, verification, port, log } = this.deps;
    const ref = { instanceId: ev.instanceId, chatId: ev.chatId };
    const identity = {
      instanceId: ev.instanceId,
      platform: ev.platform,
      chatId: ev.chatId,
      chatType: ev.chatType,
      title: ev.chatTitle,
      username: ev.chatUsername ?? null,
    };
    if (ev.adminChanged || ev.kind === "self_added" || ev.kind === "self_removed") admins.invalidate(ref);
    if (ev.chatType === "private" || ev.kind === "updated") return;

    if (ev.kind === "self_added" || ev.kind === "self_removed") {
      const added = ev.kind === "self_added";
      // Keeps title and handle current so targets like "@channel" resolve locally.
      if (added) repos.settings.ensureChat(identity);
      else repos.settings.rememberChat({ ...identity, isMember: false });
      log.info("bot membership changed", { instanceId: ev.instanceId, chatId: ev.chatId, title: ev.chatTitle, kind: ev.kind, by: ev.actor?.id });
      const actor = ev.actor;
      if (actor && auth.isOwner(ev.instanceId, actor.id)) return;
      const kind = ev.chatType === "channel" ? "频道" : "群组";
      const who = actor ? mention(actor.id, actor.name) : "某人";
      const html = `🤖 我被 ${who} ${added ? "加入了" : "移出了"}${kind}「<b>${escapeHtml(ev.chatTitle)}</b>」（chat_id: <code>${escapeHtml(ev.chatId)}</code>）。`;
      for (const owner of auth.owners.dmScopes(ev.instanceId)) {
        this.background(() => port.sendHtml(owner.key, html, { record: false }).catch(() => undefined), "owner notice");
      }
      return;
    }

    const { user } = ev;
    const chat = { ...ref, chatType: ev.chatType === "channel" ? ("channel" as const) : ("group" as const), title: ev.chatTitle };
    if (ev.kind === "join_request") {
      repos.settings.ensureChat(identity);
      if (user.isBot) return;
      this.rememberUser(ev, user);
      this.background(() => verification.startJoinRequestVerification(chat, user), "join request verification");
      return;
    }
    if (ev.chatType !== "group") return;
    repos.settings.ensureChat(identity);
    if (ev.kind === "left") {
      this.background(() => verification.cancelOnLeave(chat, user.id), "verification cleanup");
      return;
    }
    const goals = this.deps.goals;
    if (goals && ev.kind === "joined" && !user.isBot) {
      const event = { scopeKey: scopeForChat(ev.instanceId, ev.chatId, ev.chatType).key, userId: user.id, name: user.name };
      this.background(async () => goals.onMemberJoin(event), "goal member trigger");
    }
    if (user.isBot || auth.isOwner(ev.instanceId, user.id)) return;
    // Approved join requests were already verified (by us or by a human admin).
    if (ev.viaJoinRequest) return;
    // Members added directly by an owner or an admin skip verification.
    const actor = ev.actor;
    if (actor && actor.id !== user.id && (auth.isOwner(ev.instanceId, actor.id) || (await admins.isAdmin(ref, actor.id)))) return;
    this.rememberUser(ev, user);
    this.background(() => verification.startMemberVerification(chat, user), "member verification");
  }

  private rememberUser(ev: InboundMemberEvent, user: InboundSender): void {
    this.deps.repos.acl.upsertUser({
      platform: ev.platform,
      userId: user.id,
      username: user.username ?? null,
      displayName: user.name,
      isBot: user.isBot,
      lastSeenScope: scopeForChat(ev.instanceId, ev.chatId, ev.chatType).key,
    });
  }

  // -------------------------------------------------------------------------
  // Button presses

  private async onAction(action: InboundAction): Promise<void> {
    const { port, verification, auth, actions, log } = this.deps;
    const answer = (text?: string, alert = false) => port.answerAction(action.instanceId, action.actionId, text, alert).catch(() => undefined);
    const fromId = action.user.id;
    if (action.data.startsWith("vf:")) {
      try {
        await verification.handleAnswer({ instanceId: action.instanceId, actionId: action.actionId, fromId, data: action.data });
      } catch (err) {
        log.error("verification action failed", { err });
        await answer("处理失败，请稍后再试");
      }
      return;
    }
    if (!action.data.startsWith("act:")) {
      await answer();
      return;
    }
    const token = actions?.get(action.data);
    if (!token) {
      await answer("操作已失效", true);
      return;
    }
    const scope = scopeForChat(action.instanceId, action.chatId, action.chatType);
    const deny = () => answer("你没有权限执行此操作", true);
    if (
      token.scopeKey !== scope.key ||
      (action.chatType === "private" && action.chatId !== fromId) ||
      (token.allowedUserId !== undefined && token.allowedUserId !== fromId)
    ) {
      await deny();
      return;
    }
    try {
      const required = token.requiredCaps;
      const authorized =
        required === "owner"
          ? auth.isOwner(action.instanceId, fromId)
          : await auth.capabilitiesFor(fromId, scope).then((caps) => required.every((cap) => caps.has(cap)));
      if (!authorized) {
        await deny();
        return;
      }
      // The token may have been used or revoked while capabilities were looked up.
      if (actions?.get(action.data) !== token) {
        await answer("操作已失效", true);
        return;
      }
      await token.run(scope, fromId);
      await answer();
    } catch (err) {
      log.error("action failed", { kind: token.kind, err });
      await answer("处理失败，请稍后再试", true);
    }
  }
}
