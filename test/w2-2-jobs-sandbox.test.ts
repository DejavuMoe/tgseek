import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import { BackgroundTaskManager } from "../src/agent/background";
import type { NewJob, ScheduledJob } from "../src/db/repo/jobs";
import { GoalEngine } from "../src/goals/engine";
import { setDefaultLocale } from "../src/i18n";
import { agentJobRules, JOB_FINISH_RULE } from "../src/llm/prompts";
import type { LlmRegistry } from "../src/llm/registry";
import type { LlmClient, LlmGenerateParams, LlmGenerateResult } from "../src/llm/types";
import { PrivacyGuard } from "../src/privacy";
import { SandboxRunner, SANDBOX_CODE_DISK_BYTES, type SandboxActor, type SandboxSettings } from "../src/sandbox/runner";
import { JobRunFailure } from "../src/scheduler/completion";
import { JobRunner } from "../src/scheduler/job-runner";
import { RuntimeSettings, DEFAULT_RUNTIME_SETTINGS } from "../src/settings";
import { scopeFromKey } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import { JOB_FINISH_TOOL, RunCompletion, runJobFinish, withJobFinish } from "../src/tools/job-finish";
import { defineTool, type ToolContext, type ToolServices } from "../src/tools/types";
import {
  BOT, FakeChannel, FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, PLATFORM, RepoJobs, silentLog, toolCtx,
} from "./helpers";

const LINUX = process.platform === "linux";
const FILE = "hn/collected.md";
const cleanup: Array<() => unknown> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
  setDefaultLocale("zh-CN");
});

type Reply = Partial<LlmGenerateResult> & { toolCalls?: Array<{ id: string; name: string; argumentsJson: string }> };
const finishCall = (args: Record<string, unknown>, id = "jf") => ({ id, name: JOB_FINISH_TOOL, argumentsJson: JSON.stringify(args) });
const toolNames = (p: LlmGenerateParams) => (p.tools ?? []).map((t) => t.name);

const failure = async (p: Promise<unknown>): Promise<JobRunFailure> => {
  try {
    await p;
  } catch (err) {
    if (err instanceof JobRunFailure) return err;
    throw err;
  }
  throw new Error("the run did not fail");
};

// ---- a job world on the real runner and executor ----------------------------------------------------

function jobWorld(reply: (call: number) => Reply) {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  const fake = new FakeChannel();
  fake.admins = [{ id: "50", status: "owner" }, { id: BOT.id, status: "admin" }];
  const { port, channels } = makePort(repos, fake);
  const chat = { instanceId: INSTANCE, platform: PLATFORM };
  repos.settings.ensureChat({ ...chat, chatId: GROUP_ID, chatType: "group", title: "group" });
  repos.settings.ensureChat({ ...chat, chatId: OWNER_ID, chatType: "private", title: "owner" });
  const admins = new AdminCache(channels, silentLog);
  const owners = new OwnerDirectory(repos.owners);
  const auth = new AuthService(repos.acl, admins, owners);
  const jobs = new RepoJobs(repos);
  const llm = new FakeLlm((_p, i) => ({ text: "", ...reply(i) }) as never);
  const services: ToolServices = makeServices(repos, port, { admins, auth, jobs, llm: llm as unknown as LlmRegistry });
  const executor = createToolExecutor(silentLog);
  services.tools = executor;
  executor.register(defineTool({
    name: "sandbox_read_file", description: "Read a workspace file.", readOnly: true,
    schema: z.object({ path: z.string() }), anyOf: ["system", "code"], scopes: ["dm", "chat"],
    async execute(args) {
      return { path: args.path, content: "- story one", nextOffset: null };
    },
  }));
  executor.register(defineTool({
    name: "post_text", description: "Post a text.", schema: z.object({}), anyOf: ["system"], scopes: ["dm", "chat"],
    async execute(_args, ctx) {
      await ctx.services.port.sendHtml(ctx.job?.deliveryScopeKey ?? ctx.scope.key, "<b>posted by a tool</b>");
      return "posted";
    },
  }));
  const runner = new JobRunner({
    repos, port, llm, auth, executor, services,
    digest: { generate: async () => ({ html: "", messageCount: 0, participants: 0, reason: "" }) },
    web: services.web, owners, timeZone: "Asia/Shanghai", log: silentLog,
  });
  const job = (input: Partial<NewJob> = {}): ScheduledJob => repos.jobs.create({
    title: "brief", scopeKey: OWNER_DM, jobKind: "agent", cronExpr: "20 7 * * *", runAt: null,
    instructionPrompt: `Read ${FILE} and publish the brief`, allowedTools: ["sandbox_read_file", "post_text"], params: {}, createdBy: OWNER_ID,
    ...input,
  });
  const read = { id: "r", name: "sandbox_read_file", argumentsJson: JSON.stringify({ path: FILE }) };
  const postText = { id: "pt", name: "post_text", argumentsJson: "{}" };
  return { repos, fake, llm, executor, services, runner, job, read, postText };
}

