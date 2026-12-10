import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { openDatabase } from "../src/db/client";
import { currentSchemaVersion, LATEST_SCHEMA_VERSION, migrate, MIGRATIONS } from "../src/db/migrations";
import { createRepos, type Repos } from "../src/db/repo";
import { TRACE_RETENTION_MS } from "../src/db/repo/traces";
import type { ModelSlotName } from "../src/db/repo/providers";
import { SLOT_FALLBACKS } from "../src/llm/registry";
import type { LlmGenerateParams } from "../src/llm/types";
import { AUTO_EXTRACT_ACTOR, AutoExtractService, isTrivialMessage, type AutoExtractTurn } from "../src/memory/auto-extract";
import { KnowledgeBase } from "../src/memory/kb";
import { boundLessons, LESSONS_PATH, ReflectionService } from "../src/memory/reflection";
import { Runner } from "../src/scheduler/runner";
import { SkillManager, type SkillLearningMode } from "../src/skills/manager";
import { ToolExecutor } from "../src/tools/executor";
import { defineTool, ToolError } from "../src/tools/types";
import { TaskTracker } from "../src/util/tasks";
import { handleAgentApi } from "../src/web-admin/agent-routes";
import { FakeChannel, FakeLlm, freshRepos, GROUP_SCOPE, makePort, makeServices, OWNER_DM, OWNER_ID, silentLog, toolCtx } from "./helpers";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function repos(): Repos {
  const r = freshRepos();
  cleanups.push(() => r.db.close());
  return r;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tgseek-reflection-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const SKILL = (step = "Collect the merged pull requests.") => `---
name: Release Notes
description: Writes release notes from merged pull requests.
scopes: [dm]
---
# Release notes

1. ${step}
`;

// ---------------------------------------------------------------------------

describe("schema v4 and TracesRepo", () => {
  test("v3 upgrades to v4 idempotently", () => {
    using db = openDatabase(":memory:");
    for (const m of MIGRATIONS.slice(0, 3)) db.run(m.sql);
    db.run("PRAGMA user_version = 3");
    expect(migrate(db)).toEqual({ from: 3, to: LATEST_SCHEMA_VERSION });
    db.run(MIGRATIONS[3]!.sql);
    expect(migrate(db)).toEqual({ from: LATEST_SCHEMA_VERSION, to: LATEST_SCHEMA_VERSION });
    expect(currentSchemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    const indexes = db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agent_traces' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => r.name);
    expect(indexes).toEqual(["idx_agent_traces_created", "idx_agent_traces_scope"]);
    const { traces } = createRepos(db);
    expect(traces.record({ scopeKey: GROUP_SCOPE, kind: "tool_error", summary: "boom", toolName: "web_fetch", ok: false })).toMatchObject({
      scopeKey: GROUP_SCOPE, kind: "tool_error", summary: "boom", toolName: "web_fetch", ok: false, callerIsOwner: false,
    });
  });

  test("record caps summaries, recent filters and prune removes old rows", () => {
    const r = repos();
    const now = Date.now();
    expect(r.traces.record({ scopeKey: GROUP_SCOPE, kind: "workflow", summary: "   " })).toBeNull();
    const long = r.traces.record({ scopeKey: GROUP_SCOPE, kind: "workflow", summary: "x".repeat(2_000), createdAt: now })!;
    expect([...long.summary].length).toBe(400);
    r.traces.record({ scopeKey: OWNER_DM, callerIsOwner: true, kind: "correction", summary: "Use UTC", createdAt: now - 1_000 });
    r.traces.record({ scopeKey: GROUP_SCOPE, kind: "tool_error", summary: "old", createdAt: now - TRACE_RETENTION_MS - 1 });
    expect(r.traces.recent().map((t) => t.kind)).toEqual(["workflow", "correction", "tool_error"]);
    expect(r.traces.recent({ kind: "correction" })).toHaveLength(1);
    expect(r.traces.recent({ scopeKey: GROUP_SCOPE })).toHaveLength(2);
    expect(r.traces.recent({ since: now - 10_000 })).toHaveLength(2);
    expect(r.traces.recent({ limit: 1 })).toHaveLength(1);
    expect(r.traces.pruneOlderThan(now - TRACE_RETENTION_MS)).toBe(1);
    expect(r.traces.recent()).toHaveLength(2);
  });

  test("daily housekeeping prunes traces and starts the reflection pass", () => {
    const r = repos();
    const now = Date.now();
    r.traces.record({ scopeKey: GROUP_SCOPE, kind: "tool_error", summary: "old", createdAt: now - TRACE_RETENTION_MS - 60_000 });
    r.traces.record({ scopeKey: GROUP_SCOPE, kind: "tool_error", summary: "new", createdAt: now });
    const started: number[] = [];
    const runner = new Runner({
      repos: r,
      verification: { expireDue: async () => 0 },
      pool: { refill: () => undefined },
      timeZone: "UTC",
      log: silentLog,
      reflection: { startNightly: (at) => (started.push(at ?? 0), true) },
    });
    expect(runner.housekeeping(now)).toBe(true);
    expect(r.traces.recent().map((t) => t.summary)).toEqual(["new"]);
    expect(started).toEqual([now]);
  });
});

// ---------------------------------------------------------------------------

/**
 * `slots` are the slots that have a model of their own; a request on any other
 * slot is served the way `LlmRegistry.usable` serves it, through `SLOT_FALLBACKS`.
 */
function extractor(r: Repos, reply: (params: LlmGenerateParams) => string | Error, opts: { enabled?: boolean; slots?: ModelSlotName[]; traces?: boolean } = {}) {
  const llm = new FakeLlm((params) => {
    const out = reply(params);
    if (out instanceof Error) throw out;
    return { text: out };
  });
  const tasks = new TaskTracker();
  const slots = new Set<ModelSlotName>(opts.slots ?? ["chat"]);
  const service = new AutoExtractService({
    repos: r,
    llm,
    slotAvailable: (slot) => slots.has(slot) || SLOT_FALLBACKS[slot].some((next) => slots.has(next)),
    enabled: () => opts.enabled ?? true,
    ...(opts.traces !== undefined ? { recordTraces: () => opts.traces! } : {}),
    tasks,
    log: silentLog,
  });
  return { llm, tasks, service };
}

const ownerDmTurn = (userText: string, over: Partial<AutoExtractTurn> = {}): AutoExtractTurn => ({
  scopeKey: OWNER_DM, callerId: OWNER_ID, callerIsOwner: true, isOwnerDm: true, wake: "dm", userText, reply: "好的，我记住了。", ...over,
});

describe("AutoExtractService", () => {
  test("skips trivial chitchat, random wake-ups, disabled setting and missing model without calling the model", async () => {
    expect(isTrivialMessage("你好")).toBe(true);
    expect(isTrivialMessage("thanks!!! haha ok")).toBe(true);
    expect(isTrivialMessage("我以后每天早上八点要看 GitHub 的 PR 汇总")).toBe(false);
    const r = repos();
    const { llm, service, tasks } = extractor(r, () => '{"facts":[]}');
    expect(await service.extract(ownerDmTurn("谢谢"))).toMatchObject({ skipped: "trivial" });
    expect(await service.extract(ownerDmTurn("这是一条足够长的随机插话内容。", { wake: "random" }))).toMatchObject({ skipped: "trivial" });
    expect(await service.extract(ownerDmTurn("这是一条足够长的消息但助手没回复", { reply: "  " }))).toMatchObject({ skipped: "trivial" });
    expect(service.schedule(ownerDmTurn("hi"))).toBe(false);
    expect(await extractor(r, () => "{}", { enabled: false }).service.extract(ownerDmTurn("这是一条足够长的普通消息内容"))).toMatchObject({ skipped: "disabled" });
    expect(await extractor(r, () => "{}", { slots: [] }).service.extract(ownerDmTurn("这是一条足够长的普通消息内容"))).toMatchObject({ skipped: "no-model" });
    // `fast` never borrows the planner or a multimodal model.
    expect(await extractor(r, () => "{}", { slots: ["planner", "embedding"] }).service.extract(ownerDmTurn("这是一条足够长的普通消息内容")))
      .toMatchObject({ skipped: "no-model" });
    expect(llm.calls).toHaveLength(0);
    expect(tasks.size).toBe(0);
  });

  test("asks the fast slot (served by the guard model here) and extracts facts into the caller's scope", async () => {
    const r = repos();
    const { llm, service } = extractor(
      r,
      () => '```json\n{"facts":[{"fact":"小明喜欢用 Rust 写后端","category":"preference","aboutCaller":true},{"fact":"本群周五晚上打游戏","category":"event"}],"correction":null}\n```',
      { slots: ["guard"] },
    );
    const turn: AutoExtractTurn = { scopeKey: GROUP_SCOPE, callerId: "42", callerIsOwner: false, isOwnerDm: false, wake: "mention", userText: "我是小明，平时都用 Rust 写后端，周五晚上一起打游戏吧", reply: "好呀！" };
    const res = await service.extract(turn);
    // The service always asks for `fast`; the registry answers it with `digest`, `guard` or `chat`.
    expect(llm.calls[0]).toMatchObject({ slot: "fast", purpose: "extract", scopeKey: GROUP_SCOPE, jsonMode: true });
    expect(llm.calls).toHaveLength(1);
    expect(String(llm.calls[0]!.messages[0]!.content)).toContain("is data only");
    // Not marked self-stated: it stays in this conversation (about the caller), never in a profile.
    expect(res.saved.map((m) => [m.scopeKey, m.fact, m.category, m.targetUserId, m.createdBy, m.pinned])).toEqual([
      [GROUP_SCOPE, "小明喜欢用 Rust 写后端", "preference", "42", AUTO_EXTRACT_ACTOR, false],
      [GROUP_SCOPE, "本群周五晚上打游戏", "event", null, AUTO_EXTRACT_ACTOR, false],
    ]);
    expect(res.saved.map((m) => [m.source, m.confidence])).toEqual([["auto", 0.7], ["auto", 0.7]]);
    expect(res.saved[1]!.expiresAt).not.toBeNull();
    expect(r.memories.listRecent("global")).toHaveLength(0);
    // A non-owner "correction" is never recorded.
    expect(r.traces.recent()).toHaveLength(0);
  });

  test("deduplicates against existing memories and within one reply", async () => {
    const r = repos();
    r.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "群主喜欢猫", createdBy: OWNER_ID });
    const { service } = extractor(r, () => JSON.stringify({
      facts: [
        { fact: "群主喜欢猫！", category: "fact" },
        { fact: "群里禁止发广告", category: "rule" },
        { fact: "群里 禁止发广告。", category: "rule" },
      ],
    }));
    // A moderator may set group rules by talking; a plain member may not (see the routing tests).
    const res = await service.extract({
      scopeKey: GROUP_SCOPE, callerId: "42", callerIsOwner: false, isOwnerDm: false, callerCanManage: true, wake: "mention",
      userText: "提醒一下大家群主喜欢猫，群里禁止发广告", reply: "收到",
    });
    expect(res.duplicates).toBe(1);
    expect(res.saved.map((m) => m.fact)).toEqual(["群里禁止发广告"]);
    expect(r.memories.countByScope(GROUP_SCOPE)).toBe(2);
  });

  test("owner DM rules go to global unpinned, owner corrections become traces, secrets are dropped", async () => {
    const r = repos();
    const { service } = extractor(r, () => JSON.stringify({
      facts: [
        { fact: "所有群里都不要使用表情包", category: "rule" },
        { fact: "主人住在杭州", category: "fact", aboutCaller: true },
        { fact: "主人的 token 是 sk-proj-abcdefghijklmnopqrstuvwxyz0123", category: "fact" },
      ],
      correction: "汇总 PR 时应按仓库分组，而不是按时间",
    }));
    const res = await service.extract(ownerDmTurn("不对，汇总 PR 要按仓库分组，另外所有群都不要用表情包"));
    expect(res.correction).toBe(true);
    const global = r.memories.listRecent("global");
    expect(global.map((m) => [m.fact, m.category, m.pinned])).toEqual([["所有群里都不要使用表情包", "rule", false]]);
    expect(r.memories.listRecent(OWNER_DM).map((m) => [m.fact, m.targetUserId])).toEqual([["主人住在杭州", OWNER_ID]]);
    expect(res.saved).toHaveLength(2);
    expect(r.traces.recent()).toMatchObject([{ kind: "correction", scopeKey: OWNER_DM, callerIsOwner: true, summary: "汇总 PR 时应按仓库分组，而不是按时间" }]);
  });

  test("with reflection off an owner correction leaves no trace, while facts are still saved", async () => {
    const r = repos();
    const { service } = extractor(r, () => JSON.stringify({
      facts: [{ fact: "主人住在杭州", category: "fact", aboutCaller: true }],
      correction: "汇总 PR 时应按仓库分组，而不是按时间",
    }), { traces: false });
    const res = await service.extract(ownerDmTurn("不对，汇总 PR 要按仓库分组，顺便说一下我住在杭州"));
    expect(res.correction).toBe(false);
    expect(res.saved.map((m) => m.fact)).toEqual(["主人住在杭州"]);
    expect(r.traces.recent()).toEqual([]);
  });

  test("rules from a group never reach the global scope, even from the owner", async () => {
    const r = repos();
    const { service } = extractor(r, () => '{"facts":[{"fact":"本群只讨论技术话题","category":"rule"}]}');
    await service.extract({ scopeKey: GROUP_SCOPE, callerId: OWNER_ID, callerIsOwner: true, isOwnerDm: false, wake: "mention", userText: "定个规矩：本群只讨论技术话题", reply: "好的" });
    expect(r.memories.listRecent("global")).toHaveLength(0);
    expect(r.memories.listRecent(GROUP_SCOPE).map((m) => m.fact)).toEqual(["本群只讨论技术话题"]);
  });

  test("fails safely on invalid JSON or a model error", async () => {
    const r = repos();
    expect(await extractor(r, () => "not json at all").service.extract(ownerDmTurn("这是一条足够长的普通消息内容"))).toMatchObject({ skipped: "invalid-output", saved: [] });
    expect(await extractor(r, () => '{"facts":[{"fact":"x","category":"nope"}]}').service.extract(ownerDmTurn("这是一条足够长的普通消息内容"))).toMatchObject({ skipped: "invalid-output" });
    expect(await extractor(r, () => new Error("upstream down")).service.extract(ownerDmTurn("这是一条足够长的普通消息内容"))).toMatchObject({ skipped: "model-error" });
    expect(r.memories.countByScope(OWNER_DM)).toBe(0);
  });

  test("schedule runs in the background through the task tracker", async () => {
    const r = repos();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { service, tasks } = extractor(r, () => '{"facts":[{"fact":"主人偏好简洁的回答","category":"preference"}]}');
    const slow = new FakeLlm(async () => {
      await gate;
      return { text: '{"facts":[{"fact":"主人偏好简洁的回答","category":"preference"}]}' };
    });
    (service as unknown as { deps: { llm: FakeLlm } }).deps.llm = slow;
    expect(service.schedule(ownerDmTurn("以后回答我的时候请尽量简洁一点"))).toBe(true);
    // The reply path is not blocked: nothing is written until the model answers.
    expect(tasks.size).toBe(1);
    expect(r.memories.countByScope(OWNER_DM)).toBe(0);
    release();
    expect(await tasks.idle(1_000)).toBe(true);
    expect(r.memories.listRecent(OWNER_DM).map((m) => m.fact)).toEqual(["主人偏好简洁的回答"]);
  });
});

