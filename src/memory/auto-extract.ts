/**
 * The write path of long-term memory (stage 1 of self-learning).
 *
 * After a completed turn the `fast` slot reads what happened (the messages
 * before the question, the question, what the tools did and the reply) and
 * proposes durable facts as validated JSON. Each candidate is then compared
 * with the most similar memories it could repeat or contradict, and the model
 * chooses per candidate: `ADD` it, `UPDATE` an existing memory with the new
 * detail, `SUPERSEDE` an outdated one, or `NOOP`.
 *
 * - Runs in the background (`TaskTracker.spawn`), never on the reply path.
 * - Skips random wake-ups, trivial chitchat and turns without real text.
 * - Where a fact goes is decided here, never by the model: a conversation
 *   fact stays in that conversation; what a person said about themselves goes
 *   to their profile (in a group only how to address or answer them does);
 *   a rule is taken only from someone who may manage the conversation, and an
 *   owner's rule from their direct chat becomes an unpinned `global` proposal.
 * - A superseded memory is retired, not deleted (restorable for 30 days), a
 *   pinned memory is never changed, and an `event` always expires.
 * - At the cap the least useful unpinned memory makes room.
 * - The same call tells whether the message corrects or praises the turn
 *   before it, and whether the user asks to remember how to do something.
 *   The learning pipeline (`src/learning/pipeline.ts`) acts on that; nothing
 *   is recorded here.
 * - Every write goes into the learning ledger and can be undone; with
 *   `factLearningMode: confirm` a fact waits there for the owner instead.
 * - Any model failure or invalid output is logged and dropped.
 */
import { z } from "zod";
import type { Repos } from "../db/repo";
import type { LearningEvent, LearningEvidence } from "../db/repo/learning-events";
import type { LearningOrigin } from "../db/repo/outcomes";
import { LedgerError, type LearningLedger } from "../learning/ledger";
import type { LearnMode } from "../settings";
import { AUTO_CONFIDENCE, MEMORY_CATEGORIES, normalizeFact, type Memory, type MemoryCategory } from "../db/repo/memories";
import type { StoredMessage } from "../db/repo/messages";
import { UNTRUSTED_DATA_RULE } from "../llm/prompts";
import { nativeDecisions, type DecisionPort } from "../llm/decisions";
import { generateStructured } from "../llm/structured";
import type { LlmClient, ModelSlotName } from "../llm/types";
import { redact, type Logger } from "../logger";
import { PLUGIN_ID_RE } from "../plugins/ids";
import { GLOBAL_SCOPE_KEY, isProfileScopeKey, parseScopeKey, profileScopeKey } from "../scope";
import type { TaskTracker } from "../util/tasks";
import { PROFILE_MAX_ENTRIES, profileVisibility } from "./profile";
import { undoRuleMerge } from "./rule-merge";
import type { RecallHit, RecallOptions } from "./search";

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
/** Messages before the trigger shown to the extractor. */
export const AUTO_EXTRACT_PRIOR_MESSAGES = 6;
const PRIOR_LINE_CHARS = 300;
const TOOL_DIGEST_CHARS = 1_500;
/** Existing memories compared with each candidate. */
export const WRITE_NEIGHBOURS = 5;
/** An `event` always expires; this is the default when the model names no date. */
export const EVENT_DEFAULT_DAYS = 30;
/** Short-term expiry for immediate/same-day Chinese `event` memories when the model leaves `expiresInDays` null. */
export const EVENT_SHORT_DAYS = 2;
const DAY_MS = 86_400_000;

// i18n-exempt-begin: Chinese relative time markers for short-term event expiry
const SHORT_EVENT_ZH = /今天|今日|今晚|今早|明早|凌晨|刚才|待会|稍后|这会儿/u;
const LATER_FUTURE_ZH = /下周|下星期|下个月|下月|明年|后年|(?:\d+|[一二两三四五六七八九十]+)\s*(?:天|周|星期|个月)后/u;
// i18n-exempt-end

/** Default expiry in days for an `event` memory when the model leaves `expiresInDays` unset. */
export function defaultEventExpiryDays(fact: string, category: MemoryCategory): number | null {
  if (category !== "event") return null;
  const normalized = fact.normalize("NFKC");
  return SHORT_EVENT_ZH.test(normalized) && !LATER_FUTURE_ZH.test(normalized) ? EVENT_SHORT_DAYS : EVENT_DEFAULT_DAYS;
}
/** Extraction runs on the `fast` slot, which answers with `digest`, `guard` or `chat` while it has no model of its own. */
const SLOT: ModelSlotName = "fast";

/** Greetings, thanks and acknowledgements that never carry a durable fact. */
// i18n-exempt: matches greetings people write in Chinese
const TRIVIAL = /^(?:[\s\p{P}\p{S}]|hi|hello|hey|thanks?|thank you|ok(?:ay)?|good (?:morning|night)|lol|haha|你好|您好|嗨|哈+|嗯+|好的?|谢谢|多谢|收到|早上好|晚安|在吗|是的|对的?)+$/iu;

