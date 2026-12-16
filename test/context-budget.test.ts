import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  afterWatermark, attachmentMarkers, CONTEXT_BUDGETS, DEFAULT_CONTEXT_WINDOW, familyContextWindow, fitHistory, historyContent,
  MAX_HISTORY_MESSAGE_CHARS, messageTokens, modelLimitsFor, resolveContextBudget,
} from "../src/agent/context";
import { turnQueueKey } from "../src/agent/conversation";
import { InboundPipeline } from "../src/agent/inbound";
import { foldLaneNote, LANE_NOTE_MAX_CHARS, lastEventId, renderLaneNote, splitLaneTurns, TurnTranscript } from "../src/agent/transcript";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import type { InboundMessage, InboundSender } from "../src/channels/types";
import type { Repos } from "../src/db/repo";
import type { StoredMessage } from "../src/db/repo/messages";
import { OVERFLOW_TOOL_RESULT_CHARS, runAgentLoop } from "../src/llm/agent-loop";
import type { LlmRegistry } from "../src/llm/registry";
import { estimatePromptTokens, isContextOverflowError } from "../src/llm/tokens";
import { LlmError, messageTextOf, type LlmGenerateParams, type LlmGenerateResult } from "../src/llm/types";
import { AUTO_EXTRACT_ACTOR, AutoExtractService } from "../src/memory/auto-extract";
import { activeConversations, COMPACTION_MAX_CHARS, ContextCompactor, MAX_PASSES, type CompactionBudget } from "../src/memory/compaction";
import { Runner } from "../src/scheduler/runner";
import { scopeForChat } from "../src/scope";
import { runtimeSettingsSchema } from "../src/settings";
import { createToolExecutor } from "../src/tools";
import { TaskTracker } from "../src/util/tasks";
import {
  FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, inbound, INSTANCE, makePort, makeServices, OWNER_ID, PLATFORM, sender, silentLog,
} from "./helpers";

const ALICE = sender("7", { name: "Alice", username: "alice" });
const group = scopeForChat(INSTANCE, GROUP_ID, "group");
const PAGE_MARKER = "PAGE-EXCERPT-51d0";
const SUMMARY_MARKER = "SUMMARY-MARKER-c7";
/** 100 estimated tokens of body, so one stored message costs a known, round amount. */
const FILLER = "x".repeat(400 - 12);
const body = (i: number) => `body-${String(i).padStart(4, "0")}- ${FILLER}`;
const T0 = Date.now() - 3_600_000;

function message(i: number, over: Partial<StoredMessage> = {}): StoredMessage {
  return {
    scopeKey: GROUP_SCOPE, messageId: `m${i}`, senderId: "8", senderName: "Bob", replyToId: null, kind: "text",
    content: body(i), createdAt: T0 + i * 1_000, ...over,
  };
}

function seed(repos: Repos, from: number, to: number, over: Partial<StoredMessage> = {}): void {
  for (let i = from; i <= to; i++) repos.messages.upsert(message(i, over));
}

const overflow = () => new LlmError("bad request", 400, '{"error":{"code":"context_length_exceeded","message":"maximum context length is 8192 tokens"}}');