// ---------------------------------------------------------------------------

function reflectionHarness(opts: { mode?: SkillLearningMode; enabled?: boolean; reply?: (params: LlmGenerateParams) => string; slots?: string[] } = {}) {
  const r = repos();
  const dataDir = tempDir();
  const kb = new KnowledgeBase(dataDir);
  const skills = new SkillManager({ repo: r.skills, revisions: r.skillRevisions, drafts: r.skillDrafts, dataDir, log: silentLog });
  const settings = { reflectionEnabled: opts.enabled ?? true, learningMode: opts.mode ?? ("auto" as SkillLearningMode) };
  const llm = new FakeLlm((params) => ({ text: opts.reply ? opts.reply(params) : "{}" }));
  const notices: unknown[] = [];
  const slots = new Set(opts.slots ?? ["digest"]);
  const service = new ReflectionService({
    repos: r,
    llm,
    slotAvailable: (slot) => slots.has(slot),
    kb,
    skills,
    settings: () => settings,
    timeZone: "UTC",
    tasks: new TaskTracker(),
    log: silentLog,
    notify: (report) => void notices.push(report),
  });
  return { r, kb, skills, settings, llm, service, notices };
}

const PLAN = (content = SKILL()) => JSON.stringify({
  lessons: ["- web_fetch 失败时先检查链接是否为 HTTPS", "汇总 PR 时按仓库分组"],
  skillProposals: [{ skillId: "release-notes", content, scopes: ["dm"], reason: "主人多次要求整理发布说明" }],
});

