/**
 * W0-2 regressions: learning loop stop-bleeding (INT-03, INT-04, INT-05, INT-07)
 * and vector indexing queue protection (INT-08).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { LESSON_CAPS } from "../src/db/repo/lessons";
import type { AgentTrace } from "../src/db/repo/traces";
import {
  LESSON_CORRECTED_LIMIT, LessonStore, type LessonCandidate, type ProposeContext,
} from "../src/learning/lessons";
import { LEARNING_PASS_PROMPT, LearningPipeline, type FinishedTurn } from "../src/learning/pipeline";
import { evidenceGroups, REFLECTION_PROMPT } from "../src/learning/reflection";
import { reachFor, type LessonAuthor } from "../src/learning/safety";
import { contradicted } from "../src/learning/text";
import { BudgetExhaustedError } from "../src/llm/budget";
import type { AutoExtractResult } from "../src/memory/auto-extract";
import { MemoryIndexer, type MemoryEmbedder } from "../src/memory/search";
import { EmbeddingIndexer } from "../src/memory/semantic";
import type { LearnMode } from "../src/settings";
import { TaskTracker } from "../src/util/tasks";
import { freshRepos, GROUP_SCOPE, groupScope, makePort, makeServices, OWNER_DM, OWNER_ID, silentLog, toolCtx } from "./helpers";
import { closeAll, DAY, flush, HOUR, learningWorld, ledgerSetup, MIN, outcome, scriptedLlm, T0 } from "./learning-helpers";

const cleanup: Array<() => void> = [];
afterEach(() => {
  closeAll();
  while (cleanup.length) cleanup.pop()!();
});

const OWNER: LessonAuthor = { origin: "owner", scopeKey: OWNER_DM, userId: OWNER_ID };
const MEMBER: LessonAuthor = { origin: "member", scopeKey: GROUP_SCOPE, userId: "7" };
const OTHER_SCOPE = groupScope("-100999");

const ctx = (author: LessonAuthor = OWNER, over: Partial<ProposeContext> = {}): ProposeContext => ({
  author, source: "turn", eventSource: "turn", evidence: { turnId: "t1", turns: ["t1"] }, ...over,
});
const cand = (text: string, over: Partial<LessonCandidate> = {}): LessonCandidate => ({
  text, about: "general", basis: "correction", ...over,
});

function chatBudgetError(scopeKey: string): BudgetExhaustedError {
  return new BudgetExhaustedError({
    kind: "chat", subject: scopeKey, limit: { tokens: 100, usd: 0 }, spent: { tokens: 100, costMicroUsd: 0 },
  });
}

function agentTrace(id: number, over: Partial<AgentTrace> = {}): AgentTrace {
  return {
    id, scopeKey: OWNER_DM, callerIsOwner: true, kind: "tool_error", summary: `trace ${id}`, toolName: "web_fetch",
    ok: false, turnId: null, callerId: OWNER_ID, origin: "autonomous", createdAt: T0, ...over,
  };
}

// ---------------------------------------------------------------------------
// INT-03: Relevance floor, autonomous semantic matching, collective punishment,
//         retirement bar, softened tool-changed wipe

describe("INT-03: forTurn() relevance floor & autonomous semantic matching", () => {
  test("does not blindly inject unrelated learned lessons and does not mark them used", () => {
    const w = learningWorld();
    const g1 = w.repos.lessons.add({ kind: "global", scopeKey: "global", text: "Convert currencies using the daily ECB exchange rate", origin: "owner", source: "turn", confidence: 0.9 }).lesson;
    const g2 = w.repos.lessons.add({ kind: "global", scopeKey: "global", text: "Export invoice spreadsheets with UTF-8 BOM", origin: "owner", source: "reflection", confidence: 0.85 }).lesson;
    const t1 = w.repos.lessons.add({ kind: "tool", scopeKey: "global", subject: "web_fetch", text: "Pass the full https URL when scraping vendor docs", origin: "owner", source: "turn", confidence: 0.9 }).lesson;

    const unrelated = w.learning.lessons.forTurn({
      scopeKey: OWNER_DM, callerId: OWNER_ID, includeGlobal: true,
      query: "good morning, how is the weather in Tokyo?", tools: ["web_fetch"], now: T0 + 10,
    });
    expect(unrelated).toEqual({ ids: [], section: null });
    for (const id of [g1.id, g2.id, t1.id]) {
      expect(w.repos.lessons.get(id)).toMatchObject({ useCount: 0, lastUsedAt: null });
    }

    const empty = w.learning.lessons.forTurn({
      scopeKey: OWNER_DM, callerId: OWNER_ID, includeGlobal: true, query: "", tools: ["web_fetch"], now: T0 + 20,
    });
    expect(empty).toEqual({ ids: [], section: null });
  });

  test("injects learned lessons that match lexically, semantically, or by named tool while skipping unrelated ones", () => {
    const w = learningWorld();
    const lex = w.repos.lessons.add({ kind: "global", scopeKey: "global", text: "Convert currencies using the daily ECB rate", origin: "owner", source: "turn", confidence: 0.7 }).lesson;
    const sem = w.repos.lessons.add({ kind: "global", scopeKey: "global", text: "Announce deploys in the release channel first", origin: "owner", source: "turn", confidence: 0.7 }).lesson;
    const named = w.repos.lessons.add({ kind: "tool", scopeKey: "global", subject: "web_fetch", text: "Retry timeouts with exponential backoff", origin: "owner", source: "turn", confidence: 0.7 }).lesson;
    const noise = w.repos.lessons.add({ kind: "global", scopeKey: "global", text: "Format baking recipes in grams", origin: "owner", source: "turn", confidence: 0.95 }).lesson;

    const picked = w.learning.lessons.forTurn({
      scopeKey: OWNER_DM, callerId: OWNER_ID, includeGlobal: true,
      query: "convert currencies and run web_fetch",
      tools: ["web_fetch"],
      semantic: new Map([[sem.id, 0.88]]),
      now: T0 + 30,
    });
    expect(picked.ids).toContain(lex.id);
    expect(picked.ids).toContain(sem.id);
    expect(picked.ids).toContain(named.id);
    expect(picked.ids).not.toContain(noise.id);
    expect(w.repos.lessons.get(noise.id)!.useCount).toBe(0);
  });

  test("keeps operator-authored (admin/file) lessons eligible under a bounded cap even without a query match", () => {
    const w = learningWorld();
    const admins = Array.from({ length: 5 }, (_, i) =>
      w.repos.lessons.add({ kind: "global", scopeKey: "global", text: `Standing operator rule number ${i}`, origin: "owner", source: i % 2 ? "file" : "admin", confidence: 0.9 }).lesson);
    const learned = w.repos.lessons.add({ kind: "global", scopeKey: "global", text: "Unrelated learned gardening advice", origin: "owner", source: "turn", confidence: 0.95 }).lesson;

    const picked = w.learning.lessons.forTurn({
      scopeKey: OWNER_DM, callerId: OWNER_ID, includeGlobal: true,
      query: "check server uptime", now: T0 + 40,
    });
    expect(picked.ids.length).toBeGreaterThan(0);
    expect(picked.ids.length).toBeLessThanOrEqual(3);
    expect(picked.ids.every((id) => admins.some((a) => a.id === id))).toBe(true);
    expect(picked.ids).not.toContain(learned.id);
  });

  test("autonomousLessons passes semantic similarities into forTurn() (explicit and via lessonSimilarities)", async () => {
    let lookedUp = 0;
    const semMap = new Map<number, number>();
    const w = learningWorld({
      similarities: async (candidates, query) => {
        lookedUp++;
        const out = new Map<number, number>();
        if (query.includes("publish")) {
          for (const l of candidates) if (l.text.includes("deploy")) out.set(l.id, 0.91);
        }
        return out;
      },
    });
    const { port, channels } = makePort(w.repos);
    const services = makeServices(w.repos, port, { channels });
    const deploy = w.repos.lessons.add({ kind: "global", scopeKey: "global", text: "Announce every deploy in the channel", origin: "owner", source: "turn", confidence: 0.8 }).lesson;
    const unrelated = w.repos.lessons.add({ kind: "global", scopeKey: "global", text: "Format baking recipes in grams", origin: "owner", source: "turn", confidence: 0.9 }).lesson;
    semMap.set(deploy.id, 0.91);

    // Explicit semantic map reaches forTurn immediately.
    const direct = w.learning.autonomousLessons(toolCtx(services), "publish the release", semMap);
    expect(direct).toContain("Announce every deploy");
    expect(direct).not.toContain("baking recipes");

    // Async helper (and cache warm-up for repeated sync autonomous runs) resolves lessonSimilarities.
    const asyncSection = await w.learning.autonomousLessonsAsync(toolCtx(services), "publish weekly build");
    expect(lookedUp).toBe(1);
    expect(asyncSection).toContain("Announce every deploy");
    expect(asyncSection).not.toContain("baking recipes");
    // Subsequent sync call with the same query reuses the cached semantic map without needing another await.
    const cachedSync = w.learning.autonomousLessons(toolCtx(services), "publish weekly build");
    expect(cachedSync).toContain("Announce every deploy");
    expect(cachedSync).not.toContain("baking recipes");
    expect(w.repos.lessons.get(unrelated.id)!.useCount).toBe(0);
  });
});

describe("INT-03: no blanket collective punishment on corrections, retries or rephrases", () => {
  const EMPTY_EXTRACT: AutoExtractResult = { saved: [], updated: [], superseded: 0, duplicates: 0, pending: 0, correction: null, praise: false, remember: false };

  function pipelineHarness() {
    const s = ledgerSetup({ actions: false });
    const settings = { factLearningMode: "auto" as LearnMode, lessonLearningMode: "auto" as LearnMode, reflectionEnabled: true };
    const lessons = new LessonStore({ repos: s.repos, ledger: s.ledger, mode: () => settings.lessonLearningMode, toolExists: () => true, log: silentLog, now: s.clock.now });
    const extract = { next: {} as Partial<AutoExtractResult> };
    const autoExtract = { eligible: () => null, extract: async () => ({ ...EMPTY_EXTRACT, ...extract.next }) };
    const llm = scriptedLlm((system) => (system === LEARNING_PASS_PROMPT ? { lessons: [] } : new Error("unexpected")));
    const tasks = new TaskTracker();
    const pipeline = new LearningPipeline({
      repos: s.repos, llm, slotAvailable: () => true, autoExtract, lessons,
      budget: { allow: () => true }, settings: () => settings, tasks, log: silentLog, now: s.clock.now,
    });
    let seq = 0;
    const mkTurn = (over: Partial<FinishedTurn> = {}): FinishedTurn => {
      seq++;
      const startedAt = over.startedAt ?? s.clock.t;
      return {
        turnId: `t${seq}`, scopeKey: OWNER_DM, laneKey: OWNER_DM, messageId: `m${seq}`, callerId: OWNER_ID,
        callerIsOwner: true, callerCanManage: true, isOwnerDm: true, wake: "dm", status: "ok",
        userText: "Check the invoice report", reply: "Done.", toolRuns: [], hitLimit: false, guardFired: false,
        lessonIds: [], skillIds: [], replyMessageIds: [`r${seq}`], startedAt, endedAt: startedAt + 1_000, learningEnabled: true, ...over,
      };
    };
    const add = (text: string, kind: "global" | "tool" = "global", subject = "") =>
      s.repos.lessons.add({ kind, scopeKey: "global", subject, text, origin: "owner", source: "turn", confidence: 0.8 }).lesson;
    return { ...s, extract, pipeline, mkTurn, add };
  }

  test("correction only penalizes overlapping carried lessons and spares unrelated ones", async () => {
    const h = pipelineHarness();
    const matched = h.add("Read the commit log when writing release notes");
    const failedTool = h.add("Pass strict timeout when querying external APIs", "tool", "web_fetch");
    const unrelated = Array.from({ length: 6 }, (_, i) => h.add(`Unrelated guidance number ${i} about cooking pasta`));
    const allIds = [matched.id, failedTool.id, ...unrelated.map((l) => l.id)];

    const first = h.mkTurn({ lessonIds: allIds, toolRuns: [{ name: "web_fetch", isError: true }] });
    h.repos.sessionEvents.append({ scopeKey: first.scopeKey, laneKey: first.laneKey, turnId: first.turnId, callerId: OWNER_ID, seq: 0, kind: "user", content: first.userText, createdAt: first.startedAt });
    h.repos.sessionEvents.append({ scopeKey: first.scopeKey, laneKey: first.laneKey, turnId: first.turnId, callerId: OWNER_ID, seq: 1, kind: "tool_result", toolName: "web_fetch", content: "timeout", meta: { isError: true }, createdAt: first.startedAt });
    h.pipeline.turnEnded({ ...first, wake: "random" });

    h.clock.advance(MIN);
    h.extract.next = { correction: "Use the changelog, not the commit log" };
    const second = h.mkTurn({ userText: "No, use the changelog instead of the commit log" });
    h.pipeline.turnEnded({ ...second, wake: "random" });
    await h.pipeline.learn(second, h.repos.outcomes.previousInLane(second.laneKey, second.startedAt, second.turnId), false);

    expect(h.repos.lessons.get(matched.id)).toMatchObject({ correctedCount: 1, confidence: expect.closeTo(0.7, 5) });
    expect(h.repos.lessons.get(failedTool.id)).toMatchObject({ correctedCount: 1, confidence: expect.closeTo(0.7, 5) });
    for (const l of unrelated) {
      expect(h.repos.lessons.get(l.id)).toMatchObject({ correctedCount: 0, confidence: expect.closeTo(0.8, 5) });
    }
  });

  test("general phrasing correction with zero overlap records feedback without penalizing unrelated lessons", async () => {
    const h = pipelineHarness();
    const lessons = [h.add("Quote dates in ISO format"), h.add("Pass full URLs to web_fetch", "tool", "web_fetch")];
    const first = h.mkTurn({ lessonIds: lessons.map((l) => l.id) });
    h.pipeline.turnEnded({ ...first, wake: "random" });

    h.clock.advance(MIN);
    h.extract.next = { correction: "Be a bit warmer in tone" };
    const second = h.mkTurn({ userText: "Please sound a bit friendlier next time" });
    h.pipeline.turnEnded({ ...second, wake: "random" });
    await h.pipeline.learn(second, h.repos.outcomes.previousInLane(second.laneKey, second.startedAt, second.turnId), false);

    expect(h.repos.outcomes.get(first.turnId)).toMatchObject({ feedback: -1, feedbackSource: "message" });
    expect(h.repos.traces.recent({ limit: 10 }).some((t) => t.turnId === first.turnId && t.kind === "correction")).toBe(true);
    for (const l of lessons) {
      expect(h.repos.lessons.get(l.id)).toMatchObject({ correctedCount: 0, confidence: expect.closeTo(0.8, 5) });
    }
  });

  test("bare /retry records retry signal without mass-penalizing unrelated carried lessons", () => {
    const h = pipelineHarness();
    const lessons = [h.add("Quote dates in ISO format"), h.add("Use metric units in tables")];
    const first = h.mkTurn({ userText: "Summarize today's standup notes", lessonIds: lessons.map((l) => l.id) });
    h.repos.sessionEvents.append({ scopeKey: first.scopeKey, laneKey: first.laneKey, turnId: first.turnId, callerId: OWNER_ID, seq: 0, kind: "user", content: first.userText, createdAt: first.startedAt });
    h.pipeline.turnEnded({ ...first, wake: "random" });

    h.clock.advance(MIN);
    const retried = h.mkTurn({ retryTurnId: first.turnId, userText: first.userText });
    h.pipeline.turnEnded({ ...retried, wake: "random" });

    expect(h.repos.outcomes.get(first.turnId)?.retried).toBe(true);
    for (const l of lessons) {
      expect(h.repos.lessons.get(l.id)).toMatchObject({ correctedCount: 0, confidence: expect.closeTo(0.8, 5) });
    }
  });

  test("implicit rephrase and multi-lesson dislike only penalize overlapping or failed-tool lessons", () => {
    const h = pipelineHarness();
    const matched = h.add("Reset router credentials before factory restore");
    const unrelated = h.add("Quote dates in ISO format");
    const first = h.mkTurn({ userText: "How do I reset my router password", lessonIds: [matched.id, unrelated.id], replyMessageIds: ["r-multi"] });
    h.repos.sessionEvents.append({ scopeKey: first.scopeKey, laneKey: first.laneKey, turnId: first.turnId, callerId: OWNER_ID, seq: 0, kind: "user", content: first.userText, createdAt: first.startedAt });
    h.pipeline.turnEnded({ ...first, wake: "random" });

    h.clock.advance(MIN);
    const rephrase = h.mkTurn({ userText: "how can I reset the router password?" });
    h.pipeline.turnEnded({ ...rephrase, wake: "random" });

    expect(h.repos.outcomes.get(first.turnId)?.retried).toBe(true);
    expect(h.repos.lessons.get(matched.id)?.correctedCount).toBe(1);
    expect(h.repos.lessons.get(unrelated.id)?.correctedCount).toBe(0);

    // Multi-lesson dislike also spares unrelated lessons.
    expect(h.pipeline.onReaction({ scopeKey: OWNER_DM, messageId: "r-multi", userId: OWNER_ID, byOwner: true, added: ["👎"], removed: [] })).toBe(true);
    expect(h.repos.lessons.get(matched.id)).toMatchObject({ correctedCount: 1, confidence: expect.closeTo(0.7, 5) });
    expect(h.repos.lessons.get(unrelated.id)).toMatchObject({ correctedCount: 0, confidence: expect.closeTo(0.8, 5) });
  });
});

describe("INT-03: raised retirement bar & softened tool-changed wipe", () => {
  test("LESSON_CORRECTED_LIMIT is 3 and requires correctedCount > praisedCount * 2", () => {
    expect(LESSON_CORRECTED_LIMIT).toBe(3);
    const w = learningWorld();
    const twoBad = w.repos.lessons.add({ kind: "global", scopeKey: "global", text: "Two corrections only", origin: "owner", source: "turn", createdAt: T0 }).lesson;
    const workhorse = w.repos.lessons.add({ kind: "global", scopeKey: "global", text: "Workhorse with four bad and two good", origin: "owner", source: "turn", createdAt: T0 }).lesson;
    const failed = w.repos.lessons.add({ kind: "global", scopeKey: "global", text: "Five bad and two good", origin: "owner", source: "turn", createdAt: T0 }).lesson;
    const threeBad = w.repos.lessons.add({ kind: "global", scopeKey: "global", text: "Three bad and zero good", origin: "owner", source: "turn", createdAt: T0 }).lesson;

    for (let i = 0; i < 2; i++) w.repos.lessons.recordFeedback([twoBad.id], -1);
    for (let i = 0; i < 4; i++) w.repos.lessons.recordFeedback([workhorse.id], -1);
    for (let i = 0; i < 2; i++) w.repos.lessons.recordFeedback([workhorse.id], 1);
    for (let i = 0; i < 5; i++) w.repos.lessons.recordFeedback([failed.id], -1);
    for (let i = 0; i < 2; i++) w.repos.lessons.recordFeedback([failed.id], 1);
    for (let i = 0; i < 3; i++) w.repos.lessons.recordFeedback([threeBad.id], -1);

    expect(w.learning.lessons.care(T0 + DAY).retired).toBe(2);
    expect(w.repos.lessons.get(twoBad.id)).not.toBeNull();
    expect(w.repos.lessons.get(workhorse.id)).not.toBeNull();
    expect(w.repos.lessons.getAny(failed.id)?.retiredReason).toBe("corrected");
    expect(w.repos.lessons.getAny(threeBad.id)?.retiredReason).toBe("corrected");
  });

  test("additive tool schema change preserves proven used/praised lessons and retires unproven or struggling ones; removed tool retires all", () => {
    const w = learningWorld();
    const proven = w.repos.lessons.add({ kind: "tool", scopeKey: "global", subject: "web_fetch", text: "Always pass full https URLs", origin: "owner", source: "turn", subjectVersion: "v1", createdAt: T0 }).lesson;
    const unused = w.repos.lessons.add({ kind: "tool", scopeKey: "global", subject: "web_fetch", text: "Prefer text view on static pages", origin: "owner", source: "turn", subjectVersion: "v1", createdAt: T0 }).lesson;
    const struggling = w.repos.lessons.add({ kind: "tool", scopeKey: "global", subject: "web_fetch", text: "Follow five redirects max", origin: "owner", source: "turn", subjectVersion: "v1", createdAt: T0 }).lesson;

    w.repos.lessons.markUsed([proven.id, struggling.id], T0 + HOUR);
    w.repos.lessons.recordFeedback([proven.id], 1);
    w.repos.lessons.recordFeedback([struggling.id], -1);

    // Schema version changes while tool still exists: keep proven, retire unused & struggling.
    w.toolVersions.set("web_fetch", "v2");
    const pass1 = w.learning.lessons.care(T0 + 2 * HOUR);
    expect(pass1).toEqual({ retired: 2, stamped: 1 });
    expect(w.repos.lessons.get(proven.id)).toMatchObject({ subjectVersion: "v2", retiredAt: null });
    expect(w.repos.lessons.getAny(unused.id)?.retiredReason).toBe("tool-changed");
    expect(w.repos.lessons.getAny(struggling.id)?.retiredReason).toBe("tool-changed");

    // When the tool is actually removed, even the proven lesson retires after TOOL_GONE_MS.
    w.tools.delete("web_fetch");
    expect(w.learning.lessons.care(T0 + 3 * HOUR).retired).toBe(0);
    expect(w.learning.lessons.care(T0 + 24 * HOUR).retired).toBe(1);
    expect(w.repos.lessons.getAny(proven.id)?.retiredReason).toBe("tool-changed");
  });
});

// ---------------------------------------------------------------------------
// INT-04: Tool lesson cap 20, lexical overlap dedup fallback, useCount eviction

describe("INT-04: tool lesson cap, lexical overlap dedup fallback & useCount eviction", () => {
  test("LESSON_CAPS.tool is 20 and eviction prefers unused/lowest useCount & oldest lastUsedAt first", () => {
    expect(LESSON_CAPS.tool).toBe(20);
    const w = learningWorld();
    const addTool = (text: string, confidence: number, at: number) =>
      w.repos.lessons.add({ kind: "tool", scopeKey: "global", subject: "web_fetch", text, origin: "owner", source: "turn", confidence, createdAt: at }).lesson;

    const heavilyUsedLowConf = addTool("Workhorse lesson used often", 0.4, T0 + 1);
    const usedOld = addTool("Used once long ago", 0.9, T0 + 2);
    const usedRecent = addTool("Used once recently", 0.5, T0 + 3);
    const unusedHighConf = addTool("Never used high confidence", 0.95, T0 + 4);
    for (let i = 0; i < 16; i++) addTool(`Distinct tool guidance item ${i} with unique keyword_${i}`, 0.85, T0 + 10 + i);

    for (let i = 0; i < 5; i++) w.repos.lessons.markUsed([heavilyUsedLowConf.id], T0 + 100 + i);
    w.repos.lessons.markUsed([usedOld.id], T0 + 50);
    w.repos.lessons.markUsed([usedRecent.id], T0 + 200);
    for (const l of w.repos.lessons.live({ kind: "tool", scopeKey: "global", subject: "web_fetch" })) {
      if (l.id !== unusedHighConf.id && l.useCount === 0) {
        w.repos.lessons.markUsed([l.id], T0 + 300);
        w.repos.lessons.markUsed([l.id], T0 + 301);
      }
    }

    expect(w.repos.lessons.count({ kind: "tool", scopeKey: "global", subject: "web_fetch" })).toBe(20);
    // 21st evicts the unused high-confidence lesson, NOT the heavily-used lower-confidence workhorse.
    const ev1 = w.repos.lessons.add({ kind: "tool", scopeKey: "global", subject: "web_fetch", text: "Brand new tool guidance alpha", origin: "owner", source: "turn", createdAt: T0 + 400 });
    expect(ev1.evicted?.id).toBe(unusedHighConf.id);
    expect(w.repos.lessons.get(heavilyUsedLowConf.id)).not.toBeNull();
    // Mark the newly added lesson as used twice, then 22nd evicts usedOld (lowest useCount=1 & oldest lastUsedAt) before usedRecent.
    w.repos.lessons.markUsed([ev1.lesson.id], T0 + 401);
    w.repos.lessons.markUsed([ev1.lesson.id], T0 + 402);
    const ev2 = w.repos.lessons.add({ kind: "tool", scopeKey: "global", subject: "web_fetch", text: "Brand new tool guidance beta", origin: "owner", source: "turn", createdAt: T0 + 500 });
    expect(ev2.evicted?.id).toBe(usedOld.id);
    expect(w.repos.lessons.get(usedRecent.id)).not.toBeNull();
  });

  test("lexical overlap >= 0.75 fallback deduplicates when nearId is unavailable instead of evicting at cap", () => {
    const w = learningWorld();
    const base = w.learning.lessons.propose(cand("Pass full https URL to web_fetch", { about: "tool", subject: "web_fetch" }), ctx());
    expect(base.status).toBe("added");
    const baseId = base.status !== "refused" ? base.lesson!.id : 0;

    // Fill remaining 19 slots with completely distinct lessons.
    const topics = [
      "Retry DNS timeouts twice", "Respect robots directives carefully", "Decode GBK bodies explicitly",
      "Strip tracking query parameters", "Avoid downloading binary archives", "Check content length headers",
      "Cache immutable release pages", "Handle redirect loops gracefully", "Validate TLS certificate chains",
      "Limit concurrent host connections", "Preserve canonical link targets", "Extract main article paragraphs",
      "Skip login wall interstitials", "Normalize trailing slashes first", "Inspect status codes before parsing",
      "Convert relative image sources", "Prefer plain markdown feeds", "Verify JSON MIME responses",
      "Truncate oversized HTML tables",
    ];
    for (const topic of topics) {
      const r = w.learning.lessons.propose(cand(topic, { about: "tool", subject: "web_fetch" }), ctx());
      expect(r.status).toBe("added");
    }
    expect(w.repos.lessons.count({ kind: "tool", scopeKey: "global", subject: "web_fetch" })).toBe(20);

    // Near-duplicate with low Jaccard (<0.7) but high overlap (>=0.75) and NO nearId: reinforces base, evicts nothing!
    const dup = w.learning.lessons.propose(
      cand("Always pass full https URL to web_fetch whenever scraping external documentation portals", { about: "tool", subject: "web_fetch" }),
      ctx(),
    );
    expect(dup.status).toBe("reinforced");
    expect(dup.status !== "refused" && dup.lesson!.id).toBe(baseId);
    expect(w.repos.lessons.list({ retired: true })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// INT-05: ReflectionService blind spots (SHOWN_LESSONS=200, owner-autonomous)
//         and strengthened contradicted()

describe("INT-05: ReflectionService blind spots & clause-level contradicted()", () => {
  test("reflection sees >60 live global/tool lessons (SHOWN_LESSONS raised to 200)", async () => {
    const seen: string[] = [];
    const w = learningWorld({
      respond: (system, input) => {
        if (system !== REFLECTION_PROMPT) return new Error("unexpected");
        seen.push(input);
        return { lessons: [], retire: [], preferences: [], skillProposals: [] };
      },
    });
    for (let i = 1; i <= 110; i++) {
      const tag = String(i).padStart(3, "0");
      w.repos.lessons.add({ kind: "global", scopeKey: "global", text: `Global operational rule marker_${tag}`, origin: "owner", source: "turn", createdAt: T0 - DAY + i });
    }
    w.repos.traces.record({ scopeKey: OWNER_DM, callerIsOwner: true, callerId: OWNER_ID, origin: "owner", kind: "correction", summary: "Fix formatting", ok: false, createdAt: T0 - HOUR });
    await w.learning.reflection.run();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("marker_001");
    expect(seen[0]).toContain("marker_110");
  });

  test("evidenceGroups creates owner-autonomous only for owner non-event autonomous traces with callerId", () => {
    const groups = evidenceGroups([
      agentTrace(1, { origin: "autonomous", callerIsOwner: true, callerId: OWNER_ID }),
      agentTrace(2, { origin: "autonomous", callerIsOwner: false, callerId: OWNER_ID }), // event wakeup or non-owner
      agentTrace(3, { origin: "autonomous", callerIsOwner: true, callerId: null }), // console/anonymous
      agentTrace(4, { origin: "untrusted", callerIsOwner: true, callerId: OWNER_ID }),
    ], 0);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ kind: "owner-autonomous", scopeKey: OWNER_DM, callerId: OWNER_ID, fresh: 1, signals: 1 });
    expect(groups[0]!.traces.map((t) => t.id)).toEqual([1]);
  });

  test("owner-autonomous reflection verifies live via verifyAutonomousAuthor and strictly proposes pending owner-chat (never auto-applied)", async () => {
    const w = learningWorld({
      settings: { lessonLearningMode: "auto", learningMode: "auto" },
      respond: (system) => {
        if (system !== REFLECTION_PROMPT) return new Error("unexpected");
        return {
          lessons: [{ text: "Retry web_fetch once with a shorter timeout on 504", about: "tool", subject: "web_fetch", evidence: [1] }],
          retire: [{ id: 1, reason: "should never retire from autonomous" }],
          preferences: [{ text: "Always speak Spanish", evidence: [1] }],
          skillProposals: [],
        };
      },
    });
    const stop = w.learning.start();
    const existing = w.repos.lessons.add({ kind: "global", scopeKey: "global", text: "Existing global rule", origin: "owner", source: "turn", createdAt: T0 - DAY }).lesson;
    const t = w.repos.traces.record({
      scopeKey: OWNER_DM, callerIsOwner: true, callerId: OWNER_ID, origin: "autonomous", turnId: "auto-1",
      kind: "tool_error", toolName: "web_fetch", summary: "504 gateway timeout", ok: false, createdAt: T0 - HOUR,
    })!;
    w.repos.outcomes.record(outcome({
      turnId: "auto-1", scopeKey: OWNER_DM, laneKey: "job:1", callerId: OWNER_ID, origin: "autonomous",
      runKind: "job", creatorUserId: OWNER_ID, creatorOrigin: "owner",
    }));

    const report = await w.learning.reflection.run();
    expect(report).toMatchObject({ groups: 1, lessonsAdded: 0, lessonsUpdated: 0, lessonsRetired: 0, pending: 1, preferences: 0 });
    // Even in lessonLearningMode=auto, nothing was auto-applied or retired!
    expect(w.repos.lessons.list({ retired: false }).map((l) => l.id)).toEqual([existing.id]);
    const pending = w.repos.learningEvents.list({ status: "pending" });
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ kind: "lesson", action: "add", status: "pending", origin: "owner", source: "autonomous", evidence: { traces: [t.id] } });
    // Sent to owner DM for confirmation.
    await flush();
    expect(w.sent.some((m) => m.scopeKey === OWNER_DM)).toBe(true);
    stop();
  });

  test("owner-autonomous reflection drops traces when owner lost ownership or turn outcome is an untrusted event run", async () => {
    const w = learningWorld({
      respond: () => ({ lessons: [{ text: "Should never be proposed", about: "general", evidence: [1, 2] }], retire: [], preferences: [], skillProposals: [] }),
    });
    // Event-triggered outcome masquerading with autonomous trace: must be dropped!
    w.repos.traces.record({
      scopeKey: OWNER_DM, callerIsOwner: true, callerId: OWNER_ID, origin: "autonomous", turnId: "ev-1",
      kind: "tool_error", toolName: "web_fetch", summary: "504 timeout", ok: false, createdAt: T0 - HOUR,
    });
    w.repos.outcomes.record(outcome({
      turnId: "ev-1", scopeKey: OWNER_DM, laneKey: "goal:1", callerId: OWNER_ID, origin: "untrusted",
      runKind: "goal", creatorUserId: OWNER_ID, creatorOrigin: "owner",
    }));
    // Revoked former owner on another userId: not in owners directory!
    w.repos.traces.record({
      scopeKey: OWNER_DM, callerIsOwner: true, callerId: "former-owner", origin: "autonomous", turnId: "revoked-1",
      kind: "tool_error", toolName: "web_fetch", summary: "504 timeout", ok: false, createdAt: T0 - HOUR,
    });
    w.repos.outcomes.record(outcome({
      turnId: "revoked-1", scopeKey: OWNER_DM, laneKey: "job:2", callerId: "former-owner", origin: "autonomous",
      runKind: "job", creatorUserId: "former-owner", creatorOrigin: "owner",
    }));

    const report = await w.learning.reflection.run();
    expect(report).toMatchObject({ groups: 0, skipped: "no-traces", pending: 0 });
    expect(w.llm.calls).toEqual([]);
    expect(w.repos.learningEvents.list({ status: "pending" })).toEqual([]);
  });

  test("contradicted() catches conflicting advice embedded inside longer sentences without cross-clause taint", () => {
    expect(
      contradicted(
        "When answering casual questions in group chats, always use emoji in replies to sound friendly",
        ["Never use emoji in replies"],
      ),
    ).toBe("Never use emoji in replies");

    expect(
      contradicted(
        "Always include raw stack traces in summaries when debugging server errors",
        ["Never include raw stack traces in summaries."],
      ),
    ).toBe("Never include raw stack traces in summaries.");

    expect(
      contradicted(
        "写示例时一定要在代码里加多余的注释方便新手理解",
        ["回复时请保持简洁，不要在代码里加多余的注释。"],
      ),
    ).toBe("回复时请保持简洁，不要在代码里加多余的注释。");

    // Non-contradictory multi-clause rule must NOT cross-taint its positive clause with another clause's negation.
    expect(
      contradicted(
        "Always write clear technical replies in English",
        ["Always write clear replies in English, never use emoji in replies."],
      ),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// INT-07: Hard-stop cross-domain member lesson poisoning

describe("INT-07: member evidence only produces speaker lessons; tool/general/skill/conversation dropped", () => {
  test("reachFor returns member reach ONLY for about === 'speaker' and null for all other labels", () => {
    expect(reachFor(MEMBER, "speaker")).toEqual({ kind: "member", scopeKey: GROUP_SCOPE, subject: "7" });
    for (const about of ["tool", "skill", "conversation", "general"] as const) {
      expect(reachFor(MEMBER, about, "sandbox_read_file")).toBeNull();
    }
  });

  test("a member hitting a sandbox_read_file or tool failure writes ZERO member lessons", () => {
    const w = learningWorld();
    const refusedTool = w.learning.lessons.propose(
      cand("Never call sandbox_read_file on config files", { about: "tool", subject: "sandbox_read_file", basis: "correction" }),
      ctx(MEMBER),
    );
    const refusedGeneral = w.learning.lessons.propose(
      cand("Avoid using shell tools in this repository", { about: "general", basis: "correction" }),
      ctx(MEMBER),
    );
    const refusedConv = w.learning.lessons.propose(
      cand("Never summarize logs in this group", { about: "conversation", basis: "correction" }),
      ctx(MEMBER),
    );
    expect(refusedTool).toEqual({ status: "refused", reason: "no-reach" });
    expect(refusedGeneral).toEqual({ status: "refused", reason: "no-reach" });
    expect(refusedConv).toEqual({ status: "refused", reason: "no-reach" });
    expect(w.repos.lessons.list()).toEqual([]);

    // Speaker preference still succeeds for that member.
    const ok = w.learning.lessons.propose(
      cand("Answer this user in concise English", { about: "speaker", basis: "correction" }),
      ctx(MEMBER),
    );
    expect(ok.status).toBe("added");
    expect(w.repos.lessons.list()).toHaveLength(1);
    expect(w.repos.lessons.list()[0]).toMatchObject({ kind: "member", scopeKey: GROUP_SCOPE, subject: "7" });
  });
});

// ---------------------------------------------------------------------------
// INT-08: Vector queue protection in MemoryIndexer & EmbeddingIndexer

describe("INT-08: single-scope / budget errors do not wipe vector indexing queues", () => {
  test("MemoryIndexer skips only the failing/budget-exhausted scope and preserves and embeds other scopes", async () => {
    const repos = freshRepos();
    cleanup.push(() => repos.db.close());
    const tasks = new TaskTracker();
    const signal = new AbortController().signal;
    const mA1 = repos.memories.save({ scopeKey: GROUP_SCOPE, fact: "Alpha A1", createdBy: "7", targetUserId: null });
    const mA2 = repos.memories.save({ scopeKey: GROUP_SCOPE, fact: "Alpha A2", createdBy: "7", targetUserId: null });
    const mB1 = repos.memories.save({ scopeKey: OTHER_SCOPE, fact: "Bravo B1", createdBy: "7", targetUserId: null });
    const mB2 = repos.memories.save({ scopeKey: OTHER_SCOPE, fact: "Bravo B2", createdBy: "7", targetUserId: null });

    let blockA = true;
    const calls: string[] = [];
    const embedder: MemoryEmbedder = {
      model: "vec-1",
      embed: async (text, subject) => {
        calls.push(`${subject?.scopeKey}:${text}`);
        if (blockA && subject?.scopeKey === GROUP_SCOPE) throw chatBudgetError(GROUP_SCOPE);
        return Float32Array.of(1, 0);
      },
    };
    const indexer = new MemoryIndexer({ repos, embedder: () => embedder, scrub: (t) => t, tasks, signal });
    for (const m of [mA1, mA2, mB1, mB2]) indexer.enqueue(m);
    expect(await tasks.idle(2_000)).toBe(true);

    // Scope B embedded cleanly despite scope A throwing BudgetExhaustedError!
    expect(repos.memories.hasEmbeddings(OTHER_SCOPE, "vec-1", Date.now())).toBe(true);
    expect(repos.memories.pendingEmbeddings("vec-1", 0, 10).map((m) => m.id)).toEqual([mA1.id, mA2.id]);
    // Scope A was not hammered for mA2 after mA1 failed, and mA2 stayed preserved in the queue!
    expect(calls).toEqual([`${GROUP_SCOPE}:Alpha A1`, `${OTHER_SCOPE}:Bravo B1`, `${OTHER_SCOPE}:Bravo B2`]);
    expect(indexer.pending).toBe(1);

    // Once budget resets, next sweep embeds the remaining scope A items too.
    blockA = false;
    indexer.sweep();
    expect(await tasks.idle(2_000)).toBe(true);
    expect(repos.memories.pendingEmbeddings("vec-1", 0, 10)).toEqual([]);
  });

  test("EmbeddingIndexer skips only the failing scope/key and embeds other scopes without wiping the queue", async () => {
    const tasks = new TaskTracker();
    const signal = new AbortController().signal;
    const items = [
      { id: 1, scopeKey: GROUP_SCOPE, text: "A1" },
      { id: 2, scopeKey: GROUP_SCOPE, text: "A2" },
      { id: 3, scopeKey: OTHER_SCOPE, text: "B1" },
      { id: 4, scopeKey: OTHER_SCOPE, text: "B2" },
    ];
    const saved = new Set<number>();
    const calls: string[] = [];
    let failA = true;
    const embedder: MemoryEmbedder = {
      model: "vec-1",
      embed: async (text, subject) => {
        calls.push(`${subject?.scopeKey}:${text}`);
        if (failA && subject?.scopeKey === GROUP_SCOPE) throw new Error("single-scope failure");
        return Float32Array.of(1, 0);
      },
    };
    const indexer = new EmbeddingIndexer({
      label: "lesson",
      embedder: () => embedder,
      scrub: (t) => t,
      tasks,
      signal,
      pending: (_model, afterId, limit) => items.filter((i) => i.id > afterId && !saved.has(i.id)).slice(0, limit),
      get: (id) => items.find((i) => i.id === id) ?? null,
      textOf: (i) => i.text,
      subjectOf: (i) => ({ scopeKey: i.scopeKey }),
      save: (i) => { saved.add(i.id); return true; },
    });
    for (const item of items) indexer.enqueue(item.id);
    expect(await tasks.idle(2_000)).toBe(true);

    // Scope B succeeded even though scope A failed!
    expect([...saved].sort()).toEqual([3, 4]);
    expect(calls).toEqual([`${GROUP_SCOPE}:A1`, `${OTHER_SCOPE}:B1`, `${OTHER_SCOPE}:B2`]);
    // Item 2 stayed preserved in the queue (not wiped).
    expect(indexer.pending).toBe(1);

    // Next sweep recovers scope A.
    failA = false;
    indexer.sweep();
    expect(await tasks.idle(2_000)).toBe(true);
    expect([...saved].sort()).toEqual([1, 2, 3, 4]);
  });

  test("MemoryIndexer and EmbeddingIndexer abort cleanly without wiping remaining items when embedder disappears or stops", async () => {
    const repos = freshRepos();
    cleanup.push(() => repos.db.close());
    const tasks = new TaskTracker();
    const signal = new AbortController().signal;
    const mems = [1, 2, 3].map((i) => repos.memories.save({ scopeKey: groupScope(`-10${i}`), fact: `Fact ${i}`, createdBy: "7", targetUserId: null }));

    const memGate = Promise.withResolvers<void>();
    let current: MemoryEmbedder | undefined = {
      model: "vec-1",
      embed: async () => {
        await memGate.promise;
        current = undefined; // provider cooled / removed
        throw new Error("401 unauthorized");
      },
    };
    const memIndexer = new MemoryIndexer({ repos, embedder: () => current, scrub: (t) => t, tasks, signal });
    for (const m of mems) memIndexer.enqueue(m);
    expect(memIndexer.pending).toBe(2);
    memGate.resolve();
    expect(await tasks.idle(2_000)).toBe(true);
    // Aborted cleanly after embedder became undefined, preserving the remaining 2 items in queue.
    expect(memIndexer.pending).toBe(2);

    const embItems = [{ id: 1, scopeKey: GROUP_SCOPE }, { id: 2, scopeKey: OTHER_SCOPE }, { id: 3, scopeKey: groupScope("-109") }];
    const embGate = Promise.withResolvers<void>();
    let embCurrent: MemoryEmbedder | undefined = {
      model: "vec-1",
      embed: async () => {
        await embGate.promise;
        embCurrent = undefined;
        throw new Error("503 unavailable");
      },
    };
    const embIndexer = new EmbeddingIndexer({
      label: "episode",
      embedder: () => embCurrent,
      scrub: (t) => t,
      tasks,
      signal,
      pending: () => embItems,
      get: (id) => embItems.find((i) => i.id === id) ?? null,
      textOf: (i) => i.scopeKey,
      subjectOf: (i) => ({ scopeKey: i.scopeKey }),
      save: () => true,
    });
    for (const item of embItems) embIndexer.enqueue(item.id);
    expect(embIndexer.pending).toBe(2);
    embGate.resolve();
    expect(await tasks.idle(2_000)).toBe(true);
    expect(embIndexer.pending).toBe(2);
  });

  test("MemoryIndexer and EmbeddingIndexer apply bounded backoff on consecutive distinct-scope errors without wiping queue", async () => {
    const repos = freshRepos();
    cleanup.push(() => repos.db.close());
    const tasks = new TaskTracker();
    const signal = new AbortController().signal;
    const mems = Array.from({ length: 10 }, (_, i) =>
      repos.memories.save({ scopeKey: groupScope(`-20${i}`), fact: `Note ${i}`, createdBy: "7", targetUserId: null }));

    let memCalls = 0;
    let failing = true;
    const embedder: MemoryEmbedder = {
      model: "vec-1",
      embed: async () => {
        memCalls++;
        if (failing) throw new Error("transient gateway error");
        return Float32Array.of(1, 0);
      },
    };
    const memIndexer = new MemoryIndexer({ repos, embedder: () => embedder, scrub: (t) => t, tasks, signal });
    for (const m of mems) memIndexer.enqueue(m);
    expect(await tasks.idle(2_000)).toBe(true);
    expect(memCalls).toBeLessThanOrEqual(3);
    expect(memIndexer.pending).toBeGreaterThanOrEqual(7);

    failing = false;
    memIndexer.sweep();
    expect(await tasks.idle(2_000)).toBe(true);
    expect(repos.memories.pendingEmbeddings("vec-1", 0, 20)).toEqual([]);
  });
});
