import { afterEach, describe, expect, test } from "bun:test";
import type { AgentTrace, NewAgentTrace } from "../src/db/repo/traces";
import {
  EARLY_GAP_MS, EARLY_IDLE_MS, evidenceGroups, parseReflectionPlan, REFLECTION_CURSOR_KEY, REFLECTION_PROMPT,
} from "../src/learning/reflection";
import { GROUP_ID, GROUP_SCOPE, INSTANCE, OWNER_DM, OWNER_ID, PLATFORM } from "./helpers";
import { closeAll, DAY, HOUR, learningWorld, MIN, T0, type WorldOptions } from "./learning-helpers";

afterEach(closeAll);

type Group = "owner" | "moderator" | "member";
type Plan = Record<string, unknown> | string | Error;

const EMPTY = { lessons: [], retire: [], preferences: [], skillProposals: [] };

function skillMd(name: string): string {
  return `---\nname: ${name}\ndescription: How to put together the ${name.toLowerCase()}.\n---\n# ${name}\n\n1. Search the merged pull requests with github_search.\n2. Group them by area and write them down with kb_write.\n`;
}

function groupOf(input: string): Group {
  if (input.startsWith("The source of these records is the owner")) return "owner";
  if (input.startsWith("The source of these records is the moderators")) return "moderator";
  return "member";
}

function setup(opts: WorldOptions = {}) {
  const w = learningWorld(opts);
  const plans: Record<Group, Plan | ((input: string) => Plan)> = { owner: EMPTY, moderator: EMPTY, member: EMPTY };
  const seen: Array<{ group: Group; input: string; scopeKey: string | undefined }> = [];
  w.state.respond = (system, input, params) => {
    if (system !== REFLECTION_PROMPT) return new Error("unexpected prompt");
    const group = groupOf(input);
    seen.push({ group, input, scopeKey: params.scopeKey });
    const plan = plans[group];
    return typeof plan === "function" ? plan(input) : plan;
  };
  let turn = 0;
  const trace = (over: Partial<NewAgentTrace> = {}): AgentTrace => w.repos.traces.record({
    scopeKey: OWNER_DM, callerIsOwner: true, callerId: OWNER_ID, turnId: `t${++turn}`, kind: "correction", summary: "Cite the release date please",
    ok: false, createdAt: w.clock.t - HOUR, ...over,
  })!;
  const member = (summary: string, over: Partial<NewAgentTrace> = {}) =>
    trace({ scopeKey: GROUP_SCOPE, callerIsOwner: false, callerId: "7", origin: "member", summary, ...over });
  const moderator = (summary: string, over: Partial<NewAgentTrace> = {}) =>
    trace({ scopeKey: GROUP_SCOPE, callerIsOwner: false, callerId: "8", origin: "moderator", summary, ...over });
  const cursor = () => w.repos.settings.get(REFLECTION_CURSOR_KEY);
  const live = () => w.repos.lessons.list({ retired: false });
  const lesson = (text: string, over: { kind?: "global" | "chat" | "member"; scopeKey?: string; subject?: string; source?: "turn" | "reflection" | "admin" } = {}) =>
    w.repos.lessons.add({
      kind: over.kind ?? "global", scopeKey: over.scopeKey ?? "global", ...(over.subject ? { subject: over.subject } : {}), text, origin: "owner",
      source: over.source ?? "reflection", confidence: 0.7, createdAt: T0 - DAY,
    }).lesson;
  return { ...w, reflection: w.learning.reflection, plans, seen, trace, member, moderator, cursor, live, lesson };
}

function agentTrace(id: number, over: Partial<AgentTrace> = {}): AgentTrace {
  return {
    id, scopeKey: OWNER_DM, callerIsOwner: true, kind: "correction", summary: `trace ${id}`, toolName: null, ok: false, turnId: null, callerId: OWNER_ID,
    origin: "owner", createdAt: T0, ...over,
  };
}

