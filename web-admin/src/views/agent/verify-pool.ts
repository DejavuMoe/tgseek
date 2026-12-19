/**
 * The question library card of join verification (VerifyPoolCard.svelte): the count field, what a generate or a
 * rotate request did, and whether the card should look again while the library fills up. Nothing here reads the page
 * or the dictionary, so the tests import it as it is.
 */

/** One language of the library: counts and ages, never a question. */
export interface PoolLibrary {
  locale: "zh-CN" | "en";
  size: number;
  target: number;
  modelReady: boolean;
  pausedUntil: number;
  oldestAt?: number;
  newestAt?: number;
}

/**
 * `POST /api/verification/pool`. A newer service also says what the request did for the language it named; an older
 * one sends the libraries only, and the card works it out from them.
 */
export interface PoolAnswer {
  libraries: PoolLibrary[];
  addedTarget?: number;
  removed?: number;
  size?: number;
  target?: number;
  pausedUntil?: number;
}

export const POOL_COUNT = { min: 1, max: 50, fallback: 10 } as const;
/** The most questions one language may hold (`POOL_MAX` in src/features/verify-pool.ts). */
export const POOL_MAX = 200;

/**
 * The count field's value as a whole number from 1 to 50, else null. A number input binds a number, `null` when it is
 * cleared and possibly a string; pasted text, a decimal, a sign or a value out of range are all refused, never thrown on.
 */
export function poolCount(value: unknown): number | null {
  const number = typeof value === "number" ? value
    : typeof value === "string" && /^\s*\d+\s*$/.test(value) ? Number(value.trim())
    : NaN;
  return Number.isInteger(number) && number >= POOL_COUNT.min && number <= POOL_COUNT.max ? number : null;
}

export type PoolAction = "generate" | "rotate";
/** What the toast says after a request: the dictionary key, its values and its tone. */
export interface PoolFeedback {
  key: "vpool.generatedTo" | "vpool.atMax" | "vpool.rotatedTo" | "vpool.nothingToRotate";
  values: Record<string, number>;
  tone: "ok" | "warn";
}

/**
 * What a request did, from the service's own figures when it sent them, else from the library of that language
 * before and after: a generate raises the target, a rotate takes questions out at once (their replacements are
 * written in the background).
 */
export function poolFeedback(action: PoolAction, locale: PoolLibrary["locale"], before: readonly PoolLibrary[], answer: PoolAnswer): PoolFeedback {
  const was = before.find((library) => library.locale === locale);
  const now = answer.libraries.find((library) => library.locale === locale);
  const size = answer.size ?? now?.size ?? 0;
  const target = answer.target ?? now?.target ?? 0;
  if (action === "generate") {
    const added = answer.addedTarget ?? Math.max(0, target - (was ? Math.max(was.target, was.size) : 0));
    if (added > 0) return { key: "vpool.generatedTo", values: { added, size, target }, tone: "ok" };
    return { key: "vpool.atMax", values: { max: POOL_MAX }, tone: "warn" };
  }
  const removed = answer.removed ?? Math.max(0, (was?.size ?? 0) - (now?.size ?? 0));
  if (removed > 0) return { key: "vpool.rotatedTo", values: { removed, size, target }, tone: "ok" };
  return { key: "vpool.nothingToRotate", values: {}, tone: "warn" };
}

/** How often and how long the card looks again while a library fills up. */
export const POOL_POLL = { everyMs: 2_500, forMs: 60_000 } as const;

/** Whether a library is still filling up: short of its target, with a model, and not paused (a budget stop, a failure). */
export function poolFilling(libraries: readonly PoolLibrary[], now: number): boolean {
  return libraries.some((library) => library.modelReady && library.size < library.target && !(library.pausedUntil > now));
}
