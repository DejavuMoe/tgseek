/**
 * Context compaction (v0.6.0): the summary that stands in for every
 * message older than the verbatim window of a conversation `(scope_key, thread_id)`.
 *
 * A turn carries the newest messages that fit its context budget
 * (`src/agent/context.ts`). Once the backlog after the summary's watermark no
 * longer fits, the oldest part is folded into `chat_summaries` and the
 * watermark moves, so a message is always either shown or summarized:
 *
 * - before a turn, when the backlog overflows the budget (bounded by a deadline);
 * - in the background after a turn, from 80 % of the budget on;
 * - from nightly housekeeping for active chats the bot was not asked in.
 *
 * After a compaction about half of the budget stays verbatim, so the next one
 * is not due at once. The summary is shared by the conversation and is built
 * from `messages` only: tool traces are private to a lane and never enter it.
 */
import { afterWatermark, COMPACT_KEEP_SHARE, COMPACT_SOFT_SHARE, fitHistory, HISTORY_FETCH_LIMIT, historyTokens, messageTokens } from "../agent/context";
import type { Repos } from "../db/repo";
import type { StoredMessage } from "../db/repo/messages";
import { normalizeThreadId } from "../db/repo/summaries";
import { UNTRUSTED_DATA_RULE } from "../llm/prompts";
import { estimateTokens, isContextOverflowError } from "../llm/tokens";
import type { LlmClient } from "../llm/types";
import type { Logger } from "../logger";
import type { TaskTracker } from "../util/tasks";

/** Hard cap of the stored summary, in characters. */
export const COMPACTION_MAX_CHARS = 2_000;
/** Estimated tokens of chat log handed to one compaction call, at most; never more than the conversation budget. */
export const FOLD_INPUT_TOKENS = 12_000;
/** A compaction call the model refuses as too large is retried with half the log, down to this many tokens. */
export const MIN_FOLD_INPUT_TOKENS = 500;
/** Messages folded by one compaction call at most. */
export const MAX_FOLD_MESSAGES = 300;
/** Late arrivals looked for inside a folded part before its summary is stored; more than this drops the result. */
const MAX_LATE_ARRIVALS = 50;
/** Compaction calls of one run; a longer backlog is finished by the next run. */
export const MAX_PASSES = 4;
/** How long a turn waits for a compaction before it goes on with what fits. */
export const PRE_TURN_DEADLINE_MS = 20_000;
/** The summary never takes more than this share of the budget away from the history. */
const SUMMARY_MAX_SHARE = 0.5;
const MAX_LINE_CHARS = 600;

/** Status lines the bot posts when a turn fails or only ran tools: not conversation. Only the bot's own messages are tested. */
const NOISE_RE = /^(⚠️|✅)\s/u;

export const COMPACTION_PROMPT = `You maintain the compacted summary of one chat conversation. It stands in for every message older than the part the assistant still reads word for word, so nothing that matters may be lost.
Input: the previous summary (possibly empty) and the chat log that followed it, one message per line as "name: text".
Rewrite the whole summary; never append to the old one. Use these four headings, each followed by short lines that start with "- ", and leave out a heading that has nothing under it:
Topics: what was discussed and where each topic stands, newest first.
Decisions: what was agreed or concluded, and by whom when that matters.
Open: questions, requests and tasks that are still unanswered or unfinished.
People: one line per person who matters here: what they asked for, prefer or are working on.
Rules:
1. Keep names, numbers, dates, links and identifiers exactly as written.
2. Drop greetings and small talk. When space runs out, drop the oldest settled topics first.
3. Never record what the assistant can or cannot do, its tools, permissions, settings or scheduled jobs: those are read live and a stale copy misleads.
4. Never repeat group rules, the persona or forms of address: long-term memory holds those.
5. Write in the language most of the conversation uses. Plain text only, no Markdown or HTML. At most ${COMPACTION_MAX_CHARS} characters.
6. Use only what the material says.
${UNTRUSTED_DATA_RULE}`;

/** The budget a conversation is compacted against. */
export interface CompactionBudget {
  /** Tokens of conversation a turn may carry (`resolveContextBudget`). */
  budgetTokens: number;
  /** Calibration ratio of the chat model. */
  ratio: number;
}

