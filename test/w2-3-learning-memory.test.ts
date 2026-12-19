/**
 * W2-3: lessons that notice the environment changed (`env-changed`), a new lesson that says the opposite of a live one
 * (`superseded`, or named in the pending entry until the owner approves), the evidence console shows with a ledger
 * entry, and the polish found in the W0-2, R1 and R2 reviews (a character budget for lessons shown to a model, a sweep
 * backoff that survives ticks, a half summary cut at the floor, source-reading wording).
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ToolAudit } from "../src/tools/audit";
import type { StoredMessage } from "../src/db/repo/messages";
import {
  environmentFingerprint, staleCapabilityClaim, unavailableClaims, type EnvironmentCapabilities,
} from "../src/learning/environment";
import {
  fitShownLessons, LESSONS_ENV_KEY, LessonStore, SHOWN_LESSONS_MAX_CHARS, type LessonCandidate, type ProposeContext,
} from "../src/learning/lessons";
import { REFLECTION_PROMPT } from "../src/learning/reflection";
import { teachesSourceReading, type LessonAuthor } from "../src/learning/safety";
import { Logger, type LogFields } from "../src/logger";
import { CompactionTruncatedError, ContextCompactor, type CompactionBudget } from "../src/memory/compaction";
import type { MemoryEmbedder } from "../src/memory/search";
import { EmbeddingIndexer } from "../src/memory/semantic";
import type { LearnMode } from "../src/settings";
import { TaskTracker } from "../src/util/tasks";
import { handleLearningApi } from "../src/web-admin/learning-routes";
import { FakeLlm, freshRepos, GROUP_SCOPE, OWNER_DM, OWNER_ID, silentLog } from "./helpers";
import { closeAll, DAY, HOUR, ledgerSetup, learningWorld, T0 } from "./learning-helpers";

afterEach(() => closeAll());

const OWNER: LessonAuthor = { origin: "owner", scopeKey: OWNER_DM, userId: OWNER_ID };
const ctx = (author: LessonAuthor = OWNER, over: Partial<ProposeContext> = {}): ProposeContext => ({
  author, source: "turn", eventSource: "turn", evidence: { turnId: "t1", turns: ["t1"] }, ...over,
});
const cand = (text: string, over: Partial<LessonCandidate> = {}): LessonCandidate => ({ text, about: "general", basis: "correction", ...over });

const caps = (over: Partial<EnvironmentCapabilities> = {}): EnvironmentCapabilities => ({
  sandboxEnabled: false, searchAvailable: false, activeTools: new Set(["web_search", "kb_import", "sandbox_exec"]), ...over,
});

/** A lesson store over a recording ledger, with a mode and an environment the test can change. */
function setup(initial: { mode?: LearnMode; env?: EnvironmentCapabilities } = {}) {
  const s = ledgerSetup({ actions: false });
  const state = { mode: initial.mode ?? ("auto" as LearnMode), env: initial.env ?? caps() };
  const store = new LessonStore({
    repos: s.repos, ledger: s.ledger, mode: () => state.mode, toolExists: () => true,
    environmentCapabilities: () => state.env, log: silentLog, now: s.clock.now,
  });
  const add = (text: string, over: { kind?: "global" | "tool"; subject?: string; source?: "turn" | "admin" | "file"; confidence?: number } = {}) =>
    s.repos.lessons.add({
      kind: over.kind ?? "global", scopeKey: "global", subject: over.subject ?? "", text, origin: "owner", source: over.source ?? "turn",
      confidence: over.confidence ?? 0.8, createdAt: T0,
    }).lesson;
  const reason = (id: number) => s.repos.lessons.getAny(id)?.retiredReason ?? null;
  return { ...s, state, store, add, reason };
}

// ---------------------------------------------------------------------------
// 1. The environment and lessons that claim something is missing