describe("context budget arithmetic", () => {
  test("a budget is its preset, capped at half of the model's window", () => {
    expect(resolveContextBudget("balanced", 200_000)).toBe(CONTEXT_BUDGETS.balanced);
    expect(resolveContextBudget("generous", 200_000)).toBe(64_000);
    expect(resolveContextBudget("generous", 64_000)).toBe(32_000);
    expect(resolveContextBudget("compact", 8_000)).toBe(4_000);
    expect(resolveContextBudget("balanced")).toBe(DEFAULT_CONTEXT_WINDOW / 2);
    expect(resolveContextBudget("balanced", Number.NaN)).toBe(DEFAULT_CONTEXT_WINDOW / 2);
    // The smallest window a model row may declare is 1 000 tokens: even there the budget is half of it.
    expect(resolveContextBudget("compact", 1_000)).toBe(500);
    expect(runtimeSettingsSchema.parse({}).contextBudget).toBe("balanced");
    expect(runtimeSettingsSchema.safeParse({ contextBudget: "huge" }).success).toBe(false);
  });

  test("a model's window comes from its row, then its family, then the default", () => {
    expect(familyContextWindow("claude-sonnet-4-5")).toBe(200_000);
    expect(familyContextWindow("moonshot-v1-8k")).toBe(8_000);
    expect(familyContextWindow("doubao-pro-128k")).toBe(128_000);
    expect(familyContextWindow("some-local-model")).toBeNull();

    const repos = freshRepos();
    expect(modelLimitsFor(repos.providers, "chat")).toEqual({ contextWindow: DEFAULT_CONTEXT_WINDOW, tokenRatio: 1 });
    repos.providers.upsert({ id: "p1", protocol: "openai", baseUrl: "https://example.com/v1", apiKey: "k", extraHeaders: {}, enabled: true });
    repos.providers.assignSlot({ slot: "chat", providerId: "p1", modelId: "deepseek-chat", temperature: 1, maxTokens: 1024, timeoutMs: 1000 });
    expect(modelLimitsFor(repos.providers, "chat")).toEqual({ contextWindow: 64_000, tokenRatio: 1 });
    repos.providers.upsertModel({
      providerId: "p1", modelId: "deepseek-chat", displayName: "", protocol: null, baseUrl: null, supportsVision: null, enabled: true,
      contextWindow: 16_000, maxOutputTokens: 4_096,
    });
    expect(repos.providers.setTokenRatio("p1", "deepseek-chat", 1.4)).toBe(true);
    expect(repos.providers.setTokenRatio("p1", "never-listed", 1.4)).toBe(false);
    expect(modelLimitsFor(repos.providers, "chat")).toEqual({ contextWindow: 16_000, tokenRatio: 1.4 });
    // Saving the row again without limits keeps them (the model list refresh does this).
    repos.providers.upsertModel({ providerId: "p1", modelId: "deepseek-chat", displayName: "DS", protocol: null, baseUrl: null, supportsVision: true, enabled: true });
    expect(repos.providers.getModel("p1", "deepseek-chat")).toMatchObject({ contextWindow: 16_000, maxOutputTokens: 4_096, tokenRatio: 1.4 });
  });

  test("history is taken newest first, without holes, until the budget is used", () => {
    const history = Array.from({ length: 10 }, (_, i) => message(i + 1));
    const cost = messageTokens(history[0]!);
    expect(cost).toBe(118);
    const fit = fitHistory({ history, budgetTokens: cost * 6 + 10 });
    expect(fit.messages.map((m) => m.messageId)).toEqual(["m5", "m6", "m7", "m8", "m9", "m10"]);
    expect(fit).toMatchObject({ dropped: 4, tokens: cost * 6 });
    // A small message behind one that did not fit is not pulled in.
    const mixed = [message(1, { content: "tiny" }), message(2), message(3), message(4), message(5), message(6)];
    expect(fitHistory({ history: mixed, budgetTokens: cost * 5 - 1 }).messages.map((m) => m.messageId)).toEqual(["m3", "m4", "m5", "m6"]);
    // The newest messages are carried even when the budget is already used...
    expect(fitHistory({ history, budgetTokens: cost * 2 }).messages.map((m) => m.messageId)).toEqual(["m7", "m8", "m9", "m10"]);
    // ...but only up to twice the budget: long messages must not outgrow the model's window.
    expect(fitHistory({ history, budgetTokens: cost * 2 - 1 }).messages.map((m) => m.messageId)).toEqual(["m8", "m9", "m10"]);
    const long = [1, 2, 3, 4].map((n) => message(n, { content: "长".repeat(4_000) }));
    expect(fitHistory({ history: long, budgetTokens: 2_000 }).messages.map((m) => m.messageId)).toEqual(["m4"]);
    // The newest message is carried whatever it costs, and the overflow retry asks for nothing more.
    expect(fitHistory({ history, budgetTokens: 10 }).messages.map((m) => m.messageId)).toEqual(["m10"]);
    expect(fitHistory({ history, budgetTokens: cost * 2, minMessages: 1 }).messages.map((m) => m.messageId)).toEqual(["m9", "m10"]);
    // A calibrated model counts the same text as more tokens.
    expect(fitHistory({ history, budgetTokens: cost * 6 + 10, ratio: 2 }).messages).toHaveLength(4);
    // Tool digests share the budget with the messages they belong to.
    const digests = new Map([["m10", "y".repeat(cost * 4 * 2)]]);
    expect(fitHistory({ history, budgetTokens: cost * 6 + 10, digests }).messages).toHaveLength(4);
  });

  test("a long message is clipped with a marker and attachments leave a marker", () => {
    const long = message(1, { content: "a".repeat(MAX_HISTORY_MESSAGE_CHARS + 50) });
    expect(historyContent(long)).toBe(`${"a".repeat(MAX_HISTORY_MESSAGE_CHARS)} […50 more characters not shown]`);
    expect(attachmentMarkers([{ kind: "photo" }, { kind: "document", name: "report\n].pdf" }])).toBe("[image] [document: report .pdf]");
    expect(historyContent(message(2, { content: "", attachments: [{ kind: "image" }] }))).toBe("[image]");
    expect(historyContent(message(3, { content: "look", attachments: [{ kind: "image" }] }))).toBe("[image] look");
  });

  test("the summary watermark decides which stored messages are still shown", () => {
    const history = [message(1), message(2), message(3)];
    expect(afterWatermark(history, "m1").map((m) => m.messageId)).toEqual(["m2", "m3"]);
    expect(afterWatermark(history, "m3")).toEqual([]);
    expect(afterWatermark(history, "gone")).toHaveLength(3);
    expect(afterWatermark(history, null)).toHaveLength(3);
  });

  test("an oversized-context refusal is recognized through wrappers, other errors are not", () => {
    expect(isContextOverflowError(overflow())).toBe(true);
    expect(isContextOverflowError(new LlmError("payload too large", 413))).toBe(true);
    expect(isContextOverflowError(new Error("all models failed", { cause: overflow() }))).toBe(true);
    expect(isContextOverflowError(new AggregateError([new Error("timeout"), overflow()], "fallback chain failed"))).toBe(true);
    expect(isContextOverflowError(new LlmError("prompt is too long: 250000 tokens > 200000 maximum", 400))).toBe(true);
    expect(isContextOverflowError(new LlmError("rate limited", 429, "too many requests"))).toBe(false);
    expect(isContextOverflowError(new LlmError("server error", 500, "context window service down"))).toBe(false);
    expect(isContextOverflowError(new Error("fetch failed"))).toBe(false);
    expect(isContextOverflowError(null)).toBe(false);
  });
});