describe("job_finish in scheduled agent jobs", () => {
  test("skip records a skipped run and posts nothing, whatever the final reply says", async () => {
    const w = jobWorld((i) => (i === 0 ? { toolCalls: [finishCall({ status: "skip", reason: "no new items" })] } : { text: "Here is a brief anyway" }));
    const out = await w.runner.run(w.job());
    expect(out).toMatchObject({ status: "skipped", outcome: "skipped", facts: { finish: "skip", delivery: "none", toolCalls: 0 } });
    expect(w.fake.sent).toHaveLength(0);
    // Offered to the run, explained by its rules, and its result told the model to stop.
    expect(toolNames(w.llm.calls[0]!)).toContain(JOB_FINISH_TOOL);
    expect(String(w.llm.calls[0]!.messages[1]!.content)).toContain("job_finish");
    expect(String(w.llm.calls[1]!.messages.at(-1)!.content)).toContain("marked skipped");
  });

  test("fail marks the run failed even when the final reply looks like a normal result", async () => {
    const w = jobWorld((i) => (i === 0 ? { toolCalls: [w.read, finishCall({ status: "fail", reason: "upstream broken" })] } : { text: "<b>Morning brief</b>" }));
    const err = await failure(w.runner.run(w.job()));
    expect(err.code).toBe("model_reported_failure");
    expect(err.modelReason).toBe("upstream broken");
    expect(err.facts).toMatchObject({ finish: "fail", modelSaid: "upstream broken", toolCalls: 1 });
    expect(w.fake.sent).toHaveLength(0);
  });

  test("a recorded fail stays when a later call says done", async () => {
    const w = jobWorld((i) => (i === 0 ? { toolCalls: [finishCall({ status: "fail", reason: "broken" }, "a")] } : i === 1 ? { toolCalls: [finishCall({ status: "done" }, "b")] } : { text: "ok" }));
    expect((await failure(w.runner.run(w.job()))).code).toBe("model_reported_failure");
    expect(w.fake.sent).toHaveLength(0);
  });

  test("done never passes over a declared requirement that was not called (DU-109)", async () => {
    const w = jobWorld((i) => (i === 0 ? { toolCalls: [finishCall({ status: "done", summary: "All read." })] } : { text: "<b>Brief</b>" }));
    const err = await failure(w.runner.run(w.job({ requires: [{ tool: "sandbox_read_file", args: { path: FILE } }] })));
    expect(err.code).toBe("required_step_missing");
    expect(err.facts).toMatchObject({ finish: "done", requirements: [{ tool: "sandbox_read_file", met: false, attempted: false }] });
    expect(w.fake.sent).toHaveLength(0);
  });

  test("done with a met requirement posts the final reply, or the summary when there is none", async () => {
    const w = jobWorld((i) => (i === 0 ? { toolCalls: [w.read] } : i === 1 ? { toolCalls: [finishCall({ status: "done", summary: "<b>Summary brief</b>" })] } : { text: "" }));
    const out = await w.runner.run(w.job({ requires: [{ tool: "sandbox_read_file", args: { path: FILE } }] }));
    expect(out).toMatchObject({ status: "done", outcome: "done", facts: { finish: "done", delivery: "sent", toolCalls: 1 } });
    expect(w.fake.sent.map((m) => m.text)).toEqual(["<b>Summary brief</b>"]);
  });

  test("skip after a tool already posted the result is done by tools, never posted twice (DU-110)", async () => {
    const w = jobWorld((i) => (i === 0 ? { toolCalls: [w.postText] } : i === 1 ? { toolCalls: [finishCall({ status: "skip" })] } : { text: "Here it is again" }));
    const out = await w.runner.run(w.job());
    expect(out).toMatchObject({ status: "done", outcome: "done_by_tools", facts: { finish: "skip" } });
    expect(w.fake.sent.map((m) => m.text)).toEqual(["<b>posted by a tool</b>"]);
  });

  test("skip with an unmet requirement still fails", async () => {
    const w = jobWorld((i) => (i === 0 ? { toolCalls: [finishCall({ status: "skip", reason: "nothing" })] } : { text: "" }));
    expect((await failure(w.runner.run(w.job({ requires: [{ tool: "sandbox_read_file" }] })))).code).toBe("required_step_missing");
  });

  test("invalid arguments are refused and record nothing", async () => {
    const w = jobWorld((i) => (i === 0 ? { toolCalls: [finishCall({ status: "maybe" })] } : { text: "<b>Brief</b>" }));
    const out = await w.runner.run(w.job());
    expect(out).toMatchObject({ status: "done", outcome: "done", facts: { delivery: "sent" } });
    expect(out.facts?.finish).toBeUndefined();
    expect(String(w.llm.calls[1]!.messages.at(-1)!.content)).toContain("Invalid arguments for job_finish");
  });

  describe("backward compatibility without job_finish", () => {
    test("[SKIP] is skipped", async () => {
      const w = jobWorld(() => ({ text: "[SKIP]" }));
      const out = await w.runner.run(w.job());
      expect(out).toMatchObject({ status: "skipped", outcome: "skipped", detail: "the model decided nothing needed sending" });
      expect(out.facts?.finish).toBeUndefined();
      expect(w.fake.sent).toHaveLength(0);
    });

    test("[FAIL] fails with the model's reason", async () => {
      const w = jobWorld(() => ({ text: "[FAIL] file missing" }));
      const err = await failure(w.runner.run(w.job()));
      expect(err.code).toBe("model_reported_failure");
      expect(err.modelReason).toBe("file missing");
      expect(err.facts.finish).toBeUndefined();
    });

    test("plain text is posted", async () => {
      const w = jobWorld(() => ({ text: "<b>Brief</b>" }));
      const out = await w.runner.run(w.job());
      expect(out).toMatchObject({ status: "done", outcome: "done", detail: "sent (0 tool calls)" });
      expect(w.fake.sent.map((m) => m.text)).toEqual(["<b>Brief</b>"]);
    });

    test("a missing requirement still fails", async () => {
      const w = jobWorld(() => ({ text: "<b>Brief</b>" }));
      expect((await failure(w.runner.run(w.job({ requires: [{ tool: "sandbox_read_file" }] })))).code).toBe("required_step_missing");
    });
  });
});

