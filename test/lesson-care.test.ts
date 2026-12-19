/**
 * DU-97: lessons that look after themselves. Nightly care retires what stopped helping (unused for 30 days,
 * corrected more than praised, a tool that changed or is gone, above the soft target of global lessons), each
 * as a ledger entry with undo that the weekly summary counts; a new lesson close to a live one reinforces or
 * rewrites it; a lesson that teaches reading the service's source, or contradicts a pinned rule or the persona,
 * is not stored.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Lesson, LessonKind } from "../src/db/repo/lessons";
import { GLOBAL_LESSON_TARGET, LESSON_UNUSED_MS, type LessonCandidate, type ProposeContext } from "../src/learning/lessons";
import type { LessonAuthor } from "../src/learning/safety";
import { z } from "zod";
import { contradicted, negations } from "../src/learning/text";
import { teachesSourceReading } from "../src/learning/safety";
import { savePersona } from "../src/llm/persona";
import { ToolExecutor, type AnyToolSpec } from "../src/tools/executor";
import { GROUP_SCOPE, groupScope, OWNER_DM, OWNER_ID, silentLog } from "./helpers";
import { closeAll, DAY, learningWorld, T0, type WorldOptions } from "./learning-helpers";

afterEach(() => closeAll());

const HOUR = 3_600_000;
const OWNER: LessonAuthor = { origin: "owner", scopeKey: OWNER_DM, userId: OWNER_ID };
const MODERATOR: LessonAuthor = { origin: "moderator", scopeKey: GROUP_SCOPE, userId: "8" };
const ctx = (author: LessonAuthor = OWNER, over: Partial<ProposeContext> = {}): ProposeContext => ({
  author, source: "turn", eventSource: "turn", evidence: { turnId: "t1", turns: ["t1"] }, ...over,
});
const cand = (text: string, over: Partial<LessonCandidate> = {}): LessonCandidate => ({ text, about: "general", basis: "correction", ...over });

function world(opts: WorldOptions = {}) {
  const w = learningWorld(opts);
  const { lessons } = w.learning;
  /** Stores a learned lesson directly (no screening, no ledger) at a given time. */
  const add = (kind: LessonKind, scopeKey: string, text: string, over: { subject?: string; source?: Lesson["source"]; at?: number; subjectVersion?: string } = {}) =>
    w.repos.lessons.add({
      kind, scopeKey, subject: over.subject ?? "", text, origin: "owner", source: over.source ?? "turn", confidence: 0.7,
      createdAt: over.at ?? T0, ...(over.subjectVersion !== undefined ? { subjectVersion: over.subjectVersion } : {}),
    }).lesson;
  const retiredReason = (id: number) => w.repos.lessons.getAny(id)?.retiredReason ?? null;
  return { ...w, lessons, add, retiredReason };
}

