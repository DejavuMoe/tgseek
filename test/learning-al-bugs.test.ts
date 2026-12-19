import { afterEach, expect, test } from "bun:test";
import type { FinishedTurn } from "../src/learning/pipeline";
import { scriptsWrittenAndRun } from "../src/learning/skills";
import { EpisodeWriter } from "../src/memory/episodes";
import { groupScope, INSTANCE, OWNER_DM, OWNER_ID, PLATFORM } from "./helpers";
import { closeAll, DAY, ledgerSetup, learningWorld, outcome, ownerTurn, sessionEvent, storeEpisode, T0 } from "./learning-helpers";

afterEach(closeAll);
type World = ReturnType<typeof learningWorld>;
const md = (name = "Orchard") => `---
name: ${name}
description: Count the orchard inventory.
---
# ${name}
Gather the harvest logs for each orchard, total the crates of apples and pears separately and file the monthly inventory report.
`;
const reaction = { scopeKey: OWNER_DM, messageId: "a", byOwner: true, userId: OWNER_ID, added: ["👎"], removed: [] };
function turn(turnId: string, over: Partial<FinishedTurn> = {}): FinishedTurn {
  return { turnId, laneKey: OWNER_DM, scopeKey: OWNER_DM, callerId: OWNER_ID, callerIsOwner: true, callerCanManage: true,
    isOwnerDm: true, wake: "dm", status: "ok", messageId: turnId, userText: "Please check the weekly release notes", reply: "Done.",
    toolRuns: [], hitLimit: false, guardFired: false, lessonIds: [], skillIds: [], replyMessageIds: [turnId],
    startedAt: T0 + 2000, endedAt: T0 + 3000, learningEnabled: true, ...over };
}
function correctionWorld() {
  const w = learningWorld({ respond: () => ({ lessons: [] }) });
  w.learning.autoExtract.eligible = () => null;
  w.learning.autoExtract.extract = async () => ({ saved: [], updated: [], superseded: 0, duplicates: 0, pending: 0,
    correction: "Please include the release date", praise: false, remember: false });
  return w;
}
function disable(w: World) {
  w.repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: OWNER_ID, chatType: "private", title: "owner" });
  w.repos.settings.updateChatConfig(OWNER_DM, { learningEnabled: false });
}
function draft(w: World, turnId: string) {
  const episode = storeEpisode(w.repos);
  w.repos.outcomes.record(outcome({ turnId, toolCalls: 6 }));
  return w.learning.skillLifecycle.considerEpisode(episode, [ownerTurn(turnId, episode.request)]);
}
test("AL-08 DM topics, callers, autonomous runs and fresh cuts separate retries", async () => {
  for (const variant of ["thread", "caller", "goal", "fresh"]) {
    const w = correctionWorld();
    const b = turn("b", { threadId: "blue" });
    const a = outcome({ turnId: "a", threadId: variant === "thread" ? "red" : "blue",
      callerId: variant === "caller" ? "other" : OWNER_ID, runKind: variant === "goal" ? "goal" : "live" });
    w.repos.outcomes.record(a);
    w.repos.sessionEvents.append({ ...a, kind: "user", content: b.userText, seq: 0, createdAt: T0 });
    if (variant === "fresh") w.repos.sessionEvents.append({ ...a, turnId: "cut", kind: "compaction", content: "", seq: 0,
      meta: { fresh: true, throughId: 1, threadId: "blue" }, createdAt: T0 + 1500 });
    w.learning.pipeline.turnEnded(b);
    await w.tasks.idle(2000);
    expect(w.repos.outcomes.get("a")).toMatchObject({ retried: false, feedback: 0 });
  }
});
test("AL-09 disabled chat keeps reply links without scoring feedback", () => {
  const w = learningWorld();
  disable(w);
  w.skills.create({ id: "orchard", content: md() });
  w.learning.pipeline.turnEnded(turn("a", { learningEnabled: false, skillIds: ["orchard"] }));
  expect(w.repos.outcomes.turnOfReply(OWNER_DM, "a")).toBeTruthy();
  expect(w.learning.pipeline.onReaction(reaction)).toBe(false);
  expect(w.repos.skills.get("orchard")!.recentUses).toBe(0);
});
test("AL-09 disabled episode cannot draft", async () => {
  const w = learningWorld({ respond: () => ({ worthSkill: true, content: md(), reason: "Repeated harvesting" }) });
  storeEpisode(w.repos);
  disable(w);
  expect(await draft(w, "a")).toEqual({ skipped: "off" });
  expect(w.llm.calls).toHaveLength(0);
});
test("AL-09 disabled similar episodes and late switch changes cannot supply a draft", async () => {
  const w = learningWorld();
  disable(w);
  storeEpisode(w.repos);
  const scopeKey = groupScope("-351");
  const episode = storeEpisode(w.repos, { scopeKey });
  w.repos.outcomes.record(outcome({ turnId: "g", scopeKey, toolCalls: 6 }));
  const consider = () => w.learning.skillLifecycle.considerEpisode(episode, [ownerTurn("g", episode.request)]);
  expect(await consider()).toEqual({ skipped: "first-time" });
  w.repos.settings.updateChatConfig(OWNER_DM, { learningEnabled: true });
  w.state.respond = () => {
    disable(w);
    return { worthSkill: true, content: md(), reason: "Repeated harvest" };
  };
  expect(await consider()).toEqual({ skipped: "off" });
  expect(w.skills.list()).toHaveLength(0);
});

