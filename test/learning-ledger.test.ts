import { afterEach, describe, expect, test } from "bun:test";
import type { Repos } from "../src/db/repo";
import type { NewLearningEvent } from "../src/db/repo/learning-events";
import {
  LEARNING_ACTION_APPROVE, LEARNING_ACTION_REJECT, LEARNING_ACTION_UNDO, LedgerError, PENDING_NOTICES_PER_HOUR, shownToOwner,
  WEEK_MS, WEEKLY_SUMMARY_ITEMS, WEEKLY_SUMMARY_KEY, type LearningLedger,
} from "../src/learning/ledger";
import { AUTO_EXTRACT_PROMPT, AutoExtractService, type AutoExtractTurn, WRITE_DECISION_PROMPT } from "../src/memory/auto-extract";
import type { LearnMode } from "../src/settings";
import { TaskTracker } from "../src/util/tasks";
import { dmScope, GROUP_SCOPE, OWNER_DM, OWNER_ID, silentLog } from "./helpers";
import { buttonsOf, closeAll, DAY, flush, HOUR, ledgerSetup, MIN, press, scriptedLlm, T0 } from "./learning-helpers";

afterEach(closeAll);

const entry = (over: Partial<NewLearningEvent> = {}): NewLearningEvent => ({
  kind: "preference", action: "append", status: "pending", scopeKey: "global", summary: "Answer in Chinese unless asked otherwise",
  origin: "owner", source: "reflection", ...over,
});

/** Registers a recording handler for `preference` entries. */
function recordingHandler(ledger: LearningLedger): string[] {
  const calls: string[] = [];
  ledger.registerKind("preference", {
    apply: (e) => {
      calls.push(`apply:${e.id}`);
      return { targetId: "pref-1", after: { text: "applied" } };
    },
    undo: (e) => void calls.push(`undo:${e.id}`),
    reject: (e) => void calls.push(`reject:${e.id}`),
  });
  return calls;
}

function ledgerError(fn: () => unknown): LedgerError {
  try {
    fn();
  } catch (err) {
    if (err instanceof LedgerError) return err;
    throw err;
  }
  throw new Error("expected a LedgerError");
}