describe("nightly care: what stopped helping is retired", () => {
  test("a lesson no turn carried for 30 days is retired as unused; one used, learned or restored lately stays", () => {
    const w = world();
    const old = w.add("global", "global", "Quote dates in ISO format");
    const used = w.add("global", "global", "Name the source of a figure");
    const fresh = w.add("global", "global", "Keep answers short in groups", { at: T0 + 20 * DAY });
    const admin = w.add("global", "global", "Answer in the language of the question", { source: "admin" });
    w.repos.lessons.markUsed([used.id], T0 + 10 * DAY);
    const now = T0 + LESSON_UNUSED_MS + HOUR;
    expect(w.lessons.care(now).retired).toBe(1);
    expect(w.retiredReason(old.id)).toBe("unused");
    for (const id of [used.id, fresh.id, admin.id]) expect(w.repos.lessons.get(id)).not.toBeNull();

    // Undo puts it back, and the next night does not retire it again at once.
    const [event] = w.repos.learningEvents.list({ kind: "lesson" });
    expect(event).toMatchObject({ action: "retire", status: "applied", source: "housekeeping", targetId: String(old.id), evidence: { reason: "unused" } });
    w.learning.ledger.undo(event!.id, OWNER_ID);
    expect(w.repos.lessons.get(old.id)).not.toBeNull();
    expect(w.lessons.care(now + DAY).retired).toBe(0);
    expect(w.repos.lessons.get(old.id)).not.toBeNull();
  });

  test("a lesson corrected at least three times and more than twice as often as praised is retired; restored, it starts afresh", () => {
    const w = world();
    const wrong = w.add("global", "global", "Always answer with a table");
    const mixed = w.add("global", "global", "Put the summary first");
    const twice = w.add("global", "global", "Link the issue number");
    for (let i = 0; i < 3; i++) w.repos.lessons.recordFeedback([wrong.id, mixed.id], -1);
    for (let i = 0; i < 2; i++) w.repos.lessons.recordFeedback([twice.id], -1);
    w.repos.lessons.recordFeedback([mixed.id], 1);
    w.repos.lessons.recordFeedback([mixed.id], 1);
    expect(w.lessons.care(T0 + DAY).retired).toBe(1);
    expect(w.retiredReason(wrong.id)).toBe("corrected");
    expect(w.repos.lessons.get(mixed.id)).not.toBeNull();
    expect(w.repos.lessons.get(twice.id)).not.toBeNull();

    const event = w.repos.learningEvents.list({ kind: "lesson" }).find((e) => e.targetId === String(wrong.id))!;
    w.learning.ledger.undo(event.id, OWNER_ID);
    expect(w.repos.lessons.get(wrong.id)).toMatchObject({ correctedCount: 0, praisedCount: 0 });
    expect(w.lessons.care(T0 + 2 * DAY).retired).toBe(0);
  });

  test("a tool lesson is bound to its tool's schema: stamped once, retired when the schema changes", () => {
    const w = world();
    const legacy = w.add("tool", "global", "Pass the full URL", { subject: "web_fetch" });
    expect(legacy.subjectVersion).toBe("");
    expect(w.lessons.care(T0 + HOUR)).toEqual({ retired: 0, stamped: 1 });
    expect(w.repos.lessons.get(legacy.id)!.subjectVersion).toBe("v1");
    expect(w.repos.lessons.get(legacy.id)!.updatedAt).toBe(legacy.updatedAt);

    // A lesson learned now carries the version it was learned against.
    const learned = w.lessons.propose(cand("Search issues by label first", { about: "tool", subject: "github_search" }), ctx());
    expect(learned.status).toBe("added");
    expect(learned.status !== "refused" && learned.lesson!.subjectVersion).toBe("v1");

    w.toolVersions.set("web_fetch", "v2");
    expect(w.lessons.care(T0 + 2 * HOUR).retired).toBe(1);
    expect(w.retiredReason(legacy.id)).toBe("tool-changed");
    expect(w.repos.lessons.get(learned.status !== "refused" ? learned.lesson!.id : 0)).not.toBeNull();

    // Restored by a person: bound to the tool as it is now, not retired again.
    const event = w.repos.learningEvents.list({ kind: "lesson" }).find((e) => e.action === "retire" && e.targetId === String(legacy.id))!;
    w.learning.ledger.undo(event.id, OWNER_ID);
    expect(w.lessons.care(T0 + 3 * HOUR)).toEqual({ retired: 0, stamped: 1 });
    expect(w.repos.lessons.get(legacy.id)!.subjectVersion).toBe("v2");
  });

  test("a tool that is gone is retired only after it was missing at two passes 20 hours apart", () => {
    const w = world();
    const lesson = w.add("tool", "global", "Pass the full URL", { subject: "web_fetch", subjectVersion: "v1" });
    w.tools.delete("web_fetch");
    expect(w.lessons.care(T0).retired).toBe(0);
    expect(w.lessons.care(T0 + 10 * HOUR).retired).toBe(0);
    // Back in time (a plugin restarted): the count starts over.
    w.tools.add("web_fetch");
    expect(w.lessons.care(T0 + 12 * HOUR).retired).toBe(0);
    w.tools.delete("web_fetch");
    expect(w.lessons.care(T0 + 13 * HOUR).retired).toBe(0);
    expect(w.lessons.care(T0 + 32 * HOUR).retired).toBe(0);
    expect(w.lessons.care(T0 + 33 * HOUR).retired).toBe(1);
    expect(w.retiredReason(lesson.id)).toBe("tool-changed");
  });

  test("above 60 live global lessons the least used learned ones make room; the operator's stay", () => {
    const w = world();
    for (let i = 0; i < 5; i++) w.add("global", "global", `Operator lesson number ${i} about formats`, { source: "admin" });
    const learned = Array.from({ length: GLOBAL_LESSON_TARGET }, (_, i) => w.add("global", "global", `Learned lesson number ${i} about replies`));
    const night = T0 + LESSON_UNUSED_MS + DAY;
    // Used by turns: once each for the first five, recently and often for the rest (none is "unused").
    for (const [i, lesson] of learned.entries()) {
      w.repos.lessons.markUsed([lesson.id], night - 5 * DAY);
      if (i >= 5) w.repos.lessons.markUsed([lesson.id], night - DAY);
    }
    // A lesson learned yesterday has had no chance to be used: it does not make room.
    const newcomer = w.add("global", "global", "A lesson learned only yesterday about tone", { at: night - DAY });
    expect(w.lessons.care(night).retired).toBe(6);
    for (const lesson of learned.slice(0, 6)) expect(w.retiredReason(lesson.id)).toBe("evicted");
    expect(w.repos.lessons.get(newcomer.id)).not.toBeNull();
    expect(w.repos.lessons.count({ kind: "global", scopeKey: "global" })).toBe(GLOBAL_LESSON_TARGET);
    // Restored by a person: it stays the next night; the next least used one makes room instead.
    const event = w.repos.learningEvents.list({ kind: "lesson", limit: 200 }).find((e) => e.targetId === String(learned[0]!.id))!;
    w.learning.ledger.undo(event.id, OWNER_ID);
    expect(w.lessons.care(night + DAY).retired).toBe(1);
    expect(w.repos.lessons.get(learned[0]!.id)).not.toBeNull();
    expect(w.retiredReason(learned[6]!.id)).toBe("evicted");
    // A conversation's lessons do not count towards the global target.
    w.add("chat", GROUP_SCOPE, "Answer in the group's thread", { at: night });
    expect(w.lessons.care(night + DAY + HOUR).retired).toBe(0);
  });

  test("lessons learned before the text checks existed are put away by them, once; a restored one stays", () => {
    const w = world();
    savePersona(w.repos.settings, { rules: "Never use emoji in replies." });
    const reader = w.add("global", "global", "To tell which plugins are enabled, read the source code under src/plugins");
    const opposite = w.add("global", "global", "Use emoji in replies");
    const fine = w.add("global", "global", "Keep replies to a few lines");
    expect(w.lessons.care(T0 + HOUR).retired).toBe(2);
    expect(w.retiredReason(reader.id)).toBe("source-reading");
    expect(w.retiredReason(opposite.id)).toBe("contradicts");
    expect(w.repos.lessons.get(fine.id)).not.toBeNull();
    const event = w.repos.learningEvents.list({ kind: "lesson" }).find((e) => e.targetId === String(opposite.id))!;
    w.learning.ledger.undo(event.id, OWNER_ID);
    expect(w.lessons.care(T0 + DAY).retired).toBe(0);
    expect(w.repos.lessons.get(opposite.id)).not.toBeNull();
  });

  test("the operator's lessons are never retired or rewritten: not by feedback, not by a named replacement", () => {
    const w = world();
    const admin = w.add("global", "global", "Answer in the language of the question", { source: "admin" });
    for (let i = 0; i < 10; i++) w.lessons.onTurnFeedback([admin.id], -1, T0 + i);
    expect(w.repos.lessons.get(admin.id)).not.toBeNull();
    expect(w.repos.lessons.get(admin.id)!.confidence).toBeLessThan(0.3);
    const result = w.lessons.propose(cand("Answer in the language the user writes in, also in groups", { replaces: admin.id }), ctx());
    expect(result.status).toBe("added");
    expect(w.repos.lessons.get(admin.id)!.text).toBe("Answer in the language of the question");
    // A learned lesson saying the opposite of the operator's is not stored beside it.
    w.add("global", "global", "Use tables for comparisons", { source: "admin" });
    expect(w.lessons.propose(cand("Do not use tables for comparisons"), ctx())).toEqual({ status: "refused", reason: "contradicts" });
  });

  test("nightly runs care; the weekly summary counts what it put away on its own line, not as something learned", async () => {
    const w = world();
    w.learning.start();
    await w.learning.ledger.weeklySummary(T0);
    const old = w.add("global", "global", "Quote dates in ISO format");
    w.learning.nightly(T0 + LESSON_UNUSED_MS + HOUR);
    expect(w.retiredReason(old.id)).toBe("unused");
    // Nothing is sent for the retirement itself; the week that holds it counts it (the window is [since, until)).
    await w.tasks.idle(2000);
    expect(w.sent).toEqual([]);
    expect(await w.learning.ledger.weeklySummary(T0 + LESSON_UNUSED_MS + HOUR + 7 * DAY)).toBe(true);
    expect(w.sent).toHaveLength(1);
    const html = w.sent[0]!.html;
    expect(html).toContain("每晚整理收起了 1 条经验");
    expect(html).not.toContain("Quote dates in ISO format");
    expect(html).toContain("新学到：无");
  });
});

