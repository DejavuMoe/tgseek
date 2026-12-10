/**
 * Stage 1 of self-learning (v0.5.1): after a completed conversation turn, a
 * low-cost model slot (`digest`, else `guard`) reads the user's message and the
 * assistant's reply and proposes durable facts and preferences as strict JSON.
 *
 * - Runs in the background (`TaskTracker.spawn`), never on the reply path.
 * - Skips random wake-ups, trivial chitchat and turns without real text.
 * - Writes only new facts (normalized duplicate check) into the caller's own
 *   scope; the owner's `global` scope is written only from the owner's DM,
 *   and only for rules, which are stored unpinned.
 * - An owner correction becomes a `correction` trace for the reflection job
 *   (only while `reflectionEnabled` is on, like every other trace).
 * - Any model failure or invalid output is logged and dropped.
 */
import { z } from "zod";
import type { Repos } from "../db/repo";
import { MEMORY_CATEGORIES, normalizeFact, type Memory } from "../db/repo/memories";
import type { StoredMessage } from "../db/repo/messages";
import { UNTRUSTED_DATA_RULE } from "../llm/prompts";
import type { LlmClient, ModelSlotName } from "../llm/types";
import { redact, type Logger } from "../logger";
import { GLOBAL_SCOPE_KEY } from "../scope";
import type { TaskTracker } from "../util/tasks";

/** `created_by` of memories written by auto-extract. */
export const AUTO_EXTRACT_ACTOR = "system:auto-extract";
/** Messages shorter than this (in characters) are never mined. */
export const AUTO_EXTRACT_MIN_CHARS = 12;
/** Facts written per turn at most. */
export const AUTO_EXTRACT_MAX_FACTS = 5;
/** Matches `MAX_MEMORIES_PER_SCOPE` of the memory tools. */
const SCOPE_MEMORY_CAP = 2000;
const MAX_FACT_CHARS = 300;
const MAX_INPUT_CHARS = 2_000;
const SLOTS: readonly ModelSlotName[] = ["digest", "guard"];

/** Greetings, thanks and acknowledgements that never carry a durable fact. */
const TRIVIAL = /^(?:[\s\p{P}\p{S}]|hi|hello|hey|thanks?|thank you|ok(?:ay)?|good (?:morning|night)|lol|haha|你好|您好|嗨|哈+|嗯+|好的?|谢谢|多谢|收到|早上好|晚安|在吗|是的|对的?)+$/iu;

export const AutoExtractSchema = z.object({
  facts: z
    .array(
      z.object({
        fact: z.string().trim().min(2).max(MAX_FACT_CHARS),
        category: z.enum(MEMORY_CATEGORIES),
        aboutCaller: z.boolean().optional(),
      }),
    )
    .max(10)
    .default([]),
  correction: z.string().trim().max(MAX_FACT_CHARS).nullish(),
});
export type AutoExtractPlan = z.infer<typeof AutoExtractSchema>;

export const AUTO_EXTRACT_PROMPT = `你在为一个聊天助手整理长期记忆。输入是一轮对话：用户消息和助手的回复。
只提取以后的对话中仍然有用的、明确说出的长期信息：用户的身份背景、偏好、约定的规则、确定的计划或事件。
寒暄、一次性的问题、助手自己的说法、猜测、隐私敏感信息（密码、密钥、证件号、住址、联系方式等），以及机器人自身的易变运行状态（版本号、有没有某个工具或插件、沙盒是否开启、沙盒能否联网、轮次上限等系统能力限制）都不要记。
只输出一个 JSON 对象，不要输出其他文字或代码块标记：
{"facts":[{"fact":"一句写清主语的事实","category":"preference","aboutCaller":true}],"correction":null}
规则：
- category 只能是 fact、preference、rule、event 之一；
- aboutCaller 为 true 表示这条信息是关于发消息的用户本人；
- 每条 fact 不超过 ${MAX_FACT_CHARS} 字，最多 ${AUTO_EXTRACT_MAX_FACTS} 条，没有就输出 "facts":[]；
- 如果用户在纠正助手之前的错误做法或说法，用一句话写进 correction（写清应该怎样做），否则为 null。
${UNTRUSTED_DATA_RULE}`;