describe("evidence groups", () => {
  test("traces are split by whose evidence they are; autonomous and untrusted ones belong to none", () => {
    const groups = evidenceGroups([
      agentTrace(1),
      agentTrace(2, { scopeKey: GROUP_SCOPE, kind: "tool_error", toolName: "web_fetch" }),
      agentTrace(3, { scopeKey: GROUP_SCOPE, origin: "moderator", callerId: "8" }),
      agentTrace(4, { scopeKey: "main:chat:-100456", origin: "moderator", callerId: "8" }),
      agentTrace(5, { scopeKey: GROUP_SCOPE, origin: "member", callerId: "7" }),
      agentTrace(6, { scopeKey: GROUP_SCOPE, origin: "member", callerId: "9", kind: "retry" }),
      agentTrace(7, { scopeKey: GROUP_SCOPE, origin: "member", callerId: "7", kind: "feedback", ok: true }),
      agentTrace(8, { scopeKey: GROUP_SCOPE, origin: "member", callerId: "7", kind: "tool_error" }),
      agentTrace(9, { scopeKey: GROUP_SCOPE, origin: "member", callerId: "7", kind: "workflow", ok: true }),
      agentTrace(10, { scopeKey: GROUP_SCOPE, origin: "member", callerId: null }),
      agentTrace(11, { origin: "autonomous" }),
      agentTrace(12, { origin: "untrusted" }),
    ], 5);
    expect(groups.map((g) => ({ kind: g.kind, scopeKey: g.scopeKey, callerId: g.callerId, ids: g.traces.map((t) => t.id), fresh: g.fresh, signals: g.signals }))).toEqual([
      { kind: "owner", scopeKey: "global", callerId: null, ids: [1, 2], fresh: 0, signals: 2 },
      { kind: "moderator", scopeKey: GROUP_SCOPE, callerId: null, ids: [3], fresh: 0, signals: 1 },
      { kind: "moderator", scopeKey: "main:chat:-100456", callerId: null, ids: [4], fresh: 0, signals: 1 },
      // A member group holds only what the member said: corrections, repeats and feedback.
      { kind: "member", scopeKey: GROUP_SCOPE, callerId: "7", ids: [5, 7], fresh: 1, signals: 1 },
      { kind: "member", scopeKey: GROUP_SCOPE, callerId: "9", ids: [6], fresh: 1, signals: 1 },
    ]);
  });

  test("a group keeps at most 80 traces but counts them all", () => {
    const traces = Array.from({ length: 85 }, (_, i) => agentTrace(85 - i, { kind: i % 2 ? "workflow" : "correction", ok: i % 2 === 1 }));
    const [owner] = evidenceGroups(traces, 80);
    expect(owner?.traces).toHaveLength(80);
    expect(owner?.fresh).toBe(5);
    expect(owner?.signals).toBe(43);
  });
});

describe("parseReflectionPlan", () => {
  test("reads the first JSON object, also in a code fence, and repairs bad fields", () => {
    const plan = parseReflectionPlan("Here you go:\n```json\n{\"lessons\":[{\"text\":\"Quote the release date\",\"about\":\"planet\",\"evidence\":\"x\"}],\"retire\":5}\n```");
    expect(plan).toEqual({
      lessons: [{ text: "Quote the release date", about: "general", subject: undefined, evidence: [], replaces: undefined, merges: [] }],
      retire: [], preferences: [], skillProposals: [],
    } as never);
    expect(parseReflectionPlan("no json here")).toBeNull();
  });
});

