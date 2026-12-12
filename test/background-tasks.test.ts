import type { AutonomousRun } from "../src/learning/autonomous";
import { afterEach, expect, spyOn, test } from "bun:test";
import { z } from "zod";
import { BackgroundTaskManager, MAX_CONCURRENT_BG_TASKS } from "../src/agent/background";
import { runConversationTurn, TurnScheduler } from "../src/agent/conversation";
import type { LlmClient, LlmGenerateResult } from "../src/llm/types";
import { registerSecret } from "../src/logger";
import { PlaybookRegistry } from "../src/playbooks";
import { PrivacyGuard } from "../src/privacy";
import type { Capability } from "../src/scope";
import { SecretsVault } from "../src/secrets/vault";
import { createToolExecutor } from "../src/tools";
import { defineTool, type ToolContext } from "../src/tools/types";
import { TaskTracker } from "../src/util/tasks";
import { WebAdminServer } from "../src/web-admin";
import { freshRepos, GROUP_ID, GROUP_SCOPE, groupScope, makePort, makeServices, silentLog, TEST_KEYS, toolCtx } from "./helpers";

const cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

const secret = "test-bg-secret-47f2ce1a";
registerSecret(secret);

const reply = (text: string): LlmGenerateResult => ({ text, toolCalls: [], latencyMs: 0 });
const call = (name: string, args: unknown) => ({ id: "call-1", name, argumentsJson: JSON.stringify(args) });
const spawnCall = (args: Record<string, unknown> = {}) => call("spawn_background_task", {
  title: "Research", instruction: "Check the facts.", ...args,
});

function fixture(generate: LlmClient["generate"], extra: Partial<ConstructorParameters<typeof BackgroundTaskManager>[0]> = {}) {
  const repos = freshRepos();
  repos.acl.grant(GROUP_SCOPE, "user", "7", ["chat", "code"], "owner");
  const privacy = new PrivacyGuard({ log: silentLog, isOwnerDm: () => false, detectPublicIp: false });
  const { port, fake } = makePort(repos, undefined, privacy);
  const executor = createToolExecutor(silentLog);
  const llm: LlmClient = { generate };
  const background = new BackgroundTaskManager({ llm, port, executor, privacy, log: silentLog, ...extra });
  const services = makeServices(repos, port, { background, privacy, tools: executor });
  const member = (scopeKey = GROUP_SCOPE, caps: Capability[] = ["chat", "code"]) => toolCtx(services, { callerId: "7", scopeKey, caps });
  cleanup.push(() => repos.db.close(), () => background.drain(1_000));
  const start = async (ctx = member(), args?: Record<string, unknown>) => {
    const result = await executor.execute(spawnCall(args), ctx);
    expect(result.isError).toBe(false);
    const spawned = JSON.parse(result.content) as { taskId: string; status: string };
    expect(spawned.taskId).toMatch(/^bg_[0-9a-f]{8}$/);
    expect(spawned.status).toBe("running");
    return spawned.taskId;
  };
  const manage = (ctx: ToolContext, action: string, task_id?: string) =>
    executor.execute(call("manage_background_task", { action, task_id }), ctx);
  return { repos, fake, executor, llm, background, services, member, start, manage };
}

function untilAbort(signal: AbortSignal | undefined): Promise<never> {
  signal!.throwIfAborted();
  return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }));
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!condition() && Date.now() < deadline) await Bun.sleep(1);
  expect(condition()).toBe(true);
}