describe("ledger: statuses and transitions", () => {
  test("an applied entry is resolved by auto at once; a pending one waits", () => {
    const { ledger, clock } = ledgerSetup();
    const applied = ledger.record(entry({ status: "applied" }), { silent: true });
    expect(applied).toMatchObject({ status: "applied", resolvedBy: "auto", createdAt: clock.t, resolvedAt: clock.t });
    const pending = ledger.record(entry(), { silent: true });
    expect(pending).toMatchObject({ status: "pending", resolvedBy: null, resolvedAt: null });
    expect(ledger.get(pending.id)).toEqual(pending);
    expect(ledger.pendingFor("preference", "x")).toBeNull();
  });

  test("approve runs the kind's handler once; again, an unknown id or a kind nobody handles is refused", () => {
    const { ledger, clock } = ledgerSetup();
    const calls = recordingHandler(ledger);
    const pending = ledger.record(entry(), { silent: true });
    clock.advance(MIN);
    expect(ledger.approve(pending.id, "admin")).toMatchObject({
      status: "applied", resolvedBy: "admin", resolvedAt: clock.t, targetId: "pref-1", after: { text: "applied" },
    });
    expect(ledgerError(() => ledger.approve(pending.id, "admin"))).toMatchObject({ code: "WRONG_STATUS", status: 409 });
    expect(ledgerError(() => ledger.approve(9_999, "admin"))).toMatchObject({ code: "NOT_FOUND", status: 404 });
    const orphan = ledger.record(entry({ kind: "skill" }), { silent: true });
    expect(ledgerError(() => ledger.approve(orphan.id, "admin"))).toMatchObject({ code: "UNSUPPORTED", status: 501 });
    ledger.registerKind("profile", { undo: () => {} });
    const noApply = ledger.record(entry({ kind: "profile" }), { silent: true });
    expect(ledgerError(() => ledger.approve(noApply.id, "admin"))).toMatchObject({ code: "UNSUPPORTED" });
    expect(ledger.get(orphan.id)?.status).toBe("pending");
    expect(ledger.get(noApply.id)?.status).toBe("pending");
    expect(calls).toEqual([`apply:${pending.id}`]);
  });

  test("reject drops a pending entry through the kind's hook; only an applied entry can be undone", () => {
    const { ledger } = ledgerSetup();
    const calls = recordingHandler(ledger);
    const pending = ledger.record(entry(), { silent: true });
    expect(ledgerError(() => ledger.undo(pending.id, "admin"))).toMatchObject({ code: "WRONG_STATUS" });
    expect(ledger.reject(pending.id, "owner:1000")).toMatchObject({ status: "rejected", resolvedBy: "owner:1000" });
    expect(ledgerError(() => ledger.reject(pending.id, "admin"))).toMatchObject({ code: "WRONG_STATUS" });
    expect(ledgerError(() => ledger.undo(pending.id, "admin"))).toMatchObject({ code: "WRONG_STATUS" });
    const applied = ledger.record(entry({ status: "applied" }), { silent: true });
    expect(ledgerError(() => ledger.reject(applied.id, "admin"))).toMatchObject({ code: "WRONG_STATUS" });
    // A kind without a reject hook can still be rejected.
    const other = ledger.record(entry({ kind: "skill" }), { silent: true });
    expect(ledger.reject(other.id, "admin").status).toBe("rejected");
    expect(calls).toEqual([`reject:${pending.id}`]);
  });

  test("undo takes an applied entry back once; a handler that refuses leaves it in effect", () => {
    const { ledger } = ledgerSetup();
    const calls = recordingHandler(ledger);
    const applied = ledger.record(entry({ status: "applied", targetId: "pref-1" }), { silent: true });
    expect(ledger.undo(applied.id, "admin")).toMatchObject({ status: "undone", resolvedBy: "admin" });
    expect(ledgerError(() => ledger.undo(applied.id, "admin"))).toMatchObject({ code: "WRONG_STATUS" });
    expect(calls).toEqual([`undo:${applied.id}`]);

    ledger.registerKind("lesson", { undo: () => { throw new LedgerError("the lesson is gone", "FAILED"); } });
    const lesson = ledger.record(entry({ kind: "lesson", status: "applied" }), { silent: true });
    expect(ledgerError(() => ledger.undo(lesson.id, "admin"))).toMatchObject({ code: "FAILED" });
    expect(ledger.get(lesson.id)?.status).toBe("applied");
  });

  test("settle resolves an item's pending entry without running a handler", () => {
    const { ledger } = ledgerSetup();
    const calls = recordingHandler(ledger);
    const pending = ledger.record(entry({ targetId: "draft:abc" }), { silent: true });
    expect(ledger.pendingFor("preference", "draft:abc")?.id).toBe(pending.id);
    ledger.settle("preference", "draft:abc", "applied", "admin", { targetId: "release-notes" });
    expect(ledger.get(pending.id)).toMatchObject({ status: "applied", resolvedBy: "admin", targetId: "release-notes" });
    expect(ledger.pendingFor("preference", "draft:abc")).toBeNull();
    // Nothing pending: nothing happens.
    ledger.settle("preference", "draft:none", "rejected", "admin");
    expect(calls).toEqual([]);
  });
});

