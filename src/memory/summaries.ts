/**
 * L1 working memory (§12.4.1): a rolling background summary per conversation
 * `(chat_id, thread_id)`. The prompt only carries the latest
 * `HISTORY_WINDOW` messages; once enough older messages have slid out of that
 * window, they are folded into `chat_summaries` in the background (digest
 * slot), so the bot does not forget everything older than 20 messages.
 */
import type { Repos } from "../db/repo";
import { normalizeThreadId, type SummarySourceMessage } from "../db/repo/summaries";
import { UNTRUSTED_DATA_RULE } from "../llm/prompts";
import type { LlmClient } from "../llm/types";
import type { Logger } from "../logger";
import type { TaskTracker } from "../util/tasks";

/** New messages (beyond the live window) needed before the summary is rolled forward. */
export const SUMMARY_THRESHOLD = 40;
/** Messages still shown verbatim in the prompt; never folded into the summary yet. */
export const SUMMARY_KEEP_RECENT = 20;
/** Hard cap of the stored summary, in characters. */
export const SUMMARY_MAX_CHARS = 500;
/** At most this many messages are folded in per update (oldest first). */
const MAX_FOLD_MESSAGES = 300;
const MAX_LINE_CHARS = 300;

/** Status lines the bot posts when a turn fails or only ran tools: not conversation. */
const NOISE_RE = /^(⚠️|✅)\s/u;

export const ROLLING_SUMMARY_PROMPT = `你在为一个 Telegram 会话维护「更早聊过的背景摘要」，帮助之后的对话记得较早的内容。
输入是旧摘要（可能为空）和之后新增的一段聊天记录，每行格式为「昵称: 内容」。
请输出一段更新后的中文背景摘要：
- 合并旧摘要与新内容，保留仍然有用的话题、结论、约定、待办和谁在关心什么；过时或琐碎的闲聊可以略去；
- 纯文本一段，不要标题、列表符号、HTML 或 Markdown，不超过 ${SUMMARY_MAX_CHARS} 字；
- 只依据材料，不编造。${UNTRUSTED_DATA_RULE}`;

export interface RollingSummaryDeps {
  repos: Repos;
  llm: LlmClient;
  log: Logger;
  /** Background task tracker; without one the update runs as a detached promise. */
  tasks?: Pick<TaskTracker, "spawn">;
  threshold?: number;
  keepRecent?: number;
}

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

function isNoise(m: SummarySourceMessage): boolean {
  const text = m.content.trim();
  return !text || NOISE_RE.test(text);
}

export class RollingSummaryService {
  private readonly inflight = new Set<string>();
  private readonly threshold: number;
  private readonly keepRecent: number;

  constructor(private readonly deps: RollingSummaryDeps) {
    this.threshold = Math.max(1, deps.threshold ?? SUMMARY_THRESHOLD);
    this.keepRecent = Math.max(0, deps.keepRecent ?? SUMMARY_KEEP_RECENT);
  }

  /** Stored summary text for the conversation, or null when there is none yet. */
  summaryFor(chatId: number, threadId?: number | null): string | null {
    const text = this.deps.repos.summaries.get(chatId, threadId)?.summary.trim();
    return text ? text : null;
  }

  /**
   * Messages that would be folded in right now: everything after the stored
   * watermark except the newest `keepRecent`, once at least `threshold` of them
   * exist. Empty when no update is due.
   */
  pending(chatId: number, threadId?: number | null): SummarySourceMessage[] {
    const { summaries } = this.deps.repos;
    const after = summaries.get(chatId, threadId)?.lastMsgId ?? 0;
    const fresh = summaries.messagesAfter(chatId, threadId, after, MAX_FOLD_MESSAGES + this.keepRecent);
    const overflow = fresh.slice(0, Math.max(0, fresh.length - this.keepRecent));
    return overflow.length >= this.threshold ? overflow : [];
  }

  /**
   * Starts a background update when one is due and none is running for the
   * conversation. Returns whether an update was started.
   */
  schedule(chatId: number, threadId?: number | null): boolean {
    const key = `${chatId}:${normalizeThreadId(threadId)}`;
    if (this.inflight.has(key)) return false;
    let due: boolean;
    try {
      due = this.pending(chatId, threadId).length > 0;
    } catch (err) {
      this.deps.log.warn("rolling summary check failed", { chatId, threadId, err });
      return false;
    }
    if (!due) return false;
    this.inflight.add(key);
    const run = async () => {
      try {
        await this.update(chatId, threadId);
      } finally {
        this.inflight.delete(key);
      }
    };
    const onError = (err: unknown) => this.deps.log.warn("rolling summary update failed", { chatId, threadId, err });
    if (this.deps.tasks) {
      if (!this.deps.tasks.spawn(run, onError)) this.inflight.delete(key);
    } else {
      void run().catch(onError);
    }
    return true;
  }

  /**
   * Folds the pending overflow into the stored summary now. Returns false when
   * nothing was due. The watermark only advances after a successful model call.
   */
  async update(chatId: number, threadId?: number | null, signal?: AbortSignal): Promise<boolean> {
    const { repos, llm } = this.deps;
    const overflow = this.pending(chatId, threadId);
    if (overflow.length === 0) return false;
    const prev = repos.summaries.get(chatId, threadId);
    const lines = overflow
      .filter((m) => !isNoise(m))
      .map((m) => `${m.senderName || "匿名"}: ${clip(m.content.replace(/\s+/g, " ").trim(), MAX_LINE_CHARS)}`);
    let summary = prev?.summary ?? "";
    if (lines.length > 0) {
      const res = await llm.generate({
        slot: "digest",
        sessionKey: `summary:${chatId}:${normalizeThreadId(threadId)}`,
        messages: [
          { role: "system", content: ROLLING_SUMMARY_PROMPT },
          {
            role: "user",
            content: `旧摘要：${summary.trim() || "（无）"}\n\n新增聊天记录（${lines.length} 条）：\n${lines.join("\n")}`,
          },
        ],
        abortSignal: signal,
      });
      const text = res.text.replace(/\s+/g, " ").trim();
      if (!text) throw new Error("empty summary from model");
      summary = clip(text, SUMMARY_MAX_CHARS);
    }
    repos.summaries.upsert({
      chatId,
      threadId,
      summary,
      lastMsgId: overflow[overflow.length - 1]!.msgId,
      msgCount: (prev?.msgCount ?? 0) + overflow.length,
    });
    return true;
  }
}
