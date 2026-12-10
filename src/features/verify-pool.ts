import { z } from "zod";
import { defaultLocale, type Locale } from "../i18n";
import { LOCAL_QUESTION_BANKS, pick, type LocalQuestion, type Rand } from "../i18n/verify-questions";
import { GUARD_SYSTEM_PROMPT, guardUserPrompt } from "../llm/prompts";
import { generateStructured, parseJsonAnswer } from "../llm/structured";
import type { LlmClient } from "../llm/types";
import type { Logger } from "../logger";

export { cnNumber, enNumber } from "../i18n/verify-questions";

export interface VerifyQuestion {
  question: string;
  options: string[];
  answerIndex: number;
  source: "ai" | "local";
}

export const POOL_CAPACITY = 5;
const RECENT_MEMORY = 20;
const MIN_GAP_BETWEEN_AI_CALLS_MS = 1_500;
const MAX_BACKOFF_MS = 10 * 60_000;
const DUPLICATE_PAUSE_MS = 5 * 60_000;

/** Longest question and option a model may write: an English word takes more characters than a Chinese one. */
const AI_LIMITS: Record<Locale, { question: number; option: number }> = {
  "zh-CN": { question: 80, option: 20 },
  en: { question: 160, option: 32 },
};

function aiQuestionSchema(locale: Locale) {
  const limits = AI_LIMITS[locale];
  return z
    .object({
      question: z.string().trim().min(4).max(limits.question),
      options: z.array(z.string().trim().min(1).max(limits.option)).length(4),
      answerIndex: z.number().int().min(0).max(3),
    })
    .refine((q) => new Set(q.options).size === 4, "options must be distinct");
}

// ---------------------------------------------------------------------------
// Helpers

/** Fisher–Yates shuffle that tracks where the correct answer lands. */
export function shuffleQuestion(q: VerifyQuestion, rand: Rand = Math.random): VerifyQuestion {
  const order = q.options.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j] as number, order[i] as number];
  }
  return {
    ...q,
    options: order.map((i) => q.options[i] as string),
    answerIndex: order.indexOf(q.answerIndex),
  };
}

function local(q: LocalQuestion): VerifyQuestion {
  return { ...q, answerIndex: 0, source: "local" };
}

/** Builds a randomized local question in `locale` (never blocks, never touches the network). */
export function generateLocalQuestion(locale: Locale = defaultLocale(), rand: Rand = Math.random): VerifyQuestion {
  const bank = LOCAL_QUESTION_BANKS[locale];
  for (let attempt = 0; attempt < 5; attempt++) {
    const q = local(pick(bank.generators, rand)(rand));
    if (q.options.length === 4 && new Set(q.options).size === 4) return shuffleQuestion(q, rand);
  }
  return shuffleQuestion(local(bank.fallback(rand)), rand);
}

/** Extracts and validates a question object from model output. */
export function parseAiQuestion(text: string, locale: Locale = defaultLocale()): VerifyQuestion | null {
  const parsed = parseJsonAnswer(text, aiQuestionSchema(locale));
  return parsed.ok ? { ...parsed.value, source: "ai" } : null;
}

// ---------------------------------------------------------------------------
// Pool

/** The ready questions of one locale and the ones asked recently (no repeats). */
interface Shelf {
  questions: VerifyQuestion[];
  recent: string[];
}

/**
 * Pre-warmed pool of AI-generated questions (§7.2), one shelf per locale: a
 * chat is verified in its own language. `take()` is synchronous: it pops a
 * ready question or instantly builds a local one, then schedules a background
 * refill. Refills are single-flight across locales and rate limited, so a raid
 * can drain the pool but never multiplies upstream requests.
 */
export class VerifyPool {
  private readonly shelves = new Map<Locale, Shelf>();
  /** Locales whose shelf the refill worker tops up. */
  private readonly wanted = new Set<Locale>();
  private refilling = false;
  private stopped = false;
  private failures = 0;
  private pausedUntil = 0;
  private lastAiCallAt = 0;

  constructor(
    private readonly llm: LlmClient,
    private readonly sessionKey: () => string,
    private readonly log: Logger,
    private readonly capacity = POOL_CAPACITY,
    /** False while no guard model is configured: questions then come from the local bank, without a failed call. */
    private readonly ready: () => boolean = () => true,
  ) {}