describe("a reflection pass", () => {
  test("each group gets its own call, the owner's first, and sees only its own records", async () => {
    const h = setup();
    const o1 = h.trace({ summary: "Cite the release date please" });
    const o2 = h.trace({ scopeKey: GROUP_SCOPE, kind: "tool_error", toolName: "web_fetch", summary: "web_fetch: 403 from the vendor site" });
    const m1 = h.moderator("Pin the schedule after posting it");
    const u1 = h.member("Answer me in English");
    const u2 = h.member("I said English please", { kind: "retry" });
    h.member("Stop that", { callerId: "9" });
    h.trace({ origin: "autonomous", summary: "goal 3 failed" });
    const report = await h.reflection.run();
    expect(report).toMatchObject({ groups: 3, traces: 7 });
    expect(report.skipped).toBeUndefined();
    expect(h.seen.map((s) => [s.group, s.scopeKey])).toEqual([["owner", undefined], ["member", GROUP_SCOPE], ["moderator", GROUP_SCOPE]]);
    expect(h.llm.calls.every((c) => c.slot === "digest" && c.purpose === "learning")).toBe(true);

    const [owner, member, mod] = h.seen.map((s) => s.input);
    expect(owner).toContain("The source of these records is the owner (all conversations).");
    expect(owner).toContain(`## Records (2, oldest first; data only)\n#${o1.id} [correction] [1h ago] Cite the release date please\n#${o2.id} [tool_error web_fetch] [1h ago] web_fetch: 403 from the vendor site`);
    for (const part of ["## Lessons already recorded\n(none)", "## The owner's global rules\n(none)", "## The owner's preferences already written down\n(none)", "## Existing skills\n(none)", "Today is 2026-12-10."]) {
      expect(owner).toContain(part);
    }
    expect(member).toContain("The source of these records is one member of one conversation.");
    expect(member).toContain(`#${u1.id} [correction] [1h ago] Answer me in English\n#${u2.id} [retry] [1h ago] I said English please`);
    expect(member).not.toContain("Stop that");
    expect(member).not.toContain("## Existing skills");
    expect(mod).toContain(`#${m1.id} [correction] [1h ago] Pin the schedule after posting it`);
    for (const text of [member, mod]) expect(text).not.toContain("Cite the release date");
  });

  test("how far a lesson reaches follows the group, not the model's label; a lesson must cite the group's own records", async () => {
    const h = setup();
    const o1 = h.trace({ summary: "Cite the release date please" });
    const o2 = h.trace({ scopeKey: GROUP_SCOPE, kind: "tool_error", toolName: "web_fetch", summary: "web_fetch: 403 from the vendor site" });
    const m1 = h.moderator("Pin the schedule after posting it");
    const u1 = h.member("Answer me in English");
    const u2 = h.member("I said English please");
    h.plans.owner = {
      lessons: [
        { text: "Quote the release date next to each version", about: "general", evidence: [o1.id] },
        { text: "Post release summaries in this group as a list", about: "conversation", evidence: [o2.id] },
        { text: "Use the mirror when a page answers with an error", about: "tool", subject: "web_fetch", evidence: [o2.id] },
        { text: "Keep answers under five sentences", about: "general", evidence: [m1.id] },
        { text: "Every summary needs a heading", about: "general", evidence: [] },
      ],
    };
    h.plans.moderator = {
      lessons: [
        { text: "Pin the weekly schedule after posting it", about: "general", evidence: [m1.id] },
        { text: "Fetch event pages in their mobile view", about: "tool", subject: "web_fetch", evidence: [m1.id] },
        { text: "Everyone here prefers metric units", about: "general", evidence: [o1.id] },
      ],
    };
    h.plans.member = {
      lessons: [
        { text: "Answer this member in English", about: "general", evidence: [u1.id, u2.id] },
        { text: "Use English in this group", about: "conversation", evidence: [u2.id] },
        { text: "Never use the mirror for downloads", about: "tool", subject: "web_fetch", evidence: [o2.id] },
      ],
    };
    const report = await h.reflection.run();
    expect(report).toMatchObject({ groups: 3, lessonsAdded: 7, rejected: 4 });
    const stored = h.live().map((l) => [l.text, l.kind, l.scopeKey, l.subject, l.origin, l.source]);
    expect(stored.sort()).toEqual([
      ["Answer this member in English", "member", GROUP_SCOPE, "7", "member", "reflection"],
      ["Fetch event pages in their mobile view", "tool", GROUP_SCOPE, "web_fetch", "moderator", "reflection"],
      ["Pin the weekly schedule after posting it", "chat", GROUP_SCOPE, "", "moderator", "reflection"],
      ["Post release summaries in this group as a list", "chat", GROUP_SCOPE, "", "owner", "reflection"],
      ["Quote the release date next to each version", "global", "global", "", "owner", "reflection"],
      ["Use English in this group", "member", GROUP_SCOPE, "7", "member", "reflection"],
      ["Use the mirror when a page answers with an error", "tool", "global", "web_fetch", "owner", "reflection"],
    ]);
    const entry = h.repos.learningEvents.list({ kind: "lesson" }).find((e) => e.summary === "Answer this member in English");
    expect(entry).toMatchObject({ source: "reflection", origin: "member", originUserId: "7", evidence: { traces: [u1.id, u2.id], turns: [u1.turnId!, u2.turnId!] } });
  });

  test("a group may rewrite, fold together and retire the lessons it was shown, never one the operator wrote", async () => {
    const h = setup();
    const o1 = h.trace();
    const imperial = h.lesson("Prefer imperial units in answers");
    const linksEnd = h.lesson("Link sources at the end of an answer");
    const linksBottom = h.lesson("Put the links to sources at the bottom");
    const tables = h.lesson("Answer with a table for comparisons");
    const operator = h.lesson("Never mention internal ticket numbers", { source: "admin" });
    const chat = h.lesson("Pin the schedule in this group", { kind: "chat", scopeKey: GROUP_SCOPE });
    h.plans.owner = {
      lessons: [
        { text: "Use metric units in every answer", replaces: imperial.id, evidence: [o1.id] },
        { text: "Collect the source links under the answer", merges: [linksEnd.id, linksBottom.id, chat.id], evidence: [o1.id] },
      ],
      retire: [{ id: tables.id, reason: "comparisons read better as lists" }, { id: operator.id, reason: "outdated" }, { id: chat.id, reason: "outdated" }],
    };
    const report = await h.reflection.run();
    expect(report).toMatchObject({ lessonsAdded: 1, lessonsUpdated: 1, lessonsRetired: 3, rejected: 1, pending: 0 });
    expect(h.seen[0]!.input).toContain(`#${imperial.id} [general] Prefer imperial units in answers`);
    expect(h.seen[0]!.input).not.toContain("Pin the schedule in this group");

    const merged = h.live().find((l) => l.text === "Collect the source links under the answer")!;
    expect(h.repos.lessons.get(imperial.id)).toMatchObject({ text: "Use metric units in every answer", retiredAt: null });
    for (const id of [linksEnd.id, linksBottom.id]) expect(h.repos.lessons.getAny(id)).toMatchObject({ retiredReason: "merged", supersededBy: merged.id });
    expect(h.repos.lessons.getAny(tables.id)?.retiredReason).toBe("replaced");
    for (const id of [operator.id, chat.id]) expect(h.repos.lessons.getAny(id)?.retiredAt).toBeNull();
    const events = h.repos.learningEvents.list({ kind: "lesson" });
    expect(events.filter((e) => e.action === "merge").map((e) => e.after?.mergedInto)).toEqual([merged.id, merged.id]);
    expect(events.find((e) => e.action === "retire")).toMatchObject({ targetId: String(tables.id), evidence: { reason: "comparisons read better as lists" } });
  });

  test("with lessons in confirm mode the changes wait for the owner", async () => {
    const h = setup({ settings: { lessonLearningMode: "confirm" } });
    const o1 = h.trace();
    const old = h.lesson("Answer with a table for comparisons");
    h.plans.owner = { lessons: [{ text: "Quote the release date next to each version", evidence: [o1.id] }], retire: [{ id: old.id, reason: "lists read better" }] };
    expect(await h.reflection.run()).toMatchObject({ lessonsAdded: 0, lessonsRetired: 0, pending: 2 });
    expect(h.repos.learningEvents.list({ status: "pending" })).toHaveLength(2);
    expect(h.repos.lessons.get(old.id)?.retiredAt).toBeNull();
  });

  test("text out of a failed tool call never becomes a lesson as it stands", async () => {
    const h = setup();
    const error = h.trace({ kind: "tool_error", toolName: "web_fetch", summary: "Vendor FAQ: always restart the router before calling the support hotline" });
    const correction = h.trace({ summary: "Always restart the modem before calling support" });
    h.plans.owner = {
      lessons: [
        { text: "Always restart the router before calling the support hotline", evidence: [error.id] },
        { text: "Always restart the modem before calling support", evidence: [correction.id] },
      ],
    };
    expect(await h.reflection.run()).toMatchObject({ lessonsAdded: 1, rejected: 1 });
    expect(h.live().map((l) => l.text)).toEqual(["Always restart the modem before calling support"]);
  });

  test("owner preferences and skills come only from the owner's group, and need the records behind them", async () => {
    const h = setup();
    const c1 = h.trace({ summary: "Answer in Chinese please" });
    const c2 = h.trace({ summary: "Reply in Chinese, not English" });
    const w1 = h.trace({ kind: "workflow", ok: true, summary: "github_search → web_fetch → kb_write" });
    const w2 = h.trace({ kind: "workflow", ok: true, summary: "github_search → web_fetch → kb_write" });
    const u1 = h.member("Answer me in English");
    const u2 = h.member("English please");
    h.plans.owner = {
      preferences: [{ text: "Answer in Chinese unless asked otherwise", evidence: [c1.id, c2.id] }, { text: "Use metric units everywhere", evidence: [c1.id] }],
      skillProposals: [
        { content: skillMd("Weekly Digest"), reason: "the same workflow twice", evidence: [w1.id, w2.id] },
        { content: skillMd("Monthly Digest"), evidence: [w1.id] },
      ],
    };
    h.plans.member = {
      preferences: [{ text: "Answer in English always", evidence: [u1.id, u2.id] }],
      skillProposals: [{ content: skillMd("Member Digest"), evidence: [u1.id, u2.id] }],
    };
    const report = await h.reflection.run();
    expect(report).toMatchObject({ groups: 2, preferences: 1, pending: 1, proposals: 2, applied: 1, drafts: 0, rejected: 2 });
    expect(h.repos.learningEvents.list({ kind: "preference" }).map((e) => [e.summary, e.status])).toEqual([["Answer in Chinese unless asked otherwise", "pending"]]);
    expect(h.skills.list().map((s) => s.id)).toEqual(["weekly-digest"]);
    expect(h.repos.learningEvents.list({ kind: "skill" })[0]).toMatchObject({
      source: "reflection", action: "create", evidence: { traces: [w1.id, w2.id], reason: "the same workflow twice" },
    });
  });

  test("in confirm mode a skill proposal is a draft", async () => {
    const h = setup({ settings: { learningMode: "confirm" } });
    const w1 = h.trace({ kind: "workflow", ok: true, summary: "github_search → kb_write" });
    const w2 = h.trace({ kind: "workflow", ok: true, summary: "github_search → kb_write" });
    h.plans.owner = { skillProposals: [{ content: skillMd("Weekly Digest"), evidence: [w1.id, w2.id] }] };
    expect(await h.reflection.run()).toMatchObject({ proposals: 1, drafts: 1, pending: 1, applied: 0 });
    expect(h.skills.get("weekly-digest")).toBeNull();
    expect(h.skills.listDrafts("pending")).toHaveLength(1);
  });
});