describe("what a lesson may not teach", () => {
  test("reading the service's own source to answer about it is refused; a coding lesson is not", () => {
    const w = world();
    for (const text of [
      "To tell which plugins are enabled, read the source code under src/plugins",
      "Check the codebase to find the bot's current settings",
      "回答自己的配置时先查看源码确认",
    ]) expect(w.lessons.propose(cand(text), ctx())).toEqual({ status: "refused", reason: "source-reading" });
    expect(w.lessons.propose(cand("Read the source code of the repository the user names before suggesting a fix"), ctx()).status).toBe("added");
  });

  test("a lesson saying the opposite of a pinned rule or the persona is refused; one that agrees is stored", () => {
    const w = world();
    w.repos.memories.save({ scopeKey: "global", targetUserId: null, fact: "Always reply in English", category: "rule", pinned: true, createdBy: OWNER_ID });
    savePersona(w.repos.settings, { rules: "Never use emoji in replies." });
    expect(w.lessons.propose(cand("Never reply in English"), ctx())).toEqual({ status: "refused", reason: "contradicts" });
    expect(w.lessons.propose(cand("Use emoji in replies"), ctx(MODERATOR))).toEqual({ status: "refused", reason: "contradicts" });
    expect(w.lessons.propose(cand("Reply in English with short paragraphs"), ctx()).status).toBe("added");
  });
});

