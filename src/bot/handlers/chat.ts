/**
 * Telegram adapter of the conversation core: turns grammY message updates into
 * wake signals and prompt inputs for `src/agent/conversation.ts`, and delivers
 * the reply through `TelegramActionPort`. Prompt assembly, scheduling and the
 * agent-loop turn are platform-agnostic and live in the conversation core;
 * they are re-exported here for existing callers.
 */
import type { Context, MiddlewareFn } from "grammy";
import type { Message } from "grammy/types";
import {
  buildChatPrompt,
  decideWake,
  globalMemoryLines,
  HISTORY_WINDOW,
  indentBody,
  MAX_CONCURRENT_TURNS,
  MAX_QUEUED_PER_CHAT,
  memoryLines,
  runConversationTurn,
  toneFor,
  TurnScheduler,
  type PromptInput,
  type WakeReason,
} from "../../agent/conversation";
import type { AppConfig } from "../../config";
import type { Repos } from "../../db/repo";
import type { StoredMessage } from "../../db/repo/messages";
import type { ChatConfig } from "../../db/repo/settings";
import { DraftStreamer } from "../../format/draft";
import { modelSupportsVision, PROVIDER_PRESETS } from "../../llm/presets";
import { DEFAULT_PERSONA } from "../../llm/prompts";
import type { LlmClient, LlmImagePart } from "../../llm/types";
import type { Logger } from "../../logger";
import { RollingSummaryService } from "../../memory/summaries";
import { scopeForChat, type Capability, type Scope } from "../../scope";
import type { ToolExecutor } from "../../tools/executor";
import type { ToolContext, ToolServices } from "../../tools/types";
import { ChatRateLimiter } from "../../util/ratelimit";
import type { TaskTracker } from "../../util/tasks";
import type { BotIdentity, TelegramActionPort } from "../action-port";
import { collectMessageImages } from "../media";
import type { AuthService } from "../middlewares/auth";
import { describeMedia, displayNameOf, forwardOriginOf, forwardTag } from "../middlewares/recorder";

export {
  buildChatPrompt,
  compactTime,
  formatHistoryLine,
  formatMemoryLine,
  gapMarker,
  GLOBAL_PINNED_MEMORIES,
  globalMemoryLines,
  HISTORY_GAP_MS,
  HISTORY_WINDOW,
  memoryLines,
  PINNED_MEMORIES,
  pickWhaleTone,
  PROFILE_MEMORIES,
  RELATED_MEMORIES,
  toneFor,
  type PromptInput,
  type WakeReason,
} from "../../agent/conversation";

const FLOOD_WINDOW_MS = 10 * 60_000;

// ---------------------------------------------------------------------------
// Wake detection (§7.3)

export function mentionsBot(msg: Message, me: BotIdentity): boolean {
  const text = msg.text ?? msg.caption ?? "";
  const entities = msg.entities ?? msg.caption_entities ?? [];
  const handle = `@${me.username}`.toLowerCase();
  for (const e of entities) {
    if (e.type === "mention" && text.slice(e.offset, e.offset + e.length).toLowerCase() === handle) return true;
    if (e.type === "text_mention" && e.user?.id === me.id) return true;
  }
  return text.toLowerCase().includes(handle);
}

export function detectWake(
  msg: Message,
  chatType: string,
  cfg: ChatConfig | null,
  me: BotIdentity,
  opts: { now: number; timeZone: string; lastRandomAt: number; rand?: () => number },
): WakeReason | null {
  // Only group messages need the (comparatively costly) mention scan.
  const inGroup = chatType === "group" || chatType === "supergroup";
  return decideWake(
    {
      chatType,
      mentioned: inGroup && mentionsBot(msg, me),
      repliedToBot: msg.reply_to_message?.from?.id === me.id && !msg.reply_to_message.forum_topic_created,
      text: msg.text ?? msg.caption ?? "",
    },
    cfg,
    opts,
  );
}