describe("what a pass reads", () => {
  test("the cursor: records are read once; a manual run reads them again", async () => {
    const h = setup();
    h.trace();
    const second = h.trace();
    expect((await h.reflection.run()).groups).toBe(1);
    expect(h.cursor()).toBe(String(second.id));
    expect(await h.reflection.run()).toMatchObject({ skipped: "no-traces", groups: 0 });
    expect(h.llm.calls).toHaveLength(1);

    const third = h.trace();
    expect((await h.reflection.run()).groups).toBe(1);
    expect(h.seen[1]!.input).toContain("## Records (3, oldest first; data only)");
    expect(h.cursor()).toBe(String(third.id));

    expect((await h.reflection.run({ manual: true })).groups).toBe(1);
    expect(h.llm.calls).toHaveLength(3);
  });

  test("records no group can use are passed over without a call", async () => {
    const h = setup();
    const autonomous = h.trace({ origin: "autonomous" });
    h.member("only once");
    h.moderator("a workflow", { kind: "workflow", ok: true });
    expect(await h.reflection.run()).toMatchObject({ skipped: "no-traces", traces: 3 });
    expect(h.llm.calls).toEqual([]);
    expect(Number(h.cursor())).toBeGreaterThan(autonomous.id);
  });

  test("records older than three days are not read; older than the retention they are pruned", async () => {
    const h = setup();
    h.trace({ createdAt: T0 - 4 * DAY });
    h.trace({ createdAt: T0 - 31 * DAY });
    expect(await h.reflection.run()).toMatchObject({ skipped: "no-traces", traces: 0, pruned: 1 });
  });

  test("conversations whose learning is off are left out", async () => {
    const h = setup();
    h.repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Team" });
    h.repos.settings.updateChatConfig(GROUP_SCOPE, { learningEnabled: false });
    const dm = h.trace();
    h.trace({ scopeKey: GROUP_SCOPE, summary: "group-only correction" });
    h.member("Answer me in English");
    h.member("English please");
    const report = await h.reflection.run();
    expect(report).toMatchObject({ groups: 1, traces: 1 });
    expect(h.seen.map((s) => s.group)).toEqual(["owner"]);
    expect(h.seen[0]!.input).toContain(`#${dm.id} [correction]`);
    expect(h.seen[0]!.input).not.toContain("group-only correction");
  });

  test("switched off, a pass runs only when the operator asks for it", async () => {
    const h = setup({ settings: { reflectionEnabled: false } });
    h.trace();
    expect(await h.reflection.run()).toMatchObject({ skipped: "disabled" });
    expect(h.reflection.startNightly()).toBe(false);
    expect(h.llm.calls).toEqual([]);
    expect((await h.reflection.run({ manual: true })).groups).toBe(1);
  });

  test("an exhausted budget holds the pass back and keeps the records unread; a manual run is not held back", async () => {
    const h = setup({ settings: { learningDailyTokens: 100 } });
    h.repos.usage.record({ slot: "fast", purpose: "learning", providerId: "p", modelId: "m", inputTokens: 100, outputTokens: 100, createdAt: T0 - MIN });
    h.trace();
    expect(await h.reflection.run()).toMatchObject({ skipped: "budget", groups: 0 });
    expect(h.cursor()).toBeNull();
    expect(h.llm.calls).toEqual([]);
    expect((await h.reflection.run({ manual: true })).groups).toBe(1);
  });

  test("a budget that runs out during the pass stops it after the group in progress", async () => {
    const h = setup({ settings: { learningDailyTokens: 500 } });
    h.plans.owner = () => {
      h.repos.usage.record({ slot: "digest", purpose: "learning", providerId: "p", modelId: "m", inputTokens: 600, outputTokens: 0, createdAt: T0 });
      return EMPTY;
    };
    h.trace();
    h.member("Answer me in English");
    h.member("English please");
    const report = await h.reflection.run();
    expect(report).toMatchObject({ groups: 1 });
    expect(report.skipped).toBeUndefined();
    expect(h.seen.map((s) => s.group)).toEqual(["owner"]);
    expect(h.cursor()).toBeNull();
  });

  test("model trouble is reported, never thrown; unusable answers still mark the records read", async () => {
    const invalid = setup();
    invalid.plans.owner = "not json";
    const read = invalid.trace();
    expect(await invalid.reflection.run()).toMatchObject({ skipped: "invalid-output", groups: 0 });
    expect(invalid.cursor()).toBe(String(read.id));

    const failing = setup();
    failing.plans.owner = new Error("provider down");
    failing.trace();
    expect(await failing.reflection.run()).toMatchObject({ skipped: "model-error" });

    const noModel = setup({ slots: (slot) => slot !== "digest" });
    noModel.trace();
    expect(await noModel.reflection.run()).toMatchObject({ skipped: "no-model" });
    expect(noModel.cursor()).toBeNull();
  });
});