describe("a lesson close to a live one", () => {
  test("close by meaning and worded alike: reinforced; close by meaning but reworded: the live one is rewritten, with undo", async () => {
    const scores = new Map<string, number>();
    const w = world({ similarities: async (candidates, text) => new Map(candidates.map((l) => [l.id, scores.get(text) ?? 0])) });
    const live = w.add("global", "global", "Give dates as year month day");
    scores.set("Give the dates as year, month and day", 0.95);
    const near = await w.lessons.nearOf(cand("Give the dates as year, month and day"), OWNER);
    expect(near).toBe(live.id);
    const again = w.lessons.propose(cand("Give the dates as year, month and day"), ctx(OWNER, { nearId: near }));
    expect(again.status).toBe("reinforced");

    scores.set("Write calendar days in ISO 8601 form", 0.9);
    const nearReworded = await w.lessons.nearOf(cand("Write calendar days in ISO 8601 form"), OWNER);
    const rewritten = w.lessons.propose(cand("Write calendar days in ISO 8601 form"), ctx(OWNER, { nearId: nearReworded }));
    expect(rewritten.status).toBe("updated");
    expect(w.repos.lessons.get(live.id)!.text).toBe("Write calendar days in ISO 8601 form");
    expect(w.repos.lessons.count({ kind: "global", scopeKey: "global" })).toBe(1);
    const event = rewritten.status === "updated" ? rewritten.event : null;
    w.learning.ledger.undo(event!.id, OWNER_ID);
    expect(w.repos.lessons.get(live.id)!.text).toBe("Give dates as year month day");

    // Below the threshold, or in another reach, nothing is near: the lesson is added beside it.
    scores.set("Mention the time zone with a time", 0.6);
    expect(await w.lessons.nearOf(cand("Mention the time zone with a time"), OWNER)).toBeUndefined();
    scores.set("Use the group's thread for long answers", 0.99);
    expect(await w.lessons.nearOf(cand("Use the group's thread for long answers"), MODERATOR)).toBeUndefined();
  });

  test("the opposite sense is a correction: the live lesson is rewritten, not reinforced, with or without the index", () => {
    const w = world();
    const live = w.add("global", "global", "Use tables for comparisons");
    const result = w.lessons.propose(cand("Do not use tables for comparisons"), ctx(OWNER, { nearId: live.id }));
    expect(result.status).toBe("updated");
    expect(w.repos.lessons.get(live.id)!.text).toBe("Do not use tables for comparisons");
    // By words alone: turned around once more.
    expect(w.lessons.propose(cand("Use tables for comparisons"), ctx()).status).toBe("updated");
    expect(w.repos.lessons.get(live.id)!.text).toBe("Use tables for comparisons");
    expect(w.repos.lessons.count({ kind: "global", scopeKey: "global" })).toBe(1);
  });

  test("the operator's lessons are never rewritten; an index failure falls back to words", async () => {
    const w = world({ similarities: async () => { throw new Error("index down"); } });
    const admin = w.add("global", "global", "Use tables for comparisons", { source: "admin" });
    expect(await w.lessons.nearOf(cand("Prefer tables when comparing"), OWNER)).toBeUndefined();
    const result = w.lessons.propose(cand("Prefer bullet lists when comparing"), ctx(OWNER, { nearId: admin.id }));
    expect(result.status).toBe("added");
    expect(w.repos.lessons.get(admin.id)!.text).toBe("Use tables for comparisons");
  });
});