function replyAnnotations(
  repos: Repos,
  msg: Message,
  scope: Scope,
  caps: ReadonlySet<Capability>,
  history: StoredMessage[],
  me: BotIdentity,
  now: number,
): string[] {
  const out: string[] = [];
  const ownOrigin = forwardOriginOf(msg);
  if (ownOrigin) out.push(`[本条消息是转发的] ${forwardTag(ownOrigin)}`);
  const replied = msg.reply_to_message;
  if (!replied || replied.forum_topic_created) return out;
  const origin = forwardOriginOf(replied);
  if (!history.some((m) => m.msgId === replied.message_id)) {
    const body = replied.text ?? replied.caption ?? describeMedia(replied) ?? "[非文本消息]";
    const author = replied.from ? displayNameOf(replied.from) : (replied.sender_chat?.title ?? "未知");
    out.push(`[被回复的消息 msg_id=${replied.message_id}，作者 ${author}]: ${indentBody(body.slice(0, 500))}`);
  }
  // "Post it there" while replying to a forward: the source chat id is right here (§7.1.1).
  if (origin) out.push(`[被回复的消息 msg_id=${replied.message_id} 是转发的] ${forwardTag(origin)}`);
  const target = replied.from;
  if (caps.has("mod") && scope.type === "chat" && target && !replied.sender_chat && target.id !== me.id) {
    const recentIds = repos.messages.userMessageIdsSince(scope.chatId, target.id, now - FLOOD_WINDOW_MS);
    out.push(
      [
        "[管理辅助信息（系统生成，可信）]",
        `被回复者：target_tg_id=${target.id}，username=${target.username ? `@${target.username}` : "无"}，display_name=${displayNameOf(target)}`,
        `被回复消息：replied_msg_id=${replied.message_id}`,
        `该用户过去 10 分钟在本群发送的消息 msg_ids=${JSON.stringify(recentIds)}`,
      ].join("\n"),
    );
  }
  return out;
}

// ---------------------------------------------------------------------------
// Handler

export interface ChatHandlerDeps {
  config: AppConfig;
  repos: Repos;
  port: TelegramActionPort;
  llm: LlmClient;
  auth: AuthService;
  executor: ToolExecutor;
  services: ToolServices;
  tasks: TaskTracker;
  shutdown: AbortSignal;
  log: Logger;
  /** Version and current chat-slot model for the self-description line. */
  runtime?: () => { version: string; model: string | null };
  /** Optional per-chat / per-user rate limiter (defaults from `config.rateLimit`). */
  rateLimiter?: Pick<ChatRateLimiter, "check">;
  /** Optional overrides for Telegram image downloads (primarily for tests). */
  getFile?: (fileId: string, signal: AbortSignal) => Promise<{ file_path?: string; file_size?: number }>;
  fetchFile?: (filePath: string, signal: AbortSignal) => Promise<Response>;
  /**
   * L1 rolling conversation summary (§12.4.1). Defaults to a service on the
   * `digest` slot of `llm`; pass null to disable.
   */
  summaries?: Pick<RollingSummaryService, "schedule" | "summaryFor"> | null;
}

/**
 * Decides whether a message wakes the bot, checks `chat` capability, and hands
 * the conversation turn to a background task (per-chat serialized, globally
 * bounded) so polling never blocks on the model.
 */