test("AL-10 written correction supersedes an equal reaction once", async () => {
  const w = correctionWorld();
  w.skills.create({ id: "orchard", content: md() });
  w.learning.pipeline.turnEnded(turn("a", { skillIds: ["orchard"], startedAt: T0, endedAt: T0 + 1000 }));
  w.learning.pipeline.onReaction(reaction);
  await w.learning.pipeline.learn(turn("b"), w.repos.outcomes.get("a"), false);
  expect(w.repos.outcomes.get("a")?.feedbackSource).toBe("message");
  expect(w.repos.traces.recent({ limit: 10 }).filter(t => t.kind === "correction")).toHaveLength(1);
  expect(w.learning.pipeline.onReaction({ ...reaction, current: [] })).toBe(false);
  expect(w.repos.skills.get("orchard")!.recentFails).toBe(1);
});
test("AL-11 late dislikes do not follow an edit or re-enable", () => {
  for (const edit of [true, false]) {
    const w = learningWorld();
    w.skills.create({ id: "orchard", content: md(), enabled: true });
    w.learning.pipeline.turnEnded(turn("a", { skillIds: ["orchard"] }));
    if (edit) w.skills.update("orchard", { content: md("Garden") });
    else {
      w.skills.update("orchard", { enabled: false });
      w.skills.update("orchard", { enabled: true });
    }
    w.repos.skills.markUsed(["orchard"]);
    w.learning.pipeline.onReaction(reaction);
    expect(w.repos.skills.get("orchard")!.recentFails).toBe(0);
  }
});
test("AL-11 editing between the read and the end of the turn preserves the original generation", () => {
  const w = learningWorld();
  w.skills.create({ id: "orchard", content: md() });
  const original = w.repos.skills.generation("orchard")!;
  expect(original).toBeTruthy();
  w.repos.skills.noteRead("a", "orchard");
  w.skills.update("orchard", { content: md("Garden") });
  w.learning.pipeline.turnEnded(turn("a", { skillIds: ["orchard"] }));
  expect(w.repos.outcomes.get("a")?.skillGenerations?.orchard).toBe(original);
  expect(w.repos.skills.get("orchard")?.recentUses).toBe(0);
});