test("a background spawn releases the originating turn queue and sends redacted Markdown to its thread", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  let taskId = "";
  const f = fixture(async (req) => {
    if (req.sessionKey === "chat-turn") {
      const last = req.messages.at(-1)!;
      if (last.role === "tool") {
        taskId = JSON.parse(last.content).taskId;
        return reply(`Started ${taskId}`);
      }
      expect(req.tools?.map((tool) => tool.name)).toContain("spawn_background_task");
      return { ...reply(""), toolCalls: [spawnCall({ title: `Title ${secret}`, instruction: `Research ${secret}`, scope_key: "fake:chat:999", isOwner: true })] };
    }
    expect(req.sessionKey).toMatch(/^bg_[0-9a-f]{8}$/);
    expect(req.messages.at(-1)?.content).not.toContain(secret);
    expect(req.tools?.map((tool) => tool.name)).not.toContain("spawn_background_task");
    // The task runs under its starter's capabilities: nothing that needs `task` is on offer.
    expect(req.tools?.map((tool) => tool.name)).not.toContain("channel_publish");
    started.resolve(req.abortSignal!);
    await Promise.race([release.promise, untilAbort(req.abortSignal)]);
    return reply(`**Evidence** ${secret}`);
  });
  const ctx = f.member();
  ctx.turn = { threadId: "7" };
  const tasks = new TaskTracker();
  const turns = new TurnScheduler({ tasks });
  const ranNextTurn = Promise.withResolvers<void>();
  const origin = new AbortController();
  let acknowledgment = "";
  expect(turns.submit(GROUP_SCOPE, async () => {
    const result = await runConversationTurn({ llm: f.llm, log: silentLog }, {
      sessionKey: "chat-turn", messages: [{ role: "user", content: "Run a background task" }],
      tools: f.executor.runner(ctx), signal: origin.signal,
    });
    acknowledgment = result.reply;
  })).toBe("accepted");
  expect(turns.submit(GROUP_SCOPE, async () => ranNextTurn.resolve())).toBe("accepted");
  await ranNextTurn.promise;
  expect(acknowledgment).toBe(`Started ${taskId}`);
  expect(f.fake.callsOf("send")).toHaveLength(0);
  const signal = await started.promise;
  origin.abort();
  expect(signal.aborted).toBe(false);
  expect(f.background.get(taskId)).toMatchObject({
    status: "running", scopeKey: GROUP_SCOPE, threadId: "7", caller: { id: "7", caps: ["chat", "code"], isOwner: false },
  });

  release.resolve();
  await waitFor(() => !!f.background.get(taskId)?.finishedAt);
  const sent = f.fake.callsOf("send");
  expect(sent).toHaveLength(1);
  expect(JSON.stringify(sent)).not.toContain(secret);
  expect(sent[0]?.args).toMatchObject([GROUP_ID, { format: "html", text: expect.stringContaining("<b>Evidence</b>") }, { threadId: "7" }]);
  expect(f.background.get(taskId)?.status).toBe("done");
  expect(JSON.stringify(f.background.list())).not.toContain(secret);
  // The task is one turn of its own transcript lane, stored redacted.
  const lane = f.repos.sessionEvents.laneTurns(`bg:${taskId}`);
  expect(lane).toHaveLength(1);
  expect(lane[0]!.events.map((e) => e.kind)).toEqual(["user", "assistant"]);
  expect(lane[0]).toMatchObject({ scopeKey: GROUP_SCOPE, callerId: "7" });
  expect(JSON.stringify(lane)).not.toContain(secret);
});

test("a finished task is reported for learning with its lane, creator and outcome; cancelled tasks report nothing", async () => {
  const runs: AutonomousRun[] = [];
  const f = fixture(async () => reply("All checked."), { autonomous: (run) => void runs.push(run) });
  const taskId = await f.start(f.member());
  await waitFor(() => runs.length === 1);
  expect(runs[0]).toMatchObject({
    runKind: "bg", scopeKey: GROUP_SCOPE, laneKey: `bg:${taskId}`, creatorUserId: "7", creatorOrigin: "member", trigger: "creator",
    title: "Research", objective: "Check the facts.", status: "ok", summary: "All checked.", toolRuns: [], skillIds: [],
  });
  expect(f.repos.sessionEvents.laneTurns(`bg:${taskId}`)[0]!.turnId).toBe(runs[0]!.turnId);

  const slow = fixture(({ abortSignal }) => untilAbort(abortSignal), { autonomous: (run) => void runs.push(run) });
  const id = await slow.start(slow.member());
  await slow.manage(slow.member(), "cancel", id);
  await waitFor(() => !!slow.background.get(id)?.finishedAt);
  expect(runs).toHaveLength(1);
});

test("a task whose result cannot be delivered is reported as failed, not ok", async () => {
  const runs: AutonomousRun[] = [];
  const f = fixture(async () => reply("All checked."), { autonomous: (run) => void runs.push(run) });
  f.fake.handlers.send = () => {
    throw new Error("chat unreachable");
  };
  const taskId = await f.start(f.member());
  await waitFor(() => !!f.background.get(taskId)?.finishedAt);
  expect(f.background.get(taskId)?.status).toBe("failed");
  expect(runs.map((run) => run.status)).toEqual(["failed"]);
});