describe("ledger: notices to the owner", () => {
  test("a pending entry is sent at once with approve and discard buttons; silent and applied ones are not", async () => {
    const { ledger, sent, actions } = ledgerSetup();
    ledger.registerActions();
    const pending = ledger.record(entry({ summary: "Use <b>bold</b> titles", evidence: { reason: "corrected twice" } }));
    ledger.record(entry({ summary: "silent" }), { silent: true });
    ledger.record(entry({ summary: "applied", status: "applied" }));
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.scopeKey).toBe(OWNER_DM);
    expect(sent[0]!.html).toContain("尚未生效");
    expect(sent[0]!.html).toContain("Use &lt;b&gt;bold&lt;/b&gt; titles");
    expect(sent[0]!.html).toContain("依据：corrected twice");
    const [approve, discard] = buttonsOf(sent[0]);
    expect([approve?.text, discard?.text]).toEqual(["✅ 采纳", "🗑 丢弃"]);
    expect(actions.get(approve!.data)).toMatchObject({ kind: LEARNING_ACTION_APPROVE, scopeKey: OWNER_DM, requiredCaps: "owner", payload: { eventId: pending.id } });
    expect(actions.get(discard!.data)).toMatchObject({ kind: LEARNING_ACTION_REJECT, payload: { eventId: pending.id } });
  });

  test("without registered button kinds the notice still goes out, without buttons", async () => {
    const { ledger, sent } = ledgerSetup();
    ledger.record(entry());
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.buttons).toBeUndefined();
  });

  test("at most six notices an hour; the rest wait in the console", async () => {
    const { ledger, sent, clock } = ledgerSetup({ actions: false });
    for (let i = 0; i < PENDING_NOTICES_PER_HOUR + 2; i++) ledger.record(entry({ summary: `proposal ${i}` }));
    await flush();
    expect(sent).toHaveLength(PENDING_NOTICES_PER_HOUR);
    clock.advance(30 * MIN);
    ledger.record(entry({ summary: "still within the hour" }));
    await flush();
    expect(sent).toHaveLength(PENDING_NOTICES_PER_HOUR);
    clock.advance(31 * MIN);
    ledger.record(entry({ summary: "an hour later" }));
    await flush();
    expect(sent.at(-1)?.html).toContain("an hour later");
  });

  test("what a member said is not pasted into the owner's direct chat", async () => {
    const base = { kind: "fact" as const, before: null, after: null };
    expect(shownToOwner({ ...base, origin: "owner" })).toBe(true);
    expect(shownToOwner({ ...base, origin: "member" })).toBe(false);
    expect(shownToOwner({ ...base, origin: "moderator", kind: "profile" })).toBe(false);
    expect(shownToOwner({ ...base, origin: "member", kind: "lesson", after: { kind: "member" } })).toBe(false);
    expect(shownToOwner({ ...base, origin: "member", kind: "lesson", after: null, before: { kind: "member" } })).toBe(false);
    expect(shownToOwner({ ...base, origin: "moderator", kind: "lesson", after: { kind: "chat" } })).toBe(true);
    expect(shownToOwner({ ...base, origin: "member", kind: "skill" })).toBe(true);
    expect(shownToOwner({ ...base, origin: "member", kind: "preference" })).toBe(true);

    const { ledger, sent } = ledgerSetup();
    ledger.record(entry({ kind: "fact", origin: "member", originUserId: "7", scopeKey: GROUP_SCOPE, summary: "Alice works as a nurse" }));
    ledger.record(entry({ kind: "lesson", origin: "member", originUserId: "7", scopeKey: GROUP_SCOPE, summary: "Answer Alice in English", after: { kind: "member" } }));
    await flush();
    expect(sent).toEqual([]);
  });

  test("notice() tells the owner something with an undo button for the entry", async () => {
    const { ledger, sent, actions } = ledgerSetup();
    ledger.registerActions();
    const applied = ledger.record(entry({ status: "applied" }));
    await ledger.notice("🧠 learned something", applied.id);
    await ledger.notice("no button");
    expect(sent.map((m) => m.html)).toEqual(["🧠 learned something", "no button"]);
    const [undo] = buttonsOf(sent[0]);
    expect(undo?.text).toBe("↩️ 撤销");
    expect(actions.get(undo!.data)).toMatchObject({ kind: LEARNING_ACTION_UNDO, payload: { eventId: applied.id } });
    expect(sent[1]!.buttons).toBeUndefined();
  });
});