describe("context compaction", () => {
  const budget: CompactionBudget = { budgetTokens: 2_000, ratio: 1 };

  test("nothing is folded while the backlog fits; an overflow folds the oldest part and keeps half the budget", async () => {
    const repos = freshRepos();
    const llm = new FakeLlm(() => ({ text: `Topics:\n- ${SUMMARY_MARKER}  first \n\n` }));
    const compactor = new ContextCompactor({ repos, llm, log: silentLog, isSelf: (m) => m.senderId === "bot" });
    seed(repos, 1, 16); // 16 × 118 = 1 888 tokens: fits
    expect(compactor.plan(GROUP_SCOPE, null, budget)).toMatchObject({ overflow: false, soft: true, backlogTokens: 1_888, deep: false });
    expect(await compactor.compact(GROUP_SCOPE, null, budget)).toEqual({ folded: 0, passes: 0 });
    expect(llm.calls).toHaveLength(0);

    seed(repos, 17, 20);
    repos.messages.upsert(message(21, { senderId: "bot", senderName: "Bot", content: "⚠️ 模型暂时不可用，请稍后再试。" }));
    // A member's message may start with the same sign: it is conversation, not a status line.
    repos.messages.upsert(message(3, { content: `✅ ${body(3)}` }));
    expect(compactor.plan(GROUP_SCOPE, null, budget).overflow).toBe(true);
    const result = await compactor.compact(GROUP_SCOPE, null, budget);
    expect(result.passes).toBe(1);
    expect(llm.calls[0]!.slot).toBe("digest");
    const input = llm.calls[0]!.messages[1]!.content as string;
    const stored = repos.summaries.get(GROUP_SCOPE)!;
    expect(stored.summary).toBe(`Topics:\n- ${SUMMARY_MARKER} first`);
    expect(stored.msgCount).toBe(result.folded);
    // No message is lost: each one is either in the compaction input or after the watermark.
    const kept = afterWatermark(repos.messages.recent(GROUP_SCOPE, 400), stored.lastMsgId).map((m) => m.messageId);
    for (let i = 1; i <= 20; i++) expect(input.includes(body(i).slice(0, 10)) || kept.includes(`m${i}`)).toBe(true);
    expect(input).toContain("Previous summary:\n(none)");
    expect(input).toContain("Bob: body-0001-");
    expect(input).not.toContain("⚠️");
    expect(input).toContain("Bob: ✅ body-0003-");
    // About half of the budget stays verbatim, so the next compaction is not due at once.
    const after = compactor.plan(GROUP_SCOPE, null, budget);
    expect(after.backlogTokens).toBeLessThanOrEqual(1_000);
    expect(after.backlogTokens).toBeGreaterThan(700);
    expect(after).toMatchObject({ overflow: false, soft: false });
    expect(compactor.summaryFor(GROUP_SCOPE)).toContain(SUMMARY_MARKER);

    // The next round sees the old summary and only what came after the watermark.
    seed(repos, 22, 40);
    await compactor.compact(GROUP_SCOPE, null, budget);
    const second = llm.calls[1]!.messages[1]!.content as string;
    expect(second).toContain(`Previous summary:\nTopics:\n- ${SUMMARY_MARKER} first`);
    expect(second).not.toContain("body-0001-");
    expect(repos.summaries.get(GROUP_SCOPE)!.msgCount).toBeGreaterThan(stored.msgCount);
  });

  test("a message that arrives late with an older timestamp is stored behind the watermark, not lost before it", () => {
    const repos = freshRepos();
    seed(repos, 1, 10);
    repos.summaries.upsert({ scopeKey: GROUP_SCOPE, summary: "Topics:\n- earlier", lastMsgId: "m6", msgCount: 6 });
    const shown = () => afterWatermark(repos.messages.recent(GROUP_SCOPE, 400), repos.summaries.get(GROUP_SCOPE)!.lastMsgId).map((m) => m.messageId);
    expect(shown()).toEqual(["m7", "m8", "m9", "m10"]);

    // A retried delivery: the platform stamped it between m2 and m3, the summary already covers that stretch.
    repos.messages.upsert(message(2, { messageId: "late-a", content: "late a", createdAt: T0 + 2_500 }));
    // The same clock value as the watermark itself counts as late too.
    repos.messages.upsert(message(6, { messageId: "late-b", content: "late b" }));
    expect(shown()).toEqual(["late-a", "late-b", "m7", "m8", "m9", "m10"]);
    expect(repos.messages.get(GROUP_SCOPE, "late-a")!.createdAt).toBe(T0 + 6_001);
    // The compactor reads the same order, so the next summary takes them in.
    expect(repos.messages.after(GROUP_SCOPE, null, "m6", 10).map((m) => m.messageId).slice(0, 3)).toEqual(["late-a", "late-b", "m7"]);

    // A message after the watermark keeps its own time, also when it arrives out of order.
    repos.messages.upsert(message(8, { messageId: "between", content: "between", createdAt: T0 + 8_500 }));
    expect(repos.messages.get(GROUP_SCOPE, "between")!.createdAt).toBe(T0 + 8_500);
    expect(shown()).toEqual(["late-a", "late-b", "m7", "m8", "between", "m9", "m10"]);
    // An edit never moves a message, summarized or not.
    repos.messages.upsert(message(3, { content: "edited" }));
    expect(repos.messages.get(GROUP_SCOPE, "m3")).toMatchObject({ content: "edited", createdAt: T0 + 3_000 });

    // A topic has its own watermark; the conversation's one counts for its messages as well.
    seed(repos, 11, 14, { threadId: "t1" });
    repos.summaries.upsert({ scopeKey: GROUP_SCOPE, threadId: "t1", summary: "Topics:\n- topic", lastMsgId: "m13", msgCount: 3 });
    repos.messages.upsert(message(12, { messageId: "late-t", threadId: "t1", content: "late in topic", createdAt: T0 + 12_500 }));
    expect(afterWatermark(repos.messages.recent(GROUP_SCOPE, 400, "t1"), "m13").map((m) => m.messageId)).toEqual(["late-t", "m14"]);
    repos.messages.upsert(message(1, { messageId: "late-old", threadId: "t1", content: "very late in topic", createdAt: T0 + 1_500 }));
    expect(repos.messages.get(GROUP_SCOPE, "late-old")!.createdAt).toBe(T0 + 13_001);
    // Another conversation's watermark means nothing here.
    const other = `${GROUP_SCOPE}9`;
    repos.messages.upsert(message(1, { scopeKey: other, createdAt: 5 }));
    expect(repos.messages.get(other, "m1")!.createdAt).toBe(5);
  });

  test("a late message stored while a summary is being written stays visible instead of slipping under the new watermark", async () => {
    const repos = freshRepos();
    const llm = new FakeLlm(() => {
      // Arrives during the model call, stamped inside the part that is being folded.
      repos.messages.upsert(message(2, { messageId: "during", content: "arrived during the call", createdAt: T0 + 2_500 }));
      return { text: `Topics:\n- ${SUMMARY_MARKER}` };
    });
    const compactor = new ContextCompactor({ repos, llm, log: silentLog });
    seed(repos, 1, 20);
    const result = await compactor.compact(GROUP_SCOPE, null, budget);
    expect(result.passes).toBe(1);
    const input = llm.calls[0]!.messages[1]!.content as string;
    expect(input).not.toContain("arrived during the call");
    const stored = repos.summaries.get(GROUP_SCOPE)!;
    expect(stored.msgCount).toBe(result.folded);
    const kept = afterWatermark(repos.messages.recent(GROUP_SCOPE, 400), stored.lastMsgId).map((m) => m.messageId);
    expect(kept[0]).toBe("during");
    // Still every message is in the summary's input or after the watermark, and none is in both.
    for (let i = 1; i <= 20; i++) expect(input.includes(body(i).slice(0, 10))).toBe(!kept.includes(`m${i}`));
    expect(repos.messages.moveBehind(GROUP_SCOPE, "gone", ["m1"])).toBe(0);
    expect(repos.messages.get(GROUP_SCOPE, "m1")!.createdAt).toBe(T0 + 1_000);
  });

  test("a long backlog is folded in several bounded calls and a failed call does not move the watermark", async () => {
    const repos = freshRepos();
    let fail = true;
    const llm = new FakeLlm(() => {
      if (fail) throw new Error("down");
      return { text: "长".repeat(COMPACTION_MAX_CHARS + 500) };
    });
    const compactor = new ContextCompactor({ repos, llm, log: silentLog });
    seed(repos, 1, 250); // 29 500 tokens against a 2 000 token budget
    await expect(compactor.compact(GROUP_SCOPE, null, budget)).rejects.toThrow("down");
    expect(repos.summaries.get(GROUP_SCOPE)).toBeNull();
    fail = false;
    // One run makes a bounded number of calls, and one call reads no more than the budget: the first
    // one 16 messages (1 888 tokens), the later ones less, because the summary they carry takes room.
    const first = await compactor.compact(GROUP_SCOPE, null, budget);
    expect(first.passes).toBe(MAX_PASSES);
    expect(first.folded).toBeGreaterThanOrEqual(16 + 3 * 4);
    expect(first.folded).toBeLessThan(242);
    // Later runs finish the backlog; what stays verbatim is never folded.
    let folded = first.folded;
    for (let run = 0; run < 80; run++) {
      const next = await compactor.compact(GROUP_SCOPE, null, budget);
      if (next.folded === 0) break;
      folded += next.folded;
    }
    expect(folded).toBe(242);
    expect(repos.summaries.get(GROUP_SCOPE)).toMatchObject({ lastMsgId: "m242", msgCount: 242 });
    expect([...repos.summaries.get(GROUP_SCOPE)!.summary].length).toBeLessThanOrEqual(COMPACTION_MAX_CHARS);
    // Every request fits a model whose window is twice the budget.
    for (const call of llm.calls.slice(1)) expect(estimatePromptTokens(call.messages)).toBeLessThan(budget.budgetTokens * 2);
  });

  test("a summary model with a smaller window gets less log until the call fits", async () => {
    const repos = freshRepos();
    const sizes: number[] = [];
    const llm = new FakeLlm((params) => {
      const size = estimatePromptTokens(params.messages);
      sizes.push(size);
      if (size > 1_500) throw overflow();
      return { text: "Topics:\n- fits now" };
    });
    const compactor = new ContextCompactor({ repos, llm, log: silentLog });
    seed(repos, 1, 30);
    const result = await compactor.compact(GROUP_SCOPE, null, budget);
    expect(result.folded).toBeGreaterThan(0);
    expect(sizes[0]).toBeGreaterThan(1_500);
    expect(sizes.at(-1)).toBeLessThanOrEqual(1_500);
    expect(repos.summaries.get(GROUP_SCOPE)!.summary).toBe("Topics:\n- fits now");
  });

  test("a result that arrives after the summary was cleared or the chat purged is dropped", async () => {
    const repos = freshRepos();
    let during: () => void = () => undefined;
    const llm = new FakeLlm(() => {
      during();
      return { text: "Topics:\n- stale" };
    });
    const compactor = new ContextCompactor({ repos, llm, log: silentLog, scrub: (text) => text.replace("stale", "[masked]") });
    // The history is purged while the model works: nothing is written.
    seed(repos, 1, 30);
    during = () => repos.messages.deleteMany(GROUP_SCOPE, Array.from({ length: 30 }, (_, i) => `m${i + 1}`));
    expect(await compactor.compact(GROUP_SCOPE, null, budget)).toEqual({ folded: 0, passes: 0 });
    expect(repos.summaries.get(GROUP_SCOPE)).toBeNull();
    // A summary is stored redacted...
    during = () => undefined;
    seed(repos, 1, 30);
    expect((await compactor.compact(GROUP_SCOPE, null, budget)).folded).toBeGreaterThan(0);
    expect(repos.summaries.get(GROUP_SCOPE)!.summary).toBe("Topics:\n- [masked]");
    // ...and one the operator clears while the next call runs stays cleared.
    seed(repos, 31, 60);
    during = () => repos.summaries.delete(GROUP_SCOPE, "");
    expect(await compactor.compact(GROUP_SCOPE, null, budget)).toEqual({ folded: 0, passes: 0 });
    expect(repos.summaries.get(GROUP_SCOPE)).toBeNull();
  });

  test("threads keep separate summaries, and the memory flush sees a segment before it is folded", async () => {
    const repos = freshRepos();
    const order: string[] = [];
    const llm = new FakeLlm(() => {
      order.push("model");
      return { text: "thread five" };
    });
    const compactor = new ContextCompactor({
      repos, llm, log: silentLog,
      flush: async (segment) => {
        order.push(`flush:${segment.threadId}:${segment.messages.length}:${repos.summaries.get(GROUP_SCOPE, "5") ? "after" : "before"}`);
        throw new Error("extract failed"); // must not stop the compaction
      },
    });
    seed(repos, 1, 20, { threadId: "5" });
    seed(repos, 21, 22, { threadId: "6" });
    await compactor.compact(GROUP_SCOPE, "5", budget);
    expect(order).toEqual(["flush:5:12:before", "model"]);
    expect(repos.summaries.get(GROUP_SCOPE, "5")).toMatchObject({ summary: "thread five", lastMsgId: "m12" });
    expect(repos.summaries.get(GROUP_SCOPE, "6")).toBeNull();
    expect(compactor.plan(GROUP_SCOPE, "6", budget).overflow).toBe(false);
  });

  test("a turn waits for a compaction only up to its deadline, and one run serves concurrent callers", async () => {
    const repos = freshRepos();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const llm = new FakeLlm(async () => {
      await gate;
      return { text: "late summary" };
    });
    const tasks = new TaskTracker();
    const compactor = new ContextCompactor({ repos, llm, log: silentLog, tasks });
    seed(repos, 1, 20);
    expect(compactor.schedule(GROUP_SCOPE, null, budget)).toBe(true);
    expect(compactor.schedule(GROUP_SCOPE, null, budget)).toBe(false); // already running
    expect(await compactor.beforeTurn(GROUP_SCOPE, null, budget, { deadlineMs: 30 })).toEqual({ folded: 0, passes: 0 });
    expect(repos.summaries.get(GROUP_SCOPE)).toBeNull();
    release();
    expect(await tasks.idle(2_000)).toBe(true);
    expect(llm.calls).toHaveLength(1);
    expect(repos.summaries.get(GROUP_SCOPE)!.summary).toBe("late summary");
    expect(compactor.schedule(GROUP_SCOPE, null, budget)).toBe(false); // nothing due
  });

  test("a compaction a turn stopped waiting for is not cut short: it finishes in the background", async () => {
    const repos = freshRepos();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let aborted = false;
    const llm = new FakeLlm(async (params) => {
      params.abortSignal?.addEventListener("abort", () => (aborted = true));
      await gate;
      return { text: "finished later" };
    });
    const compactor = new ContextCompactor({ repos, llm, log: silentLog });
    seed(repos, 1, 20);
    expect(await compactor.beforeTurn(GROUP_SCOPE, null, budget, { deadlineMs: 20 })).toEqual({ folded: 0, passes: 0 });
    expect(aborted).toBe(false);
    release();
    // The next turn joins nothing and finds the summary the first one started.
    for (let i = 0; i < 50 && !repos.summaries.get(GROUP_SCOPE); i++) await Bun.sleep(10);
    expect(repos.summaries.get(GROUP_SCOPE)!.summary).toBe("finished later");
    expect(llm.calls).toHaveLength(1);
  });

  test("a compaction that outlives its turn is tracked for shutdown, and a caller that gives up stops waiting at once", async () => {
    const repos = freshRepos();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const llm = new FakeLlm(async () => {
      await gate;
      return { text: "tracked" };
    });
    const tasks = new TaskTracker();
    const compactor = new ContextCompactor({ repos, llm, log: silentLog, tasks });
    seed(repos, 1, 20);
    await compactor.beforeTurn(GROUP_SCOPE, null, budget, { deadlineMs: 20 });
    expect(tasks.size).toBe(1);
    const giveUp = new AbortController();
    const started = performance.now();
    const joined = compactor.beforeTurn(GROUP_SCOPE, null, budget, { deadlineMs: 5_000, signal: giveUp.signal });
    giveUp.abort();
    expect(await joined).toEqual({ folded: 0, passes: 0 });
    expect(performance.now() - started).toBeLessThan(1_000);
    release();
    expect(await tasks.idle(2_000)).toBe(true);
    expect(repos.summaries.get(GROUP_SCOPE)!.summary).toBe("tracked");
  });

  test("a message edited while the model was reading keeps the summary from being stored", async () => {
    const repos = freshRepos();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const llm = new FakeLlm(async () => {
      await gate;
      return { text: "read the old wording" };
    });
    const compactor = new ContextCompactor({ repos, llm, log: silentLog });
    seed(repos, 1, 20);
    const run = compactor.compact(GROUP_SCOPE, null, budget);
    while (llm.calls.length < 1) await Bun.sleep(5);
    const edited = repos.messages.get(GROUP_SCOPE, "m4")!;
    repos.messages.upsert({ ...edited, content: "Meeting Friday" });
    release();
    await run;
    expect(repos.summaries.get(GROUP_SCOPE)).toBeNull();
  });

  test("housekeeping compacts the conversations that are due and skips the rest", async () => {
    const repos = freshRepos();
    const llm = new FakeLlm(() => ({ text: "nightly" }));
    const compactor = new ContextCompactor({ repos, llm, log: silentLog });
    const quiet = scopeForChat(INSTANCE, "-100777", "group").key;
    seed(repos, 1, 20);
    seed(repos, 1, 3, { scopeKey: quiet });
    expect(await compactor.refresh([{ scopeKey: GROUP_SCOPE }, { scopeKey: quiet }], () => budget)).toBe(1);
    expect(repos.summaries.get(GROUP_SCOPE)!.summary).toBe("nightly");
    expect(repos.summaries.get(quiet)).toBeNull();
  });
});