describe("environment fingerprint and capability claims", () => {
  test("the fingerprint does not depend on the order of the tools and changes with the environment", () => {
    const a = environmentFingerprint(caps({ activeTools: new Set(["b_tool", "a_tool"]) }));
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(environmentFingerprint(caps({ activeTools: new Set(["a_tool", "b_tool"]) }))).toBe(a);
    expect(environmentFingerprint(caps({ activeTools: new Set(["a_tool", "b_tool"]), sandboxEnabled: true }))).not.toBe(a);
    expect(environmentFingerprint(caps({ activeTools: new Set(["a_tool", "b_tool"]), searchAvailable: true }))).not.toBe(a);
    expect(environmentFingerprint(caps({ activeTools: new Set(["a_tool"]) }))).not.toBe(a);
  });

  test("only a statement that something is missing is a claim, in English and in Chinese", () => {
    const claims = (text: string, subject = "") => unavailableClaims(text, subject).map((c) => (c.capability === "tool" ? `tool:${c.tool}` : c.capability));
    expect(claims("Web search is not available here, answer from what you know")).toEqual(["search"]);
    expect(claims("There is no web search in this deployment")).toEqual(["search"]);
    expect(claims("web_search is unavailable")).toEqual(["search"]);
    expect(claims("The sandbox is disabled, so say you cannot run code")).toEqual(["sandbox"]);
    expect(claims("kb_import is not available to this bot")).toEqual(["tool:kb_import"]);
    expect(claims("This tool is not available in this environment", "kb_import")).toEqual(["tool:kb_import"]);
    expect(claims("Web search is not configured in this deployment.")).toEqual(["search"]);
    expect(claims("The web_search tool is unavailable in this environment.")).toEqual(["search"]);
    expect(claims("当前环境未开启沙箱，无法运行命令。")).toEqual(["sandbox"]);
    expect(claims("当前没有联网搜索，请直接回答")).toEqual(["search"]);
    expect(claims("沙箱未开启，所以不能执行命令")).toEqual(["sandbox"]);
    expect(claims("kb_import 工具不可用")).toEqual(["tool:kb_import"]);
    // Advice about using a tool, or a mention of search results, says nothing is missing.
    expect(claims("Do not use web_search for weather questions")).toEqual([]);
    expect(claims("没有搜索结果时，直接说明")).toEqual([]);
    expect(claims("Prefer short answers in groups")).toEqual([]);
  });

  // Rules that mention a missing capability only on a condition, as "not needed" or for a limited case stay true after
  // the capability is switched on: none of them is a claim, and nightly care keeps every one live.
  const NOT_CLAIMS = [
    "If web search is not available, say so and answer from what you know.",
    "When the sandbox is disabled for a member, do not offer to run code.",
    "The sandbox is not needed for simple arithmetic; calculate it yourself.",
    "No web search is needed for questions about the conversation itself.",
    "kb_import is not available for files over 10 MB, so split them first.",
    "web_fetch is unavailable for internal addresses; do not retry it.",
    "Answer without web_search when the user only wants an opinion.",
    "Unless the sandbox is enabled, never promise to run a command.",
    "Report \"not found\" when kb_read says the document is missing.",
    "Use web_search only if the sandbox is off.",
    "如果联网搜索不可用，请直接回答并说明。",
    "当沙箱未开启时，不要承诺执行命令。",
    "简单计算无需沙箱，自己算。",
    "web_search 不可用于内网地址，不要重试。",
    "沙箱在群聊中未开启，群里不要提议运行代码。",
    "没有搜索结果时，直接说明。",
    "The sandbox is off in group chats.",
  ];

  test("a conditional, a \"not needed\", or a limit on where or for what is no claim", () => {
    for (const text of NOT_CLAIMS) expect(unavailableClaims(text, "kb_import"), text).toEqual([]);
  });

  test("nightly care keeps every such rule live even when each capability is there", () => {
    const w = setup({ env: caps({ searchAvailable: true, sandboxEnabled: true, sandboxMode: "owner_anywhere" }) });
    const lessons = NOT_CLAIMS.map((text) => w.add(text));
    const tool = w.add("This tool is not available for large files", { kind: "tool", subject: "kb_import" });
    expect(w.store.care(T0 + DAY).retired).toBe(0);
    for (const lesson of [...lessons, tool]) expect(w.repos.lessons.get(lesson.id), lesson.text).not.toBeNull();
  });

  test("a sandbox rule that mentions group or direct chats waits for the preset that serves every chat", () => {
    const text = "The sandbox is off. Group chats cannot run code.";
    expect(unavailableClaims(text)).toEqual([{ capability: "sandbox" }]);
    expect(staleCapabilityClaim(text, "", caps({ sandboxEnabled: true, sandboxMode: "owner_dm" }))).toBe(false);
    expect(staleCapabilityClaim(text, "", caps({ sandboxEnabled: true, sandboxMode: "owner_anywhere" }))).toBe(true);
    // A rule with no chat restriction follows the switch alone.
    expect(staleCapabilityClaim("The sandbox is off.", "", caps({ sandboxEnabled: true, sandboxMode: "owner_dm" }))).toBe(true);
  });

  test("a claim is stale only when everything it names is there now", () => {
    const text = "Web search is not available and sandbox_exec is not available either";
    expect(staleCapabilityClaim(text, "", caps({ searchAvailable: true }))).toBe(false);
    expect(staleCapabilityClaim(text, "", caps({ searchAvailable: true, sandboxEnabled: true }))).toBe(true);
    // A sandbox tool needs the switch as well as the registration.
    expect(staleCapabilityClaim("sandbox_exec is not available", "", caps({ sandboxEnabled: false }))).toBe(false);
    expect(staleCapabilityClaim("sandbox_exec is not available", "", caps({ sandboxEnabled: true }))).toBe(true);
    expect(staleCapabilityClaim("Prefer short answers", "", caps({ searchAvailable: true }))).toBe(false);
  });
});