describe("ledger: the weekly summary", () => {
  test("the first call only starts the week; seven days later one message counts, lists and offers undo", async () => {
    const { ledger, clock, repos, sent, actions } = ledgerSetup();
    ledger.registerActions();
    expect(await ledger.weeklySummary()).toBe(false);
    expect(repos.settings.get(WEEKLY_SUMMARY_KEY)).toBe(String(T0));
    clock.advance(DAY);
    const pref = ledger.record(entry({ status: "applied", summary: "Answer in Chinese unless asked otherwise" }));
    const lesson = ledger.record(entry({ kind: "lesson", action: "add", status: "applied", summary: "Quote dates in ISO format", after: { kind: "global" } }));
    ledger.record(entry({ kind: "fact", action: "add", status: "applied", origin: "member", originUserId: "7", scopeKey: GROUP_SCOPE, summary: "Alice works as a nurse" }));
    ledger.record(entry({ kind: "lesson", action: "add", status: "undone", summary: "taken back" }));
    ledger.record(entry({ kind: "lesson", action: "add", summary: "waiting" }), { silent: true });
    expect(await ledger.weeklySummary(T0 + 6 * DAY)).toBe(false);
    expect(sent).toEqual([]);

    expect(await ledger.weeklySummary(T0 + WEEK_MS)).toBe(true);
    expect(sent).toHaveLength(1);
    const { html, scopeKey } = sent[0]!;
    expect(scopeKey).toBe(OWNER_DM);
    expect(html).toContain("本周学习小结");
    for (const part of ["所有者偏好 1", "经验 1", "事实 1", "已撤销 1", "待确认 1"]) expect(html).toContain(part);
    expect(html).toContain("1. [所有者偏好] Answer in Chinese unless asked otherwise");
    expect(html).toContain("2. [经验] Quote dates in ISO format");
    // The member's fact is counted, not shown.
    expect(html).not.toContain("Alice");
    expect(html).toContain("其余 1 条和待确认的条目");
    const buttons = buttonsOf(sent[0]);
    expect(buttons.map((b) => b.text)).toEqual(["↩️ 1", "↩️ 2"]);
    expect(buttons.map((b) => (actions.get(b.data)?.payload as { eventId: number }).eventId)).toEqual([pref.id, lesson.id]);
    expect(actions.get(buttons[0]!.data)!.expiresAt).toBeGreaterThan(Date.now() + 6 * DAY);
    expect(repos.settings.get(WEEKLY_SUMMARY_KEY)).toBe(String(T0 + WEEK_MS));
    expect(await ledger.weeklySummary(T0 + WEEK_MS + DAY)).toBe(false);
  });

  test("at most eight items are listed, four undo buttons per row", async () => {
    const { ledger, clock, sent } = ledgerSetup();
    ledger.registerActions();
    await ledger.weeklySummary();
    clock.advance(HOUR);
    for (let i = 0; i < 10; i++) ledger.record(entry({ kind: "lesson", action: "add", status: "applied", summary: `lesson ${i}`, after: { kind: "global" } }));
    expect(await ledger.weeklySummary(T0 + WEEK_MS)).toBe(true);
    const rows = sent[0]!.buttons!;
    expect(rows.map((row) => row.length)).toEqual([4, 4]);
    expect(buttonsOf(sent[0])).toHaveLength(WEEKLY_SUMMARY_ITEMS);
    expect(sent[0]!.html).toContain("经验 10");
    expect(sent[0]!.html).toContain("其余 2 条在管理后台");
    // Newest first within a kind.
    expect(sent[0]!.html).toContain("1. [经验] lesson 9");
  });

  test("switched off it sends nothing; a quiet week sends nothing but starts the next one", async () => {
    const off = ledgerSetup({ weeklySummary: () => false });
    expect(await off.ledger.weeklySummary()).toBe(false);
    expect(off.repos.settings.get(WEEKLY_SUMMARY_KEY)).toBeNull();

    const { ledger, repos, sent } = ledgerSetup();
    await ledger.weeklySummary();
    expect(await ledger.weeklySummary(T0 + WEEK_MS)).toBe(false);
    expect(sent).toEqual([]);
    expect(repos.settings.get(WEEKLY_SUMMARY_KEY)).toBe(String(T0 + WEEK_MS));
  });
});