/** What a memory flush may return: never a rule, and only about someone who spoke in the segment. */
export const SegmentExtractSchema = z.object({
  facts: z
    .array(
      z.object({
        fact: z.string().trim().min(2).max(MAX_FACT_CHARS),
        category: z.enum(["fact", "preference", "event"]),
        aboutUserId: z.string().trim().max(128).nullish(),
      }),
    )
    .max(10)
    .default([]),
});

/** Substantive lines a segment needs before a model is asked. */
export const SEGMENT_MIN_LINES = 3;
const SEGMENT_MAX_INPUT_CHARS = 8_000;
const SEGMENT_LINE_CHARS = 400;

export const SEGMENT_EXTRACT_PROMPT = `You keep the long-term memory of a chat assistant. The chat log below is about to be compressed into a short summary, so details will be lost. Save what will still matter in later conversations.
Each line is "name (user_id:ID): text".
Extract only durable information that was stated outright:
- what a person said about themselves: background, role, preferences, plans (set "aboutUserId" to that person's user_id);
- decisions, agreements, plans and events of the whole conversation (set "aboutUserId" to null).
Never record: what one person claims about another person, guesses, jokes, greetings, one-off questions, anything the assistant said about itself or its abilities, rules for the assistant or the group, or sensitive private data (passwords, keys, identity numbers, addresses, contact details).
Answer with one JSON object and nothing else:
{"facts":[{"fact":"one sentence that names its subject","category":"preference","aboutUserId":"123"}]}
"category" is one of fact, preference, event. At most ${AUTO_EXTRACT_MAX_FACTS} facts of at most ${MAX_FACT_CHARS} characters each; write each fact in the language of the log; answer {"facts":[]} when there is nothing worth keeping.
${UNTRUSTED_DATA_RULE}`;

export interface AutoExtractTurn {
  scopeKey: string;
  callerId: string | null;
  callerIsOwner: boolean;
  isOwnerDm: boolean;
  /** Why the bot woke; random interjections are never mined. */
  wake: string;
  userText: string;
  reply: string;
}

export interface AutoExtractResult {
  saved: Memory[];
  duplicates: number;
  correction: boolean;
  /** Set when nothing was asked of the model. */
  skipped?: "disabled" | "trivial" | "no-model" | "invalid-output" | "model-error";
}

export interface AutoExtractDeps {
  repos: Pick<Repos, "memories" | "traces">;
  llm: LlmClient;
  /** Whether a model slot is configured and usable. */
  slotAvailable: (slot: ModelSlotName) => boolean;
  /** The `autoExtractEnabled` runtime setting. */
  enabled: () => boolean;
  /** The `reflectionEnabled` runtime setting: owner corrections become traces only while it is on (default on). */
  recordTraces?: () => boolean;
  tasks: TaskTracker;
  log?: Logger;
  /** Extra redaction (server details, vault secrets) applied before anything is stored or sent. */
  scrub?: (text: string) => string;
  signal?: AbortSignal;
}