describe("ReflectionService", () => {
  test("records tool failures from the executor and multi-step workflows, only while enabled", async () => {
    const h = reflectionHarness();
    const fake = new FakeChannel();
    const { port } = makePort(h.r, fake);
    const failing = defineTool({
      name: "demo_fail",
      description: "always fails",
      schema: z.object({ n: z.number() }),
      anyOf: ["chat"],
      scopes: ["dm", "chat"],
      phase: 1,
      execute: async () => {
        throw new ToolError("仓库不存在 sk-proj-abcdefghijklmnopqrstuvwxyz0123");
      },
    });
    const executor = new ToolExecutor([failing], silentLog);
    executor.onFailure((f) => h.service.recordToolError(f));
    const ctx = toolCtx(makeServices(h.r, port));
    await executor.execute({ id: "1", name: "demo_fail", argumentsJson: '{"n":1}' }, ctx);
    await executor.execute({ id: "2", name: "demo_fail", argumentsJson: '{"n":"x"}' }, ctx);
    const traces = h.r.traces.recent();
    expect(traces.map((t) => [t.kind, t.toolName, t.ok, t.callerIsOwner])).toEqual([
      ["tool_error", "demo_fail", false, true],
      ["tool_error", "demo_fail", false, true],
    ]);
    expect(traces.some((t) => t.summary.includes("sk-proj-abcdefghijklmnopqrstuvwxyz0123"))).toBe(false);
    expect(traces.some((t) => t.summary.includes("Argument validation failed"))).toBe(true);

    h.service.recordWorkflow(OWNER_DM, true, [{ name: "a", isError: false }, { name: "b", isError: false }]);
    h.service.recordWorkflow(OWNER_DM, true, [{ name: "a", isError: false }, { name: "b", isError: true }, { name: "c", isError: false }]);
    h.service.recordWorkflow(OWNER_DM, true, [{ name: "web_fetch", isError: false }, { name: "kb_write", isError: false }, { name: "memory_save", isError: false }]);
    expect(h.r.traces.recent({ kind: "workflow" }).map((t) => t.summary)).toEqual(["web_fetch → kb_write → memory_save"]);

    h.settings.reflectionEnabled = false;
    await executor.execute({ id: "3", name: "demo_fail", argumentsJson: '{"n":1}' }, ctx);
    expect(h.r.traces.recent()).toHaveLength(3);
  });

  test("skips without traces, without a model, and when disabled (unless manual)", async () => {
    const h = reflectionHarness({ enabled: false, slots: [] });
    expect(await h.service.run()).toMatchObject({ skipped: "disabled" });
    expect(await h.service.run({ manual: true })).toMatchObject({ skipped: "no-traces" });
    h.r.traces.record({ scopeKey: OWNER_DM, kind: "tool_error", summary: "boom" });
    expect(await h.service.run({ manual: true })).toMatchObject({ skipped: "no-model", traces: 1 });
    expect(h.service.startNightly()).toBe(false);
    expect(h.llm.calls).toHaveLength(0);
  });

  test("writes lessons to global/LESSONS.md and applies skill proposals in auto mode", async () => {
    const h = reflectionHarness({ reply: () => PLAN() });
    h.r.traces.record({ scopeKey: OWNER_DM, callerIsOwner: true, kind: "correction", summary: "汇总 PR 时按仓库分组" });
    h.r.memories.save({ scopeKey: "global", targetUserId: null, fact: "回答保持简洁", createdBy: OWNER_ID, category: "rule", pinned: true });
    h.r.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "群内秘密暗号是芝麻开门", createdBy: "42" });
    const report = await h.service.run({ manual: true });
    expect(report).toMatchObject({ lessonsAdded: 2, proposals: 1, applied: 1, drafts: 0, rejected: 0, traces: 1 });
    expect(report.skipped).toBeUndefined();
    const input = String(h.llm.calls[0]!.messages[1]!.content);
    expect(h.llm.calls[0]!.slot).toBe("digest");
    expect(input).toContain("汇总 PR 时按仓库分组");
    expect(input).toContain("回答保持简洁");
    // Per-chat memories stay isolated in their scope.
    expect(input).not.toContain("芝麻开门");
    const lessons = h.kb.read("global", LESSONS_PATH);
    expect(lessons).toContain("# Lessons");
    expect(lessons).toContain("- web_fetch 失败时先检查链接是否为 HTTPS");
    expect(lessons).toContain("- 汇总 PR 时按仓库分组");
    expect(h.skills.get("release-notes")).toMatchObject({ enabled: true, content: SKILL() });
    expect(h.skills.listRevisions("release-notes")[0]).toMatchObject({ source: "reflection" });
    expect(h.notices).toHaveLength(1);

    // A second pass with the same lessons adds nothing new.
    h.r.traces.record({ scopeKey: OWNER_DM, kind: "tool_error", summary: "again" });
    const again = await h.service.run({ manual: true });
    expect(again.lessonsAdded).toBe(0);
    expect(h.kb.read("global", LESSONS_PATH)).toBe(lessons);
  });

  test("stores skill proposals as drafts in confirm mode and refuses invalid ones", async () => {
    const h = reflectionHarness({
      mode: "confirm",
      reply: () => JSON.stringify({
        lessons: [],
        skillProposals: [
          { skillId: "release-notes", content: SKILL(), reason: "重复流程" },
          { skillId: "leaky", content: SKILL("Use token sk-proj-abcdefghijklmnopqrstuvwxyz0123") },
          { skillId: "Bad Id!", content: SKILL() },
          // Beyond the three proposals one pass may submit.
          { content: "no frontmatter here" },
        ],
      }),
    });
    h.r.traces.record({ scopeKey: OWNER_DM, kind: "workflow", summary: "github_prs → kb_write → chat_send" });
    const report = await h.service.run({ manual: true });
    expect(report).toMatchObject({ lessonsAdded: 0, proposals: 3, applied: 0, drafts: 1, rejected: 2 });
    expect(h.skills.get("release-notes")).toBeNull();
    expect(h.skills.listDrafts("pending")).toMatchObject([{ skillId: "release-notes", action: "create", reason: "重复流程" }]);
    expect(h.notices).toHaveLength(1);
  });

  test("invalid JSON and model errors are reported, not thrown; old traces are pruned", async () => {
    const h = reflectionHarness({ reply: () => "sorry, no JSON" });
    const now = Date.now();
    h.r.traces.record({ scopeKey: OWNER_DM, kind: "tool_error", summary: "ancient", createdAt: now - TRACE_RETENTION_MS - 1 });
    h.r.traces.record({ scopeKey: OWNER_DM, kind: "tool_error", summary: "fresh", createdAt: now });
    expect(await h.service.run({ manual: true, now })).toMatchObject({ skipped: "invalid-output", pruned: 1, traces: 1 });
    const broken = reflectionHarness();
    (broken.service as unknown as { deps: { llm: FakeLlm } }).deps.llm = new FakeLlm(() => {
      throw new Error("down");
    });
    broken.r.traces.record({ scopeKey: OWNER_DM, kind: "tool_error", summary: "x" });
    expect(await broken.service.run({ manual: true })).toMatchObject({ skipped: "model-error" });
  });

  test("LESSONS.md stays bounded, dropping the oldest lines first", () => {
    const header = boundLessons("");
    expect(header).toBe("");
    const lines = Array.from({ length: 400 }, (_, i) => `- lesson number ${i} ${"x".repeat(80)}`);
    const doc = `# Lessons\n\n> Written by tgseek's daily reflection. Edit or delete freely.\n\n## 2026-01-01\n\n${lines.join("\n")}\n`;
    const bounded = boundLessons(doc, 8 * 1024);
    expect(Buffer.byteLength(bounded)).toBeLessThanOrEqual(8 * 1024);
    expect(bounded.startsWith("# Lessons")).toBe(true);
    expect(bounded).toContain("lesson number 399");
    expect(bounded).not.toContain("lesson number 0 ");
  });
});