test("only the starter and an owner read a task's instruction and step log", async () => {
  const f = fixture(({ abortSignal }) => untilAbort(abortSignal));
  // A turn handed over at its soft deadline passes its own tool work on in the instruction.
  const taskId = await f.start(f.member(), { instruction: "Continue. Work already done: lookup → PRIVATE-RESULT-5a1" });
  const status = async (ctx: ToolContext) => JSON.parse((await f.manage(ctx, "status", taskId)).content) as Record<string, unknown>;
  const own = await status(f.member());
  expect(own.prompt).toContain("PRIVATE-RESULT-5a1");
  expect(own.steps).toBeInstanceOf(Array);
  const other = await status(toolCtx(f.services, { callerId: "8", scopeKey: GROUP_SCOPE, caps: ["chat"] }));
  expect(other).toMatchObject({ id: taskId, title: "Research" });
  expect(other.prompt).toBeUndefined();
  expect(other.steps).toBeUndefined();
  expect(JSON.stringify(other)).not.toContain("PRIVATE-RESULT-5a1");
  expect((await status(toolCtx(f.services))).prompt).toContain("PRIVATE-RESULT-5a1");
});

test("starting a background task needs task, code or ownership; chat alone may only manage", async () => {
  const f = fixture(({ abortSignal }) => untilAbort(abortSignal));
  const chatOnly = f.member(GROUP_SCOPE, ["chat"]);
  expect(f.executor.visibleNames(chatOnly)).not.toContain("spawn_background_task");
  expect(f.executor.visibleNames(chatOnly)).toContain("manage_background_task");
  expect(await f.executor.execute(spawnCall(), chatOnly)).toMatchObject({ isError: true, content: expect.stringContaining("may not use it") });
  expect(f.background.list()).toEqual([]);
  await f.start(f.member(groupScope("-1"), ["chat", "task"]));
  await f.start(f.member(groupScope("-2"), ["chat", "code"]));
  await f.start(toolCtx(f.services));
  expect(f.background.list()).toHaveLength(3);
});

test("management tools enforce caller scope and abort an active tool without running the next one", async () => {
  const activeTool = Promise.withResolvers<AbortSignal>();
  let executed = 0;
  const f = fixture(async () => ({ ...reply(""), toolCalls: [call("test_bg_probe", {}), call("test_bg_probe", {})] }));
  f.executor.register(defineTool({
    name: "test_bg_probe", description: "Probe", schema: z.object({}), anyOf: ["chat"], scopes: ["chat"], phase: 1,
    async execute(_args, ctx) {
      executed++;
      activeTool.resolve(ctx.limits!.signal!);
      return untilAbort(ctx.limits?.signal);
    },
  }));
  const other = f.member(groupScope("-99"));
  const owner = toolCtx(f.services);
  const taskId = await f.start();
  const signal = await activeTool.promise;
  expect(JSON.parse((await f.manage(other, "list")).content).tasks).toEqual([]);
  expect((await f.manage(other, "status", taskId)).isError).toBe(true);
  expect((await f.manage(other, "cancel", taskId)).isError).toBe(true);
  expect(signal.aborted).toBe(false);
  expect(JSON.parse((await f.manage(owner, "status", taskId)).content).steps).toContain("执行 test_bg_probe");
  const result = await f.manage(owner, "cancel", taskId);
  expect(JSON.parse(result.content)).toEqual({ taskId, status: "cancelled" });
  expect(signal.aborted).toBe(true);
  await waitFor(() => !!f.background.get(taskId)?.finishedAt);
  expect(executed).toBe(1);
  expect(f.fake.callsOf("send")).toHaveLength(0);
});

