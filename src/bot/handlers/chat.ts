import type { Context, MiddlewareFn } from "grammy";
import type { Message } from "grammy/types";
import type { AppConfig } from "../../config";
import type { Repos } from "../../db/repo";
import type { Memory, MemoryCategory } from "../../db/repo/memories";
import type { StoredMessage } from "../../db/repo/messages";
import type { ChatConfig } from "../../db/repo/settings";
import { runAgentLoop } from "../../llm/agent-loop";
import { DEFAULT_PERSONA, FORMAT_RULES, GROUNDING_RULE, SECURITY_RULES, WHALE_TONES } from "../../llm/prompts";
import type { LlmClient, LlmMessage } from "../../llm/types";
import type { Logger } from "../../logger";
import { scopeForChat, type Capability, type Scope } from "../../scope";
import type { ToolExecutor } from "../../tools/executor";
import type { ToolContext, ToolServices } from "../../tools/types";
import { formatLocal, inQuietHours, localDate, localParts } from "../../util/time";
import { ChatRateLimiter } from "../../util/ratelimit";
import { KeyedSerialQueue, Semaphore, type TaskTracker } from "../../util/tasks";
import type { BotIdentity, TelegramActionPort } from "../action-port";
import { extractWhaleStickers } from "../format";
import type { AuthService } from "../middlewares/auth";
import { describeMedia, displayNameOf, forwardOriginOf, forwardTag } from "../middlewares/recorder";

export const HISTORY_WINDOW = 20;
export const RELATED_MEMORIES = 8;
export const PROFILE_MEMORIES = 5;
export const PINNED_MEMORIES = 5;
const FLOOD_WINDOW_MS = 10 * 60_000;
const MAX_CONCURRENT_TURNS = 4;
const MAX_QUEUED_PER_CHAT = 3;
const TURN_TIMEOUT_MS = 180_000;

export type WakeReason = "dm" | "mention" | "reply" | "keyword" | "random";

const CAPABILITY_LABELS: Record<Capability, string> = {
  chat: "chat(对话与记忆)",
  mod: "mod(群管)",
  acl: "acl(授权管理)",
  task: "task(自动任务)",
  system: "system(系统管理)",
};

const WAKE_LABELS: Record<WakeReason, string> = {
  dm: "私聊消息",
  mention: "在群里 @ 了你",
  reply: "回复了你的消息",
  keyword: "命中了唤醒关键词",
  random: "随机接话（没人叫你，自然地插一句即可，简短，不要调用工具）",
};

// ---------------------------------------------------------------------------
// Tone (anti persona-collapse)

/** Draws one tone hint by weight; a fresh draw for every reply, so no tone sticks. */
export function pickWhaleTone(rand: () => number = Math.random): string {
  const total = WHALE_TONES.reduce((n, t) => n + t.weight, 0);
  const roll = rand() * total;
  let acc = 0;
  for (const tone of WHALE_TONES) {
    acc += tone.weight;
    if (roll < acc) return tone.text;
  }
  return WHALE_TONES[WHALE_TONES.length - 1]!.text;
}