test("AL-12 both member turns show only caller messages", async () => {
  const w = correctionWorld();
  const b = turn("b", { callerIsOwner: false, callerCanManage: false, isOwnerDm: false, callerId: "7", wake: "mention" });
  w.repos.outcomes.record(outcome({ turnId: "a", origin: "member", callerId: "7" }));
  for (const turnId of ["a", "b"]) {
    for (const [seq, kind] of (["user", "tool_call", "tool_result", "assistant"] as const).entries()) {
      w.repos.sessionEvents.append({ ...b, turnId, seq, kind, content: kind === "user" ? "request-" + turnId : "PRIVATE-" + kind, createdAt: T0 });
    }
  }
  await w.learning.pipeline.learn(b, w.repos.outcomes.get("a"), false);
  const input = String(w.llm.calls[0]!.messages[1]!.content);
  expect(input).toContain("request-a");
  expect(input).toContain("request-b");
  expect(input).not.toContain("PRIVATE-");
});
test("AL-13 a tool result cannot become the skill body", async () => {
  const w = learningWorld({ respond: () => ({ lessons: [], skillRevision: { skillId: "orchard", content: md(), reason: "Better inventory" } }) });
  w.skills.create({ id: "orchard", content: md("Garden") });
  const b = turn("b", { skillIds: ["orchard"] });
  w.repos.sessionEvents.append({ ...b, kind: "tool_result", content: md(), seq: 0, createdAt: T0 });
  await w.learning.pipeline.learn(b, null, true);
  expect(w.skills.get("orchard")!.content).toBe(md("Garden"));
});
test("AL-13 repeated work, reflection and autonomous revisions reject copied skill bodies", async () => {
  const w = learningWorld({ respond: () => ({ worthSkill: true, content: md(), reason: "Repeated harvest" }) });
  storeEpisode(w.repos);
  const episode = storeEpisode(w.repos);
  w.repos.outcomes.record(outcome({ turnId: "a", toolCalls: 6 }));
  const t = ownerTurn("a", episode.request);
  t.events[2]!.content = md();
  expect(await w.learning.skillLifecycle.considerEpisode(episode, [t])).toEqual({ skipped: "refused" });
  const evidence = ["a", "b"].map(turnId => w.repos.traces.record({ scopeKey: OWNER_DM, callerIsOwner: true, callerId: OWNER_ID,
    turnId, kind: "tool_error", summary: md(), ok: false, createdAt: T0 })!.id);
  w.state.respond = () => ({ skillProposals: [{ content: md(), evidence }] });
  expect(await w.learning.reflection.run()).toMatchObject({ proposals: 1, rejected: 1 });
  w.skills.create({ id: "orchard", content: md("Garden") });
  w.state.respond = () => ({ lessons: [], skillRevision: { skillId: "orchard", content: md(), reason: "Better inventory" } });
  const report = await w.learning.autonomous.learn({ runKind: "goal", turnId: "g", scopeKey: OWNER_DM, laneKey: "goal:g",
    creatorUserId: OWNER_ID, creatorOrigin: "owner", trigger: "creator", title: "Weekly digest", objective: "Check reports",
    status: "ok", summary: md(), toolRuns: [{ name: "web_fetch", isError: true }], skillIds: ["orchard"], startedAt: T0, endedAt: T0 + 1000 });
  expect(report.skipped).toBeUndefined();
  expect(report.skillProposed).toBe(false);
  expect(w.skills.listDrafts()).toHaveLength(0);
});