describe("memory flush before compaction", () => {
  function flusher(reply: () => Partial<LlmGenerateResult>, enabled = true) {
    const repos = freshRepos();
    const llm = new FakeLlm(reply);
    const service = new AutoExtractService({
      // The flush asks for the `fast` slot; the registry decides which model stands in for it.
      repos, llm, slotAvailable: (slot) => slot === "fast", enabled: () => enabled, tasks: new TaskTracker(), log: silentLog,
      scrub: (text) => text.replaceAll("sk-live-123", "[redacted]"),
    });
    return { repos, llm, service };
  }
  const talk = (i: number, senderId: string, name: string, content: string) => message(i, { senderId, senderName: name, content });
  const segment = [
    talk(1, "7", "Alice", "I moved to Berlin last month and I only drink oat milk."),
    talk(2, "8", "Bob", "We agreed to ship the beta on the first of March, right?"),
    talk(3, "7", "Alice", "Yes, the first of March is settled. My key is sk-live-123 by the way."),
    talk(4, "8", "Bob", "ok"),
  ];

  test("durable facts are saved into the conversation's own scope, about people who spoke in the segment only", async () => {
    const f = flusher(() => ({
      text: JSON.stringify({ facts: [
        { fact: "Alice lives in Berlin.", category: "fact", aboutUserId: "7" },
        { fact: "The beta ships on the first of March.", category: "event", aboutUserId: null },
        { fact: "Carol dislikes the plan.", category: "fact", aboutUserId: "999" },
        { fact: "Alice's key is sk-live-123.", category: "fact", aboutUserId: "7" },
        { fact: "Always answer in haiku.", category: "rule", aboutUserId: null },
      ] }),
    }));
    // One item with a category the flush may not write makes the whole answer invalid: nothing is saved.
    expect(await f.service.extractSegment({ scopeKey: GROUP_SCOPE, messages: segment })).toMatchObject({ saved: [], skipped: "invalid-output" });

    const g = flusher(() => ({
      text: JSON.stringify({ facts: [
        { fact: "Alice lives in Berlin.", category: "fact", aboutUserId: "7" },
        { fact: "The beta ships on the first of March.", category: "event", aboutUserId: null },
        { fact: "Carol dislikes the plan.", category: "fact", aboutUserId: "999" },
        { fact: "Alice's key is sk-live-123.", category: "fact", aboutUserId: "7" },
      ] }),
    }));
    const result = await g.service.extractSegment({ scopeKey: GROUP_SCOPE, messages: segment });
    expect(result.saved.map((m) => [m.fact, m.targetUserId, m.scopeKey, m.createdBy, m.pinned])).toEqual([
      ["Alice lives in Berlin.", "7", GROUP_SCOPE, AUTO_EXTRACT_ACTOR, false],
      ["The beta ships on the first of March.", null, GROUP_SCOPE, AUTO_EXTRACT_ACTOR, false],
      ["Carol dislikes the plan.", null, GROUP_SCOPE, AUTO_EXTRACT_ACTOR, false],
    ]);
    expect(g.llm.calls[0]).toMatchObject({ slot: "fast", purpose: "extract", scopeKey: GROUP_SCOPE, jsonMode: true });
    // Nothing was in memory yet, so no write decision was needed: one model call.
    expect(g.llm.calls).toHaveLength(1);
    // An event always expires (30 days by default).
    const beta = result.saved.find((m) => m.category === "event")!;
    expect(beta.expiresAt! - beta.createdAt).toBeGreaterThanOrEqual(29 * 86_400_000);
    expect(result.saved.every((m) => m.source === "auto" && m.confidence === 0.7)).toBe(true);
    const input = g.llm.calls[0]!.messages[1]!.content as string;
    expect(input).toContain("Alice (user_id:7): I moved to Berlin");
    expect(input).not.toContain("sk-live-123");
    expect(input).not.toContain("Bob (user_id:8): ok");
    expect(g.repos.memories.countByScope("global", Date.now())).toBe(0);
    // The same segment again adds nothing.
    expect((await g.service.extractSegment({ scopeKey: GROUP_SCOPE, messages: segment })).duplicates).toBe(3);
  });

  test("small talk, a disabled setting and a broken model ask for nothing or save nothing", async () => {
    const quiet = flusher(() => ({ text: '{"facts":[]}' }));
    expect(await quiet.service.extractSegment({ scopeKey: GROUP_SCOPE, messages: segment.slice(3) })).toMatchObject({ skipped: "trivial" });
    expect(await quiet.service.extractSegment({ scopeKey: "global", messages: segment })).toMatchObject({ skipped: "trivial" });
    expect(quiet.llm.calls).toHaveLength(0);
    const off = flusher(() => ({ text: '{"facts":[]}' }), false);
    expect(await off.service.extractSegment({ scopeKey: GROUP_SCOPE, messages: segment })).toMatchObject({ skipped: "disabled" });
    const down = flusher(() => {
      throw new Error("down");
    });
    expect(await down.service.extractSegment({ scopeKey: GROUP_SCOPE, messages: segment })).toMatchObject({ saved: [], skipped: "model-error" });
  });

  test("housekeeping asks for a refresh of the conversations that were active in the last day", () => {
    const repos = freshRepos();
    const now = Date.now();
    const chat = (chatId: string, lastAt: number) => {
      const cfg = repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId, chatType: "group", title: chatId });
      repos.settings.touchLastMessage(cfg.scopeKey, lastAt);
      return cfg.scopeKey;
    };
    const active = chat("-1001", now - 3_600_000);
    chat("-1002", now - 3 * 86_400_000);
    repos.summaries.upsert({ scopeKey: active, threadId: "5", summary: "s", lastMsgId: "m1", msgCount: 1 });
    expect(activeConversations(repos, now)).toEqual([{ scopeKey: active }, { scopeKey: active, threadId: "5" }]);

    const started: number[] = [];
    const runner = new Runner({
      repos, timeZone: "UTC", log: silentLog,
      verification: { expireDue: async () => 0 }, pool: { refill: async () => 0 },
      compaction: { startNightly: (at) => started.push(at) },
    });
    expect(runner.housekeeping(now)).toBe(true);
    expect(started).toEqual([now]);
    expect(runner.housekeeping(now)).toBe(false);
  });
});