  private shelf(locale: Locale): Shelf {
    let shelf = this.shelves.get(locale);
    if (!shelf) {
      shelf = { questions: [], recent: [] };
      this.shelves.set(locale, shelf);
    }
    return shelf;
  }

  /** Ready questions across all locales. */
  get size(): number {
    let n = 0;
    for (const shelf of this.shelves.values()) n += shelf.questions.length;
    return n;
  }

  /** Ready questions in one locale. */
  sizeOf(locale: Locale): number {
    return this.shelves.get(locale)?.questions.length ?? 0;
  }

  /** A question in `locale` (the verified chat's language; default: the installation's). */
  take(locale: Locale = defaultLocale()): VerifyQuestion {
    const q = this.shelf(locale).questions.shift() ?? generateLocalQuestion(locale);
    this.refill(locale);
    return shuffleQuestion(q);
  }

  /** Non-blocking: asks for `locale` to be topped up and starts the refill worker if it is not running. */
  refill(locale: Locale = defaultLocale()): void {
    if (this.stopped || !this.ready()) return;
    this.wanted.add(locale);
    if (this.refilling) return;
    this.refilling = true;
    void this.refillLoop().finally(() => {
      this.refilling = false;
    });
  }

  stop(): void {
    this.stopped = true;
  }

  private async refillLoop(): Promise<void> {
    // Bound upstream calls per cycle so a model that keeps repeating itself
    // (every answer a duplicate) cannot spin on the quota.
    let budget = this.capacity * 2;
    while (!this.stopped) {
      const locale = [...this.wanted].find((l) => this.shelf(l).questions.length < this.capacity);
      if (!locale) {
        this.wanted.clear();
        return;
      }
      const shelf = this.shelf(locale);
      const now = Date.now();
      if (now < this.pausedUntil) return;
      if (budget-- <= 0) {
        this.pausedUntil = now + DUPLICATE_PAUSE_MS;
        this.log.warn("verify pool got too many duplicate questions, pausing refill", { pool: shelf.questions.length, locale });
        return;
      }
      const gap = this.lastAiCallAt + MIN_GAP_BETWEEN_AI_CALLS_MS - now;
      if (gap > 0) await Bun.sleep(gap);
      if (this.stopped) return;
      this.lastAiCallAt = Date.now();
      const q = await this.generateOne(locale, shelf.recent);
      if (!q) {
        this.failures++;
        const backoff = Math.min(MAX_BACKOFF_MS, 15_000 * 2 ** (this.failures - 1));
        this.pausedUntil = Date.now() + backoff;
        this.log.warn("verify pool refill failed, backing off", { failures: this.failures, backoffMs: backoff });
        return;
      }
      this.failures = 0;
      if (shelf.recent.includes(q.question)) continue;
      shelf.recent.push(q.question);
      if (shelf.recent.length > RECENT_MEMORY) shelf.recent.shift();
      shelf.questions.push(q);
    }
  }

  private async generateOne(locale: Locale, recent: readonly string[]): Promise<VerifyQuestion | null> {
    try {
      const answer = await generateStructured(this.llm, {
        slot: "guard",
        purpose: "verify",
        sessionKey: this.sessionKey(),
        messages: [
          { role: "system", content: GUARD_SYSTEM_PROMPT },
          { role: "user", content: guardUserPrompt(recent.slice(-5), locale) },
        ],
      }, aiQuestionSchema(locale));
      const res = answer.result;
      const q: VerifyQuestion | null = answer.ok ? { ...answer.value, source: "ai" } : null;
      if (!q && res.finishReason === "length") {
        // Typical of reasoning models: the thinking used up max_tokens before any JSON appeared.
        this.log.warn("guard model hit its token limit before answering; raise the guard slot maxTokens", {
          outputTokens: res.usage?.outputTokens,
          sample: res.text.slice(0, 200),
        });
      } else if (!q) {
        this.log.warn("guard model returned an invalid question", { sample: res.text.slice(0, 200) });
      }
      return q;
    } catch (err) {
      this.log.debug("guard generation error", { err, locale });
      return null;
    }
  }
}
