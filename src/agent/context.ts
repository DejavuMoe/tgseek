/**
 * Context budget (v0.6.0, CV-3): how much conversation a turn carries.
 *
 * The budget covers the conversation itself: the compacted summary, the
 * history messages and the tool digests attached to them. The fixed prompt
 * (persona, rules, tool definitions) and the reply are outside it, which is why
 * a budget never takes more than half of the model's window.
 *
 * Everything here is pure arithmetic over stored messages, so it can be unit
 * tested without a model.
 */
import type { StoredAttachment, StoredMessage } from "../db/repo/messages";
import type { ModelRef, ProvidersRepo } from "../db/repo/providers";
import { catalogRow } from "../llm/model-catalog";
import { estimateTokens, MESSAGE_OVERHEAD_TOKENS } from "../llm/tokens";

/** Budget presets in tokens (decision E4). */
export const CONTEXT_BUDGETS = { compact: 8_000, balanced: 24_000, generous: 64_000 } as const;
export const CONTEXT_BUDGET_PRESETS = ["compact", "balanced", "generous"] as const;
export type ContextBudgetPreset = (typeof CONTEXT_BUDGET_PRESETS)[number];
export const DEFAULT_CONTEXT_BUDGET: ContextBudgetPreset = "balanced";

/** Window assumed for a model nobody has described. */
export const DEFAULT_CONTEXT_WINDOW = 32_000;
/** Newest messages read for one prompt; older ones are reached through the summary. */
export const HISTORY_FETCH_LIMIT = 400;
/** One history message is clipped at this many characters. */
export const MAX_HISTORY_MESSAGE_CHARS = 4_000;
/** The trigger and its closest neighbours are carried past the budget, up to `MIN_HISTORY_OVERSHOOT` times it. */
export const MIN_HISTORY_MESSAGES = 4;
/** How far the mandatory messages may take a prompt past its budget; only the newest message ignores this. */
export const MIN_HISTORY_OVERSHOOT = 2;
/** Smallest conversation budget: half of the smallest window a model row may declare. */
export const MIN_CONTEXT_BUDGET = 500;
/** Tokens a history line spends on its header (`14:20 [msg_id=… | name(user_id:…)]:`). */
const LINE_HEADER_TOKENS = 14;

/** After a compaction this share of the budget stays verbatim (hysteresis: the next one is not due at once). */
export const COMPACT_KEEP_SHARE = 0.5;
/** Backlog share of the budget at which a background compaction starts after a turn. */
export const COMPACT_SOFT_SHARE = 0.8;

export function isContextBudgetPreset(value: unknown): value is ContextBudgetPreset {
  return typeof value === "string" && (CONTEXT_BUDGET_PRESETS as readonly string[]).includes(value);
}

/**
 * Context windows of well-known model families, for models whose row carries
 * no window. Deliberately coarse and conservative: the largest preset is
 * 64 000 tokens, so anything from 128 000 up behaves the same.
 */
const FAMILY_WINDOWS: ReadonlyArray<[RegExp, number]> = [
  [/claude/i, 200_000],
  [/gemini/i, 1_000_000],
  [/\b(?:gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|chatgpt-4o)|\bo[134](?:-|$)/i, 128_000],
  [/deepseek/i, 64_000],
  [/\bgpt-3\.5/i, 16_000],
];

/** A window written into the model id itself (`moonshot-v1-8k`, `doubao-pro-128k`). */
const ID_WINDOW_RE = /(?:^|[-_:/])(\d{1,4})k(?:$|[-_:/])/i;

/** Built-in guess of a model's context window, or null when the id says nothing. */
export function familyContextWindow(modelId: string): number | null {
  const named = ID_WINDOW_RE.exec(modelId);
  if (named) {
    const k = Number(named[1]);
    if (k >= 4 && k <= 2_000) return k * 1_000;
  }
  for (const [pattern, window] of FAMILY_WINDOWS) if (pattern.test(modelId)) return window;
  return null;
}

/** What is known about the model a turn runs on. */
export interface ModelLimits {
  /** Tokens of the whole window (input and output). */
  contextWindow: number;
  /** Calibration of `estimateTokens` for this model (1 when nothing was observed yet). */
  tokenRatio: number;
}

export const UNKNOWN_MODEL_LIMITS: ModelLimits = { contextWindow: DEFAULT_CONTEXT_WINDOW, tokenRatio: 1 };

/**
 * Limits of the model behind a slot, or of a conversation's own model: the
 * window from its row, else from the bundled catalog, else from the built-in
 * family table, else the default; the ratio from its row.
 */
export function modelLimitsFor(
  providers: Pick<ProvidersRepo, "getSlot" | "getModel">,
  slot: Parameters<ProvidersRepo["getSlot"]>[0],
  model?: ModelRef | null,
): ModelLimits {
  const target = model ?? providers.getSlot(slot);
  if (!target) return UNKNOWN_MODEL_LIMITS;
  const row = providers.getModel(target.providerId, target.modelId);
  return {
    contextWindow: row?.contextWindow ?? (catalogRow(target.modelId)?.[3] || null) ?? familyContextWindow(target.modelId) ?? DEFAULT_CONTEXT_WINDOW,
    tokenRatio: row?.tokenRatio ?? 1,
  };
}

