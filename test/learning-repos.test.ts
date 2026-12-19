import { afterEach, describe, expect, test } from "bun:test";
import { purgeDepartedChat } from "../src/db/repo/chat-purge";
import { LEDGER_PENDING_MS, LEDGER_RETENTION_MS } from "../src/db/repo/learning-events";
import { cleanLessonText, LESSON_CAPS, LESSON_RETIRED_RETENTION_MS, MAX_LESSON_CHARS, validReach } from "../src/db/repo/lessons";
import { OUTCOME_RETENTION_MS, REPLY_RETENTION_MS } from "../src/db/repo/outcomes";
import { MAX_TRACE_SUMMARY_CHARS } from "../src/db/repo/traces";
import { WEEKLY_SUMMARY_KEY } from "../src/learning/ledger";
import { GROUP_ID, GROUP_SCOPE, groupScope, INSTANCE, OWNER_DM, OWNER_ID, PLATFORM } from "./helpers";
import { closeAll, DAY, learningWorld, ledgerSetup, MIN, newRepos, outcome, storeEpisode, T0 } from "./learning-helpers";

afterEach(closeAll);

const OTHER = groupScope("-100456");

describe("OutcomesRepo", () => {
  test("a turn is recorded once, with its lists de-duplicated", () => {
    const repos = newRepos();
    repos.outcomes.record(outcome({ turnId: "t1", lessons: [3, 3, 4], skills: ["a", "a", "b"], hitLimit: true, guardFired: true }));
    repos.outcomes.record(outcome({ turnId: "t1", status: "failed" }));
    expect(repos.outcomes.get("t1")).toMatchObject({
      status: "ok", lessons: [3, 4], skills: ["a", "b"], hitLimit: true, guardFired: true, feedback: 0, feedbackSource: null, retried: false, threadId: "",
    });
    expect(repos.outcomes.get("missing")).toBeNull();
  });

  test("the previous turn of a lane is the newest that ended before, never the turn itself", () => {
    const repos = newRepos();
    repos.outcomes.record(outcome({ turnId: "a", endedAt: T0 }));
    repos.outcomes.record(outcome({ turnId: "b", endedAt: T0 + MIN }));
    repos.outcomes.record(outcome({ turnId: "other-lane", laneKey: `${GROUP_SCOPE}#7`, scopeKey: GROUP_SCOPE, endedAt: T0 + 2 * MIN }));
    repos.outcomes.record(outcome({ turnId: "c", endedAt: T0 + 3 * MIN }));
    expect(repos.outcomes.previousInLane(OWNER_DM, T0 + 2 * MIN)?.turnId).toBe("b");
    expect(repos.outcomes.previousInLane(OWNER_DM, T0 + 3 * MIN, "c")?.turnId).toBe("b");
    expect(repos.outcomes.previousInLane(OWNER_DM, T0 - 1)).toBeNull();
  });

  test("feedback and the retry flag change once; neutral feedback has no source", () => {
    const repos = newRepos();
    repos.outcomes.record(outcome({ turnId: "t1" }));
    expect(repos.outcomes.setFeedback("t1", -1, "reaction")).toBe(true);
    expect(repos.outcomes.setFeedback("t1", -1, "message")).toBe(true);
    expect(repos.outcomes.setFeedback("t1", -1, "message")).toBe(false);
    expect(repos.outcomes.get("t1")).toMatchObject({ feedback: -1, feedbackSource: "message" });
    expect(repos.outcomes.setFeedback("t1", 0, "reaction")).toBe(false);
    expect(repos.outcomes.setFeedback("t1", 0, "message")).toBe(true);
    expect(repos.outcomes.get("t1")).toMatchObject({ feedback: 0, feedbackSource: null });
    expect(repos.outcomes.markRetried("t1")).toBe(true);
    expect(repos.outcomes.markRetried("t1")).toBe(false);
    expect(repos.outcomes.setFeedback("missing", 1, "message")).toBe(false);
  });

  test("replies lead back to their turn only in their own conversation", () => {
    const repos = newRepos();
    repos.outcomes.record(outcome({ turnId: "t1" }));
    repos.outcomes.linkReplies(OWNER_DM, "t1", ["m1", "m2", "m2", ""], T0);
    expect(repos.outcomes.turnOfReply(OWNER_DM, "m2")?.turnId).toBe("t1");
    expect(repos.outcomes.turnOfReply(GROUP_SCOPE, "m1")).toBeNull();
    expect(repos.outcomes.turnOfReply(OWNER_DM, "")).toBeNull();
    expect(repos.outcomes.byTurns(["t1", "t1", "none"]).map((o) => o.turnId)).toEqual(["t1"]);
    expect(repos.outcomes.byTurns([])).toEqual([]);
  });

  test("figures of a period, overall and for one conversation", () => {
    const repos = newRepos();
    repos.outcomes.record(outcome({ turnId: "ok", lessons: [1] }));
    repos.outcomes.record(outcome({ turnId: "failed", status: "failed", toolErrors: 2, hitLimit: true }));
    repos.outcomes.record(outcome({ turnId: "group", scopeKey: GROUP_SCOPE, laneKey: GROUP_SCOPE, skills: ["s"] }));
    repos.outcomes.record(outcome({ turnId: "late", endedAt: T0 + DAY }));
    repos.outcomes.setFeedback("ok", 1, "reaction");
    repos.outcomes.setFeedback("failed", -1, "message");
    repos.outcomes.markRetried("failed");
    expect(repos.outcomes.stats(T0, T0 + DAY)).toEqual({
      turns: 3, failed: 1, corrected: 1, praised: 1, retried: 1, toolErrorTurns: 1, hitLimit: 1, withLessons: 1, withSkills: 1,
    });
    expect(repos.outcomes.stats(T0, T0 + DAY, GROUP_SCOPE)).toMatchObject({ turns: 1, withSkills: 1, failed: 0 });
    expect(repos.outcomes.stats(T0 + 2 * DAY, T0 + 3 * DAY).turns).toBe(0);
  });

  test("housekeeping drops old outcomes and older reply links; a purge drops a conversation's", () => {
    const repos = newRepos();
    repos.outcomes.record(outcome({ turnId: "old", endedAt: T0 - OUTCOME_RETENTION_MS - 1 }));
    repos.outcomes.record(outcome({ turnId: "kept", endedAt: T0 - DAY }));
    repos.outcomes.linkReplies(OWNER_DM, "kept", ["stale"], T0 - REPLY_RETENTION_MS - 1);
    repos.outcomes.linkReplies(OWNER_DM, "kept", ["fresh"], T0);
    expect(repos.outcomes.prune(T0)).toBe(1);
    expect(repos.outcomes.get("old")).toBeNull();
    expect(repos.outcomes.turnOfReply(OWNER_DM, "stale")).toBeNull();
    expect(repos.outcomes.turnOfReply(OWNER_DM, "fresh")?.turnId).toBe("kept");
    expect(repos.outcomes.deleteScope(OWNER_DM)).toBe(1);
    expect(repos.outcomes.turnOfReply(OWNER_DM, "fresh")).toBeNull();
  });
});