/** Tone line for System layer 2; only the whale persona gets one (a custom persona without 「本鲸」 gets none). */
export function toneFor(persona: string, rand: () => number = Math.random): string | null {
  if (!persona.includes("本鲸")) return null;
  return `【这条回复的语气】${pickWhaleTone(rand)}只影响说法，不影响判断；回复里不要提到「语气」本身。`;
}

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
  if (chatType === "private") return "dm";
  if (chatType !== "group" && chatType !== "supergroup") return null;
  if (mentionsBot(msg, me)) return "mention";
  if (msg.reply_to_message?.from?.id === me.id && !msg.reply_to_message.forum_topic_created) return "reply";
  const text = (msg.text ?? msg.caption ?? "").toLowerCase();
  if (cfg?.wakeKeywords.some((k) => k && text.includes(k.toLowerCase()))) return "keyword";
  if (
    cfg &&
    cfg.randomReplyProb > 0 &&
    !inQuietHours(cfg.quietHours, opts.now, opts.timeZone) &&
    opts.now - opts.lastRandomAt >= cfg.randomCooldownSec * 1000 &&
    (opts.rand ?? Math.random)() < cfg.randomReplyProb
  ) {
    return "random";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Prompt assembly (§7.3 / §7.4)

/** Continuation lines are indented so message bodies cannot forge new `[msg_id=…]` headers. */
function indentBody(text: string): string {
  return text.replace(/\r?\n/g, "\n    ");
}

const pad2 = (n: number | string) => String(n).padStart(2, "0");

/** Compact local time of a history message: `HH:MM` on the same local day as `now`, else `MM-DD HH:MM`. */
export function compactTime(ms: number, timeZone: string, now: number): string {
  const p = localParts(ms, timeZone);
  const hm = `${pad2(p.hour)}:${pad2(p.minute)}`;
  return localDate(ms, timeZone) === localDate(now, timeZone) ? hm : `${p.month}-${p.day} ${hm}`;
}

/**
 * One history line. With `timeZone`, the line is led by the message's compact
 * local time (`14:20 [msg_id=…]`), so the model can tell old talk from new.
 */
export function formatHistoryLine(m: StoredMessage, opts?: { timeZone?: string; now?: number }): string {
  const who = `${m.senderName || "匿名"}(tg_id:${m.senderId ?? "匿名"})`;
  const reply = m.replyToMsgId ? ` 回复 msg_id=${m.replyToMsgId}` : "";
  const time = opts?.timeZone ? `${compactTime(m.createdAt, opts.timeZone, opts.now ?? Date.now())} ` : "";
  return `${time}[msg_id=${m.msgId} | ${who}${reply}]: ${indentBody(m.content)}`;
}

/** Consecutive history messages at least this far apart get a separator line. */
export const HISTORY_GAP_MS = 2 * 3_600_000;

/** `---（间隔约 5 小时）---`: marks a conversational time boundary in the history. */
export function gapMarker(gapMs: number): string {
  const hours = gapMs / 3_600_000;
  const span = hours < 48 ? `${Math.round(hours)} 小时` : `${Math.round(hours / 24)} 天`;
  return `---（间隔约 ${span}）---`;
}

export interface PromptInput {
  persona: string;
  now: number;
  timeZone: string;
  scope: Scope;
  chatTitle: string;
  me: BotIdentity;
  caller: { id: number | null; name: string; username?: string; isOwner: boolean; isAdmin: boolean };
  caps: ReadonlySet<Capability>;
  wake: WakeReason;
  isOwnerDm: boolean;
  memories: string[];
  history: StoredMessage[];
  trigger: StoredMessage;
  /** Extra trusted context appended to the final user turn (reply/moderation helpers). */
  annotations: string[];
  /** Per-reply tone line for System layer 2, if the persona uses tones. */
  tone?: string | null;
  /** Version and chat model, so the bot can say which version it is (never keys or URLs). */
  runtime?: { version: string; model: string | null };
  /** Sticker index block for System layer 2; omitted when unavailable or cooling down. */
  stickers?: string | null;
}

export function buildChatPrompt(p: PromptInput): LlmMessage[] {
  const where =
    p.scope.type === "dm" ? (p.isOwnerDm ? "与主人的私聊" : "私聊") : `群组「${p.chatTitle}」`;
  const callerRoles = [p.caller.isOwner ? "主人" : null, p.caller.isAdmin ? "本群管理员" : null].filter(Boolean);
  const env = [
    "【运行环境】",
    `- 现在：${formatLocal(p.now, p.timeZone, true)}（${p.timeZone}）`,
    `- 所在位置：${where}（chat_id: ${p.scope.chatId}）`,
    `- 你自己：${p.me.name}（@${p.me.username}，tg_id: ${p.me.id}）`,
  ];
  if (p.runtime) {
    env.push(
      `- 运行版本：tgseek ${p.runtime.version}；聊天模型：${p.runtime.model ?? "未知"}（有人问你是哪个版本、用的什么模型时照实说；接口地址和密钥不能说）`,
    );
  }
  env.push(
    `- 当前发言者：${p.caller.name}（tg_id: ${p.caller.id ?? "匿名管理员"}${p.caller.username ? `，@${p.caller.username}` : ""}）${callerRoles.length ? `，身份：${callerRoles.join("、")}` : ""}`,
    `- 发言者在这里能让你做的事：${[...p.caps].map((c) => CAPABILITY_LABELS[c]).join("、") || "无"}`,
    `- 本次被唤醒的原因：${WAKE_LABELS[p.wake]}`,
    GROUNDING_RULE,
  );
  if (p.isOwnerDm) {
    env.push("- 这是主人私聊：可以使用 sys_* 工具管理模型供应商、槽位、全局人设、本鲸贴纸，并跨群只读巡检。");
  }
  if (p.caller.isOwner) {
    env.push(
      "- 主人可以跨会话调度：在任何群里都能让你为任意群/频道创建或修改定时任务（job_manage 的 target 直接写 @用户名、t.me 链接、群名或 chat_id）、用 chat_lookup 查会话列表或读主人私聊里刚转发给你的内容、查导出任何会话的聊天记录。",
    );
    if (p.scope.type !== "dm") env.push("- 在群里替主人办跨会话的事时，只回一句执行确认，不要把其他会话或私聊的内容贴出来。");
  }
  if (p.caps.has("mod") || p.caller.isOwner) {
    env.push("- 需要更早的聊天记录时用 chat_history_query 去查（最近 30 天都在），不要说拿不到。");
  }
  if (p.scope.type === "chat" && p.caps.has("mod")) {
    env.push(
      "- 群设置联动：有人提「主动插话」「多说点话」「晚上安静点」这类模糊要求时，先用 mod_config_chat 看当前设置，再给出具体数值并直接改好。免打扰时段只暂停随机插话和冷场开话题，被 @ 或回复时照常回答。",
    );
  }
  const layer2 = [env.join("\n"), p.tone, p.stickers, SECURITY_RULES].filter(Boolean).join("\n\n");

  const memoryBlock = [
    "【本会话长期记忆】（只属于当前会话，绝不涉及其他群；有值得长期记住的新事实时可调用 memory_save）",
    ...(p.memories.length ? p.memories : ["（暂无）"]),
  ].join("\n");

  const messages: LlmMessage[] = [
    { role: "system", content: `${p.persona.trim() || DEFAULT_PERSONA}\n\n${FORMAT_RULES}` },
    { role: "system", content: layer2 },
    { role: "system", content: memoryBlock },
  ];

  const history = p.history.some((m) => m.msgId === p.trigger.msgId) ? p.history : [...p.history, p.trigger];
  let pending: string[] = [];
  const flushUser = () => {
    if (pending.length) messages.push({ role: "user", content: pending.join("\n") });
    pending = [];
  };
  const lineOpts = { timeZone: p.timeZone, now: p.now };
  let prevAt: number | null = null;
  for (const m of history) {
    if (prevAt !== null && m.createdAt - prevAt >= HISTORY_GAP_MS) pending.push(gapMarker(m.createdAt - prevAt));
    prevAt = m.createdAt;
    if (m.senderId === p.me.id) {
      flushUser();
      messages.push({ role: "assistant", content: m.content });
    } else {
      pending.push(formatHistoryLine(m, lineOpts));
    }
  }
  const tail = [`[请回复 msg_id=${p.trigger.msgId} 这条消息]`, ...p.annotations].join("\n");
  pending.push(`\n${tail}`);
  flushUser();
  // Some APIs require the conversation to start with a user turn.
  if (messages[3]?.role === "assistant") messages.splice(3, 0, { role: "user", content: "(更早的聊天记录已省略)" });
  return messages;
}

const CATEGORY_LABELS: Record<Exclude<MemoryCategory, "fact">, string> = {
  preference: "偏好",
  rule: "规则",
  event: "事件",
};

/** One memory as a prompt line: `#12 [置顶规则] [关于 张三(tg_id:1)] 事实（有效至 12-31）`. */
export function formatMemoryLine(repos: Repos, m: Memory, timeZone?: string): string {
  const tags: string[] = [];
  if (m.pinned) tags.push(m.category === "rule" ? "[置顶规则]" : "[置顶]");
  if (m.category !== "fact" && !(m.pinned && m.category === "rule")) tags.push(`[${CATEGORY_LABELS[m.category]}]`);
  if (m.targetUserId) tags.push(`[关于 ${repos.acl.getUser(m.targetUserId)?.displayName ?? "成员"}(tg_id:${m.targetUserId})]`);
  const until = m.expiresAt && timeZone ? `（有效至 ${formatLocal(m.expiresAt, timeZone).slice(5, 10)}）` : "";
  return `#${m.id} ${tags.length ? `${tags.join(" ")} ` : ""}${m.fact}${until}`;
}

/** Pinned memories first, then the caller's profile, then memories related to the message; each once. */
export function memoryLines(repos: Repos, scope: Scope, text: string, callerId: number | null, timeZone?: string): string[] {
  const pinned = repos.memories.listPinned(scope.key, PINNED_MEMORIES);
  const related = repos.memories.related(scope.key, text, RELATED_MEMORIES);
  const profile = callerId ? repos.memories.forUser(scope.key, callerId, PROFILE_MEMORIES) : [];
  const seen = new Set<number>();
  const lines: string[] = [];
  for (const m of [...pinned, ...profile, ...related]) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    lines.push(formatMemoryLine(repos, m, timeZone));
  }
  return lines;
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
}

