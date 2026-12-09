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
 * - An owner correction becomes a `correction` trace for the reflection job.
 * - Any model failure or invalid output is logged and dropped.
 */
import { z } from "zod";
import type { Repos } from "../db/repo";
import { MEMORY_CATEGORIES, normalizeFact, type Memory } from "../db/repo/memories";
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
    if (said && turn.callerIsOwner) {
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