describe("LessonsRepo", () => {
  test("a reach is well formed when its kind has the scope and subject it needs", () => {
    expect(validReach({ kind: "global", scopeKey: "global" })).toBe(true);
    expect(validReach({ kind: "global", scopeKey: GROUP_SCOPE })).toBe(false);
    expect(validReach({ kind: "global", scopeKey: "global", subject: "x" })).toBe(false);
    expect(validReach({ kind: "chat", scopeKey: GROUP_SCOPE })).toBe(true);
    expect(validReach({ kind: "chat", scopeKey: "global" })).toBe(false);
    expect(validReach({ kind: "member", scopeKey: GROUP_SCOPE, subject: "7" })).toBe(true);
    expect(validReach({ kind: "member", scopeKey: GROUP_SCOPE })).toBe(false);
    expect(validReach({ kind: "member", scopeKey: "global", subject: "7" })).toBe(false);
    expect(validReach({ kind: "tool", scopeKey: "global", subject: "web_fetch" })).toBe(true);
    expect(validReach({ kind: "skill", scopeKey: GROUP_SCOPE, subject: "notes" })).toBe(true);
    expect(validReach({ kind: "tool", scopeKey: "global" })).toBe(false);
  });

  test("text is stored as one bounded line without a list marker", () => {
    expect(cleanLessonText("  - Quote   the\n date ")).toBe("Quote the date");
    expect(cleanLessonText("3. Use metric units")).toBe("Use metric units");
    const long = cleanLessonText("x".repeat(MAX_LESSON_CHARS + 50));
    expect([...long]).toHaveLength(MAX_LESSON_CHARS);
    expect(long.endsWith("…")).toBe(true);

    const repos = newRepos();
    const { lesson } = repos.lessons.add({ kind: "global", scopeKey: "global", text: "* Use metric units", origin: "owner", source: "turn", confidence: 1.7, createdAt: T0 });
    expect(lesson).toMatchObject({ text: "Use metric units", confidence: 1, useCount: 0, retiredAt: null, retiredReason: null, createdAt: T0, updatedAt: T0 });
    expect(() => repos.lessons.add({ kind: "chat", scopeKey: "global", text: "x", origin: "owner", source: "turn" })).toThrow();
    expect(() => repos.lessons.add({ kind: "global", scopeKey: "global", text: "  - ", origin: "owner", source: "turn" })).toThrow();
  });

  test("at the cap the least useful lesson is retired: least used, oldest last used, then lowest confidence, then oldest", () => {
    const repos = newRepos();
    expect(LESSON_CAPS).toEqual({ global: 200, chat: 100, member: 30, tool: 20, skill: 10 });
    const add = (text: string, confidence: number, at: number) =>
      repos.lessons.add({ kind: "tool", scopeKey: "global", subject: "web_fetch", text, origin: "owner", source: "turn", confidence, createdAt: at }).lesson;
    const usedOnce = add("low and used once", 0.4, T0 + 1);
    const victim = add("low, unused and oldest", 0.4, T0 + 2);
    add("low, unused and newer", 0.4, T0 + 3);
    for (let i = 0; i < 17; i++) add(`confident ${i}`, 0.9, T0 + 10 + i);
    repos.lessons.markUsed([usedOnce.id]);
    const { evicted } = repos.lessons.add({ kind: "tool", scopeKey: "global", subject: "web_fetch", text: "the twenty-first", origin: "owner", source: "turn", createdAt: T0 + 100 });
    expect(evicted).toMatchObject({ id: victim.id, retiredReason: "evicted", retiredAt: T0 + 100 });
    expect(repos.lessons.count({ kind: "tool", scopeKey: "global", subject: "web_fetch" })).toBe(20);
    expect(repos.lessons.get(victim.id)).toBeNull();
    expect(repos.lessons.getAny(victim.id)?.retiredReason).toBe("evicted");
    // Other reaches have their own caps.
    expect(repos.lessons.add({ kind: "tool", scopeKey: "global", subject: "kb_write", text: "other tool", origin: "owner", source: "turn" }).evicted).toBeNull();
  });

  test("retire, restore and the live view", () => {
    const repos = newRepos();
    const { lesson } = repos.lessons.add({ kind: "global", scopeKey: "global", text: "Use metric units", origin: "owner", source: "turn" });
    expect(repos.lessons.retire(lesson.id, "replaced", { by: 99, at: T0 })).toBe(true);
    expect(repos.lessons.retire(lesson.id, "removed")).toBe(false);
    expect(repos.lessons.getAny(lesson.id)).toMatchObject({ retiredAt: T0, retiredReason: "replaced", supersededBy: 99 });
    expect(repos.lessons.update(lesson.id, { text: "changed" })).toBeNull();
    repos.lessons.markUsed([lesson.id]);
    expect(repos.lessons.adjustConfidence([lesson.id], 0.1)).toEqual([]);
    expect(repos.lessons.restore(lesson.id, T0 + 1)).toMatchObject({ retiredAt: null, retiredReason: null, supersededBy: null, useCount: 0, updatedAt: T0 + 1 });
    expect(repos.lessons.restore(lesson.id)).toBeNull();
  });

  test("duplicates are found within one reach, whatever the case and punctuation", () => {
    const repos = newRepos();
    repos.lessons.add({ kind: "chat", scopeKey: GROUP_SCOPE, text: "Pin the schedule.", origin: "moderator", source: "turn" });
    expect(repos.lessons.findDuplicate({ kind: "chat", scopeKey: GROUP_SCOPE }, "pin the SCHEDULE!")?.text).toBe("Pin the schedule.");
    expect(repos.lessons.findDuplicate({ kind: "chat", scopeKey: OTHER }, "Pin the schedule.")).toBeNull();
    expect(repos.lessons.findDuplicate({ kind: "chat", scopeKey: GROUP_SCOPE }, "!!!")).toBeNull();
  });

  test("a turn's candidates: its conversation, the caller's own, tools here or everywhere, globals only when included", () => {
    const repos = newRepos();
    const add = (kind: "global" | "chat" | "member" | "tool" | "skill", scopeKey: string, text: string, subject?: string) =>
      repos.lessons.add({ kind, scopeKey, text, origin: "owner", source: "turn", ...(subject ? { subject } : {}) }).lesson;
    add("global", "global", "global one");
    add("chat", GROUP_SCOPE, "chat here");
    add("chat", OTHER, "chat elsewhere");
    add("member", GROUP_SCOPE, "member 7 here", "7");
    add("member", GROUP_SCOPE, "member 9 here", "9");
    add("tool", "global", "tool everywhere", "web_fetch");
    add("tool", GROUP_SCOPE, "tool here", "web_fetch");
    add("tool", OTHER, "tool elsewhere", "web_fetch");
    add("skill", "global", "skill lesson", "notes");
    const retired = add("chat", GROUP_SCOPE, "retired here");
    repos.lessons.retire(retired.id, "removed");
    const texts = (callerId: string | null, includeGlobal: boolean) =>
      repos.lessons.candidates({ scopeKey: GROUP_SCOPE, callerId, includeGlobal }).map((l) => l.text).sort();
    expect(texts("7", false)).toEqual(["chat here", "member 7 here", "tool everywhere", "tool here"]);
    expect(texts("7", true)).toEqual(["chat here", "global one", "member 7 here", "tool everywhere", "tool here"]);
    expect(texts(null, false)).toEqual(["chat here", "tool everywhere", "tool here"]);
  });

  test("lessons for a skill: global and this conversation's, most confident first, five at most", () => {
    const repos = newRepos();
    for (let i = 0; i < 6; i++) {
      repos.lessons.add({ kind: "skill", scopeKey: "global", subject: "notes", text: `global ${i}`, origin: "owner", source: "turn", confidence: 0.5 + i / 20 });
    }
    repos.lessons.add({ kind: "skill", scopeKey: GROUP_SCOPE, subject: "notes", text: "here", origin: "moderator", source: "turn", confidence: 1 });
    repos.lessons.add({ kind: "skill", scopeKey: OTHER, subject: "notes", text: "elsewhere", origin: "moderator", source: "turn", confidence: 1 });
    repos.lessons.add({ kind: "skill", scopeKey: "global", subject: "other", text: "other skill", origin: "owner", source: "turn", confidence: 1 });
    expect(repos.lessons.forSkill("notes", GROUP_SCOPE).map((l) => l.text)).toEqual(["here", "global 5", "global 4", "global 3", "global 2"]);
  });

  test("update, use counts and confidence stay within bounds", () => {
    const repos = newRepos();
    const { lesson } = repos.lessons.add({ kind: "global", scopeKey: "global", text: "Use metric units", origin: "owner", source: "turn", confidence: 0.95 });
    expect(repos.lessons.update(lesson.id, { text: "- Use SI units", confidence: -3, evidence: { traces: [4] }, updatedAt: T0 })).toMatchObject({
      text: "Use SI units", confidence: 0, evidence: { traces: [4] }, updatedAt: T0,
    });
    expect(repos.lessons.update(lesson.id, { text: "   " })).toBeNull();
    repos.lessons.markUsed([lesson.id, lesson.id], T0 + 5);
    expect(repos.lessons.get(lesson.id)).toMatchObject({ useCount: 1, lastUsedAt: T0 + 5 });
    expect(repos.lessons.adjustConfidence([lesson.id], 2)[0]?.confidence).toBe(1);
    expect(repos.lessons.adjustConfidence([lesson.id], -0.25)[0]?.confidence).toBeCloseTo(0.75);
  });

  test("listing, where lessons live, the figures, the purge of retired ones and of a conversation", () => {
    const repos = newRepos();
    const add = (kind: "global" | "chat" | "member", scopeKey: string, text: string, at: number, subject?: string) =>
      repos.lessons.add({ kind, scopeKey, text, origin: "owner", source: "turn", createdAt: at, ...(subject ? { subject } : {}) }).lesson;
    const g1 = add("global", "global", "g1", T0);
    const g2 = add("global", "global", "g2", T0 + DAY);
    const c1 = add("chat", GROUP_SCOPE, "c1", T0);
    const c2 = add("chat", GROUP_SCOPE, "c2", T0);
    const m1 = add("member", GROUP_SCOPE, "m1", T0, "7");
    add("chat", OTHER, "o1", T0);
    repos.lessons.retire(g1.id, "removed", { at: T0 + 2 * DAY });
    repos.lessons.retire(c2.id, "removed", { at: T0 + 3 * DAY });

    expect(repos.lessons.list({ scopeKey: GROUP_SCOPE }).map((l) => l.text)).toEqual(["m1", "c2", "c1"]);
    expect(repos.lessons.list({ scopeKey: GROUP_SCOPE, kind: "member", subject: "7" }).map((l) => l.id)).toEqual([m1.id]);
    expect(repos.lessons.list({ retired: true }).map((l) => l.text)).toEqual(["c2", "g1"]);
    expect(repos.lessons.list({ retired: false, beforeId: c1.id }).map((l) => l.text)).toEqual(["g2"]);
    expect(repos.lessons.list({ limit: 1 })).toHaveLength(1);
    expect(repos.lessons.scopes()).toEqual([
      { scopeKey: "global", live: 1, retired: 1 },
      { scopeKey: GROUP_SCOPE, live: 2, retired: 1 },
      { scopeKey: OTHER, live: 1, retired: 0 },
    ]);
    expect(repos.lessons.stats(T0, T0 + DAY)).toEqual({ added: 5, retired: 0, live: 4 });
    expect(repos.lessons.stats(T0 + DAY, T0 + 4 * DAY)).toEqual({ added: 1, retired: 2, live: 4 });

    expect(repos.lessons.purgeRetired(T0 + 2 * DAY)).toBe(1);
    expect(repos.lessons.getAny(g1.id)).toBeNull();
    expect(repos.lessons.getAny(c2.id)).not.toBeNull();
    expect(repos.lessons.deleteScope("global")).toBe(0);
    expect(repos.lessons.deleteScope(GROUP_SCOPE)).toBe(3);
    expect(repos.lessons.get(g2.id)).not.toBeNull();
  });
});