/**
 * Decides whether a message wakes the bot, checks `chat` capability, and hands
 * the conversation turn to a background task (per-chat serialized, globally
 * bounded) so polling never blocks on the model.
 */
export function createChatHandler(deps: ChatHandlerDeps): MiddlewareFn<Context> {
  const { repos, port, auth, log } = deps;
  const queue = new KeyedSerialQueue(MAX_QUEUED_PER_CHAT);
  const slots = new Semaphore(MAX_CONCURRENT_TURNS);
  const lastRandomAt = new Map<number, number>();
  const rateLimiter =
    deps.rateLimiter ??
    (deps.config.rateLimit
      ? new ChatRateLimiter({
          chatPerMin: deps.config.rateLimit.chatPerMin,
          userPerMin: deps.config.rateLimit.userPerMin,
          ownerId: deps.config.ownerId,
        })
      : null);

  return async (ctx, next) => {
    const msg = ctx.message;
    const chat = ctx.chat;
    if (!msg || !chat || !ctx.from || chat.type === "channel") return next();
    // Sticker-only messages can wake the bot in DMs or by replying to it, never at random.
    const text = msg.text ?? msg.caption ?? (msg.sticker ? describeMedia(msg) : undefined);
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
    if (rateLimiter) {
      const verdict = rateLimiter.check(chat.id, uid);
      if (!verdict.allowed) {
        log.warn("chat rate limit exceeded; ignoring", { chatId: chat.id, uid, wake, retryAfterMs: verdict.retryAfterMs });
        return;
      }
    }
    if (wake === "random") lastRandomAt.set(chat.id, now);

    const isAdmin = scope.type === "chat" && uid !== null ? await deps.services.admins.isAdmin(chat.id, uid) : uid === null;
    const callerName = anonymousAdmin ? `${chat.title ?? "群"}（匿名管理员）` : displayNameOf(ctx.from);
    const threadId = msg.is_topic_message ? msg.message_thread_id : undefined;
    const chatTitle = chat.type === "private" ? displayNameOf(ctx.from) : (chat.title ?? "");

    const turn = async () => {
      const typing = setInterval(() => void port.sendTyping(chat.id, threadId), 4_500);
      void port.sendTyping(chat.id, threadId);
      try {
        await slots.use(() =>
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
          }),
        );
      } finally {
        clearInterval(typing);
      }
    };
    const accepted = deps.tasks.spawn(
      async () => {
        const run = queue.enqueue(chat.id, turn);
        if (!run) {
          log.warn("chat queue full; dropping message", { chatId: chat.id, msgId: msg.message_id });
          return;
        }
        await run;
      },
      (err) => log.error("chat turn crashed", { chatId: chat.id, err }),
    );
    if (!accepted) log.info("shutting down; message not processed", { chatId: chat.id });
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
      history,
      trigger,
      annotations,
      tone: toneFor(persona),
      stickers: stickers.promptBlock(chatId),
      runtime: deps.runtime?.(),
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
    try {
      const result = await runAgentLoop(deps.llm, {
        slot: "chat",
        sessionKey: cfg.sessionUuid,
        messages,
        tools: deps.executor.runner(toolCtx),
        signal: AbortSignal.any([deps.shutdown, AbortSignal.timeout(TURN_TIMEOUT_MS)]),
        log,
      });
      // Sticker tags are always stripped; a referenced sticker follows only once the text went out.
      const { text: cleaned, ids: stickerIds } = extractWhaleStickers(result.text);
      let reply = cleaned.trim();
      if (!reply && result.toolRuns.length > 0) reply = result.toolRuns.some((r) => r.isError) ? "⚠️ 部分操作未成功。" : "✅ 已处理。";
      if (reply) await port.sendHtml(chatId, reply, replyOpts);
      if (stickerIds.length) {
        deps.tasks.spawn(
          () => stickers.sendReferenced(chatId, stickerIds, { threadId: t.threadId, replyTo: reply ? undefined : t.msg.message_id }),
          (err) => log.warn("sticker send failed", { chatId, ids: stickerIds, err }),
        );
      }
      log.info("chat turn done", {
        chatId,
        wake: t.wake,
        llmCalls: result.llmCalls,
        tools: result.toolRuns.map((r) => `${r.name}${r.isError ? "!" : ""}`),
        stickers: stickerIds.length ? stickerIds : undefined,
        usage: result.usage,
        hitLimit: result.hitIterationLimit,
      });
    } catch (err) {
      log.error("chat turn failed", { chatId, wake: t.wake, err });
      if (t.wake !== "random" && !deps.shutdown.aborted) {
        try {
          await port.sendHtml(chatId, "⚠️ 模型暂时不可用，请稍后再试。", { ...replyOpts, record: false });
        } catch {
          // nothing more to do
        }
      }
    }
  }
}