/**
 * The budget a conversation is assembled and compacted against: its own
 * preset (or the runtime one) on the chat model's limits.
 */
export function chatBudget(
  providers: Pick<ProvidersRepo, "getSlot" | "getModel">,
  preset: ContextBudgetPreset | null | undefined,
  fallback: ContextBudgetPreset = DEFAULT_CONTEXT_BUDGET,
  model?: ModelRef | null,
): { budgetTokens: number; ratio: number } {
  const limits = modelLimitsFor(providers, "chat", model);
  return { budgetTokens: resolveContextBudget(preset ?? fallback, limits.contextWindow), ratio: limits.tokenRatio };
}

/** The conversation budget of a turn: the preset, but never more than half of the model's window. */
export function resolveContextBudget(preset: ContextBudgetPreset, contextWindow: number = DEFAULT_CONTEXT_WINDOW): number {
  const window = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : DEFAULT_CONTEXT_WINDOW;
  return Math.max(MIN_CONTEXT_BUDGET, Math.min(CONTEXT_BUDGETS[preset], Math.floor(window / 2)));
}

/** `[image]`, `[file: report.pdf]`: what a message carried besides its text (the bytes are never stored). */
export function attachmentMarkers(attachments: readonly StoredAttachment[] | undefined): string {
  if (!attachments?.length) return "";
  return attachments
    .slice(0, 6)
    .map((a) => {
      const kind = a.kind === "photo" ? "image" : a.kind;
      const name = a.name ? `: ${a.name.replace(/[\r\n\]]+/g, " ").slice(0, 80)}` : "";
      return `[${kind}${kind === "image" ? "" : name}]`;
    })
    .join(" ");
}

/** A history message as the prompt shows it: clipped, with attachment markers. */
export function historyContent(m: Pick<StoredMessage, "content" | "attachments">): string {
  const text =
    m.content.length > MAX_HISTORY_MESSAGE_CHARS
      ? `${m.content.slice(0, MAX_HISTORY_MESSAGE_CHARS)} […${m.content.length - MAX_HISTORY_MESSAGE_CHARS} more characters not shown]`
      : m.content;
  const markers = attachmentMarkers(m.attachments);
  if (!markers) return text;
  return text.trim() ? `${markers} ${text}` : markers;
}

/** Estimated tokens of one history message in the prompt. */
export function messageTokens(m: Pick<StoredMessage, "content" | "attachments">, ratio = 1): number {
  return estimateTokens(historyContent(m), ratio) + Math.ceil((LINE_HEADER_TOKENS + MESSAGE_OVERHEAD_TOKENS) * ratio);
}

export interface FitInput {
  /** Candidate messages, oldest first. */
  history: readonly StoredMessage[];
  /** Tokens available for history and digests (the budget minus the summary). */
  budgetTokens: number;
  /** Calibration ratio of the model. */
  ratio?: number;
  /** Tool digests keyed by trigger message id; their tokens count against the budget. */
  digests?: ReadonlyMap<string, string>;
  /** Messages carried even when the budget is already used (newest first), within `MIN_HISTORY_OVERSHOOT`. */
  minMessages?: number;
}

export interface FitResult {
  /** The newest messages that fit, oldest first. */
  messages: StoredMessage[];
  /** Candidates that did not fit (the oldest ones). */
  dropped: number;
  /** Estimated tokens of `messages` with their digests. */
  tokens: number;
}

/**
 * Newest first until the budget is used. The cut is contiguous: once a message
 * does not fit, nothing older is carried, so the model never sees a history
 * with holes in it.
 */
export function fitHistory(input: FitInput): FitResult {
  const ratio = input.ratio ?? 1;
  const min = input.minMessages ?? MIN_HISTORY_MESSAGES;
  const kept: StoredMessage[] = [];
  let tokens = 0;
  for (let i = input.history.length - 1; i >= 0; i--) {
    const m = input.history[i]!;
    const digest = input.digests?.get(m.messageId);
    const cost = messageTokens(m, ratio) + (digest ? estimateTokens(digest, ratio) : 0);
    if (tokens + cost > input.budgetTokens) {
      // Past the budget only the mandatory messages go on, and only while the overshoot stays bounded:
      // four long messages must not outgrow the model's whole window. The newest one is always carried.
      if (kept.length >= min) break;
      if (kept.length > 0 && tokens + cost > input.budgetTokens * MIN_HISTORY_OVERSHOOT) break;
    }
    kept.push(m);
    tokens += cost;
  }
  kept.reverse();
  return { messages: kept, dropped: input.history.length - kept.length, tokens };
}

/** Estimated tokens of a run of messages (compaction thresholds). */
export function historyTokens(history: readonly StoredMessage[], ratio = 1): number {
  let total = 0;
  for (const m of history) total += messageTokens(m, ratio);
  return total;
}

/** The messages after `watermarkId` in `history` (oldest first); all of them when the watermark is not in it. */
export function afterWatermark(history: readonly StoredMessage[], watermarkId: string | null | undefined): StoredMessage[] {
  if (!watermarkId) return [...history];
  const at = history.findIndex((m) => m.messageId === watermarkId);
  return at < 0 ? [...history] : history.slice(at + 1);
}