describe("LearningEventsRepo", () => {
  const base = { kind: "lesson" as const, action: "add" as const, scopeKey: "global", summary: "Use metric units", origin: "owner" as const, source: "turn" as const };

  test("an entry is stored with a bounded summary; a snapshot too large to store is dropped, not cut", () => {
    const repos = newRepos();
    const applied = repos.learningEvents.record({ ...base, status: "applied", summary: `  ${"word ".repeat(200)}`, createdAt: T0 });
    expect([...applied.summary]).toHaveLength(400);
    expect(applied).toMatchObject({ resolvedBy: "auto", resolvedAt: T0, createdAt: T0, evidence: {}, before: null, after: null, targetId: null });
    const pending = repos.learningEvents.record({ ...base, status: "pending", summary: "   ", after: { big: "x".repeat(100 * 1024) }, before: { small: 1 } });
    expect(pending).toMatchObject({ summary: "lesson", resolvedBy: null, resolvedAt: null, after: null, before: { small: 1 } });
  });

  test("an entry moves on only from the status it is in", () => {
    const repos = newRepos();
    const e = repos.learningEvents.record({ ...base, status: "pending", targetId: "draft:1", after: { draftId: "1" } });
    expect(repos.learningEvents.resolve(e.id, "applied", "undone", "admin")).toBe(false);
    expect(repos.learningEvents.resolve(e.id, "pending", "applied", "owner:1000", { targetId: "notes", after: { skillId: "notes" }, at: T0 })).toBe(true);
    expect(repos.learningEvents.get(e.id)).toMatchObject({ status: "applied", resolvedBy: "owner:1000", resolvedAt: T0, targetId: "notes", after: { skillId: "notes" } });
    expect(repos.learningEvents.resolve(e.id, "applied", "undone", "admin", { at: T0 + 1 })).toBe(true);
    // Without a patch the target and the snapshot stay.
    expect(repos.learningEvents.get(e.id)).toMatchObject({ status: "undone", targetId: "notes", after: { skillId: "notes" } });
    expect(repos.learningEvents.get(9_999)).toBeNull();
  });

  test("listing filters, newest first, and the latest entry about one item", () => {
    const repos = newRepos();
    const a = repos.learningEvents.record({ ...base, status: "applied", targetId: "1", createdAt: T0 });
    const b = repos.learningEvents.record({ ...base, status: "pending", targetId: "1", createdAt: T0 + DAY });
    const c = repos.learningEvents.record({ ...base, kind: "fact", status: "applied", scopeKey: GROUP_SCOPE, targetId: "1", createdAt: T0 + 2 * DAY });
    const ids = (q: Parameters<typeof repos.learningEvents.list>[0]) => repos.learningEvents.list(q).map((e) => e.id);
    expect(ids({})).toEqual([c.id, b.id, a.id]);
    expect(ids({ status: "pending" })).toEqual([b.id]);
    expect(ids({ kind: "lesson" })).toEqual([b.id, a.id]);
    expect(ids({ scopeKey: GROUP_SCOPE })).toEqual([c.id]);
    expect(ids({ since: T0 + DAY, until: T0 + 2 * DAY })).toEqual([b.id]);
    expect(ids({ beforeId: c.id, limit: 1 })).toEqual([b.id]);
    expect(repos.learningEvents.latestFor("lesson", "1")?.id).toBe(b.id);
    expect(repos.learningEvents.latestFor("lesson", "1", "applied")?.id).toBe(a.id);
    expect(repos.learningEvents.latestFor("skill", "1")).toBeNull();
    expect(repos.learningEvents.countPending()).toBe(1);
    expect(repos.learningEvents.stats(T0, T0 + 2 * DAY).sort((x, y) => x.status.localeCompare(y.status))).toEqual([
      { kind: "lesson", action: "add", status: "applied", n: 1 },
      { kind: "lesson", action: "add", status: "pending", n: 1 },
    ]);
  });

  test("housekeeping lapses old pending entries and deletes old resolved ones; a purge drops a conversation's", () => {
    const repos = newRepos();
    const stale = repos.learningEvents.record({ ...base, status: "pending", createdAt: T0 - LEDGER_PENDING_MS - 1 });
    const waiting = repos.learningEvents.record({ ...base, status: "pending", createdAt: T0 - DAY });
    const old = repos.learningEvents.record({ ...base, status: "applied", createdAt: T0 - LEDGER_RETENTION_MS - 1 });
    const recent = repos.learningEvents.record({ ...base, status: "rejected", createdAt: T0 - DAY });
    expect(repos.learningEvents.prune(T0)).toBe(1);
    expect(repos.learningEvents.get(stale.id)?.status).toBe("pending");
    expect(ledgerSetup({ repos }).ledger.lapse(LEDGER_PENDING_MS, T0)).toBe(1);
    expect(repos.learningEvents.get(stale.id)).toMatchObject({ status: "rejected", resolvedBy: "expired", resolvedAt: T0 });
    expect(repos.learningEvents.get(waiting.id)?.status).toBe("pending");
    expect(repos.learningEvents.get(old.id)).toBeNull();
    expect(repos.learningEvents.get(recent.id)).not.toBeNull();
    repos.learningEvents.record({ ...base, status: "applied", scopeKey: GROUP_SCOPE });
    expect(repos.learningEvents.deleteScope(GROUP_SCOPE)).toBe(1);
  });
});