test("AL-14 revocation during similarity lookup cancels the proposal", async () => {
  const w = learningWorld({ similarities: async () => { w.grants.clear(); return new Map(); },
    respond: () => ({ lessons: [{ text: "Include release dates in the report", about: "speaker", basis: "outcome" }] }) });
  const scopeKey = groupScope("-123");
  w.grants.set("7", new Set(["chat"]));
  w.repos.lessons.add({ kind: "member", scopeKey, subject: "7", text: "List the harvest dates", origin: "member", source: "turn", confidence: 0.6 });
  const report = await w.learning.autonomous.learn({ runKind: "goal", turnId: "g", scopeKey, laneKey: "goal:g", creatorUserId: "7",
    creatorOrigin: "member", trigger: "creator", title: "Weekly digest", objective: "Check reports", status: "ok", summary: "Done",
    toolRuns: [{ name: "web_fetch", isError: true }], skillIds: [], startedAt: T0, endedAt: T0 + 1000 });
  expect(report.skipped).toBe("no-author");
  expect(w.repos.learningEvents.countPending()).toBe(0);
});
function trace(w: World, n: number) {
  w.repos.traces.record({ scopeKey: groupScope("-100" + n), callerIsOwner: false, callerId: "8", origin: "moderator",
    kind: "correction", summary: "Include the release date", ok: false, createdAt: T0 });
}
test("AL-15 seven groups get one review each across two passes", async () => {
  const w = learningWorld({ respond: () => ({ lessons: [], retire: [], preferences: [], skillProposals: [] }) });
  for (let i = 0; i < 7; i++) trace(w, i);
  expect((await w.learning.reflection.run()).groups).toBe(6);
  expect((await w.learning.reflection.run()).groups).toBe(1);
  expect(new Set(w.llm.calls.map(c => c.scopeKey)).size).toBe(7);
});
test("AL-16 automatic JSON repair requires remaining budget", async () => {
  const w = learningWorld({ settings: { learningDailyTokens: 100 } });
  trace(w, 1);
  w.state.respond = () => {
    w.repos.usage.record({ slot: "fast", purpose: "learning", providerId: "p", modelId: "m", inputTokens: 100, outputTokens: 0, createdAt: T0 });
    return "invalid";
  };
  expect((await w.learning.reflection.run()).skipped).toBe("budget");
  expect(w.llm.calls).toHaveLength(1);
});

test("AL-16 episode repair stops when the first request consumes the daily allowance", async () => {
  const w = learningWorld({ settings: { learningDailyTokens: 100 } });
  for (const event of ownerTurn("summary", "Write the weekly report").events) w.repos.sessionEvents.append(event);
  w.state.respond = () => {
    w.repos.usage.record({ slot: "fast", purpose: "learning", providerId: "p", modelId: "m", inputTokens: 100, outputTokens: 0, createdAt: T0 });
    return "invalid";
  };
  const writer = new EpisodeWriter({
    repos: w.repos, llm: w.llm, mode: () => "summary", scrub: text => text,
    summaryAvailable: () => w.learning.budget.allow(), now: () => T0 + DAY,
  });
  expect(await writer.sweep()).toMatchObject({ written: 1, summarized: 0 });
  expect(w.llm.calls).toHaveLength(1);
});

