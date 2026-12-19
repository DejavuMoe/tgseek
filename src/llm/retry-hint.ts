/**
 * When a provider says how long to wait (`Retry-After`, or a sentence such as
 * "resets in 2h 18m" in the error text), the model rests that long instead of
 * a fixed guess.
 */
const UNIT_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
// Longer names first, and no letter may follow: "2 months" is not two minutes. Units may touch ("2h18m").
const UNIT = "(?:milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)(?![a-z])";
const SPAN_RE = new RegExp(`\\b(?:resets?|try again|retry|available again|wait)\\s+(?:(?:in|after|for)\\s+)?((?:\\d+(?:\\.\\d+)?\\s*${UNIT}[\\s,]*(?:and\\s+)?)+)`, "i");
const PART_RE = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${UNIT})`, "gi");
/** No stated wait is believed beyond this: a wrong or hostile value must not park a model for good. */
export const MAX_RETRY_HINT_MS = 3 * 3_600_000;
/** Longest automatic (non-explicit) cooldown kept for transient or rate-limit failures. */
export const MAX_AUTO_COOLDOWN_MS = 60 * 60_000;

function unitOf(word: string): number {
  const lower = word.toLowerCase();
  if (lower.startsWith("ms") || lower.startsWith("milli")) return UNIT_MS.ms as number;
  return UNIT_MS[lower[0] as string] ?? 0;
}

/** The wait a `Retry-After` header names (seconds or an HTTP date), in milliseconds. */
export function retryAfterHeaderMs(value: string | null | undefined, now: number): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) return clamp(Number(text) * 1_000);
  const at = Date.parse(text);
  return Number.isNaN(at) ? undefined : clamp(at - now);
}

/**
 * The wait a provider's response headers name: `Retry-After-Ms` (milliseconds, the more exact of the two where a
 * provider sends both), then `Retry-After`.
 */
export function retryAfterHeadersMs(headers: { get(name: string): string | null }, now: number): number | undefined {
  const exact = headers.get("retry-after-ms")?.trim();
  if (exact && /^\d+(?:\.\d+)?$/.test(exact)) {
    const ms = clamp(Number(exact));
    if (ms !== undefined) return ms;
  }
  return retryAfterHeaderMs(headers.get("retry-after"), now);
}

/** The wait an error text names ("resets in 43m", "try again in 20s"), in milliseconds. */
export function retryAfterTextMs(text: string | undefined): number | undefined {
  const span = text ? SPAN_RE.exec(text)?.[1] : undefined;
  if (!span) return undefined;
  let total = 0;
  for (const [, amount, unit] of span.matchAll(PART_RE)) total += Number(amount) * unitOf(unit as string);
  return clamp(total);
}

function clamp(ms: number): number | undefined {
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return Math.min(Math.ceil(ms), MAX_RETRY_HINT_MS);
}
