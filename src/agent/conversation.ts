/**
 * Platform-agnostic conversation core (§12.2.1): wake decision, per-scope turn
 * scheduling (serial queue + global concurrency bound + optional rate limit),
 * prompt assembly and the agent-loop turn itself. The inbound pipeline
 * (`src/agent/inbound.ts`) feeds it normalized channel events and delivers the
 * reply through the action port.
 */
import { createHash } from "node:crypto";
import type { ChannelIdentity } from "../channels/types";
import type { Repos } from "../db/repo";
import type { Memory, MemoryCategory } from "../db/repo/memories";
import type { StoredMessage } from "../db/repo/messages";
import type { ChatConfig } from "../db/repo/settings";
import { runAgentLoop, type AgentLoopResult, type ToolRunner } from "../llm/agent-loop";
import { ACTION_TRUTHFULNESS_RULE, DEFAULT_PERSONA, FORMAT_RULES, GROUNDING_RULE, SECURITY_RULES } from "../llm/prompts";
import type { LlmClient, LlmContentPart, LlmImagePart, LlmMessage } from "../llm/types";
import type { Logger } from "../logger";
import { GLOBAL_SCOPE_KEY, parseScopeKey, type Capability, type Scope } from "../scope";
import type { ChatRateLimiter } from "../util/ratelimit";
import { KeyedSerialQueue, Semaphore, type TaskTracker } from "../util/tasks";
import { formatLocal, inQuietHours, localDate, localParts } from "../util/time";

export const HISTORY_WINDOW = 20;
export const RELATED_MEMORIES = 8;
export const PROFILE_MEMORIES = 5;
export const PINNED_MEMORIES = 5;
/** Owner-wide pinned rules injected into every chat (matches the tool-side cap). */
export const GLOBAL_PINNED_MEMORIES = 10;
/** Memory scope key of the owner's global rules. */
export const GLOBAL_MEMORY_SCOPE = GLOBAL_SCOPE_KEY;
/** Global bound on concurrently running turns across every chat and caller. */
export const MAX_CONCURRENT_TURNS = 8;
/** Depth (running + waiting) of one turn lane (see `turnQueueKey`); further turns are dropped. */
export const MAX_QUEUED_PER_CHAT = 3;
export const TURN_TIMEOUT_MS = 180_000;

export type WakeReason = "dm" | "mention" | "reply" | "keyword" | "random";