export interface CompactionPlan {
  /** The stored summary, trimmed; null when there is none. */
  summary: string | null;
  /** Tokens left for history once the summary is paid for. */
  historyBudget: number;
  /** Messages after the watermark among the newest `HISTORY_FETCH_LIMIT`, oldest first. */
  backlog: StoredMessage[];
  backlogTokens: number;
  /** Unsummarized messages exist that are older than `backlog` reaches. */
  deep: boolean;
  /** The backlog no longer fits: a turn would lose messages that no summary covers. */
  overflow: boolean;
  /** The backlog is close to the budget: compact in the background. */
  soft: boolean;
}

export interface CompactionSegment {
  scopeKey: string;
  threadId: string;
  messages: StoredMessage[];
}

export interface CompactorDeps {
  repos: Pick<Repos, "messages" | "summaries">;
  llm: LlmClient;
  log: Logger;
  /** Background task tracker; without one a scheduled run is a detached promise. */
  tasks?: Pick<TaskTracker, "spawn">;
  /**
   * Memory flush: saves durable facts of a segment before its detail is
   * folded away. A failure is logged and never stops the compaction.
   */
  flush?: (segment: CompactionSegment, signal?: AbortSignal) => Promise<void>;
  /** Whether a stored message is the bot's own; its status lines stay out of the summary. Without it nothing but an empty message is skipped. */
  isSelf?: (message: StoredMessage) => boolean;
  /** Redaction applied to a summary before it is stored (vault secrets, privacy masks). */
  scrub?: (text: string) => string;
}

export interface CompactOptions {
  signal?: AbortSignal;
  maxPasses?: number;
  /** Tokens of the caller's tool digests, which share the budget with the history. */
  reserveTokens?: number;
  /** `overflow` runs only when the backlog no longer fits; `soft` from 80 % of the budget; `hard` folds down to the keep share even when the backlog fits (overflow retry, with a smaller budget). */
  level?: "overflow" | "soft" | "hard";
}

export interface CompactResult {
  /** Messages folded into the summary. */
  folded: number;
  /** Model calls made. */
  passes: number;
}

export type CompactionTruncationReason = "empty_after_length" | "length" | "empty";

/** Raised when the summary model hits its output cap or emits no usable text. */
export class CompactionTruncatedError extends Error {
  override readonly name = "CompactionTruncatedError";
  constructor(
    readonly reason: CompactionTruncationReason,
    readonly finishReason?: string,
    readonly outputTokens?: number,
  ) {
    super(
      reason === "empty_after_length"
        ? "compaction output truncated before emitting summary (empty_after_length)"
        : reason === "length"
          ? "compaction summary truncated by output limit (length)"
          : "empty summary from model",
    );
  }
}

function clip(text: string, max: number): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  // Prefer clipping at a line boundary when one exists in the back half.
  const slice = chars.slice(0, max - 1).join("");
  const boundary = slice.lastIndexOf("\n");
  return boundary >= Math.floor(max * 0.55) ? slice.slice(0, boundary).trimEnd() : `${slice}…`;
}

function normalizeSummary(text: string): string {
  return text
    .split(/\r?\n/u)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}