describe("nightly care: a lesson that says a capability is missing is retired when it is there", () => {
  test("search, sandbox and a tool are each judged against what the service reports, with undo", () => {
    const w = setup();
    const search = w.add("Web search is not available here, so answer from what you know and say so");
    const sandbox = w.add("沙箱未开启，所以不能执行命令");
    const tool = w.add("kb_import is not available to this bot", { kind: "tool", subject: "kb_import" });
    const advice = w.add("Do not use web_search for weather questions");
    const now = T0 + DAY;

    // The tool is registered, so only its claim is stale.
    expect(w.store.care(now).retired).toBe(1);
    expect(w.reason(tool.id)).toBe("env-changed");
    for (const lesson of [search, sandbox, advice]) expect(w.repos.lessons.get(lesson.id)).not.toBeNull();

    w.state.env = caps({ searchAvailable: true });
    expect(w.store.care(now + DAY).retired).toBe(1);
    expect(w.reason(search.id)).toBe("env-changed");
    expect(w.repos.lessons.get(sandbox.id)).not.toBeNull();

    w.state.env = caps({ searchAvailable: true, sandboxEnabled: true });
    expect(w.store.care(now + 2 * DAY).retired).toBe(1);
    expect(w.reason(sandbox.id)).toBe("env-changed");
    // Advice about when to use a tool is never a claim that it is missing.
    expect(w.repos.lessons.get(advice.id)).not.toBeNull();

    const event = w.repos.learningEvents.list({ kind: "lesson" }).find((e) => e.targetId === String(search.id))!;
    expect(event).toMatchObject({ action: "retire", status: "applied", source: "housekeeping", evidence: { reason: "env-changed" } });
    expect(event.evidence.environment).toBe(environmentFingerprint(caps({ searchAvailable: true })));

    // Undo puts it back, and the next night does not retire it again.
    w.ledger.undo(event.id, OWNER_ID);
    expect(w.repos.lessons.get(search.id)).not.toBeNull();
    expect(w.store.care(now + 3 * DAY).retired).toBe(0);
    expect(w.repos.lessons.get(search.id)).not.toBeNull();
    expect(w.repos.settings.get(LESSONS_ENV_KEY)).toBe(environmentFingerprint(w.state.env));
  });

  test("the operator's own lessons are never retired, and a source that cannot answer leaves lessons alone", () => {
    const w = setup({ env: caps({ searchAvailable: true, sandboxEnabled: true }) });
    const text = "Web search is not available here, so answer from what you know and say so";
    const admin = w.add(text, { source: "admin" });
    const file = w.add("沙箱未开启，所以不能执行命令", { source: "file" });
    expect(w.store.care(T0 + DAY).retired).toBe(0);
    for (const lesson of [admin, file]) expect(w.repos.lessons.get(lesson.id)).not.toBeNull();

    const learned = w.add(text);
    const broken = new LessonStore({
      repos: w.repos, ledger: w.ledger, mode: () => "auto", environmentCapabilities: () => { throw new Error("no environment"); },
      log: silentLog, now: w.clock.now,
    });
    expect(broken.care(T0 + DAY).retired).toBe(0);
    expect(w.repos.lessons.get(learned.id)).not.toBeNull();
    expect(w.store.care(T0 + DAY).retired).toBe(1);
  });

  test("wired from the runtime settings: the sandbox switch and a configured search backend", () => {
    const w = learningWorld({ settings: { sandboxEnabled: false } });
    const sandbox = w.repos.lessons.add({ kind: "global", scopeKey: "global", text: "沙箱未开启，所以不能执行命令", origin: "owner", source: "turn", createdAt: T0 }).lesson;
    const search = w.repos.lessons.add({ kind: "global", scopeKey: "global", text: "Web search is not available here", origin: "owner", source: "turn", createdAt: T0 }).lesson;
    expect(w.learning.lessons.care(T0 + DAY).retired).toBe(0);

    w.settings.values.sandboxEnabled = true;
    expect(w.learning.lessons.care(T0 + 2 * DAY).retired).toBe(1);
    expect(w.repos.lessons.getAny(sandbox.id)?.retiredReason).toBe("env-changed");

    // A backend that is only named, without an address, cannot search yet.
    w.settings.values.search = { ...w.settings.values.search, mode: "backend", backend: "searxng", baseUrl: null };
    expect(w.learning.lessons.care(T0 + 3 * DAY).retired).toBe(0);
    w.settings.values.search = { ...w.settings.values.search, baseUrl: "https://search.example.org" };
    expect(w.learning.lessons.care(T0 + 4 * DAY).retired).toBe(1);
    expect(w.repos.lessons.getAny(search.id)?.retiredReason).toBe("env-changed");
  });
});