const tool = { kind: "tool", scopeKey: "global", subject: "web_fetch" } as const;
const ctx = { author: { origin: "owner", userId: OWNER_ID, scopeKey: OWNER_DM }, source: "turn", eventSource: "turn" } as const;
const filler = { kind: "lesson", action: "add", status: "pending", scopeKey: "global", origin: "owner", source: "turn", summary: "Some proposal" } as const;
function proposal(w: World, replaces?: number) {
  const result = w.learning.lessons.propose({ text: "Collect dates before formatting the release notes", about: "tool",
    subject: tool.subject, basis: "correction", replaces }, ctx);
  if (result.status !== "pending") throw Error(result.status);
  return result.event;
}
function pending() {
  const w = learningWorld({ settings: { lessonLearningMode: "confirm" } });
  const old = w.repos.lessons.add({ ...tool, origin: "owner", source: "turn", confidence: 0.6, text: "Count pear trees separately" }).lesson;
  return { w, old, event: proposal(w, old.id) };
}
test("AL-17 older lesson snapshots support undo and approval without new state fields", () => {
  const w = learningWorld();
  const { lesson } = w.repos.lessons.add({ kind: "global", scopeKey: "global", text: "List the release date", origin: "owner", source: "turn", confidence: 0.6 });
  const before = { lessonId: lesson.id, kind: lesson.kind, scopeKey: lesson.scopeKey, subject: "", text: lesson.text,
    origin: lesson.origin, source: lesson.source, confidence: lesson.confidence };
  const base = { ...filler, targetId: String(lesson.id) };
  const add = w.learning.ledger.record({ ...base, status: "applied", after: before });
  const update = w.learning.ledger.record({ ...base, action: "update", before, after: { ...before, text: "Include the release date and time", confidence: 0.8 } });
  expect(w.learning.ledger.approve(update.id, "owner").status).toBe("applied");
  expect(w.learning.ledger.undo(update.id, "owner").status).toBe("undone");
  expect(w.learning.ledger.undo(add.id, "owner").status).toBe("undone");
  expect(w.repos.lessons.getAny(lesson.id)?.retiredReason).toBe("undone");
});
test("AL-17 praise while a rewrite waits survives both approval and undo", () => {
  const { w, old, event } = pending();
  w.learning.lessons.onTurnFeedback([old.id], 1);
  expect(w.repos.lessons.get(old.id)?.confidence).toBeCloseTo(0.65);
  w.learning.ledger.approve(event.id, "owner");
  expect(w.repos.lessons.get(old.id)?.confidence).toBeCloseTo(0.85);
  w.learning.lessons.onTurnFeedback([old.id], -1);
  w.learning.ledger.undo(event.id, "owner");
  expect(w.repos.lessons.get(old.id)?.confidence).toBeCloseTo(0.55);
});
test("AL-17 routine feedback does not block retirement or merging", () => {
  for (const merge of [false, true]) {
    const w = learningWorld({ settings: { lessonLearningMode: "confirm" } });
    const add = (text: string) => w.repos.lessons.add({ ...tool, text, origin: "owner", source: "turn" }).lesson;
    const old = add("Count pear trees separately");
    const mergedInto = merge ? add("List each orchard separately").id : null;
    expect(w.learning.lessons.reviewRetire(old.id, { author: ctx.author, mergedInto })).toBe("pending");
    const event = w.repos.learningEvents.list()[0]!;
    w.learning.lessons.onTurnFeedback([old.id], 1);
    w.learning.ledger.approve(event.id, "owner");
    expect(w.repos.lessons.getAny(old.id)).toMatchObject({ retiredReason: merge ? "merged" : "replaced", supersededBy: mergedInto });
    w.learning.ledger.undo(event.id, "owner");
    expect(w.repos.lessons.get(old.id)?.confidence).toBeCloseTo(old.confidence + 0.05);
  }
});
test("AL-17 stale lesson approval and undo preserve manual edits", () => {
  for (const approve of [false, true]) {
    const { w, old, event } = pending();
    if (approve) w.learning.ledger.approve(event.id, "owner");
    w.learning.lessons.adminEdit(old.id, "Manual override");
    expect(() => approve ? w.learning.ledger.undo(event.id, "owner") : w.learning.ledger.approve(event.id, "owner")).toThrow();
    expect(w.repos.lessons.get(old.id)?.text).toBe("Manual override");
  }
});
test("AL-17 undo restores revision fields and preserves later feedback", () => {
  const { w, old, event } = pending();
  w.learning.ledger.approve(event.id, "owner");
  w.repos.lessons.recordFeedback([old.id], 1);
  w.learning.ledger.undo(event.id, "owner");
  expect(w.repos.lessons.get(old.id)).toMatchObject({ confidence: old.confidence, subjectVersion: old.subjectVersion, text: old.text, praisedCount: 1 });
});
test("AL-17 undo cannot reverse a later manual retirement", () => {
  const w = learningWorld();
  const add = (text: string) => w.repos.lessons.add({ ...tool, text, origin: "owner", source: "turn" }).lesson;
  const old = add("Count pear trees separately");
  const target = add("List each orchard separately");
  expect(w.learning.lessons.reviewRetire(old.id, { author: ctx.author, mergedInto: target.id })).toBe("retired");
  const merge = w.repos.learningEvents.list()[0]!;
  w.learning.lessons.adminRestore(old.id);
  w.learning.lessons.adminRetire(old.id);
  expect(() => w.learning.ledger.undo(merge.id, "owner")).toThrow();
  expect(w.repos.lessons.getAny(old.id)?.retiredReason).toBe("removed");
});

