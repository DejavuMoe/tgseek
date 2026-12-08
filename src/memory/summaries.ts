/**
 * L1 working memory (§12.4.1): a rolling background summary per conversation
 * `(scope_key, thread_id)`. The prompt only carries the latest
 * `HISTORY_WINDOW` messages; once enough older messages have slid out of that
 * window, they are folded into `chat_summaries` in the background (digest
 * slot), so the bot does not forget everything older than 20 messages.
 */
import type { Repos } from "../db/repo";
import type { StoredMessage } from "../db/repo/messages";
import { normalizeThreadId } from "../db/repo/summaries";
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

export const ROLLING_SUMMARY_PROMPT = `你在为一个聊天会话维护「近期话题摘要」，只用于补充最近 20 条消息之前的近期背景。
输入是旧摘要（可能为空）和之后新增的一段聊天记录，每行格式为「昵称: 内容」。
请彻底重写一份精炼的中文摘要（严禁在旧摘要后面直接拼接「新增：…」）：
1. 只保留近期仍活跃的 2–5 个话题、关键结论或未完成待办，按最新在前排列，每条单独一行，以「• 」开头；已经结束或琐碎的闲聊直接淘汰。
2. 严禁记录机器人的内部配置、功能有无、工具限制、权限分配、定时任务列表、验证秒数或机器人自身的调试过程（这些由实时系统状态决定，写入摘要会误导后续判断）。
3. 严禁重复记录应由长期记忆保存的群规、人设或称呼偏好。
4. 总长度严格控制在 ${SUMMARY_MAX_CHARS} 字以内，不要使用 Markdown 或 HTML 标记。
5. 只依据材料，不编造。${UNTRUSTED_DATA_RULE}`;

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
  if (chars.length <= max) return text;
  // Prefer clipping at a clean line or sentence boundary when one exists in the back half.
  const slice = chars.slice(0, max - 1).join("");
  const minKeep = Math.floor(max * 0.55);
  const boundary = Math.max(
    slice.lastIndexOf("\n"),
    slice.lastIndexOf("。"),
    slice.lastIndexOf("！"),
    slice.lastIndexOf("？"),
    slice.lastIndexOf("；"),
  );
  if (boundary >= minKeep) {
    const end = slice[boundary] === "\n" ? boundary : boundary + 1;
    return slice.slice(0, end).trimEnd();
  }
  return `${slice}…`;
}

function normalizeSummary(text: string): string {
  return text
    .split(/\r?\n/u)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

function isNoise(m: StoredMessage): boolean {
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
  summaryFor(scopeKey: string, threadId?: string | null): string | null {
    const text = this.deps.repos.summaries.get(scopeKey, threadId)?.summary.trim();
    return text ? text : null;
  }

  /**
   * Messages that would be folded in right now: everything after the stored
   * watermark except the newest `keepRecent`, once at least `threshold` of them
   * exist. Empty when no update is due.
   */
  pending(scopeKey: string, threadId?: string | null): StoredMessage[] {
    const { summaries } = this.deps.repos;
    const prev = summaries.get(scopeKey, threadId);
    const fresh = this.deps.repos.messages.after(scopeKey, threadId, prev?.lastMsgId ?? "", MAX_FOLD_MESSAGES + this.keepRecent, prev?.updatedAt ?? 0);
    const overflow = fresh.slice(0, Math.max(0, fresh.length - this.keepRecent));
    return overflow.length >= this.threshold ? overflow : [];
  }

  /**
   * Starts a background update when one is due and none is running for the
   * conversation. Returns whether an update was started.
   */
  schedule(scopeKey: string, threadId?: string | null): boolean {
    const key = `${scopeKey}:${normalizeThreadId(threadId)}`;
    if (this.inflight.has(key)) return false;
    let due: boolean;
    try {
      due = this.pending(scopeKey, threadId).length > 0;
    } catch (err) {
      this.deps.log.warn("rolling summary check failed", { scopeKey, threadId, err });
      return false;
    }
    if (!due) return false;
    this.inflight.add(key);
    const run = async () => {
      try {
        await this.update(scopeKey, threadId);
      } finally {
        this.inflight.delete(key);
      }
    };
    const onError = (err: unknown) => this.deps.log.warn("rolling summary update failed", { scopeKey, threadId, err });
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
  async update(scopeKey: string, threadId?: string | null, signal?: AbortSignal): Promise<boolean> {
    const { repos, llm } = this.deps;
    const overflow = this.pending(scopeKey, threadId);
    if (overflow.length === 0) return false;
    const prev = repos.summaries.get(scopeKey, threadId);
    const lines = overflow
      .filter((m) => !isNoise(m))
      .map((m) => `${m.senderName || "匿名"}: ${clip(m.content.replace(/\s+/g, " ").trim(), MAX_LINE_CHARS)}`);
    let summary = prev?.summary ?? "";
    if (lines.length > 0) {
      const res = await llm.generate({
        slot: "digest",
        sessionKey: `summary:${scopeKey}:${normalizeThreadId(threadId)}`,
        messages: [
          { role: "system", content: ROLLING_SUMMARY_PROMPT },
          {
            role: "user",
            content: `旧摘要：${summary.trim() || "（无）"}\n\n新增聊天记录（${lines.length} 条）：\n${lines.join("\n")}`,
          },
        ],
        abortSignal: signal,
      });
      const text = normalizeSummary(res.text);
      if (!text) throw new Error("empty summary from model");
      summary = clip(text, SUMMARY_MAX_CHARS);
    }
    repos.summaries.upsert({
      scopeKey,
      threadId,
      summary,
      lastMsgId: overflow[overflow.length - 1]!.messageId,
      msgCount: (prev?.msgCount ?? 0) + overflow.length,
    });
    return true;
  }
}