describe("job_finish in goal wakeups and background tasks", () => {
  function goalFixture(responder: ConstructorParameters<typeof FakeLlm>[0]) {
    const repos = freshRepos();
    const privacy = new PrivacyGuard({ log: silentLog, isOwnerDm: () => false, detectPublicIp: false });
    const { port, fake } = makePort(repos, undefined, privacy);
    const executor = createToolExecutor(silentLog);
    const llm = new FakeLlm(responder);
    const services = makeServices(repos, port, { privacy, tools: executor });
    const engine = new GoalEngine({
      repos, llm, port, executor, auth: services.auth, owners: services.owners, services: () => services,
      privacy, timeZone: "Asia/Shanghai", log: silentLog,
    });
    services.goals = engine;
    cleanup.push(() => repos.db.close());
    const goal = engine.create({ scopeKey: GROUP_SCOPE, ownerId: OWNER_ID, byOwner: true, title: "Watch", objective: "Watch the release" });
    return { repos, fake, llm, engine, goal };
  }

  test("a goal wakeup that calls job_finish fail is a failed run, and nothing is posted", async () => {
    const f = goalFixture((_p, i) => (i === 0 ? { text: "", toolCalls: [finishCall({ status: "fail", reason: "feed unreachable" })] } : { text: "Everything is fine." }));
    const run = await f.engine.runGoal(f.goal.id, "manual");
    expect(run).toMatchObject({ status: "failed" });
    expect(run!.summary).toContain("feed unreachable");
    expect(f.fake.sent).toHaveLength(0);
    expect(toolNames(f.llm.calls[0]!)).toContain(JOB_FINISH_TOOL);
    expect(f.llm.calls[0]!.messages.map((m) => String(m.content)).join("\n")).toContain("job_finish");
  });

  test("a goal wakeup that calls job_finish skip posts nothing; done posts its summary", async () => {
    const skip = goalFixture((_p, i) => (i === 0 ? { text: "", toolCalls: [finishCall({ status: "skip", reason: "quiet" })] } : { text: "Report anyway" }));
    expect(await skip.engine.runGoal(skip.goal.id, "manual")).toMatchObject({ status: "skipped" });
    expect(skip.fake.sent).toHaveLength(0);
    const done = goalFixture((_p, i) => (i === 0 ? { text: "", toolCalls: [finishCall({ status: "done", summary: "Release v2 is out." })] } : { text: "" }));
    expect(await done.engine.runGoal(done.goal.id, "manual")).toMatchObject({ status: "acted" });
    expect(done.fake.sent).toHaveLength(1);
    expect(done.fake.sent[0]!.text).toContain("Release v2 is out.");
  });

  test("a goal wakeup without job_finish keeps [SKIP] and [FAIL]", async () => {
    const skip = goalFixture(() => ({ text: "[SKIP]" }));
    expect(await skip.engine.runGoal(skip.goal.id, "manual")).toMatchObject({ status: "skipped" });
    const fail = goalFixture(() => ({ text: "[FAIL] no access" }));
    const run = await fail.engine.runGoal(fail.goal.id, "manual");
    expect(run).toMatchObject({ status: "failed" });
    expect(run!.summary).toContain("no access");
  });

  function bgFixture(generate: LlmClient["generate"]) {
    const repos = freshRepos();
    repos.acl.grant(GROUP_SCOPE, "user", "7", ["chat", "code"], "owner");
    const privacy = new PrivacyGuard({ log: silentLog, isOwnerDm: () => false, detectPublicIp: false });
    const { port, fake } = makePort(repos, undefined, privacy);
    const executor = createToolExecutor(silentLog);
    const background = new BackgroundTaskManager({ llm: { generate }, port, executor, privacy, log: silentLog });
    const services = makeServices(repos, port, { background, privacy, tools: executor });
    cleanup.push(() => repos.db.close());
    const ctx = toolCtx(services, { callerId: "7", scopeKey: GROUP_SCOPE, caps: ["chat", "code"] });
    return { fake, background, executor, ctx };
  }

  async function finished(background: BackgroundTaskManager, id: string) {
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const task = background.get(id);
      if (task && task.status !== "running" && task.status !== "queued" && task.finishedAt) return task;
      await Bun.sleep(2);
    }
    throw new Error("the task did not finish");
  }

  test("a background task that calls job_finish fail ends failed even with a normal reply", async () => {
    const seen: string[][] = [];
    const f = bgFixture(async (req) => {
      seen.push((req.tools ?? []).map((t) => t.name));
      const last = req.messages.at(-1)!;
      return last.role === "tool"
        ? { text: "All done, see summary.", toolCalls: [], latencyMs: 0 }
        : { text: "", toolCalls: [finishCall({ status: "fail", reason: "API returned 500" })], latencyMs: 0 };
    });
    const out = await f.executor.execute({ id: "s", name: "spawn_background_task", argumentsJson: JSON.stringify({ title: "Research", instruction: "Check the facts." }) }, f.ctx);
    expect(out.isError).toBe(false);
    const task = await finished(f.background, JSON.parse(out.content).taskId);
    expect(task.status).toBe("failed");
    expect(task.error).toContain("API returned 500");
    expect(seen[0]).toContain(JOB_FINISH_TOOL);
    await f.background.drain(1_000);
  });

  test("a background task without job_finish reports its reply as before", async () => {
    const f = bgFixture(async () => ({ text: "Found three sources.", toolCalls: [], latencyMs: 0 }));
    const out = await f.executor.execute({ id: "s", name: "spawn_background_task", argumentsJson: JSON.stringify({ title: "Research", instruction: "Check the facts." }) }, f.ctx);
    const task = await finished(f.background, JSON.parse(out.content).taskId);
    expect(task.status).toBe("done");
    expect(task.resultSummary).toBe("Found three sources.");
    await f.background.drain(1_000);
  });
});