export function createChatHandler(deps: ChatHandlerDeps): MiddlewareFn<Context> {
  const { repos, port, auth, log } = deps;
  const lastRandomAt = new Map<number, number>();
  const summaries =
    deps.summaries === undefined
      ? new RollingSummaryService({ repos, llm: deps.llm, log: log.child({ component: "summary" }), tasks: deps.tasks })
      : deps.summaries;
  const scheduler = new TurnScheduler({
    tasks: deps.tasks,
    maxConcurrent: MAX_CONCURRENT_TURNS,
    maxQueuedPerScope: MAX_QUEUED_PER_CHAT,
    rateLimiter:
      deps.rateLimiter ??
      (deps.config.rateLimit
        ? new ChatRateLimiter({
            chatPerMin: deps.config.rateLimit.chatPerMin,
            userPerMin: deps.config.rateLimit.userPerMin,
            ownerId: deps.config.ownerId,
          })
        : null),
  });

  return async (ctx, next) => {
    const msg = ctx.message;
    const chat = ctx.chat;
    if (!msg || !chat || !ctx.from || chat.type === "channel") return next();
    // Sticker-only and image-only messages can wake the bot in DMs or by replying to it, never at random.
    const hasImageAttachment = Boolean(
      msg.photo?.length || (msg.document?.mime_type && /^image\/(jpeg|png|webp)$/.test(msg.document.mime_type)),
    );
    const text = msg.text ?? msg.caption ?? (msg.sticker || hasImageAttachment ? describeMedia(msg) : undefined);
    if (!text || msg.from?.is_bot) return next();

    const anonymousAdmin = msg.sender_chat?.id === chat.id;
    if (msg.sender_chat && !anonymousAdmin) return next(); // posts sent as a channel

    const me = port.identity;
    const now = Date.now();
    const cfg = repos.settings.getChat(chat.id);
    const wake = detectWake(msg, chat.type, cfg, me, {
      now,
      timeZone: deps.config.timeZone,
      lastRandomAt: lastRandomAt.get(chat.id) ?? 0,
    });
    if (!wake || (wake === "random" && msg.text === undefined && msg.caption === undefined)) return next();

    const uid = anonymousAdmin ? null : ctx.from.id;
    const scope = scopeForChat(chat, ctx.from.id);
    const caps = await auth.capabilitiesFor(uid, scope);
    if (!caps.has("chat")) {
      log.debug("woken by caller without chat capability; ignoring", { chatId: chat.id, uid, wake });
      return;
    }
    const verdict = scheduler.admit(chat.id, uid);
    if (!verdict.allowed) {
      log.warn("chat rate limit exceeded; ignoring", { chatId: chat.id, uid, wake, retryAfterMs: verdict.retryAfterMs });
      return;
    }
    if (wake === "random") lastRandomAt.set(chat.id, now);

    const isAdmin = scope.type === "chat" && uid !== null ? await deps.services.admins.isAdmin(chat.id, uid) : uid === null;
    const callerName = anonymousAdmin ? `${chat.title ?? "群"}（匿名管理员）` : displayNameOf(ctx.from);
    const threadId = msg.is_topic_message ? msg.message_thread_id : undefined;
    const chatTitle = chat.type === "private" ? displayNameOf(ctx.from) : (chat.title ?? "");

    const turn = () =>
      respond({
        msg,
        text,
        scope,
        caps,
        wake,
        chatTitle,
        threadId,
        caller: {
          id: uid,
          name: callerName,
          username: anonymousAdmin ? undefined : ctx.from?.username,
          isOwner: auth.isOwner(uid),
          isAdmin,
        },
      });
    const submitted = scheduler.submit(chat.id, turn, {
      // Typing starts once the turn is dequeued, while it may still wait for a global slot.
      around: async (run) => {
        const typing = setInterval(() => void port.sendTyping(chat.id, threadId), 4_500);
        void port.sendTyping(chat.id, threadId);
        try {
          await run();
        } finally {
          clearInterval(typing);
        }
      },
      onDropped: () => log.warn("chat queue full; dropping message", { chatId: chat.id, msgId: msg.message_id }),
      onError: (err) => log.error("chat turn crashed", { chatId: chat.id, err }),
    });
    if (submitted === "shutdown") log.info("shutting down; message not processed", { chatId: chat.id });
  };

  async function respond(t: {
    msg: Message;
    text: string;
    scope: Scope;
    caps: ReadonlySet<Capability>;
    wake: WakeReason;
    chatTitle: string;
    threadId?: number;
    caller: PromptInput["caller"];
  }): Promise<void> {
    const me = port.identity;
    const now = Date.now();
    const chatId = t.scope.chatId;
    const cfg = repos.settings.getChat(chatId) ?? repos.settings.ensureChat(chatId, t.msg.chat.type, t.chatTitle);
    const history = repos.messages.recent(chatId, HISTORY_WINDOW, t.threadId);
    const trigger: StoredMessage = history.find((m) => m.msgId === t.msg.message_id) ?? {
      chatId,
      msgId: t.msg.message_id,
      senderId: t.caller.id,
      senderName: t.caller.name,
      replyToMsgId: t.msg.reply_to_message?.message_id ?? null,
      kind: "text",
      content: t.text,
      createdAt: t.msg.date * 1000,
      threadId: t.threadId ?? null,
    };
    const isOwnerDm = t.scope.type === "dm" && t.caller.isOwner;
    const persona = repos.settings.get("base_persona") ?? DEFAULT_PERSONA;
    const { stickers } = deps.services;
    const annotations = replyAnnotations(repos, t.msg, t.scope, t.caps, history, me, now);
    if (isOwnerDm) {
      if (t.msg.sticker) annotations.push(stickers.describeForOwner(t.msg.sticker, "本条消息"));
      const repliedSticker = t.msg.reply_to_message?.sticker;
      if (repliedSticker) annotations.push(stickers.describeForOwner(repliedSticker, "被回复消息"));
    }
    let images: LlmImagePart[] = [];
    const repliedMedia = t.msg.reply_to_message && !t.msg.reply_to_message.forum_topic_created ? t.msg.reply_to_message : undefined;
    const mayHaveImage = Boolean(t.msg.photo?.length || t.msg.document || repliedMedia?.photo?.length || repliedMedia?.document);
    const getFile = deps.getFile ?? (port.canGetFile ? (fileId: string, signal: AbortSignal) => port.getFile(fileId, signal) : undefined);
    if (mayHaveImage && getFile) {
      const chatSlot = repos.providers.getSlot("chat");
      const chatProvider = chatSlot ? repos.providers.get(chatSlot.providerId) : null;
      const savedModel = chatSlot && chatProvider ? repos.providers.getModel(chatProvider.id, chatSlot.modelId) : null;
      const supportsVision = chatSlot && chatProvider
        ? modelSupportsVision(
            chatProvider.id in PROVIDER_PRESETS ? chatProvider.id : (savedModel?.protocol ?? chatProvider.protocol),
            chatSlot.modelId,
            savedModel?.supportsVision ?? undefined,
          )
        : true;
      const vision = await collectMessageImages(
        t.msg,
        deps.fetchFile
          ? { supportsVision, getFile, fetchFile: deps.fetchFile }
          : { supportsVision, getFile, token: deps.config.botToken, apiRoot: deps.config.telegramApiRoot },
      );
      images = vision.images;
      if (vision.notes.length) annotations.push(...vision.notes);
    }
    const messages = buildChatPrompt({
      persona,
      now,
      timeZone: deps.config.timeZone,
      scope: t.scope,
      chatTitle: t.chatTitle,
      me,
      caller: t.caller,
      caps: t.caps,
      wake: t.wake,
      isOwnerDm,
      memories: memoryLines(repos, t.scope, t.text, t.caller.id, deps.config.timeZone),
      globalMemories: globalMemoryLines(repos, deps.config.timeZone),
      summary: summaries?.summaryFor(chatId, t.threadId) ?? null,
      history,
      trigger,
      annotations,
      tone: toneFor(persona),
      stickers: stickers.promptBlock(chatId),
      runtime: deps.runtime?.(),
      images,
    });
    const toolCtx: ToolContext = {
      caller: { id: t.caller.id, displayName: t.caller.name, caps: t.caps, isOwner: t.caller.isOwner },
      scope: t.scope,
      chatTitle: t.chatTitle,
      isOwnerDm,
      services: deps.services,
      log: log.child({ chatId, callerId: t.caller.id }),
    };
    const replyOpts = { replyTo: t.msg.message_id, threadId: t.threadId };
    const draft = t.scope.type === "dm" && port.canSendDraft
      ? new DraftStreamer(port, chatId, { ...replyOpts, canStop: true })
      : null;
    if (draft) void draft.update("<i>思考中…</i>").catch(() => undefined);
    // Telegram Bot API restricts sendMessageDraft to private chats; in groups,
    // use a temporary placeholder message edited with the final reply.
    const placeholderPromise: Promise<number | undefined> =
      !draft && t.scope.type === "chat" && t.wake !== "random"
        ? port
            .sendHtml(chatId, "<i>思考中…</i>", { ...replyOpts, record: false })
            .then((ids) => ids[0])
            .catch(() => undefined)
        : Promise.resolve(undefined);
    const turnSignal = draft ? AbortSignal.any([deps.shutdown, draft.signal]) : deps.shutdown;
    try {
      const { reply, stickerIds, result } = await runConversationTurn(
        { llm: deps.llm, log },
        { sessionKey: cfg.sessionUuid, messages, tools: deps.executor.runner(toolCtx), signal: turnSignal },
      );
      const placeholderId = await placeholderPromise;
      if (reply) {
        if (draft) await draft.finish(reply);
        else if (placeholderId !== undefined) await port.replaceHtml(chatId, placeholderId, reply, replyOpts);
        else await port.sendHtml(chatId, reply, replyOpts);
      } else {
        draft?.abort();
        if (placeholderId !== undefined) void port.deleteMessage(chatId, placeholderId);
      }
      if (stickerIds.length) {
        deps.tasks.spawn(
          () => stickers.sendReferenced(chatId, stickerIds, { threadId: t.threadId, replyTo: reply ? undefined : t.msg.message_id }),
          (err) => log.warn("sticker send failed", { chatId, ids: stickerIds, err }),
        );
      }
      summaries?.schedule(chatId, t.threadId);
      log.info("chat turn done", {
        chatId,
        wake: t.wake,
        llmCalls: result.llmCalls,
        tools: result.toolRuns.map((r) => `${r.name}${r.isError ? "!" : ""}`),
        images: images.length || undefined,
        stickers: stickerIds.length ? stickerIds : undefined,
        usage: result.usage,
        hitLimit: result.hitIterationLimit,
      });
    } catch (err) {
      draft?.abort();
      const placeholderId = await placeholderPromise;
      log.error("chat turn failed", { chatId, wake: t.wake, err });
      if (t.wake !== "random" && !deps.shutdown.aborted && !draft?.signal.aborted) {
        try {
          if (placeholderId !== undefined) {
            await port.replaceHtml(chatId, placeholderId, "⚠️ 模型暂时不可用，请稍后再试。", { ...replyOpts, record: false });
          } else {
            await port.sendHtml(chatId, "⚠️ 模型暂时不可用，请稍后再试。", { ...replyOpts, record: false });
          }
        } catch {
          // nothing more to do
        }
      } else if (placeholderId !== undefined) {
        void port.deleteMessage(chatId, placeholderId);
      }
    }
  }
}