test("AL-18 a full reach of protected lessons refuses automatic insertion", () => {
  const w = learningWorld();
  for (let i = 0; i < 20; i++) w.learning.lessons.adminAdd(tool, "Operator guidance " + i);
  expect(w.learning.lessons.propose({ text: "Collect fruit by orchard", about: "tool", subject: tool.subject, basis: "outcome" }, ctx).status).toBe("refused");
  expect(w.repos.lessons.live(tool).every(l => l.source === "admin")).toBe(true);
});
test("AL-19 startup retries a failed write without importing stale disk content", () => {
  let disk = "", fail = false;
  const w = learningWorld({ kb: { read: () => disk, write: (scope, path, text) => {
    if (fail) throw Error("disk full");
    disk = text;
    w.learning.onKbChange(scope, path, text);
    return path;
  } } });
  const l = w.learning.lessons.adminAdd(tool, "Use miles");
  fail = true;
  w.learning.lessons.adminEdit(l.id, "Use kilometers");
  fail = false;
  w.learning.lessons.reconcileMirror();
  expect(disk).toContain("kilometers");
  expect(w.repos.lessons.get(l.id)?.text).toBe("Use kilometers");
});
test("AL-20 tool approvals require and save the proposed fingerprint", () => {
  const fresh = learningWorld({ settings: { lessonLearningMode: "confirm" } });
  for (const { w, event } of [{ w: fresh, event: proposal(fresh) }, pending()]) {
    const applied = w.learning.ledger.approve(event.id, "owner");
    expect(w.repos.lessons.get(Number(applied.targetId))?.subjectVersion).toBe("v1");
  }
  const { w, event } = pending();
  w.toolVersions.set(tool.subject, "v2");
  expect(() => w.learning.ledger.approve(event.id, "owner")).toThrow();
});
test("AL-20 legacy tool updates retain a known fingerprint and reject a changed tool", () => {
  for (const changed of [false, true]) {
    const w = learningWorld();
    const before = { ...tool, text: "Read the title", origin: "owner", source: "turn", confidence: 0.6 } as const;
    const { lesson } = w.repos.lessons.add({ ...before, subjectVersion: "v1" });
    const event = w.learning.ledger.record({ ...filler, targetId: String(lesson.id), action: "update",
      before: { ...before, lessonId: lesson.id }, after: { ...before, text: "Read the date too" } });
    if (changed) {
      w.toolVersions.set(tool.subject, "v2");
      expect(() => w.learning.ledger.approve(event.id, "owner")).toThrow();
    } else {
      w.learning.ledger.approve(event.id, "owner");
      w.learning.ledger.undo(event.id, "owner");
    }
    expect(w.repos.lessons.get(lesson.id)).toMatchObject({ text: before.text, subjectVersion: "v1" });
  }
});
test("AL-21 pending duplicates fold across pages", () => {
  const w = learningWorld({ settings: { lessonLearningMode: "confirm" } });
  const first = proposal(w);
  for (let i = 0; i < 200; i++) w.repos.learningEvents.record(filler);
  expect(proposal(w).id).toBe(first.id);
});
function skillDraft(w: World) {
  const result = w.skills.proposeOrApply({ skillId: "orchard", mode: "confirm", source: "learning", content: md() });
  if (result.applied) throw Error("expected draft");
  return result.draft;
}
test("AL-22 expiration closes the oldest draft on page two", () => {
  const w = learningWorld();
  const draft = skillDraft(w);
  for (let i = 0; i < 500; i++) w.learning.ledger.record(filler, { silent: true });
  w.learning.nightly(T0 + 31 * DAY);
  expect(w.repos.skillDrafts.get(draft.id)?.status).toBe("rejected");
});
test("AL-22 a failed rejection remains pending and legacy orphan drafts close", () => {
  const w = learningWorld();
  w.skills.create({ id: "orchard", content: md("Trees") });
  const draft = skillDraft(w);
  expect(w.repos.skills.draftBase(draft.id)).toBeTruthy();
  const event = w.repos.learningEvents.list()[0]!;
  const reject = w.skills.rejectDraft;
  w.skills.rejectDraft = () => { throw Error("temporary failure"); };
  w.learning.nightly(T0 + 31 * DAY);
  expect(w.learning.ledger.get(event.id)?.status).toBe("pending");
  w.skills.rejectDraft = reject;
  w.repos.learningEvents.resolve(event.id, "pending", "rejected", "expired");
  const live = skillDraft(w);
  w.repos.learningEvents.reconcileExpiredDrafts();
  expect(w.repos.skills.draftBase(draft.id)).toBeNull();
  expect(w.repos.skills.draftBase(live.id)).toBeTruthy();
  expect(w.skills.getDraft(draft.id)?.status).toBe("rejected");
  expect(() => w.skills.approveDraft(draft.id)).toThrow();
});