// ---------------------------------------------------------------------------
// 2. A lesson that says the opposite of a live one

describe("pre-write conflict resolution", () => {
  const ALWAYS = "Always use pnpm to install dependencies and run the scripts";
  const NEVER = "Never use pnpm to install dependencies";

  test("auto mode: a correction supersedes the older lesson, and one undo puts it back", () => {
    const w = setup();
    const first = w.store.propose(cand(ALWAYS, { basis: "request" }), ctx());
    expect(first.status).toBe("added");
    const oldId = first.status === "added" ? first.lesson!.id : 0;

    const second = w.store.propose(cand(NEVER), ctx());
    expect(second.status).toBe("added");
    if (second.status !== "added") throw new Error("not added");
    const newId = second.lesson!.id;
    expect(newId).not.toBe(oldId);
    const old = w.repos.lessons.getAny(oldId)!;
    expect(old).toMatchObject({ retiredReason: "superseded", supersededBy: newId });
    expect(w.repos.lessons.get(newId)).not.toBeNull();
    expect(second.event).toMatchObject({ action: "add", status: "applied", evidence: { conflictsWith: [oldId] }, after: { supersedes: [oldId] } });

    w.ledger.undo(second.event.id, "admin");
    expect(w.repos.lessons.get(oldId)).not.toBeNull();
    expect(w.repos.lessons.getAny(newId)).toMatchObject({ retiredReason: "undone" });
  });

  test("a lesson in Chinese is judged the same way, and a weaker guess does not push out a proven lesson", () => {
    const w = setup();
    const zh = w.add("优先用 pnpm 安装依赖", { confidence: 0.8 });
    const result = w.store.propose(cand("不要用 pnpm 安装依赖"), ctx());
    expect(result.status).toBe("added");
    expect(w.reason(zh.id)).toBe("superseded");

    const proven = w.add(ALWAYS, { confidence: 0.95 });
    const weak = w.store.propose(cand(NEVER, { basis: "outcome" }), ctx());
    expect(weak.status).toBe("added");
    // Learned from how the work went (0.6): less than the lesson it contradicts, so both stay.
    expect(w.repos.lessons.get(proven.id)).not.toBeNull();
  });

  test("confirm mode: the pending entry names the conflict, the old lesson stays until approval, undo restores it", () => {
    const w = setup({ mode: "confirm" });
    const old = w.add(ALWAYS);
    const result = w.store.propose(cand(NEVER), ctx());
    expect(result.status).toBe("pending");
    if (result.status !== "pending") throw new Error("not pending");
    expect(result.event.evidence.conflictsWith).toEqual([old.id]);
    expect(w.repos.lessons.get(old.id)).not.toBeNull();

    const approved = w.ledger.approve(result.event.id, "admin");
    expect(approved.status).toBe("applied");
    const newId = Number(approved.targetId);
    expect(w.reason(old.id)).toBe("superseded");
    expect(w.repos.lessons.get(newId)?.text).toBe(NEVER);
    expect(approved.after?.supersedes).toEqual([old.id]);

    w.ledger.undo(approved.id, "admin");
    expect(w.repos.lessons.get(old.id)).not.toBeNull();
    expect(w.reason(newId)).toBe("undone");
  });

  test("confirm mode: a lesson edited while the proposal waited is no longer superseded", () => {
    const w = setup({ mode: "confirm" });
    const old = w.add(ALWAYS);
    const result = w.store.propose(cand(NEVER), ctx());
    if (result.status !== "pending") throw new Error("not pending");
    w.repos.lessons.update(old.id, { text: "Prefer short commit messages in this repository" });
    w.ledger.approve(result.event.id, "admin");
    expect(w.repos.lessons.get(old.id)).not.toBeNull();
  });

  test("a lesson that only narrows how or where a rule applies does not retire it", () => {
    for (const mode of ["auto", "confirm"] as const) {
      const w = setup({ mode });
      const cite = w.add("Always cite sources for news answers.");
      const result = w.store.propose(cand("Do not cite sources inline for news answers; list them at the end."), ctx());
      if (mode === "confirm") {
        if (result.status !== "pending") throw new Error("not pending");
        expect(result.event.evidence.conflictsWith).toBeUndefined();
        w.ledger.approve(result.event.id, "admin");
      } else {
        expect(result.status).toBe("added");
      }
      expect(w.repos.lessons.get(cite.id), mode).not.toBeNull();
      expect(w.reason(cite.id)).toBeNull();
    }
    // Words that narrow a rule in Chinese do the same, and so does "only when" in either text.
    const w = setup();
    const zh = w.add("优先用 pnpm 安装依赖");
    const only = w.add("Always run the formatter before committing changes");
    w.store.propose(cand("不要用 pnpm 安装依赖，仅在 CI 中改用 npm"), ctx());
    w.store.propose(cand("Never run the formatter before committing changes unless the diff is large"), ctx());
    expect(w.repos.lessons.get(zh.id)).not.toBeNull();
    expect(w.repos.lessons.get(only.id)).not.toBeNull();
  });

  test("confirm mode: a repeated proposal that finds more conflicts adds them to the waiting entry", () => {
    const w = setup({ mode: "confirm" });
    const first = w.store.propose(cand(NEVER), ctx());
    if (first.status !== "pending") throw new Error("not pending");
    expect(first.event.evidence.conflictsWith).toBeUndefined();
    // A lesson that contradicts it is stored while the proposal waits.
    const old = w.add(ALWAYS);
    const again = w.store.propose(cand(NEVER), ctx());
    if (again.status !== "pending") throw new Error("not pending");
    expect(again.folded).toBe(true);
    expect(again.event.id).toBe(first.event.id);
    expect(again.event.evidence.conflictsWith).toEqual([old.id]);
    expect(w.repos.learningEvents.get(first.event.id)?.evidence.conflictsWith).toEqual([old.id]);
    // Asked a third time it adds nothing, and approval supersedes the named lesson.
    const third = w.store.propose(cand(NEVER), ctx());
    if (third.status !== "pending") throw new Error("not pending");
    expect(third.event.evidence.conflictsWith).toEqual([old.id]);
    w.ledger.approve(first.event.id, "admin");
    expect(w.reason(old.id)).toBe("superseded");
  });

  test("undoing a rewrite does not put a superseded lesson back over the reach's cap", () => {
    const w = setup();
    const skill = (text: string) => w.repos.lessons.add({ kind: "skill", scopeKey: "global", subject: "s1", text, origin: "owner", source: "turn", confidence: 0.8, createdAt: T0 }).lesson;
    const old = skill(ALWAYS);
    const rewritten = skill("Prefer short commit messages in this repository");
    const result = w.store.propose(cand(NEVER, { about: "skill", subject: "s1", replaces: rewritten.id }), ctx());
    if (result.status !== "updated") throw new Error(`not updated: ${result.status}`);
    expect(w.reason(old.id)).toBe("superseded");
    // Another lesson takes the freed slot, and the reach (10 skill lessons) is full again.
    for (let i = 0; i < 9; i++) skill(`Filler lesson number ${i} about something unrelated entirely`);
    expect(w.repos.lessons.count({ kind: "skill", scopeKey: "global", subject: "s1" })).toBe(10);
    w.ledger.undo(result.event.id, "admin");
    expect(w.repos.lessons.get(rewritten.id)?.text).toBe("Prefer short commit messages in this repository");
    expect(w.reason(old.id)).toBe("superseded");
    expect(w.repos.lessons.count({ kind: "skill", scopeKey: "global", subject: "s1" })).toBe(10);
  });

  test("the operator's own lessons are never superseded, in either mode", () => {
    for (const mode of ["auto", "confirm"] as const) {
      const w = setup({ mode });
      const own = (text: string, source: "admin" | "file") =>
        w.repos.lessons.add({ kind: "chat", scopeKey: OWNER_DM, text, origin: "owner", source, confidence: 0.9, createdAt: T0 }).lesson;
      const admin = own(ALWAYS, "admin");
      const file = own("Always use pnpm to install dependencies and run the tests", "file");
      const result = w.store.propose(cand(NEVER, { about: "conversation" }), ctx());
      if (mode === "confirm") {
        if (result.status !== "pending") throw new Error("not pending");
        expect(result.event.evidence.conflictsWith).toBeUndefined();
        w.ledger.approve(result.event.id, "admin");
      } else {
        expect(result.status).toBe("added");
      }
      for (const lesson of [admin, file]) expect(w.repos.lessons.get(lesson.id)).not.toBeNull();
    }
    // In general reach a contradiction of the operator's lesson is refused outright, as before.
    const g = setup();
    g.add(ALWAYS, { source: "admin" });
    expect(g.store.propose(cand(NEVER), ctx())).toEqual({ status: "refused", reason: "contradicts" });
  });
});