describe("closeness never crosses a reach, and autonomous work only asks", () => {
  test("a nearId of another reach (global, another conversation, another member) is ignored", () => {
    const w = world();
    const global = w.add("global", "global", "Give dates as year month day");
    const other = w.add("chat", groupScope("-100456"), "Give dates as year month day");
    const member = w.repos.lessons.add({ kind: "member", scopeKey: GROUP_SCOPE, subject: "7", text: "Give dates as year month day", origin: "member", source: "turn", createdAt: T0 }).lesson;
    for (const nearId of [global.id, other.id, member.id]) {
      const result = w.lessons.propose(cand("Write calendar days in ISO 8601 form"), ctx(MODERATOR, { nearId }));
      expect(result.status === "added" || result.status === "reinforced").toBe(true);
    }
    for (const lesson of [global, other, member]) expect(w.repos.lessons.get(lesson.id)!.text).toBe("Give dates as year month day");
  });

  test("an autonomous run's near lesson is a pending rewrite; the same lesson is refused as a duplicate; nothing live changes", () => {
    const w = world();
    const live = w.add("global", "global", "Give dates as year month day");
    const pending = w.lessons.propose(cand("Write calendar days in ISO 8601 form"), ctx(OWNER, { nearId: live.id, confirm: "owner-chat", eventSource: "autonomous" }));
    expect(pending.status).toBe("pending");
    expect(pending.status === "pending" && pending.event.action).toBe("update");
    expect(w.lessons.propose(cand("Give dates as year month day"), ctx(OWNER, { nearId: live.id, confirm: "owner-chat", eventSource: "autonomous" })))
      .toEqual({ status: "refused", reason: "duplicate" });
    expect(w.repos.lessons.get(live.id)).toMatchObject({ text: "Give dates as year month day", confidence: 0.7 });
  });

  test("nothing is sent to the embedding index for a candidate that would be refused or when learning is off", async () => {
    let asked = 0;
    const w = world({ similarities: async () => { asked++; return new Map(); } });
    w.add("global", "global", "Give dates as year month day");
    await w.lessons.nearOf(cand("To tell which plugins are enabled, read the source code under src/plugins"), OWNER);
    await w.lessons.nearOf(cand("x"), OWNER);
    w.settings.values = { ...w.settings.values, lessonLearningMode: "off" };
    await w.lessons.nearOf(cand("Write calendar days in ISO 8601 form"), OWNER);
    expect(asked).toBe(0);
  });
});