test("AL-23 create and update drafts conflict after manual writes", () => {
  for (const update of [false, true]) {
    const w = learningWorld();
    if (update) w.skills.create({ id: "orchard", content: md("Trees") });
    const draft = skillDraft(w);
    if (update) w.skills.update("orchard", { content: md("Garden") });
    else w.skills.create({ id: "orchard", content: md("Garden") });
    expect(() => w.skills.approveDraft(draft.id)).toThrow();
    expect(() => w.learning.ledger.approve(w.repos.learningEvents.list()[0]!.id, "owner")).toThrow();
    expect(w.skills.get("orchard")?.content).toBe(md("Garden"));
  }
});
test("AL-23 stale update drafts report a localized conflict even after deletion", () => {
  for (const deleted of [false, true]) {
    const w = learningWorld();
    w.skills.create({ id: "orchard", content: md("Trees") });
    const draft = skillDraft(w);
    if (deleted) w.skills.delete("orchard");
    else w.skills.update("orchard", { content: md("Garden") });
    expect(() => w.skills.approveDraft(draft.id)).toThrow(expect.objectContaining({
      status: 409, code: "SKILL_DRAFT_STALE", msg: expect.objectContaining({ key: deleted ? "skills.error.deleted" : "skills.error.draftStale" }),
    }));
    if (deleted) expect(w.skills.get("orchard")).toBeNull();
  }
});
test("AL-24 a legacy skill creation can be undone only while its recorded revision matches", () => {
  for (const edited of [false, true]) {
    const w = learningWorld();
    w.skills.create({ id: "orchard", content: md() });
    const revisionId = w.repos.skillRevisions.latest("orchard")!.id;
    const event = w.learning.ledger.record({ ...filler, kind: "skill", action: "create", targetId: "orchard", status: "applied",
      after: { skillId: "orchard", revisionId } });
    if (edited) {
      w.skills.update("orchard", { content: md("Garden") });
      expect(() => w.learning.ledger.undo(event.id, "owner")).toThrow();
    } else {
      expect(w.learning.ledger.undo(event.id, "owner").status).toBe("undone");
    }
    expect(w.skills.get("orchard")?.enabled).toBe(edited);
  }
});
test("AL-24 undo binds to the applied skill revision and generation", () => {
  for (const update of [false, true]) {
    const w = learningWorld();
    if (update) w.skills.create({ id: "orchard", content: md("Trees") });
    w.skills.proposeOrApply({ skillId: "orchard", mode: "auto", source: "learning", content: md() });
    const event = w.repos.learningEvents.list()[0]!;
    expect(event.after?.version).toBeTruthy();
    if (update) w.skills.update("orchard", { content: md("Garden") });
    else {
      w.skills.delete("orchard");
      w.skills.create({ id: "orchard", content: md("Garden"), enabled: true });
    }
    expect(() => w.learning.ledger.undo(event.id, "owner")).toThrow();
    expect(w.skills.get("orchard")).toMatchObject({ content: md("Garden"), enabled: true });
  }
});
test("AL-25 concurrent overlapping drafts consume one slot", async () => {
  let n = 0;
  const w = learningWorld({ settings: { learningMode: "confirm" }, respond: () => ({
    worthSkill: true, coveredBy: null, content: md("Orchard " + ++n), reason: "Repeated harvest",
  }) });
  storeEpisode(w.repos);
  await Promise.all(["a", "b", "c"].map(id => draft(w, id)));
  expect(w.repos.learningEvents.countPending()).toBe(1);
});
test("AL-25 concurrent disjoint clusters share the daily allowance", async () => {
  let n = 0;
  const w = learningWorld({ settings: { learningMode: "confirm" }, respond: () => ({
    worthSkill: true, content: md("Orchard " + ++n), reason: "Repeated harvest",
  }) });
  const attempts = ["Collect apples", "Reconcile invoices", "Check uptime"].map(title => {
    storeEpisode(w.repos, { title, request: title });
    const episode = storeEpisode(w.repos, { title, request: title });
    w.repos.outcomes.record(outcome({ turnId: title, toolCalls: 6 }));
    return w.learning.skillLifecycle.considerEpisode(episode, [ownerTurn(title, title)]);
  });
  const results = await Promise.all(attempts);
  expect(results).toContainEqual({ skipped: "daily-cap" });
  expect(w.repos.learningEvents.countPending()).toBe(2);
});