describe("ledger: buttons", () => {
  test("approve, discard and undo buttons go through the ledger as the owner who pressed them", async () => {
    const { ledger, sent, actions } = ledgerSetup();
    const calls = recordingHandler(ledger);
    ledger.registerActions();
    const a = ledger.record(entry({ summary: "First" }));
    const b = ledger.record(entry({ summary: "Second" }));
    await flush();
    const approveA = buttonsOf(sent[0])[0]!.data;
    const rejectB = buttonsOf(sent[1])[1]!.data;

    await press(actions, approveA);
    expect(ledger.get(a.id)).toMatchObject({ status: "applied", resolvedBy: `owner:${OWNER_ID}` });
    expect(sent.at(-1)).toMatchObject({ scopeKey: OWNER_DM, html: "✅ 已采纳这条所有者偏好。" });
    await press(actions, approveA);
    expect(sent.at(-1)?.html).toBe("⚠️ 这一条已经处理过了。");

    await press(actions, rejectB);
    expect(ledger.get(b.id)?.status).toBe("rejected");
    expect(sent.at(-1)?.html).toBe("🗑 已丢弃这条所有者偏好。");

    await ledger.notice("learned", a.id);
    await press(actions, buttonsOf(sent.at(-1))[0]!.data);
    expect(ledger.get(a.id)?.status).toBe("undone");
    expect(sent.at(-1)?.html).toBe("↩️ 已撤销这条所有者偏好：First");
    expect(calls).toEqual([`apply:${a.id}`, `reject:${b.id}`, `undo:${a.id}`]);

    const ghost = actions.issue({ kind: LEARNING_ACTION_APPROVE, scopeKey: OWNER_DM, requiredCaps: "owner", payload: { eventId: 9_999 } });
    await press(actions, ghost);
    expect(sent.at(-1)?.html).toBe("⚠️ 这一条已经不存在了。");
  });

  test("a handler's refusal is reported in the chat, and the entry stays as it was", async () => {
    const { ledger, sent, actions } = ledgerSetup();
    ledger.registerKind("lesson", { undo: () => { throw new LedgerError("the lesson <is> gone", "FAILED"); } });
    ledger.registerActions();
    const applied = ledger.record(entry({ kind: "lesson", status: "applied" }));
    await ledger.notice("learned", applied.id);
    await press(actions, buttonsOf(sent.at(-1))[0]!.data);
    expect(sent.at(-1)?.html).toBe("⚠️ 没能完成：the lesson &lt;is&gt; gone");
    expect(ledger.get(applied.id)?.status).toBe("applied");
  });
});

// ---------------------------------------------------------------------------
// Facts and profile entries through the ledger (the write path's own handlers)

type Fact = { fact: string; category: string; aboutCaller?: boolean; selfStated?: boolean; interaction?: boolean };

function factWriter(repos: Repos, ledger: LearningLedger, mode: LearnMode, facts: Fact[], decide: () => unknown = () => ({ decisions: [] })) {
  const llm = scriptedLlm((system) => {
    if (system === AUTO_EXTRACT_PROMPT) return { facts, correction: null };
    if (system === WRITE_DECISION_PROMPT) return decide();
    return new Error("unexpected prompt");
  });
  return new AutoExtractService({
    repos, llm, slotAvailable: () => true, enabled: () => true, mode: () => mode, ledger, tasks: new TaskTracker(), log: silentLog,
  });
}

const TEXT = "Here is something worth remembering about all of us";
const groupTurn = (callerId: string, over: Partial<AutoExtractTurn> = {}): AutoExtractTurn => ({
  scopeKey: GROUP_SCOPE, callerId, callerIsOwner: false, isOwnerDm: false, callerCanManage: false, wake: "mention", userText: TEXT, reply: "Noted.", turnId: "turn-1", ...over,
});
const ownerDmTurn = (): AutoExtractTurn => ({
  scopeKey: OWNER_DM, callerId: OWNER_ID, callerIsOwner: true, isOwnerDm: true, callerCanManage: true, wake: "dm", userText: TEXT, reply: "Noted.", turnId: "turn-2",
});