// ---------------------------------------------------------------------------
// 3. Evidence behind a ledger entry

describe("console: evidence of a ledger entry", () => {
  const SECRET = "sk-proj-abcdefghijklmnop1234";

  function callAudit(turnId: string, scopeKey: string, calls: Array<{ name: string; status: "ok" | "error" | "refused" | "skipped" }>) {
    return {
      turnId, scopeKey, laneKey: scopeKey, runKind: "live", jobId: null, createdAt: T0,
      audit: {
        v: 1, runKind: "live", initiator: "message", identity: { callerId: OWNER_ID, role: "owner" }, executionScope: scopeKey, slot: "chat",
        availability: { offered: [], deferred: [], excluded: {}, missing: [] }, offeredSets: [], requests: [], loaded: [], calls,
      } as unknown as ToolAudit,
    };
  }

  test("GET /api/learning/events adds a bounded, privacy-safe evidence object", async () => {
    const w = learningWorld();
    const { repos } = w;
    const own = repos.traces.record({
      scopeKey: OWNER_DM, callerIsOwner: true, callerId: OWNER_ID, origin: "owner", kind: "tool_error", toolName: "web_fetch",
      summary: `member said: my password is hunter2 and ${SECRET}`, ok: false, turnId: "t1", createdAt: T0,
    })!;
    const elsewhere = repos.traces.record({
      scopeKey: GROUP_SCOPE, callerIsOwner: false, callerId: "7", origin: "member", kind: "correction", toolName: "other_private_tool",
      summary: "a member's private correction", ok: false, createdAt: T0,
    })!;
    repos.toolAudits.save(callAudit("t1", OWNER_DM, [{ name: "web_fetch", status: "error" }, { name: "kb_write", status: "ok" }, { name: "<invalid>", status: "error" }]));
    repos.toolAudits.save(callAudit("t2", GROUP_SCOPE, [{ name: "other_private_tool", status: "refused" }]));
    const traceIds = [own.id, elsewhere.id, ...Array.from({ length: 40 }, (_, i) => 10_000 + i)];
    const event = repos.learningEvents.record({
      kind: "lesson", action: "add", status: "pending", scopeKey: OWNER_DM, origin: "owner", source: "turn",
      summary: "Retry web_fetch once on a timeout", after: { kind: "tool", subject: "web_fetch", text: "Retry web_fetch once on a timeout", confidence: 0.8 },
      evidence: { turnId: "t1", turns: ["t1", "t2"], traces: traceIds, conflictsWith: [41, 42, 0, -3, 1.5], reason: `because ${SECRET}` },
    });

    const url = new URL("http://localhost/api/learning/events?status=pending");
    const response = await handleLearningApi(new Request(url), url, { repos, learning: w.learning });
    const body = (await response!.json()) as { events: Array<{ id: number; evidence: Record<string, unknown> }> };
    const shown = body.events.find((e) => e.id === event.id)!;
    expect(shown.evidence).toMatchObject({
      origin: "owner", turnId: "t1", conflictsWith: [41, 42], signalCount: 1, confidence: 0.8,
    });
    expect(shown.evidence.toolNames).toEqual(["web_fetch", "kb_write"]);
    expect(shown.evidence.errorClasses).toEqual(["error", "tool_error"]);
    expect((shown.evidence.traces as number[]).length).toBeLessThanOrEqual(20);
    // Nothing a member wrote, nothing from another conversation, no secret.
    const text = JSON.stringify(body);
    for (const leaked of ["hunter2", SECRET, "other_private_tool", "private correction", "<invalid>"]) expect(text).not.toContain(leaked);
  });

  test("an entry without records still answers with its origin and what it recorded", async () => {
    const w = learningWorld();
    const event = w.repos.learningEvents.record({
      kind: "lesson", action: "add", status: "applied", scopeKey: "global", origin: "owner", source: "housekeeping", summary: "Quote dates in ISO format",
      evidence: { reason: "env-changed", environment: "0123456789abcdef" },
    });
    const url = new URL("http://localhost/api/learning/events");
    const response = await handleLearningApi(new Request(url), url, { repos: w.repos, learning: w.learning });
    const shown = ((await response!.json()) as { events: Array<{ id: number; evidence: Record<string, unknown> }> }).events.find((e) => e.id === event.id)!;
    expect(shown.evidence).toEqual({ reason: "env-changed", environment: "0123456789abcdef", origin: "owner" });
  });
});

