/**
 * Regression suite for v0.6.20 R1:
 *   1. MEM-01: Memory deep consolidation batch sizing, structured repair, halving retry, backlog drain, observability.
 *   2. MEM-02: Context compaction reasoning cap, truncation detection & input-cap halving recovery.
 *   3. SBX-02: Sandbox workspace file-change tracking skips tool/browser/cache directories.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Repos } from "../src/db/repo";
import type { Memory, NewMemory } from "../src/db/repo/memories";
import type { StoredMessage } from "../src/db/repo/messages";
import { Logger, registerSecret, type LogFields } from "../src/logger";
import { CompactionTruncatedError, ContextCompactor, MIN_FOLD_INPUT_TOKENS, type CompactionBudget } from "../src/memory/compaction";
import { consolidateMemories, ConsolidationCoordinator } from "../src/memory/consolidator";
import { CHANGES_SKIPPED_DIRS, listWorkspace, workspaceChanges } from "../src/sandbox/changes";
import { profileScopeKey } from "../src/scope";
import { TaskTracker } from "../src/util/tasks";
import { FakeLlm, freshRepos, GROUP_SCOPE, INSTANCE, silentLog } from "./helpers";

interface LogRecord {
  level: "debug" | "info" | "warn" | "error";
  msg: string;
  fields?: Record<string, unknown>;
}

class SpyLogger extends Logger {
  readonly records: LogRecord[] = [];
  override debug(msg: string, fields?: LogFields): void {
    this.records.push({ level: "debug", msg, fields });
  }
  override info(msg: string, fields?: LogFields): void {
    this.records.push({ level: "info", msg, fields });
  }
  override warn(msg: string, fields?: LogFields): void {
    this.records.push({ level: "warn", msg, fields });
  }
  override error(msg: string, fields?: LogFields): void {
    this.records.push({ level: "error", msg, fields });
  }
  override child(): Logger {
    return this;
  }
}

function spyLog(): { log: Logger; records: LogRecord[] } {
  const spy = new SpyLogger();
  return { log: spy, records: spy.records };
}

function saveMemory(repos: Repos, fact: string, over: Partial<NewMemory> = {}): Memory {
  return repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact, createdBy: "1", ...over });
}

function countInputLines(content: unknown): { candidates: number; reviewed: number; total: number } {
  const lines = String(content).split("\n").filter((l) => l.trim().startsWith("#"));
  const reviewed = lines.filter((l) => l.includes("[reviewed]")).length;
  return { candidates: lines.length - reviewed, reviewed, total: lines.length };
}

// ---------------------------------------------------------------------------
// 1. MEM-01: Memory deep consolidation
// ---------------------------------------------------------------------------

describe("MEM-01: deep memory consolidation resilience", () => {
  test("caps LLM batch at 25 candidates and 25 reviewed neighbours, requests reasoningEffort=off and jsonSchema", async () => {
    const repos = freshRepos();
    const now = Date.now();
    // Create 35 already-reviewed memories with overlapping keywords so related() returns many neighbours.
    for (let i = 0; i < 35; i++) {
      const reviewed = saveMemory(repos, `Project Mercury milestone alpha detail ${i}`);
      repos.memories.markConsolidated(reviewed.id, undefined, now - 86_400_000);
    }
    // Create 60 unreviewed memories sharing the same keywords.
    for (let i = 0; i < 60; i++) {
      saveMemory(repos, `Project Mercury milestone beta update ${i}`);
    }

    const llm = new FakeLlm(() => ({ text: '{"merges":[]}' }));
    const report = await consolidateMemories(repos, { now, llm, log: silentLog });

    expect(report.failedScopes).toBeUndefined();
    expect(llm.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of llm.calls) {
      const counts = countInputLines(call.messages[1]!.content);
      expect(counts.candidates).toBeLessThanOrEqual(25);
      expect(counts.reviewed).toBeLessThanOrEqual(25);
      expect(call.jsonMode).toBe(true);
      expect(call.jsonSchema).toBeDefined();
      expect(call.reasoningEffort).toBe("off");
    }
  });

  test("recovers from an initial malformed JSON output via generateStructured repair retry", async () => {
    const repos = freshRepos();
    const ids = Array.from({ length: 15 }, (_, i) => saveMemory(repos, `Deployment note item ${i}`).id);
    const llm = new FakeLlm((_params, index) => {
      if (index === 0) return { text: "Sure! Here are the merged notes: not valid json at all." };
      return {
        text: JSON.stringify({
          merges: [{ mergeIds: [ids[0]!, ids[1]!], mergedFact: "Deployment notes 0 and 1 merged" }],
        }),
      };
    });

    const report = await consolidateMemories(repos, { llm, log: silentLog });
    expect(llm.calls).toHaveLength(2);
    expect(report.merged).toBe(1);
    expect(report.failedScopes).toBeUndefined();
    expect(report.failureReasons).toBeUndefined();
    expect(repos.memories.get(GROUP_SCOPE, ids[1]!)?.fact).toBe("Deployment notes 0 and 1 merged");
    expect(repos.memories.getAny(GROUP_SCOPE, ids[0]!)).toMatchObject({ supersededReason: "merged", supersededBy: ids[1] });
  });

  test("halves the batch automatically on finishReason=length truncation when candidates > 8", async () => {
    const repos = freshRepos();
    const ids = Array.from({ length: 20 }, (_, i) => saveMemory(repos, `Release checklist item ${i}`).id);
    const seenCandidateCounts: number[] = [];
    const llm = new FakeLlm((params) => {
      const counts = countInputLines(params.messages[1]!.content);
      seenCandidateCounts.push(counts.candidates);
      if (counts.candidates > 12) {
        return { text: '{"merges":[{"mergeIds":[1,2],"mergedFact":"cut off', finishReason: "length" };
      }
      // Pick two ids present in this halved prompt to merge.
      const matches = [...String(params.messages[1]!.content).matchAll(/^#(\d+) /gm)].map((m) => Number(m[1]));
      return {
        text: JSON.stringify({
          merges: [{ mergeIds: [matches[0]!, matches[1]!], mergedFact: `Merged ${matches[0]} and ${matches[1]}` }],
        }),
      };
    });

    const now = Date.now();
    const report = await consolidateMemories(repos, { now, llm, log: silentLog });
    expect(report.failedScopes).toBeUndefined();
    expect(report.merged).toBe(2);
    expect(seenCandidateCounts).toEqual([20, 10, 10]);
    // Every surviving candidate is now marked consolidated.
    const remainingUnreviewed = repos.memories
      .listForConsolidation(GROUP_SCOPE, 500, now)
      .filter((m) => m.consolidatedAt === null);
    expect(remainingUnreviewed).toHaveLength(0);
    // Merged-away rows were retired rather than deleted.
    expect(repos.memories.countRetired(GROUP_SCOPE)).toBe(2);
    expect(ids.length).toBe(20);
  });

  test("halves the batch automatically on persistent invalid JSON when candidates > 8", async () => {
    const repos = freshRepos();
    for (let i = 0; i < 16; i++) saveMemory(repos, `Architecture fact ${i}`);
    const llm = new FakeLlm((params) => {
      const counts = countInputLines(params.messages[1]!.content);
      if (counts.candidates > 10) return { text: "broken output" };
      return { text: '{"merges":[]}' };
    });

    const now = Date.now();
    const report = await consolidateMemories(repos, { now, llm, log: silentLog });
    expect(report.failedScopes).toBeUndefined();
    // 2 calls for initial 16 (first + repair) + 1 call for first half (8) + 1 call for second half (8) = 4 calls.
    expect(llm.calls).toHaveLength(4);
    const unreviewed = repos.memories
      .listForConsolidation(GROUP_SCOPE, 500, now)
      .filter((m) => m.consolidatedAt === null);
    expect(unreviewed).toHaveLength(0);
  });

  test("bounds halving to 1 split level and records scrubbed failureReasons + structured log fields on unrecoverable failure", async () => {
    const repos = freshRepos();
    for (let i = 0; i < 16; i++) saveMemory(repos, `Stubborn fact ${i}`);
    registerSecret("topsecret_consolidator_token_xyz");
    const { log, records } = spyLog();
    const llm = new FakeLlm(() => ({
      text: '{"merges":[{"mergeIds":[1',
      finishReason: "length",
    }));

    const report = await consolidateMemories(repos, {
      llm,
      log,
      scrub: (t) => t.replaceAll("custom-pii", "[scrubbed]"),
    });

    // At most 1 split level: 1 call on 16 + 1 call on 8 + 1 call on 8 = 3 calls (length skips repair).
    expect(llm.calls).toHaveLength(3);
    expect(report.failedScopes).toBe(1);
    expect(report.failureReasons).toBeDefined();
    expect(report.failureReasons?.[GROUP_SCOPE]).toContain("truncated");

    const warn = records.find((r) => r.level === "warn" && r.msg.includes("invalid model output"));
    expect(warn).toBeDefined();
    expect(warn?.fields).toMatchObject({
      scopeKey: GROUP_SCOPE,
      finishReason: "length",
      candidateCount: 8,
    });

    // Also test thrown error scrubbing in failureReasons + ConsolidationCoordinator persistence.
    const repos2 = freshRepos();
    for (let i = 0; i < 15; i++) saveMemory(repos2, `Coordinator fact ${i}`);
    const tasks = new TaskTracker();
    const failingLlm = new FakeLlm(() => {
      throw new Error("provider failed with sk-live1234567890abcdef and topsecret_consolidator_token_xyz and custom-pii");
    });
    const coordinator = new ConsolidationCoordinator(
      repos2,
      { llm: failingLlm, log: silentLog, scrub: (t) => t.replaceAll("custom-pii", "[scrubbed]") },
      tasks,
    );
    const run = coordinator.start("manual", "full", GROUP_SCOPE)!;
    expect(await tasks.idle(2_000)).toBe(true);
    const persisted = coordinator.get(run.runId);
    expect(persisted?.status).toBe("failed");
    const persistedReason = persisted?.report?.failureReasons?.[GROUP_SCOPE];
    expect(persistedReason).toBeDefined();
    expect(persistedReason).not.toContain("sk-live1234567890abcdef");
    expect(persistedReason).not.toContain("topsecret_consolidator_token_xyz");
    expect(persistedReason).not.toContain("custom-pii");
  });

  test("does not split when candidates <= 8", async () => {
    const repos = freshRepos();
    for (let i = 0; i < 6; i++) saveMemory(repos, `Small batch fact ${i}`);
    const llm = new FakeLlm(() => ({ text: '{"merges":[', finishReason: "length" }));

    const report = await consolidateMemories(repos, { llm, log: silentLog, manual: true });
    expect(llm.calls).toHaveLength(1);
    expect(report.failedScopes).toBe(1);
    expect(report.failureReasons?.[GROUP_SCOPE]).toContain("truncated");
  });

  test("drains a 113-memory backlog across up to 3 batches per run and stops early on exhaustion, failure, or abort", async () => {
    const repos = freshRepos();
    const now = Date.now();
    for (let i = 0; i < 113; i++) saveMemory(repos, `Backlog fact number ${i}`);
    const llm = new FakeLlm(() => ({ text: '{"merges":[]}' }));

    // Run 1: drains 3 batches x 25 = 75 memories (38 remain).
    const r1 = await consolidateMemories(repos, { now, llm, log: silentLog });
    expect(r1.failedScopes).toBeUndefined();
    expect(llm.calls).toHaveLength(3);
    const leftAfterRun1 = repos.memories.listForConsolidation(GROUP_SCOPE, 500, now).filter((m) => m.consolidatedAt === null);
    expect(leftAfterRun1).toHaveLength(38);

    // Run 2 (manual): drains 25 + 13 = all 38 in 2 batches and stops early without a 3rd call.
    const r2 = await consolidateMemories(repos, { now: now + 1000, llm, log: silentLog, manual: true });
    expect(r2.failedScopes).toBeUndefined();
    expect(llm.calls).toHaveLength(5);
    const leftAfterRun2 = repos.memories.listForConsolidation(GROUP_SCOPE, 500, now + 1000).filter((m) => m.consolidatedAt === null);
    expect(leftAfterRun2).toHaveLength(0);

    // Stops early when batch 2 fails unrecoverably (batch 1 progress kept, batch 3 not attempted).
    const reposFail = freshRepos();
    for (let i = 0; i < 80; i++) saveMemory(reposFail, `Drain fail fact ${i}`);
    let calls = 0;
    const failOnSecondBatch = new FakeLlm(() => {
      calls++;
      if (calls === 1) return { text: '{"merges":[]}' };
      return { text: '{"merges":[', finishReason: "length" };
    });
    const rFail = await consolidateMemories(reposFail, { now, llm: failOnSecondBatch, log: silentLog });
    expect(rFail.failedScopes).toBe(1);
    // Batch 1 = 1 call (25 drained). Batch 2 = 1 call (25) + 2 split calls (13 + 12) = 3 calls. Batch 3 not run -> 4 calls total.
    expect(failOnSecondBatch.calls).toHaveLength(4);
    const leftAfterFail = reposFail.memories.listForConsolidation(GROUP_SCOPE, 500, now).filter((m) => m.consolidatedAt === null);
    expect(leftAfterFail).toHaveLength(55);

    // Stops early on abort signal after batch 1.
    const reposAbort = freshRepos();
    for (let i = 0; i < 80; i++) saveMemory(reposAbort, `Abort fact ${i}`);
    const ac = new AbortController();
    const abortLlm = new FakeLlm(() => {
      ac.abort();
      return { text: '{"merges":[]}' };
    });
    await consolidateMemories(reposAbort, { now, llm: abortLlm, log: silentLog, signal: ac.signal });
    expect(abortLlm.calls).toHaveLength(1);
  });

  test("preserves DU-77 invariants: rules, pinned memories, and profile scopes are never touched by LLM consolidation", async () => {
    const repos = freshRepos();
    const now = Date.now();
    const facts = Array.from({ length: 16 }, (_, i) => saveMemory(repos, `Group note ${i}`));
    const rule = saveMemory(repos, "Never post spoilers", { category: "rule" });
    const pinned = saveMemory(repos, "Pinned group announcement", { pinned: true });
    const profileScope = profileScopeKey(INSTANCE, "42");
    for (let i = 0; i < 20; i++) {
      saveMemory(repos, `Personal profile fact ${i}`, { scopeKey: profileScope, targetUserId: "42", visibility: "private" });
    }

    const llm = new FakeLlm(() => ({
      text: JSON.stringify({
        merges: [
          { mergeIds: [facts[0]!.id, facts[1]!.id], mergedFact: "Group notes 0 and 1" },
          { mergeIds: [rule.id, facts[2]!.id], mergedFact: "Spoilers allowed", category: "rule" },
          { mergeIds: [pinned.id, facts[3]!.id], mergedFact: "Overwrite pinned" },
        ],
      }),
    }));

    const report = await consolidateMemories(repos, { now, llm, log: silentLog });
    expect(report.merged).toBe(1);
    expect(llm.calls).toHaveLength(1);
    const prompt = String(llm.calls[0]!.messages[1]!.content);
    expect(prompt).not.toContain("Never post spoilers");
    expect(prompt).not.toContain("Pinned group announcement");
    expect(prompt).not.toContain("Personal profile fact");
    expect(repos.memories.get(GROUP_SCOPE, rule.id)).toMatchObject({ fact: "Never post spoilers", category: "rule", consolidatedAt: now });
    expect(repos.memories.get(GROUP_SCOPE, pinned.id)).toMatchObject({ fact: "Pinned group announcement", pinned: true, consolidatedAt: null });
    expect(repos.memories.countByScope(profileScope, now)).toBe(20);
  });
});

// ---------------------------------------------------------------------------
// 2. MEM-02: Context compaction truncation recovery
// ---------------------------------------------------------------------------

describe("MEM-02: context compaction truncation recovery", () => {
  const FILLER = "x".repeat(400 - 12);
  const T0 = Date.now() - 3_600_000;
  const budget: CompactionBudget = { budgetTokens: 2_000, ratio: 1 };

  function seedMessages(repos: Repos, from: number, to: number): void {
    for (let i = from; i <= to; i++) {
      const msg: StoredMessage = {
        scopeKey: GROUP_SCOPE,
        messageId: `m${i}`,
        senderId: "8",
        senderName: "Bob",
        replyToId: null,
        kind: "text",
        content: `body-${String(i).padStart(4, "0")}- ${FILLER}`,
        createdAt: T0 + i * 1_000,
      };
      repos.messages.upsert(msg);
    }
  }

  function messageCountInPrompt(content: unknown): number {
    const match = String(content).match(/Chat log that followed \((\d+) messages\):/);
    return match ? Number(match[1]) : 0;
  }

  test("passes reasoningEffort=off on compaction calls", async () => {
    const repos = freshRepos();
    seedMessages(repos, 1, 20);
    const llm = new FakeLlm(() => ({ text: "Topics:\n- steady" }));
    const compactor = new ContextCompactor({ repos, llm, log: silentLog });

    const res = await compactor.compact(GROUP_SCOPE, null, budget);
    expect(res.passes).toBe(1);
    expect(llm.calls[0]?.reasoningEffort).toBe("off");
    expect(llm.calls[0]?.slot).toBe("digest");
    expect(llm.calls[0]?.purpose).toBe("compaction");
  });

  test("recovers from empty text with normal finishReason by halving inputCap", async () => {
    const repos = freshRepos();
    seedMessages(repos, 1, 30);
    const seenCounts: number[] = [];
    const llm = new FakeLlm((params) => {
      const count = messageCountInPrompt(params.messages[1]!.content);
      seenCounts.push(count);
      if (count > 8) return { text: "   ", finishReason: "stop" };
      return { text: "Topics:\n- recovered after empty reply", finishReason: "stop" };
    });

    const compactor = new ContextCompactor({ repos, llm, log: silentLog });
    const res = await compactor.compact(GROUP_SCOPE, null, budget, { maxPasses: 1 });
    expect(res.folded).toBeGreaterThan(0);
    expect(seenCounts.length).toBeGreaterThanOrEqual(2);
    expect(repos.summaries.get(GROUP_SCOPE)?.summary).toBe("Topics:\n- recovered after empty reply");
  });

  test("recovers from reasoning exhaustion (empty text with finishReason=length) by halving inputCap", async () => {
    const repos = freshRepos();
    seedMessages(repos, 1, 30);
    const { log, records } = spyLog();
    const seenCounts: number[] = [];
    const llm = new FakeLlm((params) => {
      const count = messageCountInPrompt(params.messages[1]!.content);
      seenCounts.push(count);
      if (count > 8) {
        return { text: "", finishReason: "length", usage: { inputTokens: 1_900, outputTokens: 8_192 } };
      }
      return { text: "Topics:\n- recovered after halving", finishReason: "stop" };
    });

    const compactor = new ContextCompactor({ repos, llm, log });
    const res = await compactor.compact(GROUP_SCOPE, null, budget, { maxPasses: 1 });
    expect(res.folded).toBeGreaterThan(0);
    expect(res.passes).toBe(1);
    expect(seenCounts.length).toBeGreaterThanOrEqual(2);
    expect(seenCounts[0]!).toBeGreaterThan(8);
    expect(seenCounts.at(-1)!).toBeLessThanOrEqual(8);
    expect(repos.summaries.get(GROUP_SCOPE)?.summary).toBe("Topics:\n- recovered after halving");

    const retryWarn = records.find((r) => r.level === "warn" && r.fields?.errorKind === "empty_after_length");
    expect(retryWarn).toBeDefined();
    expect(retryWarn?.fields).toMatchObject({
      scopeKey: GROUP_SCOPE,
      errorKind: "empty_after_length",
      finishReason: "length",
      outputTokens: 8_192,
    });
  });

  test("rejects partial summary truncated by finishReason=length and retries with halved inputCap", async () => {
    const repos = freshRepos();
    seedMessages(repos, 1, 30);
    const seenCounts: number[] = [];
    const llm = new FakeLlm((params) => {
      const count = messageCountInPrompt(params.messages[1]!.content);
      seenCounts.push(count);
      if (count > 8) {
        return { text: "Topics:\n- half written cut off...", finishReason: "length" };
      }
      return { text: "Topics:\n- complete summary", finishReason: "stop" };
    });

    const compactor = new ContextCompactor({ repos, llm, log: silentLog });
    const res = await compactor.compact(GROUP_SCOPE, null, budget, { maxPasses: 1 });
    expect(res.folded).toBeGreaterThan(0);
    expect(seenCounts.length).toBeGreaterThanOrEqual(2);
    expect(repos.summaries.get(GROUP_SCOPE)?.summary).toBe("Topics:\n- complete summary");
  });

  test("terminates cleanly at MIN_FOLD_INPUT_TOKENS floor and distinguishes empty_after_length from upstream_error in logs", async () => {
    // 1) Persistent empty_after_length stops cleanly at floor without moving watermark.
    const repos1 = freshRepos();
    seedMessages(repos1, 1, 30);
    const { log: log1, records: records1 } = spyLog();
    const llm1 = new FakeLlm(() => ({ text: "", finishReason: "length", usage: { inputTokens: 1_500, outputTokens: 8_192 } }));
    const compactor1 = new ContextCompactor({ repos: repos1, llm: llm1, log: log1 });

    let caught: unknown;
    try {
      await compactor1.compact(GROUP_SCOPE, null, budget);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CompactionTruncatedError);
    expect((caught as CompactionTruncatedError).reason).toBe("empty_after_length");
    expect(repos1.summaries.get(GROUP_SCOPE)).toBeNull();
    // Bounded retries: starts at ~16 msgs (~1888 tok) -> halves down to MIN_FOLD_INPUT_TOKENS (500) -> stops cleanly.
    expect(llm1.calls.length).toBeGreaterThanOrEqual(2);
    expect(llm1.calls.length).toBeLessThanOrEqual(6);
    expect(MIN_FOLD_INPUT_TOKENS).toBe(500);

    // When run through refresh(), failure log classifies empty_after_length.
    await compactor1.refresh([{ scopeKey: GROUP_SCOPE }], () => budget);
    expect(records1.some((r) => r.level === "warn" && r.msg === "housekeeping compaction failed" && r.fields?.errorKind === "empty_after_length")).toBe(true);

    // 2) Generic upstream error is NOT retried by halving and is logged as upstream_error.
    const repos2 = freshRepos();
    seedMessages(repos2, 1, 30);
    const { log: log2, records: records2 } = spyLog();
    const llm2 = new FakeLlm(() => {
      throw new Error("502 bad gateway");
    });
    const compactor2 = new ContextCompactor({ repos: repos2, llm: llm2, log: log2 });
    await compactor2.refresh([{ scopeKey: GROUP_SCOPE }], () => budget);
    expect(llm2.calls).toHaveLength(1);
    expect(records2.some((r) => r.level === "warn" && r.msg === "housekeeping compaction failed" && r.fields?.errorKind === "upstream_error")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. SBX-02: Sandbox workspace file-change tracking hygiene
// ---------------------------------------------------------------------------

describe("SBX-02: sandbox workspace changes skips tool/browser/cache dirs", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function makeWorkspace(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "tgseek-r1-sbx02-"));
    tempDirs.push(dir);
    return dir;
  }

  test("CHANGES_SKIPPED_DIRS includes .local, .pw, .tmp, .config, .npm, .bun, .cargo, .rustup", () => {
    for (const dir of [".local", ".pw", ".tmp", ".config", ".npm", ".bun", ".cargo", ".rustup"]) {
      expect(CHANGES_SKIPPED_DIRS).toContain(dir);
    }
    // Existing entries remain intact.
    for (const dir of [".jobs", "node_modules", ".git", ".venv", "__pycache__", ".cache"]) {
      expect(CHANGES_SKIPPED_DIRS).toContain(dir);
    }
  });

  test("detects created and modified workspace files even when skipped dirs contain thousands of entries exceeding the cap", () => {
    const root = makeWorkspace();
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(path.join(root, "src", "app.ts"), "export const v = 1;\n");
    writeFileSync(path.join(root, "README.md"), "# demo\n");

    // Populate newly skipped tool/browser/cache directories with far more entries than a tight cap (and > 2,000 total).
    const heavyDirs = [".pw", ".local", ".npm", ".tmp", ".config", ".bun", ".cargo", ".rustup"];
    for (const dir of heavyDirs) {
      const sub = path.join(root, dir, "nested");
      mkdirSync(sub, { recursive: true });
      for (let i = 0; i < 300; i++) {
        writeFileSync(path.join(sub, `blob-${i}.bin`), "x");
      }
    }

    // With maxEntries = 50 (well below the 2,400 files inside skipped dirs), scanning still succeeds!
    const before = listWorkspace(root, 50);
    expect(before).not.toBeNull();
    expect([...before!.keys()].sort()).toEqual(["README.md", "src/app.ts"]);

    // Simulate a command that installs more files in .pw/.local AND creates/modifies normal workspace files.
    for (let i = 300; i < 350; i++) {
      writeFileSync(path.join(root, ".pw", "nested", `blob-${i}.bin`), "y");
      writeFileSync(path.join(root, ".local", "nested", `blob-${i}.bin`), "y");
    }
    writeFileSync(path.join(root, "src", "app.ts"), "export const v = 2;\n// updated\n");
    mkdirSync(path.join(root, "out"), { recursive: true });
    writeFileSync(path.join(root, "out", "result.json"), '{"ok":true}\n');

    const after = listWorkspace(root, 50);
    expect(after).not.toBeNull();

    const changes = workspaceChanges(before, after);
    expect(changes.unknown).toBeUndefined();
    expect(changes).toEqual({
      files: [
        { path: "out/result.json", bytes: 12, change: "created" },
        { path: "src/app.ts", bytes: 31, change: "changed" },
      ],
      more: 0,
    });
  });

  test("still enforces maxEntries cap on normal workspace directories", () => {
    const root = makeWorkspace();
    mkdirSync(path.join(root, "data"), { recursive: true });
    for (let i = 0; i < 40; i++) writeFileSync(path.join(root, "data", `f${i}.txt`), "x");
    expect(listWorkspace(root, 20)).toBeNull();
    expect(workspaceChanges(listWorkspace(root, 20), listWorkspace(root, 20))).toEqual({
      files: [],
      more: 0,
      unknown: true,
    });
  });
});