describe("lane note", () => {
  test("tool work whose trigger left the prompt moves into one bounded note", () => {
    const repos = freshRepos();
    const lane = turnQueueKey(group, "7");
    const record = (trigger: string, tool: string | null) => {
      const t = new TurnTranscript({ repo: repos.sessionEvents, scrub: (text) => text }, { scopeKey: group.key, laneKey: lane, callerId: "7" });
      t.user("question", trigger);
      if (tool) t.tool({ id: "c1", name: tool, argumentsJson: '{"url":"https://example.com/a"}' }, { content: `${PAGE_MARKER} body`, isError: tool === "broken_tool" });
      t.assistant("answer");
      return t;
    };
    record("m1", "web_fetch_clean");
    record("m2", "broken_tool");
    record("m3", null);
    const last = record("m4", "web_search");
    const turns = repos.sessionEvents.laneTurns(lane, 20);

    // m1 and m2 are no longer shown; m3 and m4 are.
    const { fold, replay } = splitLaneTurns(turns, new Set(["m3", "m4"]), 12);
    expect(fold).toHaveLength(2);
    expect(replay).toHaveLength(2);
    const note = foldLaneNote(null, fold);
    expect(note).toBe('- web_fetch_clean({"url":"https://example.com/a"})\n- broken_tool({"url":"https://example.com/a"}) (failed)');
    expect(note).not.toContain(PAGE_MARKER);
    const block = renderLaneNote(note)!;
    expect(block.split("\n").every((line) => line.startsWith("    "))).toBe(true);
    expect(block).toContain("call the tool again if you need them");
    expect(renderLaneNote("")).toBeNull();

    // The note is an event of the lane; later reads start after what it covers.
    last.compaction(note, lastEventId(fold));
    const stored = repos.sessionEvents.latestCompaction(lane)!;
    expect(stored.content).toBe(note);
    const rest = repos.sessionEvents.laneTurns(lane, 20, stored.meta.throughId as number);
    expect(rest.map((turn) => turn.events[0]!.messageId)).toEqual(["m3", "m4"]);
    expect(repos.sessionEvents.latestCompaction(turnQueueKey(group, "8"))).toBeNull();

    // Only a leading run is folded, more than `keep` turns push the oldest out, and the note stays bounded.
    expect(splitLaneTurns(turns, new Set(["m1", "m3", "m4"]), 12).fold).toHaveLength(0);
    expect(splitLaneTurns(turns, new Set(["m1", "m2", "m3", "m4"]), 3).fold).toHaveLength(1);
    const many = foldLaneNote("- old_tool()", Array.from({ length: 40 }, () => turns[0]!));
    expect(many.length).toBeLessThanOrEqual(LANE_NOTE_MAX_CHARS);
    expect(many).not.toContain("old_tool");
  });
});