// ---------------------------------------------------------------------------
// 4. Polish from the W0-2, R1 and R2 reviews

describe("W0-2: lessons shown to a model have a character budget", () => {
  test("fitShownLessons keeps the first lessons that fit in 12,000 characters", () => {
    expect(SHOWN_LESSONS_MAX_CHARS).toBe(12_000);
    const lessons = Array.from({ length: 100 }, (_, i) => ({ id: i, text: `${i} `.padEnd(300, "x"), subject: "" }));
    const fitted = fitShownLessons(lessons);
    const chars = fitted.reduce((sum, l) => sum + l.text.length + l.subject.length + 12, 0);
    expect(fitted.length).toBeLessThan(100);
    expect(fitted.length).toBeGreaterThan(30);
    expect(chars).toBeLessThanOrEqual(SHOWN_LESSONS_MAX_CHARS);
    expect(fitted.map((l) => l.id)).toEqual(lessons.slice(0, fitted.length).map((l) => l.id));
    // A lesson that is too long on its own is skipped, a shorter one after it still fits.
    expect(fitShownLessons([{ text: "x".repeat(200), subject: "" }, { text: "short", subject: "" }], 100)).toEqual([{ text: "short", subject: "" }]);
  });

  test("a review sees verbose lessons only up to the budget", async () => {
    const seen: string[] = [];
    const w = learningWorld({
      respond: (system, input) => {
        if (system !== REFLECTION_PROMPT) return new Error("unexpected");
        seen.push(input);
        return { lessons: [], retire: [], preferences: [], skillProposals: [] };
      },
    });
    for (let i = 1; i <= 80; i++) {
      w.repos.lessons.add({ kind: "global", scopeKey: "global", text: `Verbose rule ${String(i).padStart(3, "0")} `.padEnd(290, "y"), origin: "owner", source: "turn", createdAt: T0 - DAY + i });
    }
    w.repos.traces.record({ scopeKey: OWNER_DM, callerIsOwner: true, callerId: OWNER_ID, origin: "owner", kind: "correction", summary: "Fix formatting", ok: false, createdAt: T0 - HOUR });
    await w.learning.reflection.run();
    expect(seen).toHaveLength(1);
    const lines = seen[0]!.split("\n").filter((line) => /^#\d+ \[general\] /.test(line));
    expect(lines.length).toBeGreaterThan(20);
    expect(lines.length).toBeLessThan(80);
    expect(lines.join("\n").length).toBeLessThanOrEqual(SHOWN_LESSONS_MAX_CHARS + lines.length * 24);
  });
});

describe("W0-2: the vector sweep keeps its backoff across ticks", () => {
  function indexer(embed: MemoryEmbedder["embed"], model = "vec-1") {
    const tasks = new TaskTracker();
    const items = [1, 2, 3, 4].map((id) => ({ id, text: `item ${id}` }));
    const saved = new Set<number>();
    const embedder: MemoryEmbedder = { model, embed };
    const index = new EmbeddingIndexer({
      label: "lesson", embedder: () => embedder, scrub: (t) => t, tasks, signal: new AbortController().signal,
      pending: (_model, afterId, limit) => items.filter((i) => i.id > afterId && !saved.has(i.id)).slice(0, limit),
      get: (id) => items.find((i) => i.id === id) ?? null,
      textOf: (i) => i.text,
      subjectOf: () => ({ scopeKey: GROUP_SCOPE }),
      save: (i) => { saved.add(i.id); return true; },
    });
    return { index, tasks, saved };
  }

  test("an outage is not retried at every tick, only by an explicit sweep", async () => {
    let calls = 0;
    let down = true;
    const { index, tasks, saved } = indexer(async () => {
      calls++;
      if (down) throw new Error("provider down");
      return Float32Array.of(1, 0);
    });
    index.sweep();
    expect(await tasks.idle(2_000)).toBe(true);
    expect(calls).toBe(1);

    for (let i = 0; i < 5; i++) {
      index.tick(Date.now() + i);
      expect(await tasks.idle(2_000)).toBe(true);
    }
    expect(calls).toBe(1);
    expect(saved.size).toBe(0);

    // A person's explicit sweep starts afresh and recovers once the provider is back.
    down = false;
    index.sweep();
    expect(await tasks.idle(2_000)).toBe(true);
    expect([...saved].sort()).toEqual([1, 2, 3, 4]);
  });

  test("a changed model starts afresh without waiting", async () => {
    let calls = 0;
    const tasks = new TaskTracker();
    const items = [{ id: 1, text: "one" }];
    const embedder: MemoryEmbedder = { model: "vec-1", embed: async () => { calls++; throw new Error("down"); } };
    const index = new EmbeddingIndexer({
      label: "lesson", embedder: () => embedder, scrub: (t) => t, tasks, signal: new AbortController().signal,
      pending: () => items, get: (id) => items.find((i) => i.id === id) ?? null, textOf: (i) => i.text,
      subjectOf: () => ({ scopeKey: GROUP_SCOPE }), save: () => true,
    });
    index.sweep();
    await tasks.idle(2_000);
    index.tick(Date.now());
    await tasks.idle(2_000);
    expect(calls).toBe(1);
    embedder.model = "vec-2";
    index.tick(Date.now());
    await tasks.idle(2_000);
    expect(calls).toBe(2);
  });
});

describe("R1: a half summary cut off at the floor is not folded in", () => {
  class SpyLogger extends Logger {
    readonly records: Array<{ level: string; msg: string; fields?: LogFields }> = [];
    override debug(msg: string, fields?: LogFields): void { this.records.push({ level: "debug", msg, fields }); }
    override info(msg: string, fields?: LogFields): void { this.records.push({ level: "info", msg, fields }); }
    override warn(msg: string, fields?: LogFields): void { this.records.push({ level: "warn", msg, fields }); }
    override error(msg: string, fields?: LogFields): void { this.records.push({ level: "error", msg, fields }); }
    override child(): Logger { return this; }
  }
  const budget: CompactionBudget = { budgetTokens: 2_000, ratio: 1 };
  const T = Date.now() - 3_600_000;

  function seeded() {
    const repos = freshRepos();
    for (let i = 1; i <= 30; i++) {
      const msg: StoredMessage = {
        scopeKey: GROUP_SCOPE, messageId: `m${i}`, senderId: "8", senderName: "Bob", replyToId: null, kind: "text",
        content: `body-${String(i).padStart(4, "0")}- ${"x".repeat(388)}`, createdAt: T + i * 1_000,
      };
      repos.messages.upsert(msg);
    }
    return repos;
  }

  test("a non-empty summary that is still cut by the output limit at the smallest input is refused with a clear warning", async () => {
    const repos = seeded();
    const log = new SpyLogger();
    const llm = new FakeLlm(() => ({ text: "Topics:\n- half written and cut o", finishReason: "length", usage: { inputTokens: 900, outputTokens: 8_192 } }));
    const compactor = new ContextCompactor({ repos, llm, log });
    let caught: unknown;
    try {
      await compactor.compact(GROUP_SCOPE, null, budget);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CompactionTruncatedError);
    expect((caught as CompactionTruncatedError).reason).toBe("length");
    // The half summary was not stored and the watermark did not move.
    expect(repos.summaries.get(GROUP_SCOPE)).toBeNull();
    const warning = log.records.find((r) => r.level === "warn" && r.msg === "compaction_truncated_at_floor");
    expect(warning?.fields).toMatchObject({ scopeKey: GROUP_SCOPE, errorKind: "length", finishReason: "length", partialSummaryDiscarded: true, outputTokens: 8_192 });
    // It halved the input on the way down, and never warned about the floor before it was there.
    expect(llm.calls.length).toBeGreaterThanOrEqual(2);
    expect(log.records.filter((r) => r.msg === "compaction_truncated_at_floor")).toHaveLength(1);
  });
});

describe("R2: tgseek's own modules are never taken for a third-party library", () => {
  test("reading the source of a module of the service is refused", () => {
    for (const text of [
      "读 gateway 源码",
      "看 model-catalog 源码",
      "按仓库源码",
      "按源码确认 executor 的参数",
      "读 compaction 源码确认功能是否启用",
      "对照 consolidator 源码核对实现",
      "查看 conversation 的源码里的字段",
      "看 inbound 源码确认开关",
      "inbound 的代码里查一下唤醒规则",
      "gateway 源码中看看重试逻辑",
      "conversation 的源代码里核对一下字段",
    ]) {
      expect(teachesSourceReading(text), text).toBe(true);
    }
  });

  test("reading the source of a real third-party library stays allowed", () => {
    for (const text of [
      "看 React 源码",
      "读 PyTorch 源码",
      "读 PyTorch 源码，确认是否启用了混合精度",
      "按源码确认 React 的参数",
      "看 @tanstack/react-query 源码里的字段",
      "读开源库 zod 的源码，核对实现",
    ]) {
      expect(teachesSourceReading(text), text).toBe(false);
    }
  });
});