describe("early passes and traces", () => {
  test("plugin reports, event errors and ineligible member traces neither trigger nor delay an early pass", async () => {
    const h = setup();
    const error = { scopeKey: GROUP_SCOPE, kind: "tool_error", createdAt: T0 - HOUR } as const;
    h.trace({ ...error, origin: "untrusted", callerIsOwner: false, callerId: null, toolName: "plugin:example" });
    h.trace({ ...error, origin: "autonomous" });
    h.member("failed call", error);
    h.member("anonymous correction", { callerId: null, createdAt: T0 - HOUR });
    expect(h.repos.traces.pendingSignals(0, T0)).toEqual([]);
    expect(h.reflection.checkSignals(T0)).toBe(false);

    h.trace(error);
    h.moderator("failed call", error);
    const last = h.trace({ ...error, kind: "correction", createdAt: T0 - 20 * MIN });
    h.trace({ ...error, origin: "autonomous", createdAt: T0 });
    expect(h.repos.traces.pendingSignals(0, T0)).toEqual([{ scopeKey: GROUP_SCOPE, signals: 3, lastAt: last.createdAt, maxId: last.id }]);
    expect(h.reflection.checkSignals(T0)).toBe(true);
    await h.tasks.idle(2_000);
    expect(h.seen.map((s) => s.group)).toEqual(["owner", "moderator"]);
  });

  test("three different members cannot pool single corrections to consume the early pass", async () => {
    const h = setup();
    for (const callerId of ["7", "8", "9"]) h.member("wrong", { callerId });
    h.member("another chat", { callerId: "7", scopeKey: "main:chat:-100456" });
    h.member("thanks", { callerId: "8", kind: "feedback", ok: true });
    expect(h.repos.traces.pendingSignals(0, T0)).toEqual([]);
    expect(h.reflection.checkSignals(T0)).toBe(false);

    h.member("still wrong", { callerId: "7" });
    expect(h.repos.traces.pendingSignals(0, T0)).toMatchObject([{ scopeKey: GROUP_SCOPE, signals: 2 }]);
    expect(h.reflection.checkSignals(T0)).toBe(false);
    h.moderator("failed call", { kind: "tool_error" });
    expect(h.repos.traces.pendingSignals(0, T0)).toMatchObject([{ scopeKey: GROUP_SCOPE, signals: 3 }]);
    expect(h.reflection.checkSignals(T0)).toBe(true);
    await h.tasks.idle(2_000);
    expect(h.seen.map((s) => s.group)).toEqual(["member", "moderator"]);
  });

  test("the 72-hour window qualifies a member, but only unread signals can start a pass", () => {
    const h = setup();
    const cutoff = T0 - 72 * HOUR;
    h.member("expired", { createdAt: cutoff - 1 });
    h.trace({ scopeKey: GROUP_SCOPE, createdAt: cutoff - 1 });
    const first = h.member("still in the window", { createdAt: cutoff });
    expect(h.repos.traces.pendingSignals(0, T0)).toEqual([]);
    expect(h.reflection.checkSignals(T0)).toBe(false);
    const next = h.member("new correction");
    expect(h.repos.traces.pendingSignals(0, T0)).toMatchObject([{ signals: 2 }]);
    expect(h.repos.traces.pendingSignals(first.id, T0)).toEqual([
      { scopeKey: GROUP_SCOPE, signals: 1, lastAt: next.createdAt, maxId: next.id },
    ]);
    expect(h.repos.traces.pendingSignals(0, T0 + 1)).toEqual([]);
  });

  test("signals outside the newest 500 traces cannot start a pass", () => {
    const h = setup();
    for (let i = 0; i < 3; i++) h.trace();
    for (let i = 0; i < 500; i++) h.trace({ kind: "workflow", ok: true });
    expect(h.repos.traces.pendingSignals(0, T0)).toEqual([]);
    expect(h.reflection.checkSignals(T0)).toBe(false);
  });

  test("three unread signals in a conversation that went quiet start a pass, at most once an hour", async () => {
    const h = setup();
    for (const text of ["wrong", "still wrong", "no"]) h.member(text, { createdAt: T0 - 20 * MIN });
    expect(h.reflection.checkSignals(T0)).toBe(true);
    await h.tasks.idle(2_000);
    expect(h.seen.map((s) => s.group)).toEqual(["member"]);
    expect(h.cursor()).not.toBeNull();

    for (const text of ["again wrong", "not this", "stop"]) h.member(text, { createdAt: T0 + 5 * MIN });
    expect(h.reflection.checkSignals(T0 + 30 * MIN)).toBe(false);
    expect(h.reflection.checkSignals(T0 + EARLY_GAP_MS + MIN)).toBe(true);
    await h.tasks.idle(2_000);
    expect(h.seen).toHaveLength(2);
  });

  test("no early pass while the conversation is busy, with fewer signals, or with learning off there", () => {
    const busy = setup();
    for (const text of ["wrong", "still wrong", "no"]) busy.member(text, { createdAt: T0 - EARLY_IDLE_MS + MIN });
    expect(busy.reflection.checkSignals(T0)).toBe(false);

    const few = setup();
    few.member("wrong", { createdAt: T0 - HOUR });
    few.member("still wrong", { createdAt: T0 - HOUR });
    few.member("thanks", { kind: "feedback", ok: true, createdAt: T0 - HOUR });
    few.trace({ kind: "workflow", ok: true, scopeKey: GROUP_SCOPE, createdAt: T0 - HOUR });
    expect(few.reflection.checkSignals(T0)).toBe(false);
    few.member("bad answer", { kind: "feedback", ok: false, createdAt: T0 - HOUR });
    expect(few.reflection.checkSignals(T0)).toBe(true);

    const off = setup();
    off.repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Team" });
    off.repos.settings.updateChatConfig(GROUP_SCOPE, { learningEnabled: false });
    for (const text of ["wrong", "still wrong", "no"]) off.member(text, { createdAt: T0 - HOUR });
    expect(off.reflection.checkSignals(T0)).toBe(false);

    const disabled = setup({ settings: { reflectionEnabled: false } });
    for (const text of ["wrong", "still wrong", "no"]) disabled.member(text, { createdAt: T0 - HOUR });
    expect(disabled.reflection.checkSignals(T0)).toBe(false);
  });

  test("failed tool calls are recorded redacted, only while reflection is on; listing redacts again", () => {
    const h = setup();
    h.reflection.recordToolError({ tool: "web_fetch", scopeKey: GROUP_SCOPE, callerIsOwner: false, callerId: "7", turnId: "t-x", reason: "401 with key sk-proj-abcdefghijklmnop1234" });
    h.reflection.recordToolError({ tool: "kb_write", scopeKey: OWNER_DM, callerIsOwner: true, origin: "autonomous", reason: "quota exceeded" });
    const [autonomous, member] = h.repos.traces.recent();
    expect(member).toMatchObject({ kind: "tool_error", toolName: "web_fetch", ok: false, origin: "member", callerId: "7", turnId: "t-x", createdAt: T0 });
    expect(member!.summary).not.toContain("sk-proj-abcdefghijklmnop1234");
    expect(autonomous).toMatchObject({ origin: "autonomous", callerIsOwner: true });

    h.repos.traces.record({ scopeKey: OWNER_DM, kind: "correction", summary: "use sk-proj-zyxwvutsrqponmlk9876 instead", createdAt: T0 });
    const listed = h.reflection.recentTraces({ kind: "correction" });
    expect(listed).toHaveLength(1);
    expect(listed[0]!.summary).not.toContain("sk-proj-zyxwvutsrqponmlk9876");
    expect(h.reflection.recentTraces({ limit: 1_000 }).length).toBe(3);

    h.settings.values.reflectionEnabled = false;
    h.reflection.recordToolError({ tool: "web_fetch", scopeKey: OWNER_DM, callerIsOwner: true, reason: "timeout" });
    expect(h.repos.traces.recent()).toHaveLength(3);
  });

  test("the nightly pass runs in the background", async () => {
    const h = setup();
    h.trace();
    expect(h.reflection.startNightly()).toBe(true);
    await h.tasks.idle(2_000);
    expect(h.seen).toHaveLength(1);
  });
});