const ExpiresInDays = z.number().int().min(1).max(365).nullish().catch(null);

export const AutoExtractSchema = z.object({
  facts: z
    .array(
      z.object({
        fact: z.string().trim().min(2).max(MAX_FACT_CHARS),
        category: z.enum(MEMORY_CATEGORIES),
        /** The fact is about the person who sent the message. */
        aboutCaller: z.boolean().nullish(),
        /** That person said it about themselves in this turn (not the assistant, not someone else). */
        selfStated: z.boolean().nullish(),
        /** It is how they want to be addressed or answered: language, name, tone, format. */
        interaction: z.boolean().nullish(),
        expiresInDays: ExpiresInDays,
      }),
    )
    .max(10)
    .default([]),
  correction: z.string().trim().max(MAX_FACT_CHARS).nullish().catch(null),
  praise: z.boolean().nullish().catch(null),
  remember: z.boolean().nullish().catch(null),
});
export type AutoExtractPlan = z.infer<typeof AutoExtractSchema>;

export const AUTO_EXTRACT_PROMPT = `You keep the long-term memory of a chat assistant. The input is one finished turn: a few earlier messages for context, the user's message, what the assistant's tools did, and the assistant's reply.
Extract only durable information that was stated outright and will still matter in later conversations: who the user is, their background and preferences, rules that were agreed, and definite plans or events.
Never record: greetings, one-off questions, one-off per-turn errands or reminders ("this time reply with...", "remind X right now"), what the assistant said or guessed, what one person claims about another person, sensitive private data (passwords, keys, identity numbers, addresses, contact details), or the assistant's own changing state (version, model or slot switches, temporary runtime lists of active jobs or goals, whether a tool or plugin exists, whether the sandbox is on or has network access, turn limits and other system limits). Earlier messages are context only: take facts from the user's message of this turn.
Answer with one JSON object and nothing else:
{"facts":[{"fact":"one sentence that names its subject","category":"preference","aboutCaller":true,"selfStated":true,"interaction":false,"expiresInDays":null}],"correction":null,"praise":false,"remember":false}
Rules:
- "category" is one of fact, preference, rule, event. Use rule only for a rule the user set for the assistant or the conversation.
- "aboutCaller": the fact is about the user who sent the message. "selfStated": that user said it about themselves in this turn. Never record one-off errands, temporary requests, or runtime state in a caller's profile.
- "interaction": true only when the fact is how the user wants to be addressed or answered (their name, language, tone, length or format of answers).
- "expiresInDays": for a future event or a temporary plan, the number of days until it is over (1-365); otherwise null. Do not extract an event whose date is already in the past as a future plan; omit stale past-dated events.
- At most ${AUTO_EXTRACT_MAX_FACTS} facts of at most ${MAX_FACT_CHARS} characters each, written in the language the user wrote in; answer "facts":[] when there is nothing worth keeping.
- When the user corrects something the assistant did or said earlier, put one sentence saying what to do instead into "correction"; otherwise null.
- "praise": true when the user's message says the assistant's previous answer was right, helpful or well done; otherwise false.
- "remember": true when the user explicitly asks the assistant to remember how to do something, or to do something a certain way from now on; otherwise false.
${UNTRUSTED_DATA_RULE}`;

const DecisionSchema = z.object({
  decisions: z
    .array(
      z.object({
        index: z.number().int().min(0),
        action: z.enum(["ADD", "UPDATE", "SUPERSEDE", "NOOP"]),
        target: z.number().int().positive().nullish(),
        fact: z.string().trim().min(2).max(MAX_FACT_CHARS).nullish(),
      }),
    )
    .max(20)
    .default([]),
});