describe("TracesRepo", () => {
  test("a trace stores its turn, caller and origin; the origin defaults by owner flag; text is bounded", () => {
    const repos = newRepos();
    const owner = repos.traces.record({ scopeKey: OWNER_DM, callerIsOwner: true, kind: "correction", summary: "  use   metric ", createdAt: T0 });
    const member = repos.traces.record({ scopeKey: GROUP_SCOPE, callerId: "7", turnId: "t1", kind: "retry", summary: "again", ok: false, toolName: "x".repeat(80) });
    const long = repos.traces.record({ scopeKey: GROUP_SCOPE, origin: "autonomous", kind: "workflow", summary: "y".repeat(500) });
    expect(owner).toMatchObject({ origin: "owner", summary: "use metric", ok: true, turnId: null, callerId: null, createdAt: T0 });
    expect(member).toMatchObject({ origin: "member", callerIsOwner: false, ok: false, turnId: "t1", callerId: "7" });
    expect([...member!.toolName!]).toHaveLength(64);
    expect(long?.origin).toBe("autonomous");
    expect([...long!.summary]).toHaveLength(MAX_TRACE_SUMMARY_CHARS);
    expect(repos.traces.record({ scopeKey: OWNER_DM, kind: "correction", summary: "   " })).toBeNull();
  });

  test("recent filters by kind, origin, caller, conversation, time and id", () => {
    const repos = newRepos();
    const t1 = repos.traces.record({ scopeKey: OWNER_DM, callerIsOwner: true, callerId: OWNER_ID, kind: "correction", summary: "a", createdAt: T0 })!;
    const t2 = repos.traces.record({ scopeKey: GROUP_SCOPE, callerId: "7", kind: "retry", summary: "b", createdAt: T0 + 2 })!;
    const t3 = repos.traces.record({ scopeKey: GROUP_SCOPE, callerId: "8", origin: "moderator", kind: "tool_error", summary: "c", createdAt: T0 + 1 })!;
    const ids = (q: Parameters<typeof repos.traces.recent>[0]) => repos.traces.recent(q).map((t) => t.id);
    expect(ids({})).toEqual([t2.id, t3.id, t1.id]);
    expect(ids({ kinds: ["correction", "retry"] })).toEqual([t2.id, t1.id]);
    expect(ids({ kind: "tool_error" })).toEqual([t3.id]);
    expect(ids({ origins: ["owner", "moderator"] })).toEqual([t3.id, t1.id]);
    expect(ids({ callerId: "7" })).toEqual([t2.id]);
    expect(ids({ scopeKey: GROUP_SCOPE, afterId: t2.id })).toEqual([t3.id]);
    expect(ids({ since: T0 + 1, limit: 1 })).toEqual([t2.id]);
  });

  test("unread signals per conversation: corrections, repeats, failed tools and disliked replies", () => {
    const repos = newRepos();
    expect(repos.traces.maxId()).toBe(0);
    const record = (scopeKey: string, kind: "correction" | "retry" | "tool_error" | "feedback" | "workflow" | "success", at: number, ok = false) =>
      repos.traces.record({ scopeKey, callerId: scopeKey === OWNER_DM ? OWNER_ID : "7", callerIsOwner: scopeKey === OWNER_DM, kind, summary: kind, ok, createdAt: at })!;
    const first = record(GROUP_SCOPE, "correction", T0);
    record(GROUP_SCOPE, "retry", T0 + 1);
    record(GROUP_SCOPE, "feedback", T0 + 2, true);
    const disliked = record(GROUP_SCOPE, "feedback", T0 + 3);
    record(GROUP_SCOPE, "workflow", T0 + 4, true);
    record(GROUP_SCOPE, "success", T0 + 5, true);
    const dm = record(OWNER_DM, "tool_error", T0 + 6);
    expect(repos.traces.pendingSignals(0, T0 + 6).sort((a, b) => a.scopeKey.localeCompare(b.scopeKey))).toEqual([
      { scopeKey: GROUP_SCOPE, signals: 3, lastAt: T0 + 3, maxId: disliked.id },
      { scopeKey: OWNER_DM, signals: 1, lastAt: T0 + 6, maxId: dm.id },
    ].sort((a, b) => a.scopeKey.localeCompare(b.scopeKey)));
    expect(repos.traces.pendingSignals(first.id, T0 + 6).find((s) => s.scopeKey === GROUP_SCOPE)?.signals).toBe(2);
    expect(repos.traces.maxId()).toBe(dm.id);
    expect(repos.traces.deleteScope(GROUP_SCOPE)).toBe(6);
    expect(repos.traces.pruneOlderThan(T0 + 7)).toBe(1);
  });
});