describe("job_finish is never part of an interactive turn", () => {
  test("the executor neither offers, runs nor registers it; only a run's own runner has it", async () => {
    const repos = freshRepos();
    cleanup.push(() => repos.db.close());
    const { port } = makePort(repos);
    const executor = createToolExecutor(silentLog);
    const services = makeServices(repos, port, { tools: executor });
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: OWNER_ID, chatType: "private", title: "owner" });
    const owner = toolCtx(services, { callerId: OWNER_ID, scopeKey: OWNER_DM, caps: ["system", "chat", "task", "mod", "code", "acl"] });
    owner.caller.isOwner = true;
    owner.isOwnerDm = true;
    const names = (defs: Array<{ name: string }>) => defs.map((d) => d.name);
    expect(names(executor.runner(owner).definitions())).not.toContain(JOB_FINISH_TOOL);
    expect(names(executor.runner(owner, undefined, { lane: OWNER_DM }).definitions())).not.toContain(JOB_FINISH_TOOL);
    expect(names(executor.runner(owner, new Set([JOB_FINISH_TOOL])).definitions())).not.toContain(JOB_FINISH_TOOL);
    expect(executor.visibleNames(owner)).not.toContain(JOB_FINISH_TOOL);
    const called = await executor.execute(finishCall({ status: "done" }), owner);
    expect(called).toMatchObject({ isError: true });
    expect(() => executor.register(defineTool({ name: JOB_FINISH_TOOL, description: "x", schema: z.object({}), anyOf: ["chat"], scopes: ["dm"], execute: async () => "x" })))
      .toThrow(/duplicate tool name/);
    // A job cannot be given it either: it is not a tool of the place it runs.
    const jobs = await executor.execute({ id: "j", name: "job_manage", argumentsJson: JSON.stringify({
      action: "create", title: "t", kind: "agent", cron: "0 8 * * *", instruction: "do it", tools: [JOB_FINISH_TOOL],
    }) }, owner);
    expect(jobs.isError).toBe(true);
    expect(jobs.content).toContain(JOB_FINISH_TOOL);
    // Without a run's collector a call is refused in English.
    expect(runJobFinish(JSON.stringify({ status: "done" }), null)).toMatchObject({ isError: true, refused: "not_visible", content: expect.stringContaining("only available in automatic runs") });
    // A run's own runner offers it once, even when a tool by that name slipped into the inner list.
    const completion = new RunCompletion();
    const wrapped = withJobFinish({ definitions: () => [{ name: JOB_FINISH_TOOL, description: "fake", parameters: {} }], run: async () => ({ content: "inner", isError: false }) }, completion);
    expect(wrapped.definitions().filter((d) => d.name === JOB_FINISH_TOOL)).toHaveLength(1);
    expect(wrapped.definitions()[0]!.description).not.toBe("fake");
    expect(await wrapped.run(finishCall({ status: "skip", reason: "r" }))).toMatchObject({ isError: false });
    expect(completion.result).toEqual({ status: "skip", reason: "r" });
  });

  test("the run rules mention job_finish beside [SKIP] and [FAIL], in English", () => {
    const rules = agentJobRules({ title: "t", runsIn: "the private chat", postsTo: "the private chat", elsewhere: false, requires: [] });
    expect(rules).toContain(JOB_FINISH_RULE);
    expect(rules).toContain("[SKIP]");
    expect(rules).toContain("[FAIL]");
    expect(/[\u3400-\u9fff]/.test(JOB_FINISH_RULE)).toBe(false);
  });
});

