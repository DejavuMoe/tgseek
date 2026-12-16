import { z } from "zod";
import { defaultLocale, isLocale, type Locale } from "../i18n";
import { LOCAL_QUESTION_BANKS, pick, type LocalQuestion, type Rand } from "../i18n/verify-questions";
import { BudgetExhaustedError } from "../llm/budget";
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

/** The `kv_settings` key the library is stored under. */
export const VERIFY_LIBRARY_KEY = "verify_library";
/** How many model-written questions a language keeps ready unless the owner asks for more. */
export const POOL_CAPACITY = 30;
/** The most questions a language may hold, whatever the owner asks for. */
export const POOL_MAX = 200;
/** A question is dropped after it was asked this often, so that answers passed around stop working. */
export const RETIRE_AFTER_USES = 25;
/** A question is not asked again while it is among the last ones asked (at most half the library). */
const NO_REPEAT = 10;
const AVOID_SAMPLE = 12;
const MIN_GAP_BETWEEN_AI_CALLS_MS = 1_500;
const MAX_BACKOFF_MS = 10 * 60_000;
const DUPLICATE_PAUSE_MS = 5 * 60_000;
/** After the model budget ran out nothing is written for this long, unless the owner asks. */
const BUDGET_PAUSE_MS = 60 * 60_000;
/** Answers in a row the library already has, or had, before a refill cycle gives up. */
const MAX_REPEATS_IN_A_ROW = 5;
/** Questions that left a language's library and are remembered so that they do not come back. */
const RETIRED_KEPT = 400;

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

/** One model-written question of the library, with how often it was asked. */
interface Entry {
  question: string;
  options: string[];
  answerIndex: number;
  addedAt: number;
  uses: number;
}

/** The library of one locale, how many questions it should hold, and the ones asked last (no repeats). */
interface Shelf {
  entries: Entry[];
  target: number;
  asked: string[];
  /** Questions that were retired or rotated out, as `sameAs` keys: the same question does not come back. */
  retired: string[];
  /** The model kept repeating itself in this language: nothing is written for it until then (not stored). */
  quietUntil: number;
  /** Failed attempts in a row in this language (not stored). */
  failures: number;
  /** Requests still being written, oldest first: whose daily budgets the next attempts count against (stored). */
  owed: Array<{ payer: PoolPayer; left: number }>;
}

/** Who asked for questions: their conversation and person, for the daily budgets. */
export interface PoolPayer {
  scopeKey: string;
  callerKey?: string;
}

/** Where the library is kept between restarts (one value of `kv_settings`). */
export interface PoolStore {
  load(): string | null;
  save(json: string): void;
}

export interface PoolStatus {
  locale: Locale;
  /** Model-written questions ready to be asked. */
  size: number;
  /** How many the library is filled up to. */
  target: number;
  /** A model is configured for the `guard` slot; without one, questions come from the built-in generators. */
  modelReady: boolean;
  /** Writing new questions is paused until this time after a failure (0 when it is not). */
  pausedUntil: number;
  /** When the oldest and the newest question still in the library were written (absent when it is empty). */
  oldestAt?: number;
  newestAt?: number;
}

/** How many unfinished requests one language remembers; older ones are then accounted installation-wide. */
const OWED_KEPT = 20;

const storedShelf = z.object({
  target: z.number().int().min(1).max(POOL_MAX),
  entries: z.array(z.object({
    question: z.string().min(1).max(400),
    options: z.array(z.string().min(1).max(100)).length(4),
    answerIndex: z.number().int().min(0).max(3),
    addedAt: z.number().int().nonnegative(),
    uses: z.number().int().nonnegative(),
  })).max(POOL_MAX),
  retired: z.array(z.string().max(400)).max(RETIRED_KEPT).optional(),
  owed: z.array(z.object({
    payer: z.object({ scopeKey: z.string().min(1).max(200), callerKey: z.string().min(1).max(200).optional() }),
    left: z.number().int().min(1).max(POOL_MAX),
  })).max(OWED_KEPT).optional(),
});
const storedPool = z.object({ v: z.literal(1), shelves: z.record(z.string(), storedShelf) });

/** Two wordings of one question compare equal: case, spaces and punctuation aside. */
const sameAs = (question: string) => question.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");

/**
 * The library of AI-written questions (§7.2), one shelf per locale: a chat is
 * verified in its own language. Questions accumulate and are asked again, in
 * random order, until each was used `RETIRE_AFTER_USES` times; only then is a
 * new one written, so a full library costs no tokens. `take()` is synchronous:
 * it picks a ready question or instantly builds a local one, then schedules a
 * background refill. Refills are single-flight across locales and rate
 * limited, so a raid can use the library but never multiplies upstream
 * requests. The library survives a restart when a store is given.
 */