describe("SkillsRepo counters", () => {
  test("uses and failures are counted for the current text; a new text or switching it back on starts over", () => {
    const repos = newRepos();
    const content = "---\nname: Notes\ndescription: d\n---\n# Notes\n";
    const fresh = repos.skills.upsert({ id: "notes", name: "Notes", contentMd: content });
    expect(fresh).toMatchObject({ useCount: 0, recentUses: 0, recentFails: 0, lastUsedAt: null });
    expect(fresh.trackedSince).toBe(fresh.updatedAt);
    repos.skills.markUsed(["notes", "notes"], T0);
    repos.skills.markUsed(["notes"], T0 + 1);
    repos.skills.markFailed(["notes"]);
    repos.skills.markFailed(["notes"]);
    repos.skills.markFailed(["notes"]);
    expect(repos.skills.get("notes")).toMatchObject({ useCount: 2, recentUses: 2, recentFails: 2, lastUsedAt: T0 + 1 });

    // Saving the same text keeps the record; disabling keeps it too.
    repos.skills.upsert({ id: "notes", name: "Notes", contentMd: content });
    repos.skills.setEnabled("notes", false);
    expect(repos.skills.get("notes")).toMatchObject({ recentUses: 2, recentFails: 2, enabled: false });
    repos.skills.setEnabled("notes", true);
    expect(repos.skills.get("notes")).toMatchObject({ recentUses: 0, recentFails: 0, useCount: 2, enabled: true });

    repos.skills.markUsed(["notes"], T0 + 2);
    repos.skills.markFailed(["notes"]);
    repos.skills.upsert({ id: "notes", name: "Notes", contentMd: `${content}\n1. New step.\n` });
    expect(repos.skills.get("notes")).toMatchObject({ recentUses: 0, recentFails: 0, useCount: 3, lastUsedAt: T0 + 2 });

    repos.skills.markUsed(["notes"], T0 + 3);
    repos.skills.upsert({ id: "notes", name: "Notes", contentMd: `${content}\n1. New step.\n`, enabled: false });
    repos.skills.upsert({ id: "notes", name: "Notes", contentMd: `${content}\n1. New step.\n`, enabled: true });
    expect(repos.skills.get("notes")?.recentUses).toBe(0);
  });
});