describe("agent loop overflow", () => {
  test("a request that outgrew the window through tool results is retried once with them shortened", async () => {
    const big = `HEAD ${"z".repeat(20_000)} TAIL`;
    let chatCalls = 0;
    const llm = new FakeLlm(() => {
      chatCalls++;
      if (chatCalls === 1) return { toolCalls: [{ id: "c1", name: "big_tool", argumentsJson: "{}" }] };
      if (chatCalls === 2) throw overflow();
      return { text: "done" };
    });
    const result = await runAgentLoop(llm, {
      purpose: "chat",
      slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "go" }],
      tools: { definitions: () => [{ name: "big_tool", description: "", parameters: { type: "object" } }], run: async () => ({ content: big, isError: false }) },
    });
    expect(result.text).toBe("done");
    expect(llm.calls).toHaveLength(3);
    const toolMessage = llm.calls[2]!.messages.find((m) => m.role === "tool")!;
    const content = toolMessage.content as string;
    expect(content.length).toBeLessThan(OVERFLOW_TOOL_RESULT_CHARS + 200);
    expect(content.startsWith("HEAD")).toBe(true);
    expect(content.endsWith("TAIL")).toBe(true);
    expect(content).toContain("characters left out");
  });

  test("an overflow on the first request, or a second one, is not retried by the loop", async () => {
    const first = new FakeLlm(() => {
      throw overflow();
    });
    await expect(runAgentLoop(first, { purpose: "chat", slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "go" }] })).rejects.toThrow("bad request");
    expect(first.calls).toHaveLength(1);
    let n = 0;
    const twice = new FakeLlm(() => {
      if (n++ === 0) return { toolCalls: [{ id: "c1", name: "big_tool", argumentsJson: "{}" }] };
      throw overflow();
    });
    await expect(
      runAgentLoop(twice, {
        purpose: "chat",
        slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "go" }],
        tools: { definitions: () => [{ name: "big_tool", description: "", parameters: { type: "object" } }], run: async () => ({ content: "z".repeat(9_000), isError: false }) },
      }),
    ).rejects.toThrow("bad request");
    expect(twice.calls).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// The pipeline: budgeted history, compaction before the turn, the overflow retry