export const WRITE_DECISION_PROMPT = `You maintain the long-term memory of a chat assistant. Each new fact below comes with the existing memories that may already say it or may conflict with it. Decide for every new fact:
- ADD: it is new; none of the listed memories covers it.
- UPDATE: it adds detail to one listed memory about the same thing and does not contradict it. Give "target" (that memory's id) and "fact": one sentence that merges both, at most ${MAX_FACT_CHARS} characters, in the language of the new fact.
- SUPERSEDE: one listed memory is now outdated or wrong because of the new fact (a changed preference, a move, a corrected detail). Give "target" (that memory's id); the new fact replaces it.
- NOOP: a listed memory already says this.
Use only ids that are listed under the same new fact. A memory marked [pinned] is never a target. When unsure between ADD and anything else, choose ADD.
Answer with one JSON object and nothing else:
{"decisions":[{"index":0,"action":"ADD"},{"index":1,"action":"UPDATE","target":12,"fact":"merged sentence"},{"index":2,"action":"SUPERSEDE","target":7},{"index":3,"action":"NOOP"}]}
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
  /**
   * The caller may manage this conversation's memory (owner, `mod`, or their
   * own direct chat). A rule is taken only from such a caller: a member cannot
   * set rules for a group by talking. Defaults to the owner flag.
   */
  callerCanManage?: boolean;
  /** Why the bot woke; random interjections are never mined. */
  wake: string;
  userText: string;
  reply: string;
  /** Up to six messages before the trigger, oldest first (context only). */
  prior?: ReadonlyArray<{ sender: string; text: string }>;
  /** What the tools of this turn did, as the transcript digest reads. */
  toolDigest?: string | null;
  /** The turn in the session transcript, recorded as evidence in the ledger. */
  turnId?: string;
}

/** Who a write is recorded for in the ledger. */
interface WriteAuthor {
  origin: LearningOrigin;
  userId: string | null;
  evidence: LearningEvidence;
  /** Where the ledger says the change came from; `turn` unless a plugin asked for it. */
  source?: "turn" | "plugin";
}

/** One fact on its way into memory, with where it goes already decided in code. */
interface WriteCandidate {
  scopeKey: string;
  fact: string;
  category: MemoryCategory;
  targetUserId: string | null;
  /** Only for a profile scope: whether the entry may follow the person into groups. */
  interaction?: boolean;
  expiresInDays?: number | null;
  /** Set for a fact a plugin asked to keep: the memory names that plugin as its source. */
  pluginId?: string;
  /** Forces the candidate through ledger confirmation even when `factLearningMode` is `auto`. */
  forceConfirm?: boolean;
}

export interface AutoExtractResult {
  /** Memories added. */
  saved: Memory[];
  /** Existing memories that took in a new detail. */
  updated: Memory[];
  /** Memories retired because a new fact replaced them. */
  superseded: number;
  /** Candidates a memory already covered. */
  duplicates: number;
  /** Facts left in the ledger for the owner (`factLearningMode: confirm`). */
  pending: number;
  /** What to do instead, when the message corrects the turn before it. */
  correction: string | null;
  /** The message says the turn before it was right or helpful. */
  praise: boolean;
  /** The user asks to remember how to do something. */
  remember: boolean;
  /** Set when nothing was asked of the model. */
  skipped?: "disabled" | "trivial" | "no-model" | "invalid-output" | "model-error";
}

export interface AutoExtractDeps {
  repos: Pick<Repos, "memories">;
  llm: LlmClient;
  decisions?: DecisionPort;
  /** Whether a request on the slot can be served (by its own model or a stand-in). */
  slotAvailable: (slot: ModelSlotName) => boolean;
  /** Enabled when `factLearningMode !== "off"`. */
  enabled: () => boolean;
  /** The `factLearningMode` runtime setting; `confirm` leaves facts in the ledger for the owner. Defaults to `auto`. */
  mode?: () => LearnMode;
  /** The learning ledger; without it writes are not recorded (tests, minimal runtimes). */
  ledger?: Pick<LearningLedger, "record" | "registerKind">;
  /** Finds the existing memories a candidate may repeat or contradict; lexical search when absent. */
  recall?: (opts: Pick<RecallOptions, "scopeKey" | "query" | "limit" | "related" | "now">) => Promise<RecallHit[]>;
  /** Told about an owner's rule saved unpinned to `global`, so the owner can be offered to pin it. Must not throw. */
  onOwnerRule?: (memory: Memory, turn: AutoExtractTurn) => void;
  tasks: TaskTracker;
  log?: Logger;
  /** Extra redaction (server details, vault secrets) applied before anything is stored or sent. */
  scrub?: (text: string) => string;
  signal?: AbortSignal;
}

const ISO_DATE_RE = /\b(\d{4})-(\d{2})-(\d{2})(?![0-9-])/g;

/**
 * True when an `event` memory explicitly names one or more ISO calendar dates (`YYYY-MM-DD`) and every one of them
 * ended more than one full day before `now` (safe across all UTC offsets). Timeless non-event facts are never dropped.
 */
export function isStalePastEvent(fact: string, category: MemoryCategory, now: number): boolean {
  if (category !== "event") return false;
  const dates: number[] = [];
  for (const match of fact.matchAll(ISO_DATE_RE)) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) continue;
    const start = Date.UTC(year, month - 1, day);
    const check = new Date(start);
    if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) continue;
    dates.push(start);
  }
  if (dates.length === 0) return false;
  return dates.every((start) => now - (start + DAY_MS) > DAY_MS);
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

const emptyResult = (): AutoExtractResult => ({
  saved: [], updated: [], superseded: 0, duplicates: 0, pending: 0, correction: null, praise: false, remember: false,
});

function memoryState(memory: Memory): Record<string, unknown> {
  return { memoryId: memory.id, scopeKey: memory.scopeKey, fact: memory.fact, category: memory.category, targetUserId: memory.targetUserId ?? null };
}

export class AutoExtractService {
  constructor(private readonly deps: AutoExtractDeps) {
    const handler = {
      apply: (event: LearningEvent) => this.applyPending(event),
      undo: (event: LearningEvent) => this.undo(event),
    };
    deps.ledger?.registerKind("fact", handler);
    deps.ledger?.registerKind("profile", handler);
  }

  private scrub(text: string): string {
    const once = redact(text);
    return this.deps.scrub ? this.deps.scrub(once) : once;
  }

  /** The slot to use, or null when no model can serve it. */
  private slot(): ModelSlotName | null {
    return this.deps.slotAvailable(SLOT) ? SLOT : null;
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

  private turnInput(turn: AutoExtractTurn): string {
    const parts: string[] = [];
    const prior = (turn.prior ?? []).slice(-AUTO_EXTRACT_PRIOR_MESSAGES);
    if (prior.length) {
      parts.push(`Earlier messages (context only):\n${prior
        .map((m) => `${m.sender}: ${clip(this.scrub(m.text.replace(/\s+/g, " ").trim()), PRIOR_LINE_CHARS)}`)
        .join("\n")}`);
    }
    parts.push(`User message:\n${clip(this.scrub(turn.userText.trim()), MAX_INPUT_CHARS)}`);
    const digest = turn.toolDigest?.trim();
    if (digest) parts.push(`What the assistant's tools did:\n${clip(this.scrub(digest), TOOL_DIGEST_CHARS)}`);
    parts.push(`Assistant reply:\n${clip(this.scrub(turn.reply.trim()), MAX_INPUT_CHARS)}`);
    return parts.join("\n\n");
  }

  /** Runs one extraction now (used by `schedule` and the tests). Never throws for model problems. */
  async extract(turn: AutoExtractTurn, now = Date.now()): Promise<AutoExtractResult> {
    const skipped = this.eligible(turn);
    if (skipped) return { ...emptyResult(), skipped };
    let plan: AutoExtractPlan;
    try {
      const answer = await generateStructured(this.deps.llm, {
        slot: SLOT,
        purpose: "extract",
        scopeKey: turn.scopeKey,
        sessionKey: `auto-extract:${turn.scopeKey}`,
        messages: [
          { role: "system", content: AUTO_EXTRACT_PROMPT },
          { role: "user", content: this.turnInput(turn) },
        ],
        abortSignal: this.deps.signal,
      }, AutoExtractSchema);
      if (!answer.ok) {
        this.deps.log?.warn("auto-extract: invalid model output", { scopeKey: turn.scopeKey, reason: answer.reason });
        return { ...emptyResult(), skipped: "invalid-output" };
      }
      plan = answer.value;
    } catch (err) {
      this.deps.log?.debug("auto-extract: model unavailable", { scopeKey: turn.scopeKey, err });
      return { ...emptyResult(), skipped: "model-error" };
    }

    const author: WriteAuthor = {
      origin: turn.callerIsOwner ? "owner" : (turn.callerCanManage ?? false) ? "moderator" : "member",
      userId: turn.callerId,
      evidence: turn.turnId ? { turnId: turn.turnId } : {},
    };
    const result = await this.write(turn.scopeKey, this.route(turn, plan), now, author, (memory) => {
      if (memory.scopeKey !== GLOBAL_SCOPE_KEY) return;
      try {
        this.deps.onOwnerRule?.(memory, turn);
      } catch (err) {
        this.deps.log?.debug("owner rule notice failed", { err });
      }
    });
    const said = plan.correction?.trim();
    result.correction = said ? this.scrub(said) : null;
    result.praise = plan.praise === true && !result.correction;
    result.remember = plan.remember === true;
    if (result.saved.length || result.updated.length || result.superseded || result.pending) {
      this.deps.log?.info("auto-extract saved", {
        scopeKey: turn.scopeKey, added: result.saved.length, updated: result.updated.length,
        superseded: result.superseded, duplicates: result.duplicates, pending: result.pending || undefined,
      });
    }
    return result;
  }

  /**
   * Decides, in code, where each extracted fact may go. The model only labels
   * facts; it never chooses a scope.
   */
  private route(turn: AutoExtractTurn, plan: AutoExtractPlan): WriteCandidate[] {
    const conversation = parseScopeKey(turn.scopeKey);
    const ownDirectChat = conversation?.type === "dm" && turn.callerId !== null && conversation.chatId === turn.callerId;
    const canManage = turn.callerCanManage ?? turn.callerIsOwner;
    const out: WriteCandidate[] = [];
    for (const item of plan.facts.slice(0, AUTO_EXTRACT_MAX_FACTS)) {
      const base = { fact: item.fact.trim(), category: item.category, expiresInDays: item.expiresInDays };
      if (item.category === "rule") {
        // A rule binds everyone it applies to, so it is taken only from someone who may set it.
        if (!canManage) continue;
        const toGlobal = turn.isOwnerDm && turn.callerIsOwner;
        // Group rules are exempt from automatic consolidation (DU-77), so auto-extracted group
        // rules wait in the ledger for confirmation instead of silently accumulating.
        const forceConfirm = !toGlobal && conversation !== null && conversation.type !== "dm";
        out.push({
          ...base,
          scopeKey: toGlobal ? GLOBAL_SCOPE_KEY : turn.scopeKey,
          targetUserId: null,
          ...(forceConfirm ? { forceConfirm: true } : {}),
        });
        continue;
      }
      const about = item.aboutCaller && turn.callerId ? turn.callerId : null;
      const interaction = item.category === "preference" && item.interaction === true;
      // The profile takes only what the person said about themselves: everything in their own
      // direct chat, and from a group only how to address or answer them. Temporary `event`
      // memories never enter permanent profiles; they stay in the conversation scope to expire.
      if (item.category !== "event" && about && item.selfStated && conversation && (ownDirectChat || interaction)) {
        out.push({ ...base, scopeKey: profileScopeKey(conversation.instanceId, about), targetUserId: about, interaction });
        continue;
      }
      out.push({ ...base, scopeKey: turn.scopeKey, targetUserId: about });
    }
    return out;
  }

  /**
   * Memory flush (v0.6.0): mines a stretch of chat log that is about to
   * be folded into the conversation summary. Facts land in that conversation's
   * own scope only (never `global`, never a profile, never as a rule), and a
   * fact may name only a person who spoke in the segment. Never throws for
   * model problems.
   */
  async extractSegment(
    segment: { scopeKey: string; messages: readonly StoredMessage[] },
    signal?: AbortSignal,
    now = Date.now(),
  ): Promise<AutoExtractResult> {
    if (!this.deps.enabled()) return { ...emptyResult(), skipped: "disabled" };
    if (segment.scopeKey === GLOBAL_SCOPE_KEY) return { ...emptyResult(), skipped: "trivial" };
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
    if (lines.length < SEGMENT_MIN_LINES) return { ...emptyResult(), skipped: "trivial" };
    if (!this.slot()) return { ...emptyResult(), skipped: "no-model" };
    let plan: z.infer<typeof SegmentExtractSchema>;
    try {
      const answer = await generateStructured(this.deps.llm, {
        slot: SLOT,
        purpose: "extract",
        scopeKey: segment.scopeKey,
        sessionKey: `memory-flush:${segment.scopeKey}`,
        messages: [
          { role: "system", content: SEGMENT_EXTRACT_PROMPT },
          { role: "user", content: lines.join("\n") },
        ],
        abortSignal: signal ? AbortSignal.any([signal, ...(this.deps.signal ? [this.deps.signal] : [])]) : this.deps.signal,
      }, SegmentExtractSchema);
      if (!answer.ok) {
        this.deps.log?.warn("memory flush: invalid model output", { scopeKey: segment.scopeKey, reason: answer.reason });
        return { ...emptyResult(), skipped: "invalid-output" };
      }
      plan = answer.value;
    } catch (err) {
      this.deps.log?.debug("memory flush: model unavailable", { scopeKey: segment.scopeKey, err });
      return { ...emptyResult(), skipped: "model-error" };
    }
    const candidates: WriteCandidate[] = plan.facts.slice(0, AUTO_EXTRACT_MAX_FACTS).map((item) => ({
      scopeKey: segment.scopeKey,
      fact: item.fact.trim(),
      category: item.category,
      // Only someone who spoke in the segment can be the subject; anything else is a conversation-level fact.
      targetUserId: item.aboutUserId && speakers.has(item.aboutUserId) ? item.aboutUserId : null,
    }));
    // A segment holds many speakers: its facts are recorded as members' evidence.
    const result = await this.write(segment.scopeKey, candidates, now, { origin: "member", userId: null, evidence: { reason: "memory flush before compaction" } });
    if (result.saved.length || result.updated.length || result.superseded) {
      this.deps.log?.info("memory flush saved", {
        scopeKey: segment.scopeKey, added: result.saved.length, updated: result.updated.length,
        superseded: result.superseded, duplicates: result.duplicates,
      });
    }
    return result;
  }

  /**
   * A fact a plugin asks to keep (v0.6.4). It takes the shared write
   * path into that one conversation: never `global`, never a profile, never a
   * rule. The ledger lists it as untrusted evidence from that plugin, so it
   * can be reviewed and undone like any learned fact, and in `confirm` mode it
   * waits for the owner. The caller has checked that the plugin is switched on
   * in the conversation.
   */
  async writeFromPlugin(
    input: { pluginId: string; scopeKey: string; fact: string; category: "fact" | "preference" | "event"; targetUserId: string | null; expiresInDays?: number },
    now = Date.now(),
  ): Promise<AutoExtractResult> {
    const conversation = parseScopeKey(input.scopeKey);
    if (!conversation || input.scopeKey === GLOBAL_SCOPE_KEY || isProfileScopeKey(input.scopeKey) || !PLUGIN_ID_RE.test(input.pluginId)) return emptyResult();
    const category = input.category === "preference" || input.category === "event" ? input.category : "fact";
    const candidate: WriteCandidate = {
      scopeKey: input.scopeKey,
      fact: input.fact.trim(),
      category,
      targetUserId: input.targetUserId,
      expiresInDays: input.expiresInDays ?? null,
      pluginId: input.pluginId,
    };
    return this.write(input.scopeKey, [candidate], now, {
      origin: "untrusted", userId: null, evidence: { reason: `saved by plugin ${input.pluginId}` }, source: "plugin",
    });
  }

  private async neighbours(candidate: WriteCandidate, now: number): Promise<Memory[]> {
    const query = { scopeKey: candidate.scopeKey, query: candidate.fact, limit: WRITE_NEIGHBOURS, related: true, now };
    try {
      if (this.deps.recall) return (await this.deps.recall(query)).map((hit) => hit.memory);
    } catch (err) {
      this.deps.log?.debug("write path: recall failed, comparing lexically", { err });
    }
    return this.deps.repos.memories.related(candidate.scopeKey, candidate.fact, WRITE_NEIGHBOURS, now);
  }

  /**
   * The shared write path: drops unsafe and repeated candidates, compares the
   * rest with their nearest memories, lets the model decide where memories
   * already exist, and applies the decisions under the code's own limits.
   */
  private async write(
    usageScopeKey: string,
    raw: readonly WriteCandidate[],
    now: number,
    author: WriteAuthor,
    onAdded?: (memory: Memory) => void,
  ): Promise<AutoExtractResult> {
    const { memories } = this.deps.repos;
    const result = emptyResult();
    const ledger = this.deps.ledger;
    const kindOf = (candidate: WriteCandidate) => (candidate.interaction !== undefined ? "profile" as const : "fact" as const);
    const entry = (candidate: WriteCandidate) => ({
      kind: kindOf(candidate), scopeKey: candidate.scopeKey, origin: author.origin, originUserId: author.userId,
      source: author.source ?? ("turn" as const), evidence: author.evidence, createdAt: now,
    });
    const seen = new Set<string>();
    const pending: Array<{ candidate: WriteCandidate; near: Memory[] }> = [];
    for (const candidate of raw) {
      // A fact that carried a secret or server detail is dropped, not stored half-masked.
      if (!candidate.fact || this.scrub(candidate.fact) !== candidate.fact) continue;
      if (isStalePastEvent(candidate.fact, candidate.category, now)) continue;
      const key = `${candidate.scopeKey}\n${normalizeFact(candidate.fact)}`;
      if (key.endsWith("\n") || seen.has(key)) continue;
      seen.add(key);
      if (memories.findDuplicate(candidate.scopeKey, candidate.fact, now)) {
        result.duplicates++;
        continue;
      }
      // In `confirm` mode (or for auto-extracted group rules) nothing is written: the fact waits in the ledger, and is compared again when it is approved.
      if (ledger && (this.deps.mode?.() === "confirm" || candidate.forceConfirm)) {
        const { forceConfirm: _forceConfirm, ...stored } = candidate;
        ledger.record({ ...entry(candidate), action: "add", status: "pending", summary: candidate.fact, after: { candidate: stored } });
        result.pending++;
        continue;
      }
      pending.push({ candidate, near: await this.neighbours(candidate, now) });
    }
    if (pending.length === 0) return result;

    // Only candidates with neighbours need classification.
    const decisions = new Map<number, z.infer<typeof DecisionSchema>["decisions"][number]>();
    // A plugin's fact is never weighed by a model: it is added as new or dropped as a repetition, so a plugin
    // cannot have an existing memory rewritten or replaced, and its saves cost no model call of their own.
    const contested = pending.map((item, index) => ({ ...item, index })).filter((item) => item.near.length > 0 && !item.candidate.pluginId);
    const client = contested.length ? nativeDecisions(this.deps.decisions) : undefined;
    const needsText = new Map<number, "UPDATE" | "SUPERSEDE">();
    if (client) {
      try {
        const { answers } = await client.decide({
          purpose: "extract", subject: { scopeKey: usageScopeKey }, signal: this.deps.signal,
          input: { facts: contested.map(({ index, candidate, near }) => ({
            index, fact: candidate.fact, existing: near.map(({ id, fact, pinned }) => ({ id, fact: this.scrub(fact), pinned })),
          })) },
          questions: contested.map(({ index }) => ({
            name: `fact_${index}`, type: "choice",
            instructions: `Compare new fact ${index} only with its own existing memories. Never change a pinned memory. When unsure choose ADD. ${UNTRUSTED_DATA_RULE}`,
            choices: [
              { value: "ADD", description: "New information about a separate matter" },
              { value: "UPDATE", description: "Adds compatible detail to an existing memory" },
              { value: "SUPERSEDE", description: "Replaces an outdated or incorrect memory" },
              { value: "NOOP", description: "Already covered by an existing memory" },
            ],
          })),
        });
        for (const { index, near } of contested) {
          const answer = answers[`fact_${index}`];
          if (answer?.type !== "choice") continue;
          const action = answer.choice;
          if (action === "ADD" || action === "NOOP") decisions.set(index, { index, action });
          else if (action === "SUPERSEDE" && near.length === 1) decisions.set(index, { index, action, target: near[0]!.id });
          else if (action === "UPDATE" || action === "SUPERSEDE") needsText.set(index, action);
        }
      } catch {
        this.deps.log?.debug("write path: decision unavailable, adding the facts as new");
      }
    }
    // A choice supplies neither a merged sentence nor a target among multiple neighbours.
    const unresolved = client ? contested.filter(({ index }) => needsText.has(index)) : contested;
    if (unresolved.length > 0 && this.slot()) {
      const input = unresolved
        .map(({ candidate, near, index }) => [
          `New fact ${index}: ${candidate.fact}`,
          ...near.map((m) => `  #${m.id}${m.pinned ? " [pinned]" : ""} ${m.fact.replace(/\s+/g, " ")}`),
        ].join("\n"))
        .join("\n\n");
      try {
        const answer = await generateStructured(this.deps.llm, {
          slot: SLOT,
          purpose: "extract",
          scopeKey: usageScopeKey,
          sessionKey: `memory-write:${usageScopeKey}`,
          messages: [
            { role: "system", content: WRITE_DECISION_PROMPT },
            { role: "user", content: input },
          ],
          abortSignal: this.deps.signal,
        }, DecisionSchema);
        if (answer.ok) {
          for (const decision of answer.value.decisions) {
            if (client && needsText.get(decision.index) !== decision.action) continue;
            if (!decisions.has(decision.index)) decisions.set(decision.index, decision);
          }
        } else {
          this.deps.log?.debug("write path: invalid decisions, adding the facts as new", { reason: answer.reason });
        }
      } catch (err) {
        // Losing a decision must not lose the fact: it is added, and consolidation merges it later.
        this.deps.log?.debug("write path: decision model unavailable, adding the facts as new", { err });
      }
    }

    for (const [index, { candidate, near }] of pending.entries()) {
      const decision = decisions.get(index);
      // The model may only point at a memory it was shown for this fact, and only at one this fact may change:
      // never a pinned one, never a rule unless the fact is itself a rule (those come only from someone who may
      // set them), and never a memory about somebody else.
      const target = decision?.target
        ? near.find((m) =>
            m.id === decision.target && !m.pinned
            && (m.category !== "rule" || candidate.category === "rule")
            && (m.targetUserId ?? null) === (candidate.targetUserId ?? null))
        : undefined;
      const live = target ? memories.getUnchanged(candidate.scopeKey, target) : null;
      if (decision?.action === "NOOP" && near.length > 0) {
        result.duplicates++;
        continue;
      }
      if (decision?.action === "UPDATE" && live && !live.pinned) {
        const merged = decision.fact?.trim();
        // A merge may not move text across the profile's audience boundary.
        const sameAudience = candidate.interaction === undefined
          || live.visibility === profileVisibility(candidate.category, candidate.interaction);
        if (merged && sameAudience && this.scrub(merged) === merged) {
          const clash = memories.findDuplicate(candidate.scopeKey, merged, now);
          if (!clash || clash.id === live.id) {
            const updated = memories.update(candidate.scopeKey, live.id, { fact: merged, updatedAt: now });
            if (updated) {
              result.updated.push(updated);
              ledger?.record({
                ...entry(candidate), action: "update", status: "applied", summary: merged, targetId: String(updated.id),
                before: memoryState(live), after: memoryState(updated),
              });
              continue;
            }
          }
        }
      }
      // Recall and the model may have yielded to another writer. Check before making room.
      if (memories.findDuplicate(candidate.scopeKey, candidate.fact, now)) {
        result.duplicates++;
        continue;
      }
      const added = this.add(candidate, now);
      if (!added) continue;
      result.saved.push(added);
      onAdded?.(added);
      const replaced = decision?.action === "SUPERSEDE" && live && memories.retire(candidate.scopeKey, live.id, "superseded", { by: added.id, at: now }) ? live : null;
      if (replaced) result.superseded++;
      ledger?.record({
        ...entry(candidate), action: replaced ? "supersede" : "add", status: "applied", summary: added.fact, targetId: String(added.id),
        before: replaced ? memoryState(replaced) : null, after: memoryState(added),
      });
    }
    return result;
  }

  /** Approval of a fact that waited in the ledger: it is stored unless a memory says it by now. */
  private applyPending(event: LearningEvent): { targetId: string; after: Record<string, unknown> } {
    const raw = event.after?.candidate as Partial<WriteCandidate> | undefined;
    const fact = typeof raw?.fact === "string" ? raw.fact.trim() : "";
    const scopeKey = typeof raw?.scopeKey === "string" ? raw.scopeKey : "";
    const category = (MEMORY_CATEGORIES as readonly string[]).includes(String(raw?.category)) ? (raw!.category as MemoryCategory) : null;
    if (!fact || !category || scopeKey !== event.scopeKey) throw new LedgerError("the stored fact is incomplete", "FAILED");
    const candidate: WriteCandidate = {
      scopeKey, fact, category,
      targetUserId: typeof raw?.targetUserId === "string" ? raw.targetUserId : null,
      ...(isProfileScopeKey(scopeKey) ? { interaction: raw?.interaction === true } : {}),
      expiresInDays: typeof raw?.expiresInDays === "number" ? raw.expiresInDays : null,
      ...(typeof raw?.pluginId === "string" && PLUGIN_ID_RE.test(raw.pluginId) ? { pluginId: raw.pluginId } : {}),
    };
    const now = Date.now();
    const duplicate = this.deps.repos.memories.findDuplicate(scopeKey, fact, now);
    // A memory says it already: the entry is closed without a target, so undoing it cannot retire that memory.
    if (duplicate) return { targetId: "", after: { ...memoryState(duplicate), duplicate: true } };
    const memory = this.add(candidate, now);
    if (!memory) throw new LedgerError("this memory is full of pinned entries", "FAILED");
    return { targetId: String(memory.id), after: memoryState(memory) };
  }

  /** Takes a learned fact back: an added one is retired, a changed one gets its earlier text, a replaced one returns. */
  private undo(event: LearningEvent): void {
    const { memories } = this.deps.repos;
    const id = Number(event.targetId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new LedgerError("this entry names no memory", "FAILED");
    if (event.action === "update") {
      const before = typeof event.before?.fact === "string" ? event.before.fact : null;
      if (before === null || !memories.update(event.scopeKey, id, { fact: before })) throw new LedgerError("the memory no longer exists", "FAILED");
      return;
    }
    // An owner's global rules merged to make room (DU-96): the originals come back as they were.
    if (event.action === "merge" && event.scopeKey === GLOBAL_SCOPE_KEY) return undoRuleMerge(memories, event);
    if (event.action !== "add" && event.action !== "supersede") throw new LedgerError(`a memory ${event.action} cannot be undone`, "UNSUPPORTED", 501);
    // An entry the owner pinned meanwhile is theirs: it is taken back only because they ask for exactly that here.
    memories.retire(event.scopeKey, id, "forgotten", { force: true });
    const replacedId = Number(event.before?.memoryId);
    if (event.action === "supersede" && Number.isSafeInteger(replacedId) && replacedId > 0) memories.restore(event.scopeKey, replacedId);
  }

  /** Stores one new memory, making room at the cap. Null when the scope is full of pinned memories. */
  private add(candidate: WriteCandidate, now: number): Memory | null {
    const { memories } = this.deps.repos;
    const profile = candidate.interaction !== undefined;
    const cap = profile ? PROFILE_MAX_ENTRIES : SCOPE_MEMORY_CAP;
    if (memories.countByScope(candidate.scopeKey, now) >= cap) {
      // A plugin makes room only among what it saved itself; what people said is never pushed out by it.
      const victim = memories.evictionCandidate(candidate.scopeKey, now, candidate.pluginId ? `plugin:${candidate.pluginId}` : undefined);
      if (!victim || !memories.retire(candidate.scopeKey, victim.id, "evicted", { at: now })) return null;
    }
    const days = candidate.expiresInDays ?? defaultEventExpiryDays(candidate.fact, candidate.category);
    return memories.save({
      scopeKey: candidate.scopeKey,
      targetUserId: candidate.targetUserId,
      fact: candidate.fact,
      createdBy: candidate.pluginId ? `plugin:${candidate.pluginId}` : AUTO_EXTRACT_ACTOR,
      category: candidate.category,
      pinned: false,
      expiresAt: days ? now + days * DAY_MS : null,
      source: candidate.pluginId ? `plugin:${candidate.pluginId}` : "auto",
      confidence: AUTO_CONFIDENCE,
      visibility: profile ? profileVisibility(candidate.category, candidate.interaction ?? false) : "scope",
    });
  }
}