describe("ledger: learned facts", () => {
  test("confirm: a fact waits in the ledger; approving stores it, rejecting drops it; only the owner's own is announced", async () => {
    const { repos, ledger, sent } = ledgerSetup();
    ledger.registerActions();
    const member = await factWriter(repos, ledger, "confirm", [{ fact: "The team standup is at nine in room Kepler", category: "fact" }]).extract(groupTurn("7"));
    expect(member).toMatchObject({ pending: 1, saved: [] });
    expect(repos.memories.countByScope(GROUP_SCOPE)).toBe(0);
    const [waiting] = repos.learningEvents.list({ status: "pending" });
    expect(waiting).toMatchObject({ kind: "fact", action: "add", scopeKey: GROUP_SCOPE, origin: "member", originUserId: "7", evidence: { turnId: "turn-1" } });
    await flush();
    expect(sent).toEqual([]);

    const approved = ledger.approve(waiting!.id, "admin");
    expect(approved.status).toBe("applied");
    expect(repos.memories.get(GROUP_SCOPE, Number(approved.targetId))?.fact).toBe("The team standup is at nine in room Kepler");
    expect(ledgerError(() => ledger.approve(waiting!.id, "admin")).code).toBe("WRONG_STATUS");

    const own = await factWriter(repos, ledger, "confirm", [{ fact: "I prefer short answers in the morning", category: "preference", aboutCaller: true, selfStated: true }]).extract(ownerDmTurn());
    expect(own.pending).toBe(1);
    const [profile] = repos.learningEvents.list({ status: "pending" });
    expect(profile).toMatchObject({ kind: "profile", origin: "owner" });
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.html).toContain("I prefer short answers in the morning");
    expect(ledger.reject(profile!.id, "admin").status).toBe("rejected");
    expect(repos.memories.countByScope(profile!.scopeKey)).toBe(0);
  });

  test("a moderator's profile entry in their own direct chat is not announced to the owner either", async () => {
    const { repos, ledger, sent } = ledgerSetup();
    const turn: AutoExtractTurn = { ...groupTurn("7"), scopeKey: dmScope("7"), callerCanManage: true, wake: "dm" };
    await factWriter(repos, ledger, "confirm", [{ fact: "Alice works night shifts at the hospital", category: "fact", aboutCaller: true, selfStated: true }]).extract(turn);
    expect(repos.learningEvents.list({ status: "pending" })[0]).toMatchObject({ kind: "profile", origin: "moderator" });
    await flush();
    expect(sent).toEqual([]);
  });

  test("auto: an added fact is recorded with its evidence, and undoing it retires the memory", async () => {
    const { repos, ledger } = ledgerSetup();
    const res = await factWriter(repos, ledger, "auto", [{ fact: "Kubernetes upgrade postponed to March", category: "fact" }]).extract(groupTurn("7"));
    const memory = res.saved[0]!;
    const [added] = repos.learningEvents.list();
    expect(added).toMatchObject({ kind: "fact", action: "add", status: "applied", targetId: String(memory.id), evidence: { turnId: "turn-1" }, after: { fact: memory.fact } });
    ledger.undo(added!.id, "admin");
    expect(repos.memories.get(GROUP_SCOPE, memory.id)).toBeNull();
    expect(repos.memories.getAny(GROUP_SCOPE, memory.id)?.supersededReason).toBe("forgotten");
  });

  test("auto: undoing an update gives the memory its earlier text back", async () => {
    const { repos, ledger } = ledgerSetup();
    const standup = repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "The team standup is at nine in room Kepler", createdBy: "1" });
    const merged = "The team standup is at nine in room Kepler, third floor";
    const res = await factWriter(repos, ledger, "auto", [{ fact: "The team standup is at nine in room Kepler on the third floor", category: "fact" }], () => ({
      decisions: [{ index: 0, action: "UPDATE", target: standup.id, fact: merged }],
    })).extract(groupTurn("7"));
    expect(res.updated.map((m) => m.fact)).toEqual([merged]);
    const [update] = repos.learningEvents.list();
    expect(update).toMatchObject({ action: "update", targetId: String(standup.id), before: { fact: standup.fact }, after: { fact: merged } });
    ledger.undo(update!.id, "admin");
    expect(repos.memories.get(GROUP_SCOPE, standup.id)?.fact).toBe(standup.fact);
  });

  test("auto: undoing a supersede retires the new memory and brings the replaced one back", async () => {
    const { repos, ledger } = ledgerSetup();
    const train = repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "The release train leaves every second Tuesday", createdBy: "1" });
    const res = await factWriter(repos, ledger, "auto", [{ fact: "The release train now leaves every Thursday", category: "fact" }], () => ({
      decisions: [{ index: 0, action: "SUPERSEDE", target: train.id }],
    })).extract(groupTurn("7"));
    const replacement = res.saved[0]!;
    expect(repos.memories.get(GROUP_SCOPE, train.id)).toBeNull();
    const [supersede] = repos.learningEvents.list();
    expect(supersede).toMatchObject({ action: "supersede", targetId: String(replacement.id), before: { memoryId: train.id } });
    ledger.undo(supersede!.id, "admin");
    expect(repos.memories.get(GROUP_SCOPE, replacement.id)).toBeNull();
    expect(repos.memories.get(GROUP_SCOPE, train.id)?.fact).toBe(train.fact);
  });
});