export class VerifyPool {
  private readonly shelves = new Map<Locale, Shelf>();
  /** Locales whose shelf the refill worker tops up. */
  private readonly wanted = new Set<Locale>();
  private refilling = false;
  private stopped = false;
  /** The last attempt was refused by the model budget, not by the provider. */
  private budgetStopped = false;
  private pausedUntil = 0;
  private lastAiCallAt = 0;

  constructor(
    private readonly llm: LlmClient,
    private readonly sessionKey: () => string,
    private readonly log: Logger,
    private readonly capacity = POOL_CAPACITY,
    /** False while no guard model is configured: questions then come from the local bank, without a failed call. */
    private readonly ready: () => boolean = () => true,
    private readonly store?: PoolStore,
    private readonly rand: Rand = Math.random,
  ) {
    this.restore();
  }

  private restore(): void {
    let raw: string | null = null;
    try {
      raw = this.store?.load() ?? null;
      if (!raw) return;
      const parsed = storedPool.safeParse(JSON.parse(raw));
      if (!parsed.success) throw new Error("unexpected shape");
      for (const [locale, shelf] of Object.entries(parsed.data.shelves)) {
        if (!isLocale(locale)) continue;
        this.shelves.set(locale, { target: shelf.target, entries: shelf.entries.filter((e) => new Set(e.options).size === 4), asked: [], retired: shelf.retired ?? [], quietUntil: 0, failures: 0, owed: shelf.owed ?? [] });
        // A library a restart found unfinished is filled with the next refill, whatever its language.
        this.wanted.add(locale);
      }
    } catch (err) {
      this.log.warn("stored verification questions could not be read; starting with an empty library", { err });
    }
  }

  private persist(): void {
    if (!this.store) return;
    const shelves = Object.fromEntries([...this.shelves].map(([locale, shelf]) => [locale, { target: shelf.target, entries: shelf.entries, retired: shelf.retired, ...(shelf.owed.length ? { owed: shelf.owed } : {}) }]));
    try {
      this.store.save(JSON.stringify({ v: 1, shelves }));
    } catch (err) {
      this.log.warn("verification questions could not be saved", { err });
    }
  }

  private shelf(locale: Locale): Shelf {
    let shelf = this.shelves.get(locale);
    if (!shelf) {
      shelf = { entries: [], target: Math.min(POOL_MAX, Math.max(1, this.capacity)), asked: [], retired: [], quietUntil: 0, failures: 0, owed: [] };
      this.shelves.set(locale, shelf);
    }
    return shelf;
  }

  /** Ready questions across all locales. */
  get size(): number {
    let n = 0;
    for (const shelf of this.shelves.values()) n += shelf.entries.length;
    return n;
  }

  /** Ready questions in one locale. */
  sizeOf(locale: Locale): number {
    return this.shelves.get(locale)?.entries.length ?? 0;
  }

  /** A question in `locale` (the verified chat's language; default: the installation's). */
  take(locale: Locale = defaultLocale()): VerifyQuestion {
    const shelf = this.shelf(locale);
    // A language verification really uses gets a full library, however few an owner once asked for.
    shelf.target = Math.max(shelf.target, Math.min(POOL_MAX, Math.max(1, this.capacity)));
    const keep = Math.min(NO_REPEAT, Math.floor(shelf.entries.length / 2));
    const lately = new Set(keep ? shelf.asked.slice(-keep) : []);
    const fresh = shelf.entries.filter((e) => !lately.has(e.question));
    const entry = fresh[Math.floor(this.rand() * fresh.length)];
    if (!entry) {
      this.refill(locale);
      return generateLocalQuestion(locale);
    }
    entry.uses++;
    shelf.asked.push(entry.question);
    if (shelf.asked.length > NO_REPEAT) shelf.asked.shift();
    if (entry.uses >= RETIRE_AFTER_USES) {
      shelf.entries.splice(shelf.entries.indexOf(entry), 1);
      this.retire(shelf, [entry]);
    }
    this.persist();
    this.refill(locale);
    return shuffleQuestion({ question: entry.question, options: [...entry.options], answerIndex: entry.answerIndex, source: "ai" }, this.rand);
  }

  /** What the library holds, one entry per language in use (the installation's default language always). */
  status(): PoolStatus[] {
    const locales = new Set<Locale>([defaultLocale(), ...this.shelves.keys()]);
    return [...locales].map((locale) => this.statusOf(locale));
  }

  private statusOf(locale: Locale): PoolStatus {
    // Asking is not using: a language without a library gets none from being looked at.
    const shelf = this.shelves.get(locale);
    const added = shelf?.entries.map((e) => e.addedAt) ?? [];
    return {
      locale,
      size: added.length,
      target: shelf?.target ?? 0,
      modelReady: this.ready(),
      pausedUntil: Math.max(0, this.pausedUntil, shelf?.quietUntil ?? 0),
      ...(added.length ? { oldestAt: Math.min(...added), newestAt: Math.max(...added) } : {}),
    };
  }