describe("chat purge and the learning switch", () => {
  test("purging a conversation's history drops its outcomes and traces; purging its memories drops its lessons and ledger", () => {
    const repos = newRepos();
    const seed = (scopeKey: string, turnId: string) => {
      repos.outcomes.record(outcome({ turnId, scopeKey, laneKey: scopeKey }));
      repos.outcomes.linkReplies(scopeKey, turnId, [`r-${turnId}`]);
      repos.traces.record({ scopeKey, kind: "correction", summary: "x" });
      repos.lessons.add({ kind: "chat", scopeKey, text: `lesson ${turnId}`, origin: "moderator", source: "turn" });
      repos.learningEvents.record({ kind: "lesson", action: "add", status: "applied", scopeKey, summary: "x", origin: "moderator", source: "turn" });
    };
    seed(GROUP_SCOPE, "g");
    seed(OTHER, "o");
    repos.lessons.add({ kind: "global", scopeKey: "global", text: "global lesson", origin: "owner", source: "turn" });

    expect(purgeDepartedChat(repos.db, GROUP_SCOPE, { history: true })).not.toBeNull();
    expect(repos.outcomes.get("g")).toBeNull();
    expect(repos.outcomes.turnOfReply(GROUP_SCOPE, "r-g")).toBeNull();
    expect(repos.traces.recent({ scopeKey: GROUP_SCOPE })).toEqual([]);
    expect(repos.lessons.list({ scopeKey: GROUP_SCOPE })).toHaveLength(1);

    purgeDepartedChat(repos.db, GROUP_SCOPE, { memories: true });
    expect(repos.lessons.list({ scopeKey: GROUP_SCOPE })).toEqual([]);
    expect(repos.learningEvents.list({ scopeKey: GROUP_SCOPE })).toEqual([]);

    expect(repos.outcomes.get("o")).not.toBeNull();
    expect(repos.traces.recent({ scopeKey: OTHER })).toHaveLength(1);
    expect(repos.lessons.list({ scopeKey: OTHER })).toHaveLength(1);
    expect(repos.lessons.list({ scopeKey: "global" })).toHaveLength(1);
  });

  test("a conversation learns by default; its switch is stored with its other agent settings", () => {
    const repos = newRepos();
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Team" });
    expect(repos.settings.getChat(GROUP_SCOPE)?.learningEnabled).toBe(true);
    repos.settings.updateChatConfig(GROUP_SCOPE, { contextBudget: "compact" });
    expect(repos.settings.updateChatConfig(GROUP_SCOPE, { learningEnabled: false })).toMatchObject({ learningEnabled: false, contextBudget: "compact" });
    expect(repos.settings.updateChatConfig(GROUP_SCOPE, { learningEnabled: true })).toMatchObject({ learningEnabled: true, contextBudget: "compact" });
    expect(repos.settings.updateChatConfig(OTHER, { learningEnabled: false })).toBeNull();
  });
});