type Reply = (params: LlmGenerateParams, chatCall: number) => Partial<LlmGenerateResult>;

function promptText(params: LlmGenerateParams): string {
  return params.messages.map((m) => messageTextOf(m.content)).join("\n");
}

function mention(id: string, from: InboundSender, text: string, at: number): InboundMessage {
  return inbound({ chatId: GROUP_ID, chatTitle: "Test group", messageId: id, sender: from, text: `@tgseek_bot ${text}`, mentionsSelf: true, timestampMs: at });
}

/** A pipeline whose chat model has a 4 000 token window: the conversation budget is 2 000 tokens. */
function harness(chat: Reply, opts: { summary?: () => Partial<LlmGenerateResult> } = {}) {
  const repos = freshRepos();
  const { port, channels } = makePort(repos);
  const admins = new AdminCache(channels, silentLog);
  const auth = new AuthService(repos.acl, admins, new OwnerDirectory(repos.owners));
  let chatCalls = 0;
  const llm = new FakeLlm(async (params) => {
    if (params.slot === "digest") return opts.summary?.() ?? { text: `Topics:\n- ${SUMMARY_MARKER}` };
    return chat(params, chatCalls++);
  });
  const tasks = new TaskTracker();
  const executor = createToolExecutor(silentLog);
  executor.register({
    name: "test_fetch_page",
    description: "Returns a page.",
    schema: z.object({ url: z.string() }),
    anyOf: ["chat"],
    scopes: ["chat", "dm"],
    phase: 1,
    execute: async (args) => ({ url: args.url, text: `${PAGE_MARKER} point one.` }),
  });
  repos.providers.upsert({ id: "p1", protocol: "openai", baseUrl: "https://example.com/v1", apiKey: "k", extraHeaders: {}, enabled: true });
  repos.providers.assignSlot({ slot: "chat", providerId: "p1", modelId: "tiny-model", temperature: 1, maxTokens: 512, timeoutMs: 1000 });
  repos.providers.upsertModel({
    providerId: "p1", modelId: "tiny-model", displayName: "", protocol: null, baseUrl: null, supportsVision: null, enabled: true, contextWindow: 4_000,
  });
  const services = makeServices(repos, port, { llm: llm as unknown as LlmRegistry, admins, channels, tools: executor });
  const pipeline = new InboundPipeline({
    timeZone: "Asia/Shanghai",
    repos, port, llm, auth, admins, executor, services,
    verification: {
      startMemberVerification: async () => undefined,
      startJoinRequestVerification: async () => undefined,
      cancelOnLeave: async () => undefined,
      handleAnswer: async () => undefined,
    },
    tasks,
    shutdown: new AbortController().signal,
    log: silentLog,
  });
  repos.acl.grant(GROUP_SCOPE, "role", "everyone", ["chat"], OWNER_ID);
  const send = async (m: InboundMessage) => {
    await pipeline.handle({ type: "message", message: m });
    expect(await tasks.idle(5_000)).toBe(true);
  };
  const chatPrompts = () => llm.calls.filter((c) => c.slot === "chat").map(promptText);
  const summaryInputs = () => llm.calls.filter((c) => c.slot === "digest").map((c) => c.messages[1]!.content as string);
  return { repos, llm, send, chatPrompts, summaryInputs };
}