const CAPABILITY_LABELS: Record<Capability, string> = {
  chat: "chat(对话与记忆)",
  mod: "mod(群管)",
  acl: "acl(授权管理)",
  task: "task(自动任务)",
  code: "code(代码沙盒)",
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
// Wake decision (§7.3), independent of the platform's update shape

export interface WakeSignals {
  /** `private` / `group` (channels never wake). */
  chatType: string;
  /** The message explicitly addresses the bot (@handle, text mention, platform mention). */
  mentioned: boolean;
  /** The message replies to one of the bot's own messages. */
  repliedToBot: boolean;
  /** Message text or caption, for keyword matching. */
  text: string;
}

export function decideWake(
  s: WakeSignals,
  cfg: ChatConfig | null,
  opts: { now: number; timeZone: string; lastRandomAt: number; rand?: () => number },
): WakeReason | null {
  if (s.chatType === "private") return "dm";
  if (s.chatType !== "group") return null;
  if (s.mentioned) return "mention";
  if (s.repliedToBot) return "reply";
  const text = s.text.toLowerCase();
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
export function indentBody(text: string): string {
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
  const who = `${m.senderName || "匿名"}(user_id:${m.senderId ?? "匿名"})`;
  const reply = m.replyToId ? ` 回复 msg_id=${m.replyToId}` : "";
  const time = opts?.timeZone ? `${compactTime(m.createdAt, opts.timeZone, opts.now ?? Date.now())} ` : "";
  return `${time}[msg_id=${m.messageId} | ${who}${reply}]: ${indentBody(m.content)}`;
}

/** Consecutive history messages at least this far apart get a separator line. */
export const HISTORY_GAP_MS = 2 * 3_600_000;

/** `---（间隔约 5 小时）---`: marks a conversational time boundary in the history. */
export function gapMarker(gapMs: number): string {
  const hours = gapMs / 3_600_000;
  const span = hours < 48 ? `${Math.round(hours)} 小时` : `${Math.round(hours / 24)} 天`;
  return `---（间隔约 ${span}）---`;
}

/**
 * Runtime facts the prompt may state about the bot itself. The optional
 * capability flags are booleans/counts only — never secret names, endpoints
 * or keys — so the prompt layer can describe what is actually configured.
 */
export interface PromptRuntime {
  version: string;
  model: string | null;
  /** The master key file is loaded, so the Secrets Vault can store credentials. */
  vaultConfigured?: boolean;
  /** Number of registered Playbooks (built-in + extension). */
  playbookCount?: number;
  /** The embedded Web Admin Console is running. */
  webAdminEnabled?: boolean;
}

export interface PromptInput {
  persona: string;
  now: number;
  timeZone: string;
  scope: Scope;
  chatTitle: string;
  me: ChannelIdentity;
  caller: { id: string | null; name: string; username?: string; isOwner: boolean; isAdmin: boolean };
  caps: ReadonlySet<Capability>;
  wake: WakeReason;
  isOwnerDm: boolean;
  memories: string[];
  /** Owner-wide pinned rules (`global` scope), injected before the chat's own memories. */
  globalMemories?: string[];
  /** L1 rolling summary of older talk in this conversation, if any. */
  summary?: string | null;
  history: StoredMessage[];
  trigger: StoredMessage;
  /** Extra trusted context appended to the final user turn (reply/moderation helpers). */
  annotations: string[];
  /** Compact catalog of the skills active here (name + one line each), if any. */
  skills?: string | null;
  /** Version, chat model and capability flags for accurate self-description (never keys or URLs). */
  runtime?: PromptRuntime;
  /** Live authoritative runtime snapshot (sandbox, budgets, active goals/tasks, KB index). */
  runtimeSnapshot?: string | null;
  /** Validated user/replied images attached to the triggering turn only (§12.2.3). */
  images?: LlmImagePart[];
}

/** One factual line on Vault / Playbooks / Web Admin status; owner DM only. `null` when nothing is known. */
function ownerCapabilityLine(rt: PromptRuntime | undefined): string | null {
  if (!rt) return null;
  const parts: string[] = [];
  if (rt.vaultConfigured !== undefined) {
    parts.push(
      rt.vaultConfigured
        ? "密钥保险库已就绪（sys_secret_manage 可加密保存凭据，只写不读）"
        : "密钥保险库未就绪（主密钥文件未加载，请检查数据目录）",
    );
  }
  if (rt.playbookCount !== undefined) {
    parts.push(
      `已注册 ${rt.playbookCount} 个 Playbook 模板（用 job_manage action=templates 查看，可建 GitHub / HTTP 只读巡检）`,
    );
  }
  if (rt.webAdminEnabled !== undefined) {
    parts.push(rt.webAdminEnabled ? "Web 管理后台已启用" : "Web 管理后台未启用");
  }
  return parts.length ? `- 运行能力现状：${parts.join("；")}。照实说，别夸大也别说没有。` : null;
}

export function buildChatPrompt(p: PromptInput): LlmMessage[] {
  const where =
    p.scope.type === "dm" ? (p.isOwnerDm ? "与主人的私聊" : "私聊") : `群组「${p.chatTitle}」`;
  const callerRoles = [p.caller.isOwner ? "主人" : null, p.caller.isAdmin ? "本群管理员" : null].filter(Boolean);
  const env = [
    "【运行环境】",
    `- 现在：${formatLocal(p.now, p.timeZone, true)}（${p.timeZone}）`,
    `- 所在位置：${where}（chat_id: ${p.scope.chatId}）`,
    `- 你自己：${p.me.name}（${p.me.username ? `@${p.me.username}，` : ""}user_id: ${p.me.id}）`,
  ];
  if (p.runtime) {
    env.push(
      `- 运行版本：tgseek ${p.runtime.version}；聊天模型：${p.runtime.model ?? "未知"}（有人问你是哪个版本、用的什么模型时照实说；接口地址和密钥不能说）`,
    );
  }
  env.push(
    `- 当前发言者：${p.caller.name}（user_id: ${p.caller.id ?? "匿名管理员"}${p.caller.username ? `，@${p.caller.username}` : ""}）${callerRoles.length ? `，身份：${callerRoles.join("、")}` : ""}`,
    `- 发言者在这里能让你做的事：${[...p.caps].map((c) => CAPABILITY_LABELS[c]).join("、") || "无"}`,
    `- 本次被唤醒的原因：${WAKE_LABELS[p.wake]}`,
    GROUNDING_RULE,
    ACTION_TRUTHFULNESS_RULE,
  );
  if (p.isOwnerDm) {
    env.push("- 这是主人私聊：可以使用 sys_* 工具管理模型供应商、槽位、全局人设，并跨群只读巡检。");
    const capability = ownerCapabilityLine(p.runtime);
    if (capability) env.push(capability);
  }
  if (p.caller.isOwner) {
    env.push(
      "- 主人可以跨会话调度：在任何群里都能让你为任意群/频道创建或修改定时任务（job_manage 的 target 直接写会话的 scope_key、@用户名、群名或 chat_id）、用 chat_lookup 查会话列表或读主人私聊里刚转发给你的内容、查导出任何会话的聊天记录。",
    );
    env.push(
      "- 主人让你改名、改自称或调整人设时，用 sys_persona_update 改好（加一条偏好用 append），群里私聊都行；主人要求「写入全局记忆」「全局记住…」「以后所有群都…」这类跨群通用的规则、红线或偏好时，必须调用 memory_save 并传 scope: \"global\"（规则类传 category: \"rule\"），不要误存成本群记忆或假装改了群规。",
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
  const layer2 = [env.join("\n"), p.runtimeSnapshot, p.skills, SECURITY_RULES].filter(Boolean).join("\n\n");

  const sections: string[] = [];
  sections.push(
    [
      "【本会话长期记忆】（只属于当前会话，绝不涉及其他群；有值得长期记住的新事实时可调用 memory_save）",
      ...(p.memories.length ? p.memories : ["（暂无）"]),
    ].join("\n"),
  );
  if (p.summary?.trim()) {
    sections.push(
      `【更早聊过的背景摘要】（仅作较早话题参考；若与当前工具返回值、群配置或最新消息冲突，一律以当前工具和最新消息为准，切勿依据旧摘要判断你有哪些功能或权限）\n${p.summary.trim()}`,
    );
  }
  const memoryBlock = sections.join("\n\n");

  // Owner-wide rules sit right after the persona and before FORMAT_RULES, so they outrank formatting boilerplate.
  const layer1 = [
    p.persona.trim() || DEFAULT_PERSONA,
    p.globalMemories?.length
      ? [
          "【全局约定与说话准则】（主人设定的跨会话通用规则，优先于下面的格式要求，所有群和私聊都遵守）",
          ...p.globalMemories,
        ].join("\n")
      : null,
    FORMAT_RULES,
  ]
    .filter(Boolean)
    .join("\n\n");

  const messages: LlmMessage[] = [
    { role: "system", content: layer1 },
    { role: "system", content: layer2 },
    { role: "system", content: memoryBlock },
  ];

  const history = p.history.some((m) => m.messageId === p.trigger.messageId) ? p.history : [...p.history, p.trigger];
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
  const tail = [`[请回复 msg_id=${p.trigger.messageId} 这条消息]`, ...p.annotations].join("\n");
  pending.push(`\n${tail}`);
  if (p.images?.length) {
    const parts: LlmContentPart[] = [{ type: "text", text: pending.join("\n") }, ...p.images];
    messages.push({ role: "user", content: parts });
    pending = [];
  } else {
    flushUser();
  }
  // Some APIs require the conversation to start with a user turn.
  if (messages[3]?.role === "assistant") messages.splice(3, 0, { role: "user", content: "(更早的聊天记录已省略)" });
  return messages;
}

const CATEGORY_LABELS: Record<Exclude<MemoryCategory, "fact">, string> = {
  preference: "偏好",
  rule: "规则",
  event: "事件",
};

/** Display name of a user of the channel instance a scope belongs to, if the user has been seen. */
function knownDisplayName(repos: Pick<Repos, "acl" | "channels">, scopeKey: string, userId: string): string | null {
  const instanceId = parseScopeKey(scopeKey)?.instanceId;
  const platform = instanceId ? repos.channels.platformOf(instanceId) : null;
  return platform ? repos.acl.getUser(platform, userId)?.displayName ?? null : null;
}

/** One memory as a prompt line: `#12 [置顶规则] [关于 张三(user_id:1)] 事实（有效至 12-31）`. */
export function formatMemoryLine(repos: Pick<Repos, "acl" | "channels">, m: Memory, timeZone?: string): string {
  const tags: string[] = [];
  if (m.pinned) tags.push(m.category === "rule" ? "[置顶规则]" : "[置顶]");
  if (m.category !== "fact" && !(m.pinned && m.category === "rule")) tags.push(`[${CATEGORY_LABELS[m.category]}]`);
  if (m.targetUserId) tags.push(`[关于 ${knownDisplayName(repos, m.scopeKey, m.targetUserId) ?? "成员"}(user_id:${m.targetUserId})]`);
  const until = m.expiresAt && timeZone ? `（有效至 ${formatLocal(m.expiresAt, timeZone).slice(5, 10)}）` : "";
  return `#${m.id} ${tags.length ? `${tags.join(" ")} ` : ""}${m.fact}${until}`;
}

/** Pinned memories first, then the caller's profile, then memories related to the message; each once. */
export function memoryLines(
  repos: Repos, scope: Scope, text: string, callerId: string | null, timeZone?: string,
  related = repos.memories.related(scope.key, text, RELATED_MEMORIES),
): string[] {
  const pinned = repos.memories.listPinned(scope.key, PINNED_MEMORIES);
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

/** The owner's global pinned rules as prompt lines (same in every chat; never another chat's memories). */
export function globalMemoryLines(repos: Repos, timeZone?: string): string[] {
  return repos.memories
    .listPinned(GLOBAL_MEMORY_SCOPE, GLOBAL_PINNED_MEMORIES)
    .map((m) => formatMemoryLine(repos, m, timeZone));
}

// ---------------------------------------------------------------------------
// Turn scheduling

export interface TurnSchedulerOptions {
  tasks: TaskTracker;
  /** Global bound on concurrently running turns (model calls). */
  maxConcurrent?: number;
  /** Per-scope queue depth (running + waiting); further turns are dropped. */
  maxQueuedPerScope?: number;
  rateLimiter?: Pick<ChatRateLimiter, "check"> | null;
}

export type SubmitResult = "accepted" | "shutdown";

/**
 * Serial lane of a conversation turn for `TurnScheduler.submit`.
 *
 * - DMs keep one lane per chat, so a private conversation stays strictly ordered.
 * - Groups get one lane per (topic, caller): different members summoning the
 *   bot run concurrently (bounded by `MAX_CONCURRENT_TURNS`), while one
 *   member's rapid messages stay serialized and a member flooding their own
 *   lane (`MAX_QUEUED_PER_CHAT`) only drops their own excess turns. Anonymous
 *   admins (`callerId` null) share one lane per topic.
 */
export function turnQueueKey(scope: Scope, callerId: string | null, threadId?: string): string {
  if (scope.type === "dm") return scope.key;
  return `${scope.key}:t:${threadId ?? ""}:u:${callerId ?? "anon"}`;
}

/**
 * Upstream session key (`x-opencode-session` / prompt-cache affinity) of a turn.
 * DMs keep the chat's base session unchanged. Group turns append a short
 * opaque hash of (topic, caller), so concurrent callers in one group never
 * share an upstream session, one caller's repeated turns keep cache affinity,
 * and raw platform user ids are never sent upstream. The suffix is hex, so it
 * survives `sessionHeaderValue` (alphanumerics only) unchanged.
 */
export function turnSessionKey(baseSessionUuid: string, scope: Scope, callerId: string | null, threadId?: string): string {
  if (scope.type === "dm") return baseSessionUuid;
  const digest = createHash("sha256").update(`${baseSessionUuid}:${threadId ?? ""}:${callerId ?? "anon"}`).digest("hex");
  return `${baseSessionUuid}-${digest.slice(0, 12)}`;
}

/**
 * Runs conversation turns in the background: one at a time per lane (see
 * `turnQueueKey`), at most `maxConcurrent` at once overall, so the update loop
 * never blocks on the model and one busy lane cannot starve the others.
 */
export class TurnScheduler {
  private readonly queue: KeyedSerialQueue;
  private readonly slots: Semaphore;
  private readonly rateLimiter: Pick<ChatRateLimiter, "check"> | null;
  private running = 0;
  private peak = 0;

  constructor(private readonly opts: TurnSchedulerOptions) {
    this.queue = new KeyedSerialQueue(opts.maxQueuedPerScope ?? MAX_QUEUED_PER_CHAT);
    this.slots = new Semaphore(opts.maxConcurrent ?? MAX_CONCURRENT_TURNS);
    this.rateLimiter = opts.rateLimiter ?? null;
  }

  /**
   * Charges the rate limiter (if any) for one turn. `chatKey` is the scope
   * key, `userKey` is `<instanceId>:<userId>`; owners pass `exempt`.
   */
  admit(chatKey: string, userKey: string | null, exempt = false): { allowed: boolean; retryAfterMs: number } {
    return this.rateLimiter ? this.rateLimiter.check(chatKey, userKey, exempt) : { allowed: true, retryAfterMs: 0 };
  }

  /** Turns currently holding a concurrency slot. */
  get active(): number {
    return this.running;
  }

  /** Highest number of simultaneously running turns observed (diagnostics). */
  get peakActive(): number {
    return this.peak;
  }

  /** Turns queued or running for one scope. */
  depth(key: string | number): number {
    return this.queue.depth(key);
  }

  /**
   * Queues `turn` behind earlier turns of the same scope. `before` runs as soon
   * as the turn is dequeued (e.g. a typing indicator), `turn` once a global
   * slot is free. `onDropped` fires when the scope's queue is full.
   */
  submit(
    key: string | number,
    turn: () => Promise<void>,
    hooks: { onDropped?: () => void; onError?: (err: unknown) => void; around?: (run: () => Promise<void>) => Promise<void> } = {},
  ): SubmitResult {
    const guarded = () =>
      this.slots.use(async () => {
        this.running++;
        this.peak = Math.max(this.peak, this.running);
        try {
          await turn();
        } finally {
          this.running--;
        }
      });
    const body = hooks.around ? () => hooks.around!(guarded) : guarded;
    const accepted = this.opts.tasks.spawn(async () => {
      const run = this.queue.enqueue(key, body);
      if (!run) {
        hooks.onDropped?.();
        return;
      }
      await run;
    }, hooks.onError);
    return accepted ? "accepted" : "shutdown";
  }
}

// ---------------------------------------------------------------------------
// Turn execution

export interface ConversationTurnDeps {
  llm: LlmClient;
  log: Logger;
}

export interface ConversationTurnInput {
  sessionKey: string;
  messages: LlmMessage[];
  tools?: ToolRunner;
  /** Aborts the turn (shutdown); combined with `timeoutMs`. */
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Override for foreground tool-calling round limit (from `runtimeSettings.chatMaxIterations`). */
  maxIterations?: number;
}

export interface ConversationTurnOutcome {
  /** Text to send; empty when there is nothing to say. */
  reply: string;
  result: AgentLoopResult;
}

/**
 * Runs one model turn through the agent loop on the `chat` slot. A silent
 * turn that used tools gets a short status line. Throws when the model is
 * unavailable, so the caller decides how to report it.
 */
export async function runConversationTurn(deps: ConversationTurnDeps, input: ConversationTurnInput): Promise<ConversationTurnOutcome> {
  const timeout = AbortSignal.timeout(input.timeoutMs ?? TURN_TIMEOUT_MS);
  const tools = input.tools;
  const definitions = tools?.definitions() ?? [];
  const hasBgTool = definitions.some((tool) => tool.name === "spawn_background_task");
  const messages = hasBgTool
    ? [{ role: "system" as const, content: "耗时的多步研究、编程或分析，可主动或应用户要求用 spawn_background_task 后台执行；启动成功后立即回复任务 ID，结果稍后发送。" }, ...input.messages]
    : input.messages;
  const result = await runAgentLoop(deps.llm, {
    slot: "chat",
    sessionKey: input.sessionKey,
    messages,
    tools: tools && { definitions: () => definitions, run: (call, limits) => tools.run(call, limits) },
    signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
    maxIterations: input.maxIterations,
    softHandoffHint: hasBgTool
      ? "[预算提醒] 本次前台回复仅剩最后 1 轮工具调用。若调研或执行尚未完成，可以直接调用 spawn_background_task 将剩余步骤转入后台异步继续（不阻塞聊天），然后先向用户简报当前进展。"
      : undefined,
    log: deps.log,
  });
  let reply = result.text.trim();
  if (!reply && result.truncatedByLength) {
    reply = "⚠️ 模型输出达到最大 Token 上限（finish=length），思考或生成过程被截断，未能输出完整回复。请在管理后台 → 模型 中调大该槽位的最大输出 Token（推理模型建议 ≥ 16384）。";
  } else if (!reply && result.toolRuns.length > 0) {
    reply = result.toolRuns.some((r) => r.isError) ? "⚠️ 部分操作未成功。" : "✅ 已处理。";
  }
  return { reply, result };
}