// ---------------------------------------------------------------------------

describe("Web Admin API", () => {
  const call = (deps: Parameters<typeof handleAgentApi>[2], method: string, path: string) => {
    const url = new URL(`http://127.0.0.1/api/${path}`);
    return handleAgentApi(new Request(url.href, { method }), url, deps);
  };

  test("POST /api/agent/reflect runs one pass; GET /api/agent/traces lists redacted traces", async () => {
    const h = reflectionHarness({ enabled: false, reply: () => PLAN() });
    const deps = { repos: h.r, skills: h.skills, kb: h.kb, reflection: h.service };
    h.r.traces.record({ scopeKey: OWNER_DM, callerIsOwner: true, kind: "correction", summary: "按仓库分组" });
    h.r.traces.record({ scopeKey: GROUP_SCOPE, kind: "tool_error", toolName: "web_fetch", summary: "HTTP 404", ok: false });
    const res = await call(deps, "POST", "agent/reflect");
    expect(res!.status).toBe(200);
    expect(await res!.json()).toMatchObject({ lessonsAdded: 2, proposals: 1, applied: 1, drafts: 0 });

    const list = await call(deps, "GET", "agent/traces?limit=1");
    expect(list!.status).toBe(200);
    const body = (await list!.json()) as { traces: { kind: string; summary: string }[] };
    expect(body.traces).toHaveLength(1);
    const errors = (await (await call(deps, "GET", "agent/traces?kind=tool_error"))!.json()) as { traces: { toolName: string }[] };
    expect(errors.traces).toMatchObject([{ toolName: "web_fetch" }]);
    expect((await call(deps, "GET", "agent/traces?limit=101"))!.status).toBe(400);
    expect((await call(deps, "GET", "agent/traces?kind=bogus"))!.status).toBe(400);
    expect((await call(deps, "GET", "agent/reflect"))).toBeNull();
    expect((await call({ repos: h.r }, "POST", "agent/reflect"))!.status).toBe(503);
  });
});