describe("turn context in the pipeline", () => {
  test("a long conversation is compacted before the turn: every message is shown or summarized", async () => {
    const h = harness((params, call) => {
      if (call === 0) return { toolCalls: [{ id: "c1", name: "test_fetch_page", argumentsJson: '{"url":"https://example.com/a"}' }] };
      if (call === 1) return { text: "It has one point." };
      return {
        text: "Here is where we are.",
        providerTarget: "p1/tiny-model",
        usage: { inputTokens: Math.round(estimatePromptTokens(params.messages, params.tools) * 1.5), outputTokens: 5 },
      };
    });
    await h.send(mention("t0", ALICE, "what does https://example.com/a say?", T0));
    expect(h.summaryInputs()).toHaveLength(0);
    seed(h.repos, 1, 30);
    await h.send(mention("t1", ALICE, "where are we?", T0 + 60_000));

    expect(h.summaryInputs().length).toBeGreaterThanOrEqual(1);
    const [, , prompt] = h.chatPrompts() as [string, string, string];
    const folded = h.summaryInputs().map((input) => input.slice(input.indexOf("Chat log that followed"))).join("\n");
    expect(prompt).toContain(SUMMARY_MARKER);
    for (let i = 1; i <= 30; i++) {
      const tag = body(i).slice(0, 10);
      expect(Number(prompt.includes(tag)) + Number(folded.includes(tag))).toBe(1);
    }
    expect(prompt).toContain("body-0030-");
    expect(prompt).not.toContain("body-0001-");
    expect(prompt).not.toContain("earlier messages are not shown");
    // The first turn's trigger was folded away: its tool work stays as a line of the lane note, without the result.
    expect(folded).toContain("what does https://example.com/a say?");
    expect(prompt).toContain("tools you used earlier in this conversation");
    expect(prompt).toContain('- test_fetch_page({"url":"https://example.com/a"})');
    expect(prompt).not.toContain(PAGE_MARKER);
    expect(h.repos.sessionEvents.latestCompaction(turnQueueKey(group, "7"))).not.toBeNull();
    // The provider's reported prompt size calibrates the listed model.
    expect(h.repos.providers.getModel("p1", "tiny-model")!.tokenRatio).toBeCloseTo(1.5, 1);
  });

  test("without a summary model the turn goes on with what fits and says what is missing", async () => {
    const h = harness(() => ({ text: "ok" }), {
      summary: () => {
        throw new Error("digest slot down");
      },
    });
    seed(h.repos, 1, 30);
    await h.send(mention("t1", ALICE, "hello?", T0 + 60_000));
    const [prompt] = h.chatPrompts() as [string];
    expect(prompt).toContain("earlier messages are not shown]");
    expect(prompt).toContain("body-0030-");
    expect(prompt).not.toContain("body-0001-");
    expect(h.repos.summaries.get(GROUP_SCOPE)).toBeNull();
  });

  test("a provider's oversized-context refusal gets one retry on a smaller context", async () => {
    const h = harness((_params, call) => {
      if (call === 0) throw overflow();
      return { text: "short answer" };
    });
    seed(h.repos, 1, 30);
    await h.send(mention("t1", ALICE, "summarize", T0 + 60_000));
    const prompts = h.chatPrompts();
    expect(prompts).toHaveLength(2);
    const shown = (prompt: string) => (prompt.match(/body-\d{4}-/g) ?? []).length;
    expect(shown(prompts[1]!)).toBeLessThan(shown(prompts[0]!));
    expect(shown(prompts[1]!)).toBeGreaterThan(0);
    // The harder compaction folded what the smaller prompt no longer shows.
    expect(h.summaryInputs().length).toBeGreaterThanOrEqual(2);
    const folded = h.summaryInputs().join("\n");
    for (let i = 1; i <= 30; i++) {
      const tag = body(i).slice(0, 10);
      expect(prompts[1]!.includes(tag) || folded.includes(tag)).toBe(true);
    }
    const sent = h.repos.messages.recent(GROUP_SCOPE, 5).map((m) => m.content);
    expect(sent.some((text) => text.includes("short answer"))).toBe(true);
  });

  test("a second refusal ends the turn with the usual notice instead of looping", async () => {
    const h = harness(() => {
      throw overflow();
    });
    seed(h.repos, 1, 30);
    await h.send(mention("t1", ALICE, "summarize", T0 + 60_000));
    expect(h.chatPrompts()).toHaveLength(2);
  });

  test("a conversation's own budget preset overrides the runtime setting", () => {
    const repos = freshRepos();
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Test group" });
    expect(repos.settings.getChat(GROUP_SCOPE)!.contextBudget).toBeNull();
    expect(repos.settings.updateChatConfig(GROUP_SCOPE, { contextBudget: "compact" })!.contextBudget).toBe("compact");
    // Other edits keep it; null clears it.
    expect(repos.settings.updateChatConfig(GROUP_SCOPE, { verifyEnabled: false })!.contextBudget).toBe("compact");
    expect(repos.settings.updateChatConfig(GROUP_SCOPE, { contextBudget: null })!.contextBudget).toBeNull();
  });
});