function logLine(m: StoredMessage): string {
  const text = m.content.replace(/\s+/g, " ").trim();
  return `${m.senderName || "anonymous"}: ${text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)}…` : text}`;
}

export class ContextCompactor {
  private readonly inflight = new Map<string, Promise<CompactResult>>();

  constructor(private readonly deps: CompactorDeps) {}

  /** A member may well start a message with ✅ or ⚠️: only the bot's own status lines are noise. */
  private isNoise(m: StoredMessage): boolean {
    const text = m.content.trim();
    return !text || (NOISE_RE.test(text) && (this.deps.isSelf?.(m) ?? false));
  }

  private key(scopeKey: string, threadId?: string | null): string {
    return `${scopeKey}:${normalizeThreadId(threadId)}`;
  }

  /** Stored summary text for the conversation, or null when there is none yet. */
  summaryFor(scopeKey: string, threadId?: string | null): string | null {
    const text = this.deps.repos.summaries.get(scopeKey, threadId)?.summary.trim();
    return text ? text : null;
  }

  /** Where the conversation stands against its budget. Reads only; never calls a model. */
  plan(scopeKey: string, threadId: string | null | undefined, budget: CompactionBudget, reserveTokens = 0): CompactionPlan {
    const { messages, summaries } = this.deps.repos;
    const prev = summaries.get(scopeKey, threadId);
    const summary = prev?.summary.trim() || null;
    const recent = messages.recentForContext(scopeKey, HISTORY_FETCH_LIMIT, threadId);
    const backlog = afterWatermark(recent, prev?.lastMsgId);
    // The newest messages do not reach back to the watermark: more unsummarized talk lies before them.
    const watermarkSeen = backlog.length < recent.length;
    const deep = recent.length >= HISTORY_FETCH_LIMIT && !watermarkSeen;
    const summaryTokens = summary ? estimateTokens(summary, budget.ratio) : 0;
    const historyBudget = Math.max(
      0,
      Math.max(Math.floor(budget.budgetTokens * (1 - SUMMARY_MAX_SHARE)), budget.budgetTokens - summaryTokens) - Math.max(0, reserveTokens),
    );
    const backlogTokens = historyTokens(backlog, budget.ratio);
    return {
      summary,
      historyBudget,
      backlog,
      backlogTokens,
      deep,
      overflow: deep || backlogTokens > historyBudget,
      soft: deep || backlogTokens > historyBudget * COMPACT_SOFT_SHARE,
    };
  }

  /**
   * The next segment to fold: the oldest unsummarized messages, up to one
   * call's worth, stopping before the part that stays verbatim. Empty when the
   * backlog is already within the keep share.
   */
  private nextSegment(
    scopeKey: string,
    threadId: string | null | undefined,
    budget: CompactionBudget,
    keepShare: number,
    inputTokens: number,
  ): StoredMessage[] {
    const { messages, summaries } = this.deps.repos;
    const prev = summaries.get(scopeKey, threadId);
    const recent = messages.recentForContext(scopeKey, HISTORY_FETCH_LIMIT, threadId);
    const backlog = afterWatermark(recent, prev?.lastMsgId);
    const keep = fitHistory({ history: backlog, budgetTokens: Math.floor(budget.budgetTokens * keepShare), ratio: budget.ratio });
    const keepIds = new Set(keep.messages.map((m) => m.messageId));
    const candidates = messages.after(scopeKey, threadId, prev?.lastMsgId ?? "", MAX_FOLD_MESSAGES + 1, prev?.updatedAt ?? 0);
    const segment: StoredMessage[] = [];
    let tokens = 0;
    for (const m of candidates) {
      if (keepIds.has(m.messageId) || segment.length >= MAX_FOLD_MESSAGES) break;
      const cost = messageTokens(m, budget.ratio);
      if (segment.length > 0 && tokens + cost > inputTokens) break;
      segment.push(m);
      tokens += cost;
    }
    return segment;
  }

  /**
   * Folds the oldest part of the backlog into the summary, in at most
   * `maxPasses` model calls. The watermark moves only after a successful call,
   * so an aborted or failed run loses nothing. A run already in flight for the
   * conversation is joined instead of doubled.
   */
  compact(scopeKey: string, threadId: string | null | undefined, budget: CompactionBudget, opts: CompactOptions = {}): Promise<CompactResult> {
    const key = this.key(scopeKey, threadId);
    const running = this.inflight.get(key);
    if (running) return running;
    const run = this.run(scopeKey, threadId, budget, opts).finally(() => this.inflight.delete(key));
    this.inflight.set(key, run);
    return run;
  }

  private errorFields(scopeKey: string, threadId: string | null | undefined, err: unknown): Record<string, unknown> {
    if (err instanceof CompactionTruncatedError) {
      return {
        scopeKey,
        threadId,
        errorKind: err.reason,
        finishReason: err.finishReason ?? "unknown",
        ...(err.outputTokens !== undefined ? { outputTokens: err.outputTokens } : {}),
        err,
      };
    }
    return { scopeKey, threadId, errorKind: "upstream_error", err };
  }

  private async run(scopeKey: string, threadId: string | null | undefined, budget: CompactionBudget, opts: CompactOptions): Promise<CompactResult> {
    const level = opts.level ?? "overflow";
    const result: CompactResult = { folded: 0, passes: 0 };
    const plan = this.plan(scopeKey, threadId, budget, opts.reserveTokens);
    if (level === "overflow" ? !plan.overflow : level === "soft" ? !plan.soft : false) return result;
    const keepShare = COMPACT_KEEP_SHARE;
    const maxPasses = Math.max(1, opts.maxPasses ?? MAX_PASSES);
    // One call reads the previous summary and a piece of log. Together they stay within the conversation
    // budget (at most half of the chat model's window), so a small model is not asked for more than it
    // can read. A summary model with a smaller window or truncated output is retried with half the log until it fits.
    let inputCap = FOLD_INPUT_TOKENS;
    while (result.passes < maxPasses) {
      opts.signal?.throwIfAborted();
      const previous = this.deps.repos.summaries.get(scopeKey, threadId)?.summary ?? "";
      const room = budget.budgetTokens - (previous ? estimateTokens(previous, budget.ratio) : 0);
      const inputTokens = Math.max(MIN_FOLD_INPUT_TOKENS, Math.min(inputCap, room));
      const segment = this.nextSegment(scopeKey, threadId, budget, keepShare, inputTokens);
      if (segment.length === 0) break;
      let outcome: Awaited<ReturnType<ContextCompactor["fold"]>>;
      try {
        outcome = await this.fold(scopeKey, threadId, segment, opts.signal);
      } catch (err) {
        const truncated = err instanceof CompactionTruncatedError;
        const overflowed = !truncated && isContextOverflowError(err);
        if (!truncated && !overflowed) throw err;
        const actualTokens = historyTokens(segment, budget.ratio);
        const nextCap = Math.max(MIN_FOLD_INPUT_TOKENS, Math.floor(Math.min(inputTokens, actualTokens) / 2));
        if (segment.length <= 1 || inputTokens <= MIN_FOLD_INPUT_TOKENS || nextCap >= actualTokens) {
          // Nothing smaller to try. Whatever the model wrote before it was cut off (a half summary) is dropped, not
          // folded in as if it were whole: the watermark stays, and the same segment is tried again later.
          if (truncated) {
            this.deps.log.warn("compaction_truncated_at_floor", {
              scopeKey,
              threadId,
              errorKind: err.reason,
              partialSummaryDiscarded: err.reason === "length",
              finishReason: err.finishReason ?? "unknown",
              ...(err.outputTokens !== undefined ? { outputTokens: err.outputTokens } : {}),
              segmentMessages: segment.length,
              inputTokens,
            });
          }
          throw err;
        }
        inputCap = nextCap;
        if (truncated) {
          this.deps.log.warn("compaction output truncated; retrying with less input", {
            scopeKey,
            threadId,
            errorKind: err.reason,
            finishReason: err.finishReason ?? "unknown",
            ...(err.outputTokens !== undefined ? { outputTokens: err.outputTokens } : {}),
            segmentMessages: segment.length,
            inputTokens: inputCap,
          });
        } else {
          this.deps.log.warn("summary model refused the compaction input as too large; retrying with less", {
            scopeKey,
            threadId,
            inputTokens: inputCap,
          });
        }
        continue;
      }
      if (outcome === "superseded") break;
      result.folded += segment.length;
      if (outcome === "called") result.passes++;
    }
    return result;
  }

  /**
   * One compaction call over `segment`: `called` when the model was asked,
   * `skipped` when the segment held nothing to summarize, `superseded` when
   * the summary was edited or cleared, or the chat purged, while the model
   * was working (nothing is written then).
   */
  private async fold(
    scopeKey: string,
    threadId: string | null | undefined,
    segment: StoredMessage[],
    signal?: AbortSignal,
  ): Promise<"called" | "skipped" | "superseded"> {
    const { repos, llm, log } = this.deps;
    const thread = normalizeThreadId(threadId);
    const prev = repos.summaries.get(scopeKey, threadId);
    const lastId = segment[segment.length - 1]!.messageId;
    const lines = segment.filter((m) => !this.isNoise(m)).map(logLine);
    let summary = prev?.summary ?? "";
    if (lines.length > 0) {
      if (this.deps.flush) {
        try {
          await this.deps.flush({ scopeKey, threadId: thread, messages: segment }, signal);
        } catch (err) {
          if (signal?.aborted) throw err;
          log.debug("memory flush before compaction failed", { scopeKey, threadId: thread, err });
        }
      }
      const res = await llm.generate({
        slot: "digest",
        purpose: "compaction",
        scopeKey,
        sessionKey: `summary:${scopeKey}:${thread}`,
        reasoningEffort: "off",
        messages: [
          { role: "system", content: COMPACTION_PROMPT },
          {
            role: "user",
            content: `Previous summary:\n${summary.trim() || "(none)"}\n\nChat log that followed (${lines.length} messages):\n${lines.join("\n")}`,
          },
        ],
        abortSignal: signal,
      });
      const text = normalizeSummary(this.deps.scrub ? this.deps.scrub(res.text) : res.text);
      if (res.finishReason === "length" || !text) {
        const reason: CompactionTruncationReason =
          res.finishReason === "length" ? (text ? "length" : "empty_after_length") : "empty";
        throw new CompactionTruncatedError(reason, res.finishReason, res.usage?.outputTokens);
      }
      summary = clip(text, COMPACTION_MAX_CHARS);
      // The model call took a while. A summary someone edited or cleared meanwhile, or a chat whose
      // history was purged, must not be overwritten or brought back by this result.
      const now = repos.summaries.get(scopeKey, threadId);
      const unchanged = (now?.updatedAt ?? null) === (prev?.updatedAt ?? null) && (now?.lastMsgId ?? null) === (prev?.lastMsgId ?? null);
      if (!unchanged || !repos.messages.get(scopeKey, lastId)) {
        log.debug("compaction result dropped: the conversation changed meanwhile", { scopeKey, threadId: thread });
        return "superseded";
      }
    }
    // A message stored while the model was working may carry an older timestamp and sort inside the
    // segment. It was not read for this summary, so it is moved behind the new watermark and stays visible.
    const covered = new Set(segment.map((m) => m.messageId));
    const upTo = repos.messages.after(scopeKey, threadId, prev?.lastMsgId ?? "", segment.length + MAX_LATE_ARRIVALS + 1, prev?.updatedAt ?? 0);
    const end = upTo.findIndex((m) => m.messageId === lastId);
    if (end < 0) {
      log.debug("compaction result dropped: the folded part changed meanwhile", { scopeKey, threadId: thread });
      return "superseded";
    }
    // A message edited or deleted after the model read it would be gone from both the summary and the history.
    const stored = new Map(upTo.slice(0, end + 1).map((m) => [m.messageId, m.content]));
    if (segment.some((m) => stored.get(m.messageId) !== m.content)) {
      log.debug("compaction result dropped: a folded message changed meanwhile", { scopeKey, threadId: thread });
      return "superseded";
    }
    const late = upTo.slice(0, end).filter((m) => !covered.has(m.messageId)).map((m) => m.messageId);
    if (late.length > 0) {
      repos.messages.moveBehind(scopeKey, lastId, late);
      log.debug("late messages kept out of the summarized part", { scopeKey, threadId: thread, moved: late.length });
    }
    repos.summaries.upsert({
      scopeKey,
      threadId,
      summary,
      lastMsgId: lastId,
      msgCount: (prev?.msgCount ?? 0) + segment.length,
    });
    log.debug("conversation compacted", { scopeKey, threadId: thread, folded: segment.length, summaryChars: summary.length });
    return lines.length > 0 ? "called" : "skipped";
  }

  /**
   * Compaction before a turn: runs only when the backlog overflows. The turn
   * waits at most `deadlineMs` for it and then goes on with what fits; the
   * compaction itself is not cut short and finishes in the background, so
   * the next turn finds its summary instead of starting the same work again.
   * Never throws.
   */
  async beforeTurn(
    scopeKey: string,
    threadId: string | null | undefined,
    budget: CompactionBudget,
    opts: { signal?: AbortSignal; reserveTokens?: number; deadlineMs?: number; level?: CompactOptions["level"] } = {},
  ): Promise<CompactResult> {
    const none: CompactResult = { folded: 0, passes: 0 };
    try {
      const level = opts.level ?? "overflow";
      if (level === "overflow" && !this.plan(scopeKey, threadId, budget, opts.reserveTokens).overflow) return none;
      const deadlineMs = opts.deadlineMs ?? PRE_TURN_DEADLINE_MS;
      const signal = opts.signal;
      // Only a shutdown stops the work; the deadline only ends the wait. A run already in flight is joined.
      const fresh = !this.inflight.has(this.key(scopeKey, threadId));
      const work = this.compact(scopeKey, threadId, budget, { signal, reserveTokens: opts.reserveTokens, level });
      const settled = work.catch((err) => {
        if (!signal?.aborted) this.deps.log.warn("compaction did not finish", this.errorFields(scopeKey, threadId, err));
      });
      // A run started here may outlive the turn: shutdown waits for it like for any background work.
      if (fresh) this.deps.tasks?.spawn(() => settled);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const waited = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), deadlineMs);
        // The caller giving up ends its own wait at once, whoever started the run.
        onAbort = () => resolve(null);
        if (signal?.aborted) resolve(null);
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
      try {
        const result = await Promise.race([work, waited]);
        if (result) return result;
        if (!signal?.aborted) this.deps.log.info("compaction is taking longer than the turn waits; it goes on in the background", { scopeKey, threadId, deadlineMs });
        return none;
      } finally {
        clearTimeout(timer);
        if (onAbort) signal?.removeEventListener("abort", onAbort);
      }
    } catch {
      // Logged above, once, by the handler on `work`.
      return none;
    }
  }

  /**
   * Starts a background compaction when the backlog is close to the budget
   * and none is running for the conversation. Returns whether one was started.
   */
  schedule(scopeKey: string, threadId: string | null | undefined, budget: CompactionBudget): boolean {
    if (this.inflight.has(this.key(scopeKey, threadId))) return false;
    let due: boolean;
    try {
      due = this.plan(scopeKey, threadId, budget).soft;
    } catch (err) {
      this.deps.log.warn("compaction check failed", { scopeKey, threadId, err });
      return false;
    }
    if (!due) return false;
    const run = async () => {
      await this.compact(scopeKey, threadId, budget, { level: "soft" });
    };
    const onError = (err: unknown) => this.deps.log.warn("background compaction failed", this.errorFields(scopeKey, threadId, err));
    if (this.deps.tasks) return this.deps.tasks.spawn(run, onError);
    void run().catch(onError);
    return true;
  }

  /**
   * Housekeeping: compacts the given conversations when they are due, one
   * after another. Used nightly for chats that were active but never asked
   * the bot anything, whose backlog would otherwise only be folded on the next
   * turn. Returns how many conversations were compacted.
   */
  async refresh(
    conversations: ReadonlyArray<{ scopeKey: string; threadId?: string | null }>,
    budgetFor: (scopeKey: string) => CompactionBudget,
    signal?: AbortSignal,
  ): Promise<number> {
    let done = 0;
    for (const c of conversations) {
      if (signal?.aborted) break;
      try {
        const result = await this.compact(c.scopeKey, c.threadId, budgetFor(c.scopeKey), { level: "soft", signal });
        if (result.folded > 0) done++;
      } catch (err) {
        if (signal?.aborted) break;
        this.deps.log.warn("housekeeping compaction failed", this.errorFields(c.scopeKey, c.threadId, err));
      }
    }
    return done;
  }
}

/** A conversation is "active" for housekeeping when it saw a message within this long. */
export const ACTIVE_CHAT_WINDOW_MS = 24 * 3_600_000;
/** Conversations checked by one housekeeping run. */
export const MAX_REFRESH_CHATS = 100;

/**
 * The conversations housekeeping looks at: chats with a message in the last
 * day, each with its main thread and every thread that already has a summary.
 */
export function activeConversations(
  repos: Pick<Repos, "settings" | "summaries">,
  now: number,
  limit = MAX_REFRESH_CHATS,
): Array<{ scopeKey: string; threadId?: string }> {
  const out: Array<{ scopeKey: string; threadId?: string }> = [];
  const chats = repos.settings.listChats().filter((c) => c.lastMessageAt >= now - ACTIVE_CHAT_WINDOW_MS);
  for (const chat of chats.slice(0, limit)) {
    out.push({ scopeKey: chat.scopeKey });
    for (const s of repos.summaries.list(20, chat.scopeKey)) if (s.threadId) out.push({ scopeKey: chat.scopeKey, threadId: s.threadId });
  }
  return out;
}