describe("EpisodesRepo.recentOfCaller", () => {
  test("one caller's episodes on one instance, newest first; the instance id is matched literally", () => {
    const repos = newRepos();
    const first = storeEpisode(repos);
    const second = storeEpisode(repos, { scopeKey: GROUP_SCOPE, laneKey: `${GROUP_SCOPE}#${OWNER_ID}` });
    storeEpisode(repos, { callerId: "2000" });
    storeEpisode(repos, { scopeKey: "other:dm:1000", laneKey: "other:dm:1000" });
    const underscore = storeEpisode(repos, { scopeKey: "a_b:dm:1000", laneKey: "a_b:dm:1000" });
    storeEpisode(repos, { scopeKey: "axb:dm:1000", laneKey: "axb:dm:1000" });
    expect(repos.episodes.recentOfCaller(INSTANCE, OWNER_ID).map((e) => e.id)).toEqual([second.id, first.id]);
    expect(repos.episodes.recentOfCaller(INSTANCE, OWNER_ID, 1).map((e) => e.id)).toEqual([second.id]);
    expect(repos.episodes.recentOfCaller("a_b", OWNER_ID).map((e) => e.id)).toEqual([underscore.id]);
    expect(repos.episodes.recentOfCaller("a%", OWNER_ID)).toEqual([]);
  });
});