// ---- member sandbox quotas, the launcher's core limit and the inbox race ----------------------------

let compilerDir = "";
let launcher = "";
beforeAll(() => {
  if (!LINUX) return;
  compilerDir = fs.mkdtempSync(path.join(tmpdir(), "tgseek-w22-build-"));
  launcher = path.join(compilerDir, "exec");
  const compiled = Bun.spawnSync(["cc", "-Wall", "-Wextra", "-Werror", "-O2", "-o", launcher, "src/sandbox/exec-linux.c"]);
  if (!compiled.success) throw new Error(compiled.stderr.toString());
});
afterAll(() => {
  if (compilerDir) fs.rmSync(compilerDir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const ownerActor: SandboxActor = { scope: scopeFromKey(GROUP_SCOPE), isOwnerDm: false, caller: { id: OWNER_ID, isOwner: true, caps: new Set() } };
const memberActor = (id = "42"): SandboxActor => ({ scope: scopeFromKey(GROUP_SCOPE), isOwnerDm: false, caller: { id, isOwner: false, caps: new Set(["code"]) } });

function sandboxRunner(over: Partial<SandboxSettings> = {}, clock?: { now: number }) {
  const settings: SandboxSettings = { ...DEFAULT_RUNTIME_SETTINGS, sandboxMode: "owner_anywhere", ...over };
  const runner = new SandboxRunner({ dataDir: tempDir("tgseek-w22-"), settings: () => settings, launcher, ...(clock ? { now: () => clock.now } : {}) });
  return { settings, runner };
}

describe("member sandbox quotas", () => {
  test("the settings carry both quotas with their bounds", () => {
    expect(DEFAULT_RUNTIME_SETTINGS).toMatchObject({ sandboxCodeDiskMiB: 50, sandboxCodeExecPerMin: 12 });
    const repos = freshRepos();
    cleanup.push(() => repos.db.close());
    const settings = new RuntimeSettings(repos.settings);
    for (const [key, min, max] of [["sandboxCodeDiskMiB", 10, 1024], ["sandboxCodeExecPerMin", 1, 120]] as const) {
      expect(() => settings.update({ [key]: min - 1 })).toThrow();
      expect(() => settings.update({ [key]: max + 1 })).toThrow();
      expect(() => settings.update({ [key]: min + 0.5 })).toThrow();
      expect(settings.update({ [key]: min })).toMatchObject({ [key]: min });
      expect(settings.update({ [key]: max })).toMatchObject({ [key]: max });
    }
  });

  test("memberQuotas reads the live settings, with the defaults where they are left out", () => {
    const { settings, runner } = sandboxRunner();
    expect(runner.memberQuotas()).toEqual({ diskMiB: 50, diskBytes: SANDBOX_CODE_DISK_BYTES, execPerMin: 12 });
    delete settings.sandboxCodeDiskMiB;
    delete settings.sandboxCodeExecPerMin;
    expect(runner.memberQuotas()).toEqual({ diskMiB: 50, diskBytes: SANDBOX_CODE_DISK_BYTES, execPerMin: 12 });
    settings.sandboxCodeDiskMiB = 200;
    settings.sandboxCodeExecPerMin = 3;
    expect(runner.memberQuotas()).toEqual({ diskMiB: 200, diskBytes: 200 * 1024 * 1024, execPerMin: 3 });
  });

  test.skipIf(!LINUX)("sandboxCodeDiskMiB changes the member disk cap at once", () => {
    const { settings, runner } = sandboxRunner({ sandboxCodeDiskMiB: 10 });
    const member = memberActor();
    const root = runner.ensureRoot(member);
    fs.writeFileSync(path.join(root, "large.bin"), "");
    fs.truncateSync(path.join(root, "large.bin"), 20 * 1024 * 1024);
    expect(() => runner.writeFile("note.txt", "x", member)).toThrow(/disk quota exceeded \(10 MiB per workspace\)/);
    settings.sandboxCodeDiskMiB = 100;
    expect(runner.writeFile("note.txt", "x", member)).toMatchObject({ path: "note.txt", bytes: 1 });
    // The owner workspace has no such quota.
    const ownerRoot = runner.ensureRoot(ownerActor);
    fs.writeFileSync(path.join(ownerRoot, "large.bin"), "");
    fs.truncateSync(path.join(ownerRoot, "large.bin"), 200 * 1024 * 1024);
    expect(runner.writeFile("note.txt", "x", ownerActor)).toMatchObject({ bytes: 1 });
  });

  test.skipIf(!LINUX)("sandboxCodeExecPerMin allows N commands a minute per member, refuses the next, recovers, and never throttles owners", async () => {
    const clock = { now: 1_000_000 };
    const { settings, runner } = sandboxRunner({ sandboxCodeExecPerMin: 2 }, clock);
    const member = memberActor();
    for (let i = 0; i < 2; i++) expect((await runner.exec("true", {}, member)).exitCode).toBe(0);
    await expect(runner.exec("true", {}, member)).rejects.toThrow(/rate limit exceeded \(2 commands per minute for members\)/);
    // Another member has a window of its own.
    expect((await runner.exec("true", {}, memberActor("43"))).exitCode).toBe(0);
    // Owners are never throttled.
    for (let i = 0; i < 5; i++) expect((await runner.exec("true", {}, ownerActor)).exitCode).toBe(0);
    // A raised limit applies at once; the window slides.
    settings.sandboxCodeExecPerMin = 3;
    expect((await runner.exec("true", {}, member)).exitCode).toBe(0);
    await expect(runner.exec("true", {}, member)).rejects.toThrow(/3 commands per minute/);
    clock.now += 61_000;
    expect((await runner.exec("true", {}, member)).exitCode).toBe(0);
  });
});

describe.skipIf(!LINUX)("the Linux launcher disables core dumps", () => {
  test("soft and hard RLIMIT_CORE are 0 for owner and member commands", async () => {
    const { runner } = sandboxRunner();
    for (const actor of [ownerActor, memberActor()]) {
      const out = await runner.exec("ulimit -c; ulimit -H -c; ulimit -c unlimited 2>/dev/null && echo raised || echo refused", {}, actor);
      expect(out.exitCode).toBe(0);
      expect(out.stdout.trim().split("\n")).toEqual(["0", "0", "refused"]);
    }
    const limits = await runner.exec("cat /proc/self/limits", {}, ownerActor);
    if (limits.exitCode === 0) expect(limits.stdout).toMatch(/Max core file size\s+0\s+0\s+bytes/);
  });
});

describe.skipIf(!LINUX)("staging an upload against a swapped .inbox (W0-1 N2)", () => {
  const outsideEmpty = (dir: string) => expect(fs.readdirSync(dir)).toEqual([]);

  test(".inbox replaced by a link to outside fails closed and writes nothing there", () => {
    const { runner } = sandboxRunner();
    const outside = tempDir("tgseek-w22-outside-");
    for (const actor of [ownerActor, memberActor()]) {
      const root = runner.ensureRoot(actor);
      fs.rmSync(path.join(root, ".inbox"), { recursive: true, force: true });
      fs.symlinkSync(outside, path.join(root, ".inbox"));
      expect(() => runner.stageUpload("a.txt", Buffer.from("hello"), actor)).toThrow(/Invalid inbox directory/);
      outsideEmpty(outside);
    }
  });

  test("a swap after the directory was opened cannot lead the write out", () => {
    const { runner } = sandboxRunner();
    const outside = tempDir("tgseek-w22-outside-");
    const root = runner.ensureRoot(ownerActor);
    const inbox = path.join(root, ".inbox");
    fs.mkdirSync(inbox, { recursive: true });
    const internal = runner as unknown as {
      openWriteDir(base: string, dir: string, create: boolean): { real: string; at(n: string): string; close(): void };
      createIn(dir: unknown, name: string, content: string, mode: number): void;
    };
    const opened = internal.openWriteDir(root, inbox, true);
    try {
      // The command moves the real directory away and puts a link in its place.
      fs.renameSync(inbox, path.join(root, "moved"));
      fs.symlinkSync(outside, inbox);
      expect(() => internal.createIn(opened, "a.txt", "hello", 0o600)).toThrow();
    } finally {
      opened.close();
    }
    outsideEmpty(outside);
    expect(fs.readdirSync(path.join(root, "moved"))).toEqual([]);
  });

  test("a link in the middle of a write path is not followed, and nothing is created behind it", () => {
    const { runner } = sandboxRunner();
    const outside = tempDir("tgseek-w22-outside-");
    const root = runner.ensureRoot(ownerActor);
    fs.symlinkSync(outside, path.join(root, "a"));
    const internal = runner as unknown as { openWriteDir(base: string, dir: string, create: boolean): { close(): void } };
    expect(() => internal.openWriteDir(root, path.join(root, "a", "b"), true)).toThrow(/escapes the sandbox workspace through a link/);
    outsideEmpty(outside);
    expect(() => runner.writeFile("a/b/c.txt", "x", ownerActor)).toThrow();
    outsideEmpty(outside);
  });

  test("a command racing .inbox against a link never gets a byte outside the workspace", async () => {
    const { runner } = sandboxRunner();
    const outside = tempDir("tgseek-w22-outside-");
    const root = runner.ensureRoot(ownerActor);
    const swapper = Bun.spawn(["sh", "-c", 'while :; do rm -rf .inbox; ln -s "$1" .inbox; rm -f .inbox; mkdir -p .inbox; done', "sh", outside], { cwd: root, stdout: "ignore", stderr: "ignore" });
    try {
      let staged = 0;
      for (let i = 0; i < 400; i++) {
        try {
          runner.stageUpload(`f${i}.txt`, Buffer.from(`payload ${i}`), ownerActor);
          staged++;
        } catch {
          // Refused while the link was in place, or the directory vanished under it.
        }
        if (i % 50 === 0) await Bun.sleep(1);
      }
      expect(staged).toBeGreaterThanOrEqual(0);
    } finally {
      swapper.kill();
      await swapper.exited;
    }
    outsideEmpty(outside);
  });

  test("ordinary uploads and writes still work, and a duplicate upload is reused", () => {
    const { runner } = sandboxRunner();
    const first = runner.stageUpload("report.txt", Buffer.from("same"), ownerActor);
    expect(first).toBe(".inbox/report.txt");
    expect(runner.stageUpload("report.txt", Buffer.from("same"), ownerActor)).toBe(first);
    expect(runner.stageUpload("report.txt", Buffer.from("other"), ownerActor)).toBe(".inbox/report-1.txt");
    expect(runner.writeFile("deep/er/file.txt", "content", ownerActor)).toMatchObject({ path: "deep/er/file.txt", bytes: 7 });
    expect(runner.writeFile("deep/er/file.txt", "again", ownerActor)).toMatchObject({ bytes: 5 });
    expect(fs.readFileSync(path.join(runner.ensureRoot(ownerActor), "deep/er/file.txt"), "utf8")).toBe("again");
  });
});