test("the admin API requires a session and CSRF to cancel, and exposes only redacted snapshots", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const f = fixture(async ({ abortSignal }) => {
    started.resolve(abortSignal!);
    return untilAbort(abortSignal);
  });
  const taskId = await f.start(f.member(), { instruction: secret });
  const signal = await started.promise;
  const { repos } = f;
  const login = { username: "admin", password: "test bg password" };
  const passwordHash = await Bun.password.hash(login.password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 });
  repos.adminAuth.beginSetup("unused");
  repos.adminAuth.update({ username: login.username, passwordHash, bootstrapTokenHash: null, mustSetup: false });
  const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, {
    repos, background: f.background, owners: f.services.owners, jobs: f.services.jobs,
    llm: { probe: async () => { throw new Error("unused"); }, clearCooldown: () => 0, cooldowns: () => [] },
    secrets: new SecretsVault(repos.secrets, { key: TEST_KEYS.vault }), playbooks: new PlaybookRegistry(),
  }, { adminAuth: repos.adminAuth, adminSessions: repos.adminSessions, settings: repos.settings, keys: TEST_KEYS });
  server.start();
  cleanup.push(() => server.stop());
  const api = `http://127.0.0.1:${server.port}/api`;
  const cancelUrl = `${api}/background-tasks/${taskId}/cancel`;
  expect((await fetch(`${api}/background-tasks`)).status).toBe(401);
  const session = await fetch(`${api}/auth/login`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(login),
  });
  expect(session.status).toBe(200);
  const cookie = session.headers.get("set-cookie")!.split(";")[0]!;
  const { csrfToken } = await session.json() as { csrfToken: string };
  const list = await fetch(`${api}/background-tasks`, { headers: { cookie } });
  expect(list.status).toBe(200);
  const body = await list.text();
  expect(body).not.toContain(secret);
  expect(JSON.parse(body).tasks).toMatchObject([{ id: taskId, status: "running", steps: ["开始执行"] }]);
  expect((await fetch(cancelUrl, { method: "POST", headers: { cookie } })).status).toBe(403);
  expect(signal.aborted).toBe(false);
  expect((await fetch(cancelUrl, { method: "POST", headers: { cookie, "x-csrf-token": csrfToken } })).status).toBe(200);
  expect(signal.aborted).toBe(true);
  expect(f.background.get(taskId)?.status).toBe("cancelled");
});

test("scope and global capacity are reserved at admission, and shutdown cancels every task", async () => {
  const f = fixture(({ abortSignal }) => untilAbort(abortSignal));
  const ctx = f.member();
  const ids = [await f.start(ctx), await f.start(ctx)];
  const scopeLimit = await f.executor.execute(spawnCall(), ctx);
  expect(scopeLimit).toMatchObject({ isError: true, content: expect.stringContaining("already has two background tasks") });
  for (let i = ids.length; i < MAX_CONCURRENT_BG_TASKS; i++) ids.push(await f.start(f.member(groupScope(`-${i}`))));
  const globalLimit = await f.executor.execute(spawnCall(), f.member(groupScope("-99")));
  expect(globalLimit).toMatchObject({ isError: true, content: expect.stringContaining("global limit of concurrent background tasks") });
  expect(await f.background.drain()).toBe(true);
  expect(f.background.list().map((task) => task.id).sort()).toEqual(ids.sort());
  expect(f.background.list().every((task) => task.status === "cancelled" && task.finishedAt !== null)).toBe(true);
  expect((await f.executor.execute(spawnCall(), ctx)).isError).toBe(true);
  expect(f.fake.callsOf("send")).toHaveLength(0);
});

test("timeout clamps to 30 seconds and supplies a final timeout notice", async () => {
  const deadline = new AbortController();
  const seenSignal = Promise.withResolvers<AbortSignal>();
  const f = fixture(async ({ abortSignal }) => {
    seenSignal.resolve(abortSignal!);
    return untilAbort(abortSignal);
  });
  const timeout = spyOn(AbortSignal, "timeout").mockImplementationOnce(() => deadline.signal);
  try {
    const taskId = await f.start(f.member(), { timeoutSec: 1 });
    const signal = await seenSignal.promise;
    expect(timeout).toHaveBeenCalledWith(30_000);
    deadline.abort();
    expect(signal.aborted).toBe(true);
    await waitFor(() => !!f.background.get(taskId)?.finishedAt);
    expect(f.background.get(taskId)).toMatchObject({ status: "failed", error: "执行超时。" });
    expect(f.fake.callsOf("send")[0]?.args[1]).toMatchObject({ text: expect.stringContaining("执行超时") });
  } finally {
    timeout.mockRestore();
  }
});

test("failed model errors are redacted and the most recent 100 completions are kept", async () => {
  const f = fixture(async () => { throw new Error(`provider refused ${secret}`); });
  const ids: string[] = [];
  for (let i = 0; i < 101; i++) {
    const id = await f.start();
    ids.push(id);
    await waitFor(() => !!f.background.get(id)?.finishedAt);
  }
  expect(f.background.get(ids[0]!)).toBeUndefined();
  expect(f.background.list()).toHaveLength(100);
  expect(f.background.list()[0]).toMatchObject({ id: ids.at(-1), status: "failed", error: expect.stringContaining("provider refused") });
  expect(JSON.stringify(f.background.list())).not.toContain(secret);
  expect(f.fake.callsOf("send")).toHaveLength(101);
  expect(JSON.stringify(f.fake.callsOf("send"))).not.toContain(secret);
});