test("AL-26 whole shell status cannot prove execution in a compound command", () => {
  const direct = ["python3 monthly.py", "python3 monthly.py 'a|b' 2>&1"];
  const compound = ["true || python3 monthly.py", "false && python3 monthly.py", "python3 monthly.py | cat",
    "(python3 monthly.py)", "python3 monthly.py; true", "sh -c 'true || python3 monthly.py'"];
  for (const command of [...direct, ...compound]) {
    const t = ownerTurn("t", "Run the monthly report");
    const events = [
      sessionEvent(t, "tool_call", JSON.stringify({ path: "monthly.py", content: "print(1)" }), 1, "sandbox_write_file"),
      sessionEvent(t, "tool_result", JSON.stringify({ path: "monthly.py", bytes: 8 }), 2, "sandbox_write_file"),
      sessionEvent(t, "tool_call", JSON.stringify({ command }), 3, "sandbox_exec"),
      sessionEvent(t, "tool_result", JSON.stringify({ exitCode: 0, timedOut: false }), 4, "sandbox_exec"),
    ];
    expect(scriptsWrittenAndRun({ ...t, events })).toHaveLength(direct.includes(command) ? 1 : 0);
  }
});
test("AL-27 weekly reports cover late approvals, undo-only weeks and uncapped totals", async () => {
  const { ledger, repos, sent } = ledgerSetup();
  await ledger.weeklySummary();
  const event = ledger.record(filler, { silent: true });
  await ledger.weeklySummary(T0 + 7 * DAY);
  repos.learningEvents.resolve(event.id, "pending", "applied", "admin", { at: T0 + 8 * DAY });
  expect(await ledger.weeklySummary(T0 + 14 * DAY)).toBe(true);
  expect(sent.at(-1)?.html).toContain(event.summary);
  repos.learningEvents.resolve(event.id, "applied", "undone", "admin", { at: T0 + 15 * DAY });
  expect(await ledger.weeklySummary(T0 + 21 * DAY)).toBe(true);
  for (let i = 0; i < 501; i++) repos.learningEvents.record({ ...filler, status: "applied", createdAt: T0 + 22 * DAY });
  expect(await ledger.weeklySummary(T0 + 28 * DAY)).toBe(true);
  expect(sent.at(-1)?.html).toContain("501");
});
