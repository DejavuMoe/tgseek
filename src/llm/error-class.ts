/**
 * The class of a failed model call, kept with its usage so the console can say why a model or a kind of work
 * fails (DU-99). Only the class is kept: never a provider's text, which may echo a key, a URL or a prompt.
 */
import { BudgetExhaustedError } from "./budget";
import { isContextOverflowError } from "./tokens";
import { LlmError } from "./types";

export const USAGE_ERROR_CLASSES = [
  "timeout", "rate-limit", "refusal", "too-long", "bad-request", "auth", "not-found", "server", "network",
  "unsuitable", "budget", "cancelled", "other",
] as const;
export type UsageErrorClass = (typeof USAGE_ERROR_CLASSES)[number];

/** What a provider says when it will not answer on content grounds. */
const REFUSAL_RE = // i18n-exempt: matches upstream error text
  /content[_ ]?(?:filter|policy|management)|safety|moderation|data_inspection_failed|inappropriate|policy violation|trains? on (?:request|prompt|user) data/i;
const TIMEOUT_RE = /timed? ?out|timeout|deadline/i;
const NETWORK_RE = /fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket|network|connection (?:closed|reset|refused)|TLS|certificate/i;

/**
 * Classifies a failure. `timedOut` is the registry's own silence timer; `aborted` means the caller (a person
 * pressing stop, a shutdown) ended the call, which is not the model's failure.
 */
export function usageErrorClass(err: unknown, opts: { timedOut?: boolean; aborted?: boolean } = {}): UsageErrorClass {
  if (opts.aborted) return "cancelled";
  if (opts.timedOut) return "timeout";
  if (err instanceof BudgetExhaustedError) return "budget";
  if (isContextOverflowError(err)) return "too-long";
  const name = err instanceof Error ? err.name : "";
  if (name === "AbortError") return "cancelled";
  if (name === "TimeoutError") return "timeout";
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (err instanceof LlmError) {
    if (err.kind === "unsuitable") return "unsuitable";
    if (err.kind === "policy") return "refusal";
    const status = err.status;
    const text = `${message}\n${(err.body ?? "").slice(0, 4_000)}`;
    if (status === 429) return "rate-limit";
    if (status === 401 || status === 402 || status === 403) return REFUSAL_RE.test(text) ? "refusal" : "auth";
    if (status === 404) return "not-found";
    if (status === 408 || status === 504) return "timeout";
    if (status !== undefined && status >= 500) return "server";
    if (status !== undefined && status >= 400) return REFUSAL_RE.test(text) ? "refusal" : "bad-request";
    if (TIMEOUT_RE.test(message)) return "timeout";
    if (REFUSAL_RE.test(text)) return "refusal";
  }
  if (TIMEOUT_RE.test(message)) return "timeout";
  if (NETWORK_RE.test(message) || name === "TypeError") return "network";
  return "other";
}