  /** The owner asks for `count` more questions in `locale`: the library grows by that many and stays that large. */
  generate(locale: Locale, count: number, payer?: PoolPayer): PoolStatus {
    // A language nobody asked for yet starts from nothing: the request is for `count`, not for a full library too.
    const fresh = !this.shelves.has(locale) && !this.wanted.has(locale);
    const shelf = this.shelf(locale);
    const base = fresh ? 0 : Math.max(shelf.target, shelf.entries.length);
    shelf.target = Math.min(POOL_MAX, Math.max(1, base + Math.max(0, Math.floor(count))));
    // Only what the request really adds is the asker's: a library at its limit writes nothing for them.
    this.bill(shelf, payer, fresh ? shelf.target : shelf.target - base);
    return this.requested(locale);
  }

  /** The owner asks to replace `count` questions of `locale`: the most used and oldest go, new ones are written. */
  rotate(locale: Locale, count: number, payer?: PoolPayer): PoolStatus & { removed: number } {
    // Without a model nothing could take their place; an empty library has nothing to replace, and asking must not
    // start one for a language nobody verifies in.
    const known = this.shelves.get(locale);
    if (!this.ready() || !known || known.entries.length === 0) return { ...this.statusOf(locale), removed: 0 };
    const shelf = known;
    const before = shelf.entries.length;
    shelf.target = Math.min(POOL_MAX, Math.max(shelf.target, before));
    const out = new Set([...shelf.entries].sort((a, b) => b.uses - a.uses || a.addedAt - b.addedAt).slice(0, Math.max(0, Math.floor(count))));
    shelf.entries = shelf.entries.filter((e) => !out.has(e));
    this.retire(shelf, [...out]);
    this.bill(shelf, payer, out.size);
    return { ...this.requested(locale), removed: before - shelf.entries.length };
  }

  /** The questions an owner asked for count against that owner and conversation; topping up on its own does not. */
  private bill(shelf: Shelf, payer: PoolPayer | undefined, count: number): void {
    if (!payer || count <= 0) return;
    shelf.owed.push({ payer: { scopeKey: payer.scopeKey, ...(payer.callerKey ? { callerKey: payer.callerKey } : {}) }, left: count });
    if (shelf.owed.length > OWED_KEPT) shelf.owed.splice(0, shelf.owed.length - OWED_KEPT);
  }

  private retire(shelf: Shelf, entries: Entry[]): void {
    shelf.retired.push(...entries.map((e) => sameAs(e.question)));
    if (shelf.retired.length > RETIRED_KEPT) shelf.retired.splice(0, shelf.retired.length - RETIRED_KEPT);
  }

  /** An explicit request starts at once: a pause left by an earlier failure does not hold it back. */
  private requested(locale: Locale): PoolStatus {
    this.persist();
    this.pausedUntil = 0;
    this.shelf(locale).quietUntil = 0;
    this.shelf(locale).failures = 0;
    this.refill(locale);
    return this.statusOf(locale);
  }

  /** Non-blocking: asks for `locale` to be topped up and starts the refill worker if it is not running. */
  refill(asked?: Locale): void {
    if (this.stopped) return;
    const locale = asked ?? defaultLocale();
    // Asked without a language (at start, on the timer): the installation's language is in use and gets a full
    // library, also when no model can write it yet.
    if (asked === undefined) {
      const shelf = this.shelf(locale);
      shelf.target = Math.max(shelf.target, Math.min(POOL_MAX, Math.max(1, this.capacity)));
    }
    if (!this.ready()) return;
    this.wanted.add(locale);
    if (this.refilling) return;
    this.refilling = true;
    void this.refillLoop().finally(() => {
      this.refilling = false;
      // A request that came in while the worker was on its way out would otherwise wait for the next join.
      if (!this.stopped && this.ready() && Date.now() >= this.pausedUntil && this.missing() > 0) this.refill([...this.wanted][0] ?? defaultLocale());
    });
  }

  stop(): void {
    this.stopped = true;
  }

  /** What was asked for is written once a language's pause is over, without waiting for the next join. */
  private wakeLater(locale: Locale, ms: number): void {
    const timer = setTimeout(() => {
      if (!this.stopped) this.refill(locale);
    }, ms + 50);
    (timer as { unref?: () => void }).unref?.();
  }

  private missing(): number {
    let n = 0;
    for (const locale of this.wanted) {
      const shelf = this.shelf(locale);
      n += Math.max(0, shelf.target - shelf.entries.length);
    }
    return n;
  }