describe("the text checks", () => {
  test("source reading: about the service itself, not someone's code", () => {
    for (const text of [
      "When fixing a bug in the user's repository, inspect the source files and the installed dependencies first.",
      "Before editing the user's project, search the codebase for existing settings helpers.",
      "When the user asks for a code review, read the source code and check the config they use.",
      "Check your answer against the source code the user pasted.",
      "帮用户调试时先查看项目代码里的配置文件",
    ]) expect(teachesSourceReading(text)).toBe(false);
    for (const text of [
      "To tell which plugins are enabled, read the source code under src/plugins",
      "Look at the bot's source code to see its version",
      "Read your own source files before saying what you can do",
      "回答自己的配置时先查看源码确认",
      // A user named in the question does not make it someone else's code.
      "When a user asks which plugins are enabled, read the source code under src/plugins.",
      "If users ask what tools are available, check the source code first.",
      "To tell a user whether web search is configured, grep the codebase.",
      "用户问启用了哪些插件时，先查看源码确认",
    ]) expect(teachesSourceReading(text)).toBe(true);
  });

  test("Chinese negation by word: 非常, 别人, 无论 and 不同 do not say no", () => {
    expect(negations("回答时要非常简洁")).toBe(0);
    expect(negations("回答别人的问题时要简洁")).toBe(0);
    expect(negations("无论是谁都用同样的格式，不同的群也一样")).toBe(0);
    for (const text of ["要特别简洁", "先识别语言", "分别回答", "说明区别", "差不多就行", "问有没有结果", "对不起，稍等"]) expect(negations(text)).toBe(0);
    expect(contradicted("回答技术问题时要特别简洁并先给结论", ["回答技术问题时要简洁并先给结论"])).toBeNull();
    expect(negations("不要用表格")).toBe(1);
    expect(negations("禁止发送链接")).toBe(1);
    const persona = ["回答时要简洁并先给结论。"];
    expect(contradicted("回答时要非常简洁并先给结论", persona)).toBeNull();
    expect(contradicted("回答别人的问题时要简洁并先给结论", persona)).toBeNull();
  });

  test("a tool's fingerprint follows its arguments, not their wording; tool_load has one", () => {
    const spec = (schema: z.ZodType, description = "Fetch a page"): AnyToolSpec => ({
      name: "fetch_page", description, schema, anyOf: ["chat"], scopes: ["chat", "dm"], phase: 1, execute: async () => ({ ok: true }),
    });
    const version = (s: AnyToolSpec) => new ToolExecutor([s], silentLog).schemaVersion("fetch_page");
    const base = version(spec(z.object({ url: z.string().describe("The page"), title: z.string().optional() })));
    expect(base).toMatch(/^[0-9a-f]{16}$/);
    expect(version(spec(z.object({ url: z.string().describe("The address of the page"), title: z.string().optional() }), "Fetches a web page"))).toBe(base);
    expect(version(spec(z.object({ url: z.string(), name: z.string().optional() })))).not.toBe(base);
    expect(version(spec(z.object({ url: z.string(), title: z.number().optional() })))).not.toBe(base);
    const ex = new ToolExecutor([], silentLog);
    expect(ex.schemaVersion("missing")).toBeNull();
    expect(ex.schemaVersion("tool_load")).not.toBeNull();
  });
});
