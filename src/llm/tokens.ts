/**
 * Token estimation without a tokenizer (decision E3 of the v0.6 roadmap).
 *
 * The estimate counts character classes: one token per CJK character and one
 * per four other characters. A per-model ratio, learned from the input-token
 * counts providers report, corrects the estimate for that model.
 */

import type { JsonSchemaTool, LlmMessage } from "./types";

/** Han, kana, hangul and full-width forms: scripts that tokenize at about one token per character. */
const CJK_RE = /[\u2E80-\u9FFF\uA960-\uA97F\uAC00-\uD7FF\uF900-\uFAFF\uFF00-\uFFEF\u{20000}-\u{3FFFF}]/gu;

/** Fixed per-message overhead (role markers and separators). */
export const MESSAGE_OVERHEAD_TOKENS = 4;
/** Flat estimate for one image part; providers bill images by size, not by text. */
export const IMAGE_TOKENS = 1_000;

/**
 * Rough cost of a native PDF part: about 400 tokens per kilobyte of the decoded file
 * (providers read both the text layer and page images; the real figure varies widely).
 */
export const DOCUMENT_TOKENS_PER_KB = 400;
export function estimateDocumentTokens(base64Length: number): number {
  return Math.ceil(base64Length * 3 / 4 / 1000) * DOCUMENT_TOKENS_PER_KB;
}

export const TOKEN_RATIO_MIN = 0.5;
export const TOKEN_RATIO_MAX = 2.5;
/** Weight of a new observation in the moving average of a model's ratio. */
const RATIO_ALPHA = 0.2;

/** Estimated tokens of `text`, multiplied by the model's calibration `ratio`. */
export function estimateTokens(text: string, ratio = 1): number {
  if (!text) return 0;
  const cjk = text.match(CJK_RE)?.length ?? 0;
  const other = text.length - cjk;
  return Math.ceil((cjk + other / 4) * ratio);
}

export function clampRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 1;
  return Math.min(TOKEN_RATIO_MAX, Math.max(TOKEN_RATIO_MIN, ratio));
}

/**
 * Moves a model's ratio toward what one request showed: `reported` input
 * tokens from the provider against the uncalibrated `estimated` count.
 * Tiny requests are ignored because fixed overhead dominates them.
 */
export function nextTokenRatio(current: number | null | undefined, estimated: number, reported: number): number | null {
  if (estimated < 200 || reported <= 0) return current ?? null;
  const observed = clampRatio(reported / estimated);
  if (current === null || current === undefined) return observed;
  return clampRatio(current * (1 - RATIO_ALPHA) + observed * RATIO_ALPHA);
}

/**
 * Uncalibrated estimate of a whole request: every message and the tool
 * definitions. Compared with the prompt size a provider reports, it yields the
 * model's ratio (`nextTokenRatio`).
 */
export function estimatePromptTokens(messages: readonly LlmMessage[], tools?: readonly JsonSchemaTool[]): number {
  let total = 0;
  for (const m of messages) {
    total += MESSAGE_OVERHEAD_TOKENS;
    if (typeof m.content === "string") {
      total += estimateTokens(m.content);
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) total += part.type === "text" ? estimateTokens(part.text) : part.type === "document" ? estimateDocumentTokens(part.base64.length) : IMAGE_TOKENS;
    }
    if (m.role === "assistant" && m.toolCalls) {
      for (const call of m.toolCalls) total += estimateTokens(call.name) + estimateTokens(call.argumentsJson);
    }
  }
  if (tools?.length) total += estimateTokens(JSON.stringify(tools));
  return total;
}

/** What providers say when a request does not fit the model's window. */
const OVERFLOW_RE = // i18n-exempt: matches upstream error text
  /context[_ ]length[_ ]exceeded|context[_ -]?window|maximum context|max(?:imum)? (?:input )?tokens|too many (?:input )?tokens|prompt is too long|input (?:is )?too long|request too large|exceeds? (?:the )?(?:model'?s? )?(?:maximum |max )?(?:context|token|input)|reduce the length|string too long|token limit|上下文长度|超出.{0,12}(?:上下文|token|长度)/i;

/**
 * Whether an error (or anything in its `cause` chain or aggregated errors) is
 * a provider refusing a request for being larger than the model's window.
 */
export function isContextOverflowError(err: unknown, depth = 0): boolean {
  if (!err || depth > 4) return false;
  if (typeof err === "object") {
    const e = err as { status?: unknown; message?: unknown; body?: unknown; cause?: unknown; errors?: unknown };
    if (e.status === 413) return true;
    const text = `${typeof e.message === "string" ? e.message : ""}\n${typeof e.body === "string" ? e.body.slice(0, 4_000) : ""}`;
    const status = typeof e.status === "number" ? e.status : null;
    if ((status === null || status === 400 || status === 422) && OVERFLOW_RE.test(text)) return true;
    if (Array.isArray(e.errors) && e.errors.some((inner) => isContextOverflowError(inner, depth + 1))) return true;
    return isContextOverflowError(e.cause, depth + 1);
  }
  return typeof err === "string" && OVERFLOW_RE.test(err);
}