/** Extracts the first JSON object from a model reply (tolerates code fences and stray text). */
export function parseAutoExtract(text: string): AutoExtractPlan | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = AutoExtractSchema.safeParse(JSON.parse(text.slice(start, end + 1)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Whether a message is too short or too trivial to carry a durable fact. */
export function isTrivialMessage(text: string): boolean {
  const clean = text.trim();
  return [...clean].length < AUTO_EXTRACT_MIN_CHARS || TRIVIAL.test(clean);
}

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : text;
}

export class AutoExtractService {
  constructor(private readonly deps: AutoExtractDeps) {}

  private scrub(text: string): string {
    const once = redact(text);
    return this.deps.scrub ? this.deps.scrub(once) : once;
  }

  /** The cheap slot to use, or null when none is configured. */
  private slot(): ModelSlotName | null {
    return SLOTS.find((s) => this.deps.slotAvailable(s)) ?? null;
  }

  /** Whether a turn qualifies before any model call (setting, wake reason, text). */
  eligible(turn: AutoExtractTurn): AutoExtractResult["skipped"] | null {
    if (!this.deps.enabled()) return "disabled";
    if (turn.wake === "random" || !turn.reply.trim() || isTrivialMessage(turn.userText)) return "trivial";
    if (!this.slot()) return "no-model";
    return null;
  }

  /** Queues extraction for a finished turn; returns false when the turn does not qualify. */
  schedule(turn: AutoExtractTurn): boolean {
    if (this.eligible(turn)) return false;
    return this.deps.tasks.spawn(
      () => this.extract(turn),
      (err) => this.deps.log?.warn("auto-extract failed", { scopeKey: turn.scopeKey, err }),
    );
  }

  /** Runs one extraction now (used by `schedule` and the tests). Never throws for model problems. */
  async extract(turn: AutoExtractTurn, now = Date.now()): Promise<AutoExtractResult> {
    const empty = { saved: [], duplicates: 0, correction: false };
    const skipped = this.eligible(turn);
    if (skipped) return { ...empty, skipped };
    const slot = this.slot()!;
    let text: string;
    try {
      const res = await this.deps.llm.generate({
        slot,
        sessionKey: `auto-extract:${turn.scopeKey}`,
        messages: [
          { role: "system", content: AUTO_EXTRACT_PROMPT },
          {
            role: "user",
            content: `用户消息：\n${clip(this.scrub(turn.userText.trim()), MAX_INPUT_CHARS)}\n\n助手回复：\n${clip(this.scrub(turn.reply.trim()), MAX_INPUT_CHARS)}`,
          },
        ],
        jsonMode: true,
        abortSignal: this.deps.signal,
      });
      text = res.text;
    } catch (err) {
      this.deps.log?.debug("auto-extract: model unavailable", { scopeKey: turn.scopeKey, err });
      return { ...empty, skipped: "model-error" };
    }
    const plan = parseAutoExtract(text);
    if (!plan) {
      this.deps.log?.warn("auto-extract: invalid model output", { scopeKey: turn.scopeKey });
      return { ...empty, skipped: "invalid-output" };
    }
    return this.apply(turn, plan, now);
  }

  /**
   * Memory flush (v0.6.0, CV-3): mines a stretch of chat log that is about to
   * be folded into the conversation summary. Facts land in that conversation's
   * own scope only (never `global`, never as a rule), and a fact may name only
   * a person who spoke in the segment. Never throws for model problems.
   */
  async extractSegment(
    segment: { scopeKey: string; messages: readonly StoredMessage[] },
    signal?: AbortSignal,
    now = Date.now(),
  ): Promise<AutoExtractResult> {
    const empty = { saved: [], duplicates: 0, correction: false };
    if (!this.deps.enabled()) return { ...empty, skipped: "disabled" };
    if (segment.scopeKey === GLOBAL_SCOPE_KEY) return { ...empty, skipped: "trivial" };
    const speakers = new Set<string>();
    const lines: string[] = [];
    let chars = 0;
    for (const m of segment.messages) {
      if (!m.senderId || isTrivialMessage(m.content)) continue;
      const line = `${m.senderName || "anonymous"} (user_id:${m.senderId}): ${clip(this.scrub(m.content.replace(/\s+/g, " ").trim()), SEGMENT_LINE_CHARS)}`;
      if (chars + line.length > SEGMENT_MAX_INPUT_CHARS) break;
      lines.push(line);
      chars += line.length;
      speakers.add(m.senderId);
    }
    if (lines.length < SEGMENT_MIN_LINES) return { ...empty, skipped: "trivial" };
    const slot = this.slot();
    if (!slot) return { ...empty, skipped: "no-model" };
    let text: string;
    try {
      const res = await this.deps.llm.generate({
        slot,
        sessionKey: `memory-flush:${segment.scopeKey}`,
        messages: [
          { role: "system", content: SEGMENT_EXTRACT_PROMPT },
          { role: "user", content: lines.join("\n") },
        ],
        jsonMode: true,
        abortSignal: signal ? AbortSignal.any([signal, ...(this.deps.signal ? [this.deps.signal] : [])]) : this.deps.signal,
      });
      text = res.text;
    } catch (err) {
      this.deps.log?.debug("memory flush: model unavailable", { scopeKey: segment.scopeKey, err });
      return { ...empty, skipped: "model-error" };
    }
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    let plan: z.infer<typeof SegmentExtractSchema> | null = null;
    try {
      const parsed = start >= 0 && end > start ? SegmentExtractSchema.safeParse(JSON.parse(text.slice(start, end + 1))) : null;
      plan = parsed?.success ? parsed.data : null;
    } catch {
      plan = null;
    }
    if (!plan) {
      this.deps.log?.warn("memory flush: invalid model output", { scopeKey: segment.scopeKey });
      return { ...empty, skipped: "invalid-output" };
    }
    const { memories } = this.deps.repos;
    const saved: Memory[] = [];
    let duplicates = 0;
    const seen = new Set<string>();
    for (const item of plan.facts.slice(0, AUTO_EXTRACT_MAX_FACTS)) {
      const fact = item.fact.trim();
      if (this.scrub(fact) !== fact) continue;
      const key = normalizeFact(fact);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      if (memories.findDuplicate(segment.scopeKey, fact, now)) {
        duplicates++;
        continue;
      }
      if (memories.countByScope(segment.scopeKey, now) >= SCOPE_MEMORY_CAP) break;
      saved.push(memories.save({
        scopeKey: segment.scopeKey,
        // Only someone who spoke in the segment can be the subject; anything else is a conversation-level fact.
        targetUserId: item.aboutUserId && speakers.has(item.aboutUserId) ? item.aboutUserId : null,
        fact,
        createdBy: AUTO_EXTRACT_ACTOR,
        category: item.category,
        pinned: false,
      }));
    }
    if (saved.length) this.deps.log?.info("memory flush saved", { scopeKey: segment.scopeKey, facts: saved.length, duplicates });
    return { saved, duplicates, correction: false };
  }

  private apply(turn: AutoExtractTurn, plan: AutoExtractPlan, now: number): AutoExtractResult {
    const { memories, traces } = this.deps.repos;
    const saved: Memory[] = [];
    let duplicates = 0;
    const seen = new Set<string>();
    for (const item of plan.facts.slice(0, AUTO_EXTRACT_MAX_FACTS)) {
      const fact = item.fact.trim();
      // A fact that carried a secret or server detail is dropped, not stored half-masked.
      if (this.scrub(fact) !== fact) continue;
      const key = normalizeFact(fact);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const toGlobal = turn.isOwnerDm && turn.callerIsOwner && item.category === "rule";
      const scopeKey = toGlobal ? GLOBAL_SCOPE_KEY : turn.scopeKey;
      if (scopeKey === GLOBAL_SCOPE_KEY && !toGlobal) continue;
      if (memories.findDuplicate(scopeKey, fact, now)) {
        duplicates++;
        continue;
      }
      if (memories.countByScope(scopeKey, now) >= SCOPE_MEMORY_CAP) break;
      saved.push(memories.save({
        scopeKey,
        targetUserId: !toGlobal && item.aboutCaller && turn.callerId ? turn.callerId : null,
        fact,
        createdBy: AUTO_EXTRACT_ACTOR,
        category: item.category,
        pinned: false,
      }));
    }
    let correction = false;
    const said = plan.correction?.trim();
    if (said && turn.callerIsOwner && (this.deps.recordTraces?.() ?? true)) {
      correction = traces.record({
        scopeKey: turn.scopeKey,
        callerIsOwner: true,
        kind: "correction",
        summary: this.scrub(said),
        createdAt: now,
      }) !== null;
    }
    if (saved.length || correction) {
      this.deps.log?.info("auto-extract saved", { scopeKey: turn.scopeKey, facts: saved.length, duplicates, correction: correction || undefined });
    }
    return { saved, duplicates, correction };
  }
}