describe("nightly learning housekeeping", () => {
  test("prunes outcomes and the ledger, purges long-retired lessons, retires failing skills and keeps the weekly summary going", async () => {
    const w = learningWorld();
    w.repos.outcomes.record(outcome({ turnId: "old", endedAt: T0 - OUTCOME_RETENTION_MS - 1 }));
    w.repos.outcomes.record(outcome({ turnId: "recent", endedAt: T0 - DAY }));
    const stale = w.repos.learningEvents.record({
      kind: "lesson", action: "add", status: "pending", scopeKey: "global", summary: "stale", origin: "owner", source: "turn", createdAt: T0 - LEDGER_PENDING_MS - 1,
    });
    const gone = w.repos.lessons.add({ kind: "global", scopeKey: "global", text: "long retired", origin: "owner", source: "turn" }).lesson;
    const lately = w.repos.lessons.add({ kind: "global", scopeKey: "global", text: "lately retired", origin: "owner", source: "turn" }).lesson;
    w.repos.lessons.retire(gone.id, "removed", { at: T0 - LESSON_RETIRED_RETENTION_MS - 1 });
    w.repos.lessons.retire(lately.id, "removed", { at: T0 - DAY });
    w.skills.create({ content: "---\nname: Notes\ndescription: Writes notes.\n---\n# Notes\n" });
    for (let i = 0; i < 5; i++) w.repos.skills.markUsed(["notes"], T0);
    for (let i = 0; i < 4; i++) w.repos.skills.markFailed(["notes"]);

    w.learning.nightly(T0);
    expect(w.repos.outcomes.get("old")).toBeNull();
    expect(w.repos.outcomes.get("recent")).not.toBeNull();
    expect(w.repos.learningEvents.get(stale.id)).toMatchObject({ status: "rejected", resolvedBy: "expired" });
    expect(w.repos.lessons.getAny(gone.id)).toBeNull();
    expect(w.repos.lessons.getAny(lately.id)).not.toBeNull();
    expect(w.skills.get("notes")?.enabled).toBe(false);
    await w.tasks.idle(2_000);
    // The first night starts the first week of the summary.
    expect(w.repos.settings.get(WEEKLY_SUMMARY_KEY)).toBe(String(T0));
  });
});