  private async refillLoop(): Promise<void> {
    // A model that keeps repeating itself cannot spin on the quota: so many answers in a row that the library
    // already has, or had, end the cycle. A request that raises the target meanwhile is simply served.
    // One language that repeats itself rests alone and does not hold the others up.
    const repeats = new Map<Locale, number>();
    while (!this.stopped) {
      const locale = [...this.wanted].find((l) => this.shelf(l).entries.length < this.shelf(l).target && Date.now() >= this.shelf(l).quietUntil);
      if (!locale) {
        this.wanted.clear();
        return;
      }
      const shelf = this.shelf(locale);
      const now = Date.now();
      if (now < this.pausedUntil) return;
      if ((repeats.get(locale) ?? 0) > MAX_REPEATS_IN_A_ROW) {
        shelf.quietUntil = now + DUPLICATE_PAUSE_MS;
        repeats.delete(locale);
        this.wakeLater(locale, DUPLICATE_PAUSE_MS);
        this.log.warn("verify pool got too many duplicate questions, pausing refill", { pool: shelf.entries.length, locale });
        continue;
      }
      const gap = this.lastAiCallAt + MIN_GAP_BETWEEN_AI_CALLS_MS - now;
      if (gap > 0) await Bun.sleep(gap);
      if (this.stopped) return;
      this.lastAiCallAt = Date.now();
      this.budgetStopped = false;
      const q = await this.generateOne(locale, this.avoid(shelf));
      if (!q && this.budgetStopped) {
        // Every language that was waiting stays asked for: the next refill after the pause serves them all.
        this.pausedUntil = Date.now() + BUDGET_PAUSE_MS;
        return;
      }
      if (!q) {
        // This language rests, with a longer pause each time; the others go on.
        shelf.failures++;
        const backoff = Math.min(MAX_BACKOFF_MS, 15_000 * 2 ** (shelf.failures - 1));
        shelf.quietUntil = Date.now() + backoff;
        this.log.warn("verify pool refill failed, backing off", { failures: shelf.failures, backoffMs: backoff, locale });
        this.wakeLater(locale, backoff);
        continue;
      }
      shelf.failures = 0;
      const key = sameAs(q.question);
      if (shelf.entries.some((e) => sameAs(e.question) === key) || shelf.retired.includes(key)) {
        repeats.set(locale, (repeats.get(locale) ?? 0) + 1);
        continue;
      }
      repeats.delete(locale);
      // The owner may have shrunk the room while the model was writing.
      if (shelf.entries.length >= shelf.target) continue;
      shelf.entries.push({ question: q.question, options: q.options, answerIndex: q.answerIndex, addedAt: Date.now(), uses: 0 });
      this.persist();
    }
  }

  /** Questions the model is told not to repeat: the newest ones and a sample of the rest. */
  private avoid(shelf: Shelf): string[] {
    const all = shelf.entries.map((e) => e.question);
    if (all.length <= AVOID_SAMPLE) return all;
    const newest = all.slice(-AVOID_SAMPLE / 2);
    const rest = all.slice(0, -AVOID_SAMPLE / 2);
    const sample: string[] = [];
    while (sample.length < AVOID_SAMPLE / 2 && rest.length) sample.push(...rest.splice(Math.floor(this.rand() * rest.length), 1));
    return [...sample, ...newest];
  }

  private async generateOne(locale: Locale, recent: readonly string[]): Promise<VerifyQuestion | null> {
    const shelf = this.shelves.get(locale);
    // Nothing left to write: what an earlier request did not use is not carried over to automatic top-ups.
    if (shelf && shelf.entries.length >= shelf.target) shelf.owed.length = 0;
    const due = shelf?.owed[0];
    const payer = due?.payer;
    if (due) {
      if (--due.left <= 0) shelf!.owed.shift();
      // Stored at once: an attempt that was used does not come back with a restart.
      this.persist();
    }
    try {
      const answer = await generateStructured(this.llm, {
        slot: "guard",
        purpose: "verify",
        // Never exempt: this is work in the background, not the owner's live turn.
        ...(payer ? { scopeKey: payer.scopeKey, ...(payer.callerKey ? { callerKey: payer.callerKey } : {}) } : {}),
        sessionKey: this.sessionKey(),
        messages: [
          { role: "system", content: GUARD_SYSTEM_PROMPT },
          { role: "user", content: guardUserPrompt(recent, locale) },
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
      // A used-up budget is not a provider failure: nothing is retried; writing rests for an hour unless the owner asks.
      if (err instanceof BudgetExhaustedError) {
        this.budgetStopped = true;
        this.log.info("verification questions are not written: the model budget is used up", { locale });
        return null;
      }
      this.log.debug("guard generation error", { err, locale });
      return null;
    }
  }
}
