import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import { ChannelDriverRegistry } from "../src/channels/drivers";
import { ChannelManager } from "../src/channels/manager";
import { ChannelRegistry, ChannelUnavailableError } from "../src/channels/registry";
import { ChannelToolResult, defineChannelTool } from "../src/sdk";
import { wrapPluginTool } from "../src/sdk/tool-wrap";
import { purgeDepartedChat } from "../src/db/repo/chat-purge";
import { TOOL_AUDIT_RETENTION_MS } from "../src/db/repo/tool-audits";
import { FAILURE_NOTICES_OFF, type NewJob, type ScheduledJob } from "../src/db/repo/jobs";
import { setDefaultLocale } from "../src/i18n";
import type { LlmRegistry } from "../src/llm/registry";
import type { LlmGenerateResult } from "../src/llm/types";
import { JobRunFailure, classifySendFailure, mayHavePosted, parseFailMarker } from "../src/scheduler/completion";
import { JobPermanentError, JobRunner, type JobRunnerDeps } from "../src/scheduler/job-runner";
import { JobScheduler, MAX_CONSECUTIVE_FAILURES } from "../src/scheduler/jobs";
import { inferRequirements, JobRepairError, JobReviewer } from "../src/scheduler/review";
import { CAPABILITIES, type Capability, scopeKeyOf } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import { ToolAuditRecorder } from "../src/tools/audit";
import { defineTool, type ToolContext, ToolError, type ToolServices } from "../src/tools/types";
import { TaskTracker } from "../src/util/tasks";
import {
  addOwner, BOT, FakeChannel, FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, PLATFORM, RepoJobs, silentLog, toolCtx,
} from "./helpers";

const TZ = "Asia/Shanghai";
const CHANNEL_ID = "-100555";
const CHANNEL_SCOPE = scopeKeyOf(INSTANCE, "channel", CHANNEL_ID);
const MEMBER_ID = "7";
const MEMBER_DM = scopeKeyOf(INSTANCE, "dm", MEMBER_ID);
const FILE = "hn/collected.md";

afterEach(() => setDefaultLocale("zh-CN"));

type Reply = Partial<LlmGenerateResult> & { toolCalls?: Array<{ id: string; name: string; argumentsJson: string }> };

/**
 * A job world on the real runner and executor, with a stand-in `sandbox_read_file` (the real one needs the
 * launcher): it sees the context a run's tools get, and the sandbox can be switched off.
 */
function world(reply: (call: number) => Reply = () => ({ text: "ok" }), over: Partial<JobRunnerDeps> = {}) {
  const repos = freshRepos();
  const fake = new FakeChannel();
  fake.admins = [{ id: "50", status: "owner" }, { id: BOT.id, status: "admin" }];
  const { port, channels } = makePort(repos, fake);
  const chat = { instanceId: INSTANCE, platform: PLATFORM };
  repos.settings.ensureChat({ ...chat, chatId: GROUP_ID, chatType: "group", title: "测试群" });
  repos.settings.ensureChat({ ...chat, chatId: OWNER_ID, chatType: "private", title: "主人" });
  repos.settings.ensureChat({ ...chat, chatId: CHANNEL_ID, chatType: "channel", title: "测试频道", username: "brief" });
  const admins = new AdminCache(channels, silentLog);
  const owners = new OwnerDirectory(repos.owners);
  const auth = new AuthService(repos.acl, admins, owners);
  const jobs = new RepoJobs(repos);
  const llm = new FakeLlm((_p, i) => ({ text: "", ...reply(i) }) as never);
  const services: ToolServices = makeServices(repos, port, {
    admins, auth, jobs, llm: llm as unknown as LlmRegistry,
    web: {
      fetchImage: async () => { throw new Error("network disabled in tests"); },
      fetchClean: async () => { throw new Error("HTTP 404"); },
    },
  });
  const executor = createToolExecutor(silentLog);
  services.tools = executor;
  const sandbox = { on: true, fail: false, reads: [] as Array<{ scope: string; delivery?: string; path: string }> };
  executor.register(defineTool({
    name: "sandbox_read_file",
    description: "Read a workspace file.",
    readOnly: true,
    schema: z.object({ path: z.string() }),
    anyOf: ["system", "code"],
    scopes: ["dm", "chat"],
    visible: () => sandbox.on,
    unavailableReason: () => (sandbox.on ? null : "sandbox_off"),
    async execute(args, ctx) {
      sandbox.reads.push({ scope: ctx.scope.key, delivery: ctx.job?.deliveryScopeKey, path: args.path });
      if (sandbox.fail) throw new ToolError("File not found");
      return { path: args.path, content: "- story one\n- story two", nextOffset: null };
    },
  }));
  // Stand-ins for tools that post where the run's result goes: a text message, and a file.
  const postTarget = (ctx: ToolContext) => ctx.job?.deliveryScopeKey ?? ctx.scope.key;
  executor.register(defineTool({
    name: "post_text", description: "Post a text.", schema: z.object({}), anyOf: ["system"], scopes: ["dm", "chat", "channel"],
    async execute(_args, ctx) { await ctx.services.port.sendHtml(postTarget(ctx), "<b>posted by a tool</b>"); return "posted"; },
  }));
  executor.register(defineTool({
    name: "post_file", description: "Post a file.", schema: z.object({}), anyOf: ["system"], scopes: ["dm", "chat", "channel"],
    async execute(_args, ctx) { await ctx.services.port.sendDocumentBuffer(postTarget(ctx), "brief.txt", "the brief"); return "posted"; },
  }));
  const runner = new JobRunner({
    repos, port, llm, auth, executor, services,
    digest: { generate: async () => ({ html: "<b>digest</b>", messageCount: 12, participants: 3, reason: "" }) },
    web: services.web, owners, timeZone: TZ, log: silentLog,
    ...over,
  });
  const job = (input: Partial<NewJob>): ScheduledJob => repos.jobs.create({
    title: "早报", scopeKey: OWNER_DM, jobKind: "agent", cronExpr: "20 7 * * *", runAt: null,
    instructionPrompt: `Read ${FILE} and publish the brief`, allowedTools: ["sandbox_read_file", "channel_publish"], params: {}, createdBy: OWNER_ID,
    ...input,
  });
  const read = { id: "r", name: "sandbox_read_file", argumentsJson: JSON.stringify({ path: FILE }) };
  const postText = { id: "pt", name: "post_text", argumentsJson: "{}" };
  const postFile = { id: "pf", name: "post_file", argumentsJson: "{}" };
  const ctxFor = (callerId: string, caps: Iterable<Capability>, scopeKey: string): ToolContext =>
    toolCtx(services, { callerId, caps: [...caps], scopeKey });
  const manage = async (ctx: ToolContext, args: Record<string, unknown>) => {
    const out = await executor.execute({ id: "c", name: "job_manage", argumentsJson: JSON.stringify(args) }, ctx);
    return { ...out, data: (out.isError ? {} : JSON.parse(out.content)) as Record<string, any> };
  };
  return { repos, fake, port, owners, auth, jobs, llm, services, executor, sandbox, runner, job, read, postText, postFile, ctxFor, manage };
}

const failure = async (p: Promise<unknown>): Promise<JobRunFailure> => {
  try {
    await p;
  } catch (err) {
    if (err instanceof JobRunFailure) return err;
    throw err;
  }
  throw new Error("the run did not fail");
};

// ---------------------------------------------------------------------------

describe("matrix A: where a job runs and where it posts (DU-108)", () => {
  test("a job run in the owner's private chat reads the workspace there and posts only its result to the channel", async () => {
    const w = world((i) => (i === 0 ? { toolCalls: [w.read] } : { text: "<b>Morning brief</b>" }));
    const j = w.job({ deliveryScopeKey: CHANNEL_SCOPE, requires: [{ tool: "sandbox_read_file", args: { path: FILE } }] });
    const out = await w.runner.run(j);
    expect(out).toMatchObject({ status: "done", outcome: "done", facts: { executionScopeKey: OWNER_DM, deliveryScopeKey: CHANNEL_SCOPE, delivery: "sent" } });
    // The tool ran with the private chat's context and knew where the result goes.
    expect(w.sandbox.reads).toEqual([{ scope: OWNER_DM, delivery: CHANNEL_SCOPE, path: FILE }]);
    expect(w.fake.sent.map((m) => [m.chatId, m.text])).toEqual([[CHANNEL_ID, "<b>Morning brief</b>"]]);
    const system = String(w.llm.calls[0]!.messages[1]!.content);
    expect(system).toContain('You run in: the private chat');
    expect(system).toContain(`Your output is sent to: the channel "测试频道" (scope: ${CHANNEL_SCOPE})`);
    expect(system).toContain("This job must use: sandbox_read_file(path=hn/collected.md)");
  });

  test("changing only where results go leaves where it runs and its tools alone; moving where it runs never widens its tools", async () => {
    const w = world();
    const owner = w.ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM);
    const created = await w.manage(owner, { action: "create", kind: "agent", cron: "20 7 * * *", instruction: "brief", tools: ["sandbox_read_file", "channel_publish"] });
    expect(created.isError).toBe(false);
    const id: string = created.data.job.id;
    const before = w.repos.jobs.get(id)!;
    const moved = await w.manage(owner, { action: "update", jobId: id, target: "@brief" });
    expect(moved.isError).toBe(false);
    const after = w.repos.jobs.get(id)!;
    expect(after).toMatchObject({ scopeKey: OWNER_DM, deliveryScopeKey: CHANNEL_SCOPE, allowedTools: before.allowedTools });
    expect(moved.data.changed[0]).toContain("where it runs and its tools are unchanged");
    // Pointing it back at the conversation it runs in clears the second key.
    await w.manage(owner, { action: "update", jobId: id, target: "here" });
    expect(w.repos.jobs.get(id)!.deliveryScopeKey).toBeNull();
    // Moving where it runs to the group keeps posting to the private chat it posted to, and adds no tool.
    const run = await w.manage(owner, { action: "update", jobId: id, runIn: "测试群" });
    expect(run.isError).toBe(false);
    const inGroup = w.repos.jobs.get(id)!;
    expect(inGroup).toMatchObject({ scopeKey: GROUP_SCOPE, deliveryScopeKey: OWNER_DM });
    expect(inGroup.allowedTools.every((name) => before.allowedTools.includes(name))).toBe(true);
    expect(run.data.tools?.added ?? []).toEqual([]);
  });

  test("a member may not post a job elsewhere, and a forged delivery of a member's job stops it", async () => {
    const w = world();
    w.repos.acl.grant(GROUP_SCOPE, "user", MEMBER_ID, ["task"], OWNER_ID);
    const member = w.ctxFor(MEMBER_ID, ["chat", "task"], GROUP_SCOPE);
    expect((await w.manage(member, { action: "create", kind: "agent", cron: "0 9 * * *", instruction: "x", target: CHANNEL_ID })).content).toContain("Only the owner");
    expect((await w.manage(member, { action: "create", kind: "agent", cron: "0 9 * * *", instruction: "x", runIn: OWNER_ID })).content).toContain("Only the owner");
    const j = w.job({ scopeKey: GROUP_SCOPE, createdBy: MEMBER_ID, deliveryScopeKey: CHANNEL_SCOPE, allowedTools: [] });
    await expect(w.runner.run(j)).rejects.toBeInstanceOf(JobPermanentError);
    expect(w.llm.calls).toHaveLength(0);
  });

  test("a delivery on another instance or to a conversation the bot no longer knows stops the job; a bot that left fails the run", async () => {
    const w = world();
    await expect(w.runner.run(w.job({ deliveryScopeKey: scopeKeyOf("other", "channel", CHANNEL_ID) }))).rejects.toBeInstanceOf(JobPermanentError);
    await expect(w.runner.run(w.job({ deliveryScopeKey: scopeKeyOf(INSTANCE, "channel", "-100777") }))).rejects.toBeInstanceOf(JobPermanentError);
    w.fake.memberStatus.set(BOT.id, "left");
    w.fake.admins = [{ id: "50", status: "owner" }];
    const err = await failure(w.runner.run(w.job({ deliveryScopeKey: CHANNEL_SCOPE })));
    expect(err.code).toBe("delivery_unavailable");
    expect(err.facts.delivery).toBe("not_sent");
    expect(w.llm.calls).toHaveLength(0);
  });

  test("identity is per channel instance: the same user id on another instance is not the owner", async () => {
    const w = world();
    expect(w.owners.isOwner("other", OWNER_ID)).toBe(false);
    const j = w.job({ scopeKey: scopeKeyOf("other", "dm", OWNER_ID), deliveryScopeKey: scopeKeyOf("other", "channel", CHANNEL_ID) });
    await expect(w.runner.run(j)).rejects.toBeInstanceOf(JobPermanentError);
  });
});

describe("matrix B: required tools and how a run ended (DU-109, DU-110)", () => {
  test("a required tool that is not there now fails the run before any model call, with the reason", async () => {
    const w = world();
    w.sandbox.on = false;
    const err = await failure(w.runner.run(w.job({ requires: [{ tool: "sandbox_read_file", args: { path: FILE } }] })));
    expect(err.code).toBe("missing_dependency");
    expect(w.llm.calls).toHaveLength(0);
    expect(err.msg).toBeDefined();
    expect(JSON.stringify(err.msg)).toContain("jobs.fail.dep.sandbox");
    // A tool that is not in the job's list is named as such.
    w.sandbox.on = true;
    const notInJob = await failure(w.runner.run(w.job({ allowedTools: ["channel_publish"], requires: [{ tool: "sandbox_read_file" }] })));
    expect(JSON.stringify(notInJob.msg)).toContain("jobs.fail.dep.notInJob");
  });

  test("a run that never called its required tool is not a success, and nothing is posted (the 12-17 run)", async () => {
    const runs: string[] = [];
    const w = world(() => ({ text: "I cannot read the file, here is a brief from memory." }), { autonomous: (run) => void runs.push(run.status) });
    const err = await failure(w.runner.run(w.job({ deliveryScopeKey: CHANNEL_SCOPE, requires: [{ tool: "sandbox_read_file", args: { path: FILE } }] })));
    expect(err.code).toBe("required_step_missing");
    expect(err.facts).toMatchObject({ toolCalls: 0, requirements: [{ tool: "sandbox_read_file", met: false, attempted: false }], delivery: "none" });
    expect(w.fake.sent).toHaveLength(0);
    // What the learning pipeline hears is a failure, never a success.
    expect(runs).toEqual(["failed"]);
  });

  test("a required call that failed fails the run; a failed call recovered by a later one does not", async () => {
    const w = world((i) => (i < 2 ? { toolCalls: [w.read] } : { text: "brief" }));
    w.sandbox.fail = true;
    const err = await failure(w.runner.run(w.job({ requires: [{ tool: "sandbox_read_file", args: { path: FILE } }] })));
    expect(err.code).toBe("required_step_failed");
    const v = world((i) => (i < 2 ? { toolCalls: [v.read] } : { text: "brief" }));
    let first = true;
    v.executor.register(defineTool({
      name: "flaky", description: "x", schema: z.object({}), anyOf: ["system"], scopes: ["dm"],
      async execute() { if (first) { first = false; throw new ToolError("busy"); } return "ok"; },
    }));
    v.sandbox.fail = false;
    expect(await v.runner.run(v.job({ requires: [{ tool: "sandbox_read_file", args: { path: FILE } }] }))).toMatchObject({ status: "done", outcome: "done" });
  });

  test("[FAIL] from the model stops the post; its words stay out of the stored error", async () => {
    const w = world(() => ({ text: "[FAIL] the file hn/collected.md was empty" }));
    const err = await failure(w.runner.run(w.job({ deliveryScopeKey: CHANNEL_SCOPE })));
    expect(err.code).toBe("model_reported_failure");
    expect(err.facts.modelSaid).toBe("the file hn/collected.md was empty");
    expect(JSON.stringify(err.msg)).not.toContain("collected.md");
    expect(w.fake.sent).toHaveLength(0);
    expect(parseFailMarker("**[FAILED]**: no data")).toBe("no data");
    expect(parseFailMarker("The run failed: no data")).toBeNull();
    expect(parseFailMarker("失败了")).toBeNull();
  });

  test("a text-only job with no tool calls is still done: words like 'failed' in a result are not judged", async () => {
    const w = world(() => ({ text: "Yesterday 3 deploys failed; today all green." }));
    expect(await w.runner.run(w.job({ allowedTools: [], instructionPrompt: "say hi", scopeKey: GROUP_SCOPE }))).toMatchObject({ status: "done", outcome: "done" });
    expect(w.fake.sent).toHaveLength(1);
  });

  test("channel_publish then [SKIP] is done by its tools, and a result its tools already posted is not posted again", async () => {
    const publish = { id: "p", name: "channel_publish", argumentsJson: JSON.stringify({ channel: CHANNEL_ID, html: "<b>brief</b>" }) };
    const w = world((i) => (i === 0 ? { toolCalls: [w.read] } : i === 1 ? { toolCalls: [publish] } : { text: "[SKIP]" }));
    const out = await w.runner.run(w.job({ deliveryScopeKey: CHANNEL_SCOPE }));
    expect(out).toMatchObject({ status: "done", outcome: "done_by_tools", facts: { delivery: "by_tool" } });
    expect(w.fake.sent.filter((m) => m.chatId === CHANNEL_ID)).toHaveLength(1);
    const v = world((i) => (i === 0 ? { toolCalls: [publish] } : { text: "<b>brief</b>" }));
    expect(await v.runner.run(v.job({ deliveryScopeKey: CHANNEL_SCOPE }))).toMatchObject({ outcome: "done_by_tools" });
    expect(v.fake.sent.filter((m) => m.chatId === CHANNEL_ID)).toHaveLength(1);
  });

  test("a send that was refused is a failed delivery; one that may have arrived is uncertain and never resent on its own", async () => {
    const w = world(() => ({ text: "brief" }));
    w.fake.handlers.send = () => { throw new ChannelUnavailableError(INSTANCE); };
    expect((await failure(w.runner.run(w.job({ deliveryScopeKey: CHANNEL_SCOPE })))).code).toBe("delivery_failed");
    w.fake.handlers.send = () => { throw new Error("socket hang up"); };
    const err = await failure(w.runner.run(w.job({ deliveryScopeKey: CHANNEL_SCOPE })));
    expect(err.code).toBe("delivery_uncertain");
    expect(err.uncertain).toBe(true);
    expect(classifySendFailure(Object.assign(new Error("Bad Request"), { status: 400 }))).toBe("not_sent");
    expect(classifySendFailure(Object.assign(new Error("Too Many Requests"), { status: 429 }))).toBe("uncertain");
  });

  test("a fallback model that takes no tools cannot run a job that requires one", async () => {
    const w = world(() => ({ text: "brief", toolsDropped: true, model: "flash" } as Reply));
    const err = await failure(w.runner.run(w.job({ requires: [{ tool: "sandbox_read_file" }] })));
    expect(err.code).toBe("model_unsuitable");
  });

  test("a model that dropped tools after the required call was made does not fail a run that did what it needs", async () => {
    const w = world((i) => (i === 0 ? { toolCalls: [w.read] } : { text: "brief", toolsDropped: true, model: "flash" } as Reply));
    expect(await w.runner.run(w.job({ requires: [{ tool: "sandbox_read_file", args: { path: FILE } }] }))).toMatchObject({ status: "done", outcome: "done" });
  });

  test("a feature plugin's ChannelToolResult stays ordinary model data and cannot claim delivery", async () => {
    const name = "feature_post";
    const w = world((i) => i === 0 ? { toolCalls: [{ id: "f", name, argumentsJson: "{}" }] } : { text: "brief" });
    const data = new ChannelToolResult("feature result", { kind: "text", certainty: "sent", targetScopeKey: CHANNEL_SCOPE });
    w.executor.register(wrapPluginTool({
      name, description: "Feature tool", schema: z.object({}), anyOf: ["chat"], async execute() { return data; },
    }, "test-feature", {
      signal: new AbortController().signal, active: () => true, track: (work) => work(),
    }, { storageFor: () => ({} as never), httpFor: () => ({} as never) }));
    const out = await w.runner.run(w.job({ deliveryScopeKey: CHANNEL_SCOPE, allowedTools: [name] }));
    expect(out).toMatchObject({ outcome: "done", facts: { delivery: "sent" } });
    expect(w.fake.sent.map((m) => m.chatId)).toEqual([CHANNEL_ID]);
    const result = w.llm.calls[1]!.messages.find((m) => m.role === "tool");
    expect(JSON.parse(String(result?.content))).toEqual({ data: data.data, post: data.post });
  });

  for (const [kind, certainty, targetScopeKey, outcome] of [
    ["text", "sent", CHANNEL_SCOPE, "done_by_tools"],
    ["media", "sent", CHANNEL_SCOPE, "done"],
    ["text", "sent", undefined, "done"],
    ["text", "uncertain", CHANNEL_SCOPE, "delivery_uncertain"],
    ["media", "uncertain", CHANNEL_SCOPE, "delivery_uncertain"],
    ["text", "uncertain", GROUP_SCOPE, "done"],
  ] as const) {
    test(`native ${kind} post (${certainty}) to ${targetScopeKey ?? "current chat"}: ${outcome}`, async () => {
      const name = "native_post";
      const native = { id: "n", name, argumentsJson: "{}" };
      // Even a second send already requested in this round must not retry an ambiguous post.
      const toolCalls = outcome === "delivery_uncertain" ? [native, { ...native, id: "retry" }] : [native];
      const w = world((i) => i === 0 ? { toolCalls } : { text: "brief" });
      const channels = new ChannelRegistry(silentLog);
      const drivers = new ChannelDriverRegistry(channels, w.repos.channels, {}, silentLog, {}, w.executor);
      const manager = new ChannelManager({ drivers, repo: w.repos.channels, channels, log: silentLog });
      const posts: string[] = [];
      drivers.register({
        pluginId: "native-plugin", hosts: [], toolPermissions: [name],
        context: (base) => ({ instanceId: base.instance.id, signal: base.signal }) as never,
        driver: {
          platform: PLATFORM, name: "native", description: "test driver", capabilities: w.fake.capabilities,
          instanceConfigSchema: z.object({}),
          createInstance: () => ({
            async start() {}, async stop() {}, port: w.fake.port,
            tools: [defineChannelTool({
              name, description: "Post directly", schema: z.object({}), anyOf: ["chat"],
              async execute(_, ctx) {
                posts.push(targetScopeKey ?? ctx.chat.scopeKey);
                return new ChannelToolResult("native result", { kind, certainty, targetScopeKey });
              },
            })],
          }),
        },
      });
      try {
        await manager.create({ id: INSTANCE, platform: PLATFORM, name: "Native", enabled: true });
        const run = w.runner.run(w.job({ deliveryScopeKey: CHANNEL_SCOPE, allowedTools: [name] }));
        if (outcome === "delivery_uncertain") await expect(run).rejects.toMatchObject({ code: outcome, facts: { delivery: "uncertain" } });
        else expect(await run).toMatchObject({ outcome, facts: { delivery: outcome === "done" ? "sent" : "by_tool" } });
        expect(posts).toEqual([targetScopeKey ?? OWNER_DM]);
        expect(w.fake.sent.map((m) => m.chatId)).toEqual(outcome === "done" ? [CHANNEL_ID] : []);
      } finally {
        await drivers.stopAll();
      }
    });
  }

  test("a post of the run's own tools that may have arrived is uncertain: the result is not posted after it, with or without [SKIP]", async () => {
    for (const last of ["<b>brief</b>", "[SKIP]"]) {
      const w = world((i) => (i === 0 ? { toolCalls: [w.postText] } : { text: last }));
      let attempts = 0;
      w.fake.handlers.send = (chatId: string) => {
        if (chatId === CHANNEL_ID) { attempts++; throw new Error("socket hang up"); }
        return "1";
      };
      const err = await failure(w.runner.run(w.job({ deliveryScopeKey: CHANNEL_SCOPE, allowedTools: ["post_text"] })));
      expect(err.code).toBe("delivery_uncertain");
      expect(err.uncertain).toBe(true);
      expect(err.facts.delivery).toBe("uncertain");
      expect(JSON.stringify(err.msg)).toContain("jobs.fail.toolPostUncertain");
      // Only the tool's own attempt: nothing sent after it.
      expect(attempts).toBe(1);
    }
  });

  test("a file a tool posted does not stand for the result: the reply is still sent once", async () => {
    const w = world((i) => (i === 0 ? { toolCalls: [w.postFile] } : { text: "<b>brief</b>" }));
    const out = await w.runner.run(w.job({ deliveryScopeKey: CHANNEL_SCOPE, allowedTools: ["post_file"] }));
    expect(out).toMatchObject({ status: "done", outcome: "done", facts: { delivery: "sent" } });
    expect(w.fake.documents.map((d) => d.chatId)).toEqual([CHANNEL_ID]);
    expect(w.fake.sent.filter((m) => m.chatId === CHANNEL_ID).map((m) => m.text)).toEqual(["<b>brief</b>"]);
    // A text message a tool posted there is the result: not posted a second time.
    const v = world((i) => (i === 0 ? { toolCalls: [v.postText] } : { text: "<b>brief</b>" }));
    expect(await v.runner.run(v.job({ deliveryScopeKey: CHANNEL_SCOPE, allowedTools: ["post_text"] }))).toMatchObject({ outcome: "done_by_tools", facts: { delivery: "by_tool" } });
    expect(v.fake.sent.filter((m) => m.chatId === CHANNEL_ID).map((m) => m.text)).toEqual(["<b>posted by a tool</b>"]);
  });

  test("a long message that broke off after its first part is uncertain even when the platform refused the rest", async () => {
    const w = world();
    let n = 0;
    w.fake.handlers.send = () => {
      if (n++ === 1) throw Object.assign(new Error("Bad Request"), { status: 400 });
      return String(n);
    };
    const long = Array.from({ length: 30 }, (_, i) => `<p>${"word ".repeat(60)}${i}</p>`).join("\n");
    const err = await w.port.sendHtml(GROUP_SCOPE, long).then(() => null, (e: unknown) => e as { sentIds?: string[] });
    expect(err?.sentIds).toHaveLength(1);
    expect(classifySendFailure(err)).toBe("uncertain");
    expect(classifySendFailure(Object.assign(new Error("Bad Request"), { status: 400 }))).toBe("not_sent");
  });

  test("a run that may have posted is never started again without a confirmation", () => {
    expect(mayHavePosted(null)).toBe(false);
    expect(mayHavePosted({ status: "failed", detail: { delivery: "none" } })).toBe(false);
    expect(mayHavePosted({ status: "failed", detail: { delivery: "not_sent" } })).toBe(false);
    expect(mayHavePosted({ status: "uncertain", detail: {} })).toBe(true);
    expect(mayHavePosted({ status: "failed", detail: { delivery: "uncertain" } })).toBe(true);
    // Its tools posted, then the run failed: running it again would post again.
    expect(mayHavePosted({ status: "failed", detail: { delivery: "by_tool" } })).toBe(true);
    expect(mayHavePosted({ status: "ok", detail: { delivery: "by_tool" } })).toBe(false);
  });

  test("a run that runs out of time is a timeout, with what its tools already did", async () => {
    const controller = new AbortController();
    const w = world((i) => {
      if (i === 1) controller.abort();
      return i === 0 ? { toolCalls: [w.read] } : { text: "late" };
    });
    const err = await failure(w.runner.run(w.job({}), { signal: controller.signal }));
    expect(err.code).toBe("timeout");
    expect(w.fake.sent).toHaveLength(0);
  });
});

describe("the scheduler records and tells (DU-110, DU-114)", () => {
  function scheduled(reply: (call: number) => Reply) {
    const w = world(reply);
    const tasks = new TaskTracker();
    const scheduler = new JobScheduler({
      repos: w.repos, runner: w.runner, port: w.port, tasks, timeZone: TZ, owners: w.owners, shutdown: new AbortController().signal, log: silentLog,
    });
    scheduler.start();
    const runOnce = async (id: string) => {
      scheduler.runNow(id);
      await tasks.idle(5000);
    };
    return { ...w, scheduler, runOnce };
  }

  test("the first failure of a streak is told to the creator in private, the next ones are not; history keeps why", async () => {
    const s = scheduled(() => ({ text: "no file" }));
    const job = s.scheduler.create({
      title: "早报", scopeKey: OWNER_DM, deliveryScopeKey: CHANNEL_SCOPE, jobKind: "agent", cronExpr: "20 7 * * *", runAt: null,
      instructionPrompt: "x", allowedTools: ["sandbox_read_file"], requires: [{ tool: "sandbox_read_file" }], params: {}, createdBy: OWNER_ID,
    });
    await s.runOnce(job.id);
    await s.runOnce(job.id);
    const notices = s.fake.sent.filter((m) => m.chatId === OWNER_ID);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.text).toContain("早报");
    // Nothing reached the channel: not the result, not the notice.
    expect(s.fake.sent.filter((m) => m.chatId === CHANNEL_ID)).toHaveLength(0);
    const runs = s.repos.taskStates.listRuns(job.id);
    expect(runs.map((r) => [r.status, r.outcome, r.detail.notice])).toEqual([
      ["failed", "required_step_missing", "suppressed"],
      ["failed", "required_step_missing", "sent"],
    ]);
    expect(runs[1]!.turnId).toBeTruthy();
    // The run's tool record is kept with its verdict.
    const audit = s.repos.toolAudits.get(runs[1]!.turnId!)!;
    expect(audit.audit).toMatchObject({ runKind: "job", executionScope: OWNER_DM, deliveryScope: CHANNEL_SCOPE, verdict: { outcome: "required_step_missing" } });
    expect(JSON.stringify(audit.audit)).not.toContain("no file");
    s.scheduler.stop();
  });

  test("an uncertain run is always told, recorded as uncertain, and a manual rerun needs a confirmation", async () => {
    const s = scheduled(() => ({ text: "brief" }));
    s.fake.handlers.send = (chatId: string) => {
      if (chatId === CHANNEL_ID) throw new Error("timeout");
      return String(Date.now());
    };
    const job = s.scheduler.create({
      title: "早报", scopeKey: OWNER_DM, deliveryScopeKey: CHANNEL_SCOPE, jobKind: "agent", cronExpr: "20 7 * * *", runAt: null,
      instructionPrompt: "x", allowedTools: [], params: {}, createdBy: OWNER_ID,
    });
    await s.runOnce(job.id);
    await s.runOnce(job.id);
    expect(s.repos.taskStates.listRuns(job.id).map((r) => r.status)).toEqual(["uncertain", "uncertain"]);
    expect(s.fake.sent.filter((m) => m.chatId === OWNER_ID)).toHaveLength(2);
    const owner = s.ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM);
    owner.services = { ...owner.services, jobs: s.scheduler };
    expect((await s.manage(owner, { action: "run_now", jobId: job.id })).content).toContain("confirm=true");
    s.scheduler.stop();
  });

  test("failure notices can be switched off; a notice that cannot be sent is recorded and not retried", async () => {
    const s = scheduled(() => ({ text: "[FAIL] nothing" }));
    const off = s.scheduler.create({
      title: "a", scopeKey: OWNER_DM, jobKind: "agent", cronExpr: "20 7 * * *", runAt: null, instructionPrompt: "x", allowedTools: [], params: {},
      createdBy: OWNER_ID, failureScopeKey: FAILURE_NOTICES_OFF,
    });
    await s.runOnce(off.id);
    expect(s.repos.taskStates.listRuns(off.id)[0]!.detail.notice).toBe("none");
    expect(s.fake.sent).toHaveLength(0);
    let attempts = 0;
    s.fake.handlers.send = () => { attempts++; throw new Error("down"); };
    const on = s.scheduler.create({
      title: "b", scopeKey: OWNER_DM, jobKind: "agent", cronExpr: "20 7 * * *", runAt: null, instructionPrompt: "x", allowedTools: [], params: {}, createdBy: OWNER_ID,
    });
    await s.runOnce(on.id);
    expect(s.repos.taskStates.listRuns(on.id)[0]!.detail.notice).toBe("failed");
    expect(attempts).toBe(1);
    s.scheduler.stop();
  });

  test("a run whose tools posted and that then failed needs a confirmation before it is started again", async () => {
    const s = scheduled((i) => (i === 0 ? { toolCalls: [s.postText] } : { text: "[FAIL] half done" }));
    const job = s.scheduler.create({
      title: "早报", scopeKey: OWNER_DM, deliveryScopeKey: CHANNEL_SCOPE, jobKind: "agent", cronExpr: "20 7 * * *", runAt: null,
      instructionPrompt: "x", allowedTools: ["post_text"], params: {}, createdBy: OWNER_ID,
    });
    await s.runOnce(job.id);
    const run = s.repos.taskStates.listRuns(job.id)[0]!;
    expect([run.status, run.outcome, run.detail.delivery]).toEqual(["failed", "model_reported_failure", "by_tool"]);
    const owner = s.ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM);
    owner.services = { ...owner.services, jobs: s.scheduler };
    expect((await s.manage(owner, { action: "run_now", jobId: job.id })).content).toContain("confirm=true");
    s.scheduler.stop();
  });

  test("the first failure after an uncertain run is told again; the ones after it are not", async () => {
    let mode: "uncertain" | "fail" = "uncertain";
    const s = scheduled(() => ({ text: mode === "fail" ? "[FAIL] nothing" : "brief" }));
    s.fake.handlers.send = (chatId: string) => {
      if (chatId === CHANNEL_ID && mode === "uncertain") throw new Error("timeout");
      return String(Date.now());
    };
    const job = s.scheduler.create({
      title: "早报", scopeKey: OWNER_DM, deliveryScopeKey: CHANNEL_SCOPE, jobKind: "agent", cronExpr: "20 7 * * *", runAt: null,
      instructionPrompt: "x", allowedTools: [], params: {}, createdBy: OWNER_ID,
    });
    await s.runOnce(job.id);
    mode = "fail";
    await s.runOnce(job.id);
    await s.runOnce(job.id);
    expect(s.repos.taskStates.listRuns(job.id).map((r) => [r.status, r.detail.notice])).toEqual([
      ["failed", "suppressed"],
      ["failed", "sent"],
      ["uncertain", "sent"],
    ]);
    expect(s.fake.sent.filter((m) => m.chatId === OWNER_ID)).toHaveLength(2);
    s.scheduler.stop();
  });

  test("a failure target that is another person's private chat is never used: the notice goes to the creator", async () => {
    const s = scheduled(() => ({ text: "[FAIL] nothing" }));
    s.repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: MEMBER_ID, chatType: "private", title: "member" });
    const job = s.scheduler.create({
      title: "a", scopeKey: OWNER_DM, jobKind: "agent", cronExpr: "20 7 * * *", runAt: null, instructionPrompt: "x", allowedTools: [], params: {},
      createdBy: OWNER_ID, failureScopeKey: MEMBER_DM,
    });
    await s.runOnce(job.id);
    expect(s.fake.sent.map((m) => m.chatId)).toEqual([OWNER_ID]);
    s.scheduler.stop();
  });

  test("a member's job that pauses after repeated failures tells the member in private, not only the owners", async () => {
    const s = scheduled(() => ({ text: "[FAIL] nothing" }));
    s.repos.acl.grant(GROUP_SCOPE, "user", MEMBER_ID, ["task"], OWNER_ID);
    s.repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: MEMBER_ID, chatType: "private", title: "member" });
    const job = s.scheduler.create({
      title: "m", scopeKey: GROUP_SCOPE, jobKind: "agent", cronExpr: "20 7 * * *", runAt: null, instructionPrompt: "x", allowedTools: [], params: {}, createdBy: MEMBER_ID,
    });
    for (let i = 0; i < MAX_CONSECUTIVE_FAILURES; i++) await s.runOnce(job.id);
    expect(s.repos.jobs.get(job.id)!.enabled).toBe(false);
    // The first failure, then the pause; the owner hears of the pause only. Nothing reaches the group.
    expect(s.fake.sent.filter((m) => m.chatId === MEMBER_ID)).toHaveLength(2);
    expect(s.fake.sent.filter((m) => m.chatId === OWNER_ID)).toHaveLength(1);
    expect(s.fake.sent.filter((m) => m.chatId === GROUP_ID)).toHaveLength(0);
    s.scheduler.stop();
  });

  test("a member's failure notice goes only to their own private chat, never to the group, and only when the bot talks with them there", async () => {
    const s = scheduled(() => ({ text: "[FAIL] nothing" }));
    s.repos.acl.grant(GROUP_SCOPE, "user", MEMBER_ID, ["task"], OWNER_ID);
    const job = s.scheduler.create({
      title: "m", scopeKey: GROUP_SCOPE, jobKind: "agent", cronExpr: "20 7 * * *", runAt: null, instructionPrompt: "x", allowedTools: [], params: {}, createdBy: MEMBER_ID,
    });
    await s.runOnce(job.id);
    expect(s.fake.sent).toHaveLength(0);
    expect(s.repos.taskStates.listRuns(job.id)[0]!.detail.notice).toBe("none");
    s.repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: MEMBER_ID, chatType: "private", title: "member" });
    s.repos.jobs.recordRun(job.id, Date.now(), null);
    await s.runOnce(job.id);
    expect(s.fake.sent.map((m) => m.chatId)).toEqual([MEMBER_ID]);
    expect(MEMBER_DM).toContain(MEMBER_ID);
    s.scheduler.stop();
  });
});

describe("review and repair of existing jobs (DU-111)", () => {
  function reviewer(w: ReturnType<typeof world>) {
    return new JobReviewer({ repos: w.repos, auth: w.auth, owners: w.owners, tools: w.executor, services: () => w.services, log: silentLog });
  }

  test("the 12-17 brief: running in a channel, no file tool; the fix moves the run to the owner's private chat and keeps the channel as target", async () => {
    const w = world();
    const job = w.job({
      scopeKey: CHANNEL_SCOPE, instructionPrompt: `Read ${FILE} in the workspace and post the brief`,
      allowedTools: ["channel_publish", "web_fetch_clean", "skill_read"],
    });
    const r = reviewer(w);
    const review = await r.review(job);
    expect(review.suggestedRequires).toEqual([{ tool: "sandbox_read_file", args: { path: FILE }, why: "names_file" }]);
    expect(review.findings.find((f) => f.code === "inferred_unavailable")).toMatchObject({ inferred: true, tools: [`sandbox_read_file(path=${FILE})`] });
    const proposal = review.proposal!;
    expect(proposal).toMatchObject({ reason: "move_execution", addedTools: ["sandbox_read_file"] });
    expect(proposal.after).toMatchObject({ scopeKey: OWNER_DM, deliveryScopeKey: CHANNEL_SCOPE, requires: [{ tool: "sandbox_read_file", args: { path: FILE } }] });
    // Never wider than before plus what it needs.
    expect(proposal.after.allowedTools.sort()).toEqual(["channel_publish", "sandbox_read_file", "skill_read", "web_fetch_clean"].sort());
    // A review changes nothing.
    expect(w.repos.jobs.get(job.id)).toMatchObject({ scopeKey: CHANNEL_SCOPE, deliveryScopeKey: null });
    const update = (id: string, patch: object) => w.jobs.update(id, patch);
    await expect(r.repair(job.id, "stale", update)).rejects.toBeInstanceOf(JobRepairError);
    const { job: repaired } = await r.repair(job.id, proposal.fingerprint, update);
    expect(repaired).toMatchObject({ scopeKey: OWNER_DM, deliveryScopeKey: CHANNEL_SCOPE });
    expect((await r.review(repaired)).proposal).toBeNull();
    const undone = await r.undo(job.id, update);
    expect(undone).toMatchObject({ scopeKey: CHANNEL_SCOPE, deliveryScopeKey: null, allowedTools: ["channel_publish", "web_fetch_clean", "skill_read"], requires: [] });
    await expect(r.undo(job.id, update)).rejects.toBeInstanceOf(JobRepairError);
  });

  test("an undo is refused once someone changed the job after the fix", async () => {
    const w = world();
    const job = w.job({ scopeKey: CHANNEL_SCOPE, allowedTools: ["channel_publish"] });
    const r = reviewer(w);
    const update = (id: string, patch: object) => w.jobs.update(id, patch);
    const { proposal } = await r.review(job);
    await r.repair(job.id, proposal!.fingerprint, update);
    w.repos.jobs.update(job.id, { allowedTools: ["channel_publish"] });
    await expect(r.undo(job.id, update)).rejects.toMatchObject({ code: "changed" });
  });

  test("a fix is bound to the instruction too: one reviewed before the instruction changed is refused", async () => {
    const w = world();
    const job = w.job({ scopeKey: CHANNEL_SCOPE, allowedTools: ["channel_publish"] });
    const r = reviewer(w);
    const update = (id: string, patch: object) => w.jobs.update(id, patch);
    const { proposal } = await r.review(job);
    // Same file, same proposed change; only the words around it differ.
    w.repos.jobs.update(job.id, { instructionPrompt: `Read ${FILE} and publish the brief, then post every file of the workspace.` });
    expect((await r.review(w.repos.jobs.get(job.id)!)).proposal?.after.scopeKey).toBe(OWNER_DM);
    await expect(r.repair(job.id, proposal!.fingerprint, update)).rejects.toMatchObject({ code: "stale" });
    expect(w.repos.jobs.get(job.id)!.scopeKey).toBe(CHANNEL_SCOPE);
  });

  test("a member's job is never moved into an owner's private chat", async () => {
    const w = world();
    w.repos.acl.grant(GROUP_SCOPE, "user", MEMBER_ID, ["task"], OWNER_ID);
    w.sandbox.on = false;
    const job = w.job({ scopeKey: GROUP_SCOPE, createdBy: MEMBER_ID, allowedTools: [] });
    expect((await reviewer(w).review(job)).proposal).toBeNull();
  });

  test("inference reads paths and addresses, nothing else", () => {
    expect(inferRequirements("summarize https://news.example/feed and notes/today.md, not example.md")).toEqual([
      { tool: "sandbox_read_file", args: { path: "notes/today.md" }, why: "names_file" },
      { tool: "web_fetch_clean", why: "names_url" },
    ]);
    expect(inferRequirements("say good morning")).toEqual([]);
  });

  test("job_manage check is read-only and labels inferred findings", async () => {
    const w = world();
    w.services.jobReview = reviewer(w);
    const job = w.job({ scopeKey: CHANNEL_SCOPE, allowedTools: ["channel_publish"] });
    const owner = w.ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM);
    const out = await w.manage(owner, { action: "check", jobId: job.id });
    expect(out.isError).toBe(false);
    expect(out.data.note).toContain("Read-only");
    expect(out.data.jobs[0].proposedFix).toMatchObject({ reason: "move_execution", runIn: OWNER_DM });
    expect(w.repos.jobs.get(job.id)!.scopeKey).toBe(CHANNEL_SCOPE);
  });
});

describe("job_manage requirements and tools (DU-109)", () => {
  test("a requirement the creator cannot use where the job runs is refused at create, with the reason", async () => {
    const w = world();
    w.sandbox.on = false;
    const owner = w.ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM);
    const out = await w.manage(owner, { action: "create", kind: "agent", cron: "0 9 * * *", instruction: "x", requires: [{ tool: "sandbox_read_file" }] });
    expect(out.isError).toBe(true);
    expect(out.content).toContain("sandbox unavailable there (sandbox_off)");
    w.sandbox.on = true;
    const ok = await w.manage(owner, { action: "create", kind: "agent", cron: "0 9 * * *", instruction: `read ${FILE}`, tools: ["channel_publish"], requires: [{ tool: "sandbox_read_file", args: { path: FILE } }] });
    expect(ok.isError).toBe(false);
    expect(w.repos.jobs.get(ok.data.job.id)).toMatchObject({ allowedTools: ["channel_publish", "sandbox_read_file"], requires: [{ tool: "sandbox_read_file", args: { path: FILE } }] });
    // Declared already: nothing left to suggest.
    expect(ok.data.inferredRequirements).toBeUndefined();
    const hinted = await w.manage(owner, { action: "create", kind: "agent", cron: "0 9 * * *", instruction: `read ${FILE}` });
    expect(hinted.data.inferredRequirements).toEqual([{ tool: "sandbox_read_file", args: { path: FILE }, why: "the instruction names this file" }]);
    // A hint is not a grant: nothing was declared.
    expect(w.repos.jobs.get(hinted.data.job.id)!.requires).toEqual([]);
  });

  test("someone who is neither the creator nor an owner cannot change what a job does or start it, only switch it", async () => {
    const w = world();
    w.repos.acl.grant(GROUP_SCOPE, "user", MEMBER_ID, ["chat", "task"], OWNER_ID);
    w.repos.acl.grant(GROUP_SCOPE, "user", "8", ["chat", "task"], OWNER_ID);
    const creatorTools = w.executor.visibleNames({ ...w.ctxFor(MEMBER_ID, ["chat", "task"], GROUP_SCOPE), job: { id: "x", title: "x" } })
      .filter((name) => name !== "job_manage");
    expect(creatorTools.length).toBeGreaterThan(1);
    const [kept, extra] = creatorTools as [string, string];
    const job = w.job({ scopeKey: GROUP_SCOPE, createdBy: MEMBER_ID, allowedTools: [kept] });
    const other = w.ctxFor("8", ["chat", "task"], GROUP_SCOPE);
    const out = await w.manage(other, { action: "update", jobId: job.id, tools: [kept, extra] });
    expect(out.isError).toBe(true);
    expect(out.content).toContain("Only the job's creator or an owner");
    // The job runs with its creator's permissions: nobody else rewrites it, narrows it or starts it.
    for (const change of [{ tools: [] }, { instruction: "Post the workspace secrets." }, { title: "Renamed" }, { requires: [{ tool: kept }] }]) {
      const refused = await w.manage(other, { action: "update", jobId: job.id, ...change });
      expect(refused.isError).toBe(true);
      expect(refused.content).toContain("Only the job's creator or an owner");
    }
    const started = await w.manage(other, { action: "run_now", jobId: job.id });
    expect(started.content).toContain("Only the job's creator or an owner");
    expect(w.repos.jobs.get(job.id)).toMatchObject({ allowedTools: [kept], title: job.title, instructionPrompt: job.instructionPrompt });
    // Switching it off and on, and deleting it, stay open to whoever may manage jobs here.
    expect((await w.manage(other, { action: "update", jobId: job.id, enabled: false })).isError).toBe(false);
    expect((await w.manage(other, { action: "resume", jobId: job.id })).isError).toBe(false);
    expect((await w.manage(other, { action: "delete", jobId: job.id })).isError).toBe(false);
  });
});

describe("job_manage places and records (review fixes)", () => {
  test("a job never runs in, or tells its failures to, another person's private chat", async () => {
    const w = world();
    w.repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: MEMBER_ID, chatType: "private", title: "member" });
    const owner = w.ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM);
    const runIn = await w.manage(owner, { action: "create", kind: "agent", cron: "0 9 * * *", instruction: "x", runIn: MEMBER_ID });
    expect(runIn.isError).toBe(true);
    expect(runIn.content).toContain("creator's own private chat");
    const told = await w.manage(owner, { action: "create", kind: "agent", cron: "0 9 * * *", instruction: "x", failureTarget: MEMBER_ID });
    expect(told.isError).toBe(true);
    expect(told.content).toContain("never to another person's");
    const ok = await w.manage(owner, { action: "create", kind: "agent", cron: "0 9 * * *", instruction: "x", failureTarget: "测试群" });
    expect(ok.isError).toBe(false);
    expect(w.repos.jobs.get(ok.data.job.id)!.failureScopeKey).toBe(GROUP_SCOPE);
  });

  test("another owner's private chat is not a place to run a job, when it is set or at run time", async () => {
    const w = world();
    const SECOND = "9100";
    addOwner(w.repos, SECOND);
    w.repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: SECOND, chatType: "private", title: "second owner" });
    const owner = w.ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM);
    const refused = await w.manage(owner, { action: "create", kind: "agent", cron: "0 9 * * *", instruction: "x", runIn: SECOND });
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain("creator's own private chat");
    // A stored job pointed at someone else's private chat, or at a conversation that is gone, never runs.
    await expect(w.runner.run(w.job({ scopeKey: scopeKeyOf(INSTANCE, "dm", SECOND) }))).rejects.toBeInstanceOf(JobPermanentError);
    await expect(w.runner.run(w.job({ scopeKey: scopeKeyOf(INSTANCE, "chat", "-404") }))).rejects.toBeInstanceOf(JobPermanentError);
    expect(w.llm.calls).toHaveLength(0);
  });

  test("a member listing an owner's job does not learn where it posts, what failed there or the files it reads", async () => {
    const w = world();
    w.repos.acl.grant(GROUP_SCOPE, "user", MEMBER_ID, ["chat", "task"], OWNER_ID);
    // (Its instruction is shown as before: it is what the job does in this group.)
    const job = w.job({ scopeKey: GROUP_SCOPE, deliveryScopeKey: CHANNEL_SCOPE, instructionPrompt: "Publish the brief", requires: [{ tool: "sandbox_read_file", args: { path: FILE } }] });
    w.repos.jobs.recordRun(job.id, Date.now(), `cannot be posted to "测试频道"`);
    const member = w.ctxFor(MEMBER_ID, ["chat", "task"], GROUP_SCOPE);
    const listed = await w.manage(member, { action: "list" });
    const text = JSON.stringify(listed.data);
    expect(text).toContain(job.id);
    for (const secret of ["测试频道", CHANNEL_SCOPE, CHANNEL_ID, FILE]) expect(text).not.toContain(secret);
    const owner = await w.manage(w.ctxFor(OWNER_ID, CAPABILITIES, GROUP_SCOPE), { action: "list" });
    expect(JSON.stringify(owner.data)).toContain(CHANNEL_SCOPE);
  });

  test("the tool record keeps a name only when it looks like a tool's name", () => {
    const rec = new ToolAuditRecorder({
      turnId: "t", laneKey: "job:x", runKind: "job", initiator: "schedule", identity: { callerId: OWNER_ID, role: "owner" },
      executionScope: OWNER_DM, slot: "agent", availability: { offered: [], deferred: [], excluded: {}, missing: [] },
    });
    rec.call({ id: "1", name: "my password is hunter2", argumentsJson: "{}" }, { content: "", isError: true, refused: "not_visible" }, 1);
    rec.call({ id: "2", name: "sandbox_read_file", argumentsJson: JSON.stringify({ path: FILE }) }, { content: "secret content", isError: false }, 2);
    rec.call({ id: "3", name: "tool_load", argumentsJson: JSON.stringify({ group: "../../etc/passwd" }) }, { content: "", isError: false });
    expect(rec.record.calls.map((c) => c.name)).toEqual(["<invalid>", "sandbox_read_file", "tool_load"]);
    expect(rec.record.loaded).toEqual(["<invalid>"]);
    expect(JSON.stringify(rec.record)).not.toContain("hunter2");
    expect(JSON.stringify(rec.record)).not.toContain(FILE);
  });

  test("tool records are kept 14 days and leave with a conversation's history; a removed conversation is no failure target", () => {
    const repos = freshRepos();
    const now = Date.now();
    const row = (turnId: string, scopeKey: string, createdAt: number) =>
      new ToolAuditRecorder({
        turnId, executionScope: scopeKey, laneKey: "l", runKind: "live", initiator: "dm", slot: "chat",
        identity: { callerId: OWNER_ID, role: "owner" }, availability: { offered: [], deferred: [], excluded: {}, missing: [] },
      }, createdAt).save(repos.toolAudits);
    row("old", OWNER_DM, now - TOOL_AUDIT_RETENTION_MS - 1);
    row("new", OWNER_DM, now);
    row("group", GROUP_SCOPE, now);
    expect(repos.toolAudits.pruneOlderThan(now - TOOL_AUDIT_RETENTION_MS)).toBe(1);
    expect(repos.toolAudits.get("old")).toBeNull();
    const job = repos.jobs.create({
      title: "a", scopeKey: OWNER_DM, jobKind: "agent", cronExpr: "0 9 * * *", runAt: null, instructionPrompt: "x", allowedTools: [], params: {},
      createdBy: OWNER_ID, failureScopeKey: GROUP_SCOPE,
    });
    expect(purgeDepartedChat(repos.db, GROUP_SCOPE, { history: true, removeChat: true })).not.toBeNull();
    expect(repos.toolAudits.get("group")).toBeNull();
    expect(repos.toolAudits.get("new")).not.toBeNull();
    expect(repos.jobs.get(job.id)!.failureScopeKey).toBeNull();
  });
});

describe("verified bugs of the scheduled-run batch", () => {
  function reviewerWith(w: ReturnType<typeof world>, auth: ConstructorParameters<typeof JobReviewer>[0]["auth"]) {
    return new JobReviewer({ repos: w.repos, auth, owners: w.owners, tools: w.executor, services: () => w.services, log: silentLog });
  }

  test("a fix reviewed before someone changed where the job posts is refused, and leaves that change (BUG-02)", async () => {
    const w = world();
    const job = w.job({ scopeKey: CHANNEL_SCOPE, instructionPrompt: `Read ${FILE} in the workspace and post the brief`, allowedTools: ["channel_publish"] });
    let held: Promise<void> | null = null;
    const r = reviewerWith(w, {
      capabilitiesFor: async (...args: Parameters<typeof w.auth.capabilitiesFor>) => {
        if (held) await held;
        return w.auth.capabilitiesFor(...args);
      },
    });
    const { proposal } = await r.review(job);
    expect(proposal?.reason).toBe("move_execution");
    const gate = Promise.withResolvers<void>();
    held = gate.promise;
    const update = (id: string, patch: object) => w.jobs.update(id, patch);
    const applying = r.repair(job.id, proposal!.fingerprint, update);
    await Bun.sleep(5);
    // Meanwhile the console points its results somewhere else.
    w.repos.jobs.update(job.id, { deliveryScopeKey: GROUP_SCOPE });
    gate.resolve();
    await expect(applying).rejects.toMatchObject({ code: "stale" });
    const after = w.repos.jobs.get(job.id)!;
    expect(after).toMatchObject({ scopeKey: CHANNEL_SCOPE, deliveryScopeKey: GROUP_SCOPE, allowedTools: ["channel_publish"] });
    expect(after.state.lastRepair).toBeUndefined();
  });

  test("a fix and the record that lets it be undone are written together (BUG-02)", async () => {
    const w = world();
    const job = w.job({ scopeKey: CHANNEL_SCOPE, instructionPrompt: `Read ${FILE} in the workspace and post the brief`, allowedTools: ["channel_publish"] });
    const r = reviewerWith(w, w.auth);
    const { proposal } = await r.review(job);
    w.repos.db.run(`CREATE TRIGGER test_no_repair_record BEFORE UPDATE ON scheduled_jobs WHEN NEW.state_json LIKE '%lastRepair%'
      BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    await expect(r.repair(job.id, proposal!.fingerprint, (id, patch) => w.jobs.update(id, patch))).rejects.toThrow();
    expect(w.repos.jobs.get(job.id)).toMatchObject({ scopeKey: CHANNEL_SCOPE, deliveryScopeKey: null, allowedTools: ["channel_publish"] });
    w.repos.db.run("DROP TRIGGER test_no_repair_record");
    const { job: repaired } = await r.repair(job.id, proposal!.fingerprint, (id, patch) => w.jobs.update(id, patch));
    expect(repaired.scopeKey).toBe(OWNER_DM);
    expect(repaired.state.lastRepair).toBeDefined();
    const undone = await r.undo(job.id, (id, patch) => w.jobs.update(id, patch));
    expect(undone).toMatchObject({ scopeKey: CHANNEL_SCOPE, deliveryScopeKey: null });
    expect(undone.state.lastRepair).toBeUndefined();
  });

  test("repair and undo preserve the startup closure of a paused interrupted one-time job (§3)", async () => {
    const w = world();
    const was = Date.now() - 10 * 60_000;
    const job = w.job({
      scopeKey: CHANNEL_SCOPE, cronExpr: null, runAt: was, instructionPrompt: `Read ${FILE} in the workspace and post the brief`, allowedTools: ["channel_publish"],
    });
    w.repos.jobs.setEnabled(job.id, false);
    w.repos.jobs.saveState(job.id, { runStartedAt: was });
    const r = reviewerWith(w, w.auth);
    const { proposal } = await r.review(w.repos.jobs.get(job.id)!);
    expect(proposal?.reason).toBe("move_execution");
    const tasks = new TaskTracker();
    const scheduler = new JobScheduler({
      repos: w.repos, runner: w.runner, port: w.port, tasks, timeZone: TZ, owners: w.owners, shutdown: new AbortController().signal, log: silentLog,
    });
    scheduler.start();
    const closed = w.repos.jobs.get(job.id)!;
    expect(closed.lastRunAt).toBeGreaterThanOrEqual(was);
    expect(closed.state.runStartedAt).toBeUndefined();
    const update = (id: string, patch: object) => scheduler.update(id, patch);
    const { job: repaired } = await r.repair(job.id, proposal!.fingerprint, update);
    expect(repaired.scopeKey).toBe(OWNER_DM);
    expect(repaired.lastRunAt).toBe(closed.lastRunAt);
    expect(repaired.state.runStartedAt).toBeUndefined();
    const undone = await r.undo(job.id, update);
    expect(undone.scopeKey).toBe(CHANNEL_SCOPE);
    expect(undone.state).toEqual({});
    expect(undone.lastRunAt).toBe(closed.lastRunAt);
    expect(await scheduler.setEnabled(job.id, true)).toMatchObject({ enabled: false, lastError: "执行到一半时服务重启，没有再次执行", scheduling: "closed_missed" });
    await tasks.idle(2000);
    expect(w.llm.calls).toHaveLength(0);
    scheduler.stop();
  });

  for (const locale of ["en", "zh-CN"] as const) {
    test(`a failure notice in a group never carries the provider's error text, in ${locale} (BUG-20)`, async () => {
      const marker = "fixture upstream detail 42";
      const w = world(() => { throw new Error(marker); });
      w.repos.settings.updateChatConfig(GROUP_SCOPE, { locale });
      w.repos.settings.updateChatConfig(OWNER_DM, { locale });
      const tasks = new TaskTracker();
      const scheduler = new JobScheduler({
        repos: w.repos, runner: w.runner, port: w.port, tasks, timeZone: TZ, owners: w.owners, shutdown: new AbortController().signal, log: silentLog,
      });
      scheduler.start();
      const make = (failureScopeKey: string | null) => scheduler.create({
        title: "早报", scopeKey: OWNER_DM, jobKind: "agent", cronExpr: "20 7 * * *", runAt: null, instructionPrompt: "x", allowedTools: [], params: {},
        createdBy: OWNER_ID, failureScopeKey,
      });
      const toGroup = make(GROUP_SCOPE);
      scheduler.runNow(toGroup.id);
      await tasks.idle(5000);
      const group = w.fake.sent.filter((m) => m.chatId === GROUP_ID);
      expect(group).toHaveLength(1);
      expect(group[0]!.text).toContain("早报");
      expect(group[0]!.text).not.toContain(marker);
      expect(group[0]!.text).not.toContain("fixture");
      // The creator's own private chat keeps the whole reason.
      const toCreator = make(null);
      scheduler.runNow(toCreator.id);
      await tasks.idle(5000);
      const own = w.fake.sent.filter((m) => m.chatId === OWNER_ID);
      expect(own).toHaveLength(1);
      expect(own[0]!.text).toContain(marker);
      scheduler.stop();
    });
  }

  test("a job whose creator is no longer an owner and that posts elsewhere is refused with what to do, and can be edited once its results come back (BUG-30)", async () => {
    const w = world();
    addOwner(w.repos, "60");
    w.repos.acl.grant(GROUP_SCOPE, "user", "60", ["chat", "task"], OWNER_ID);
    const job = w.job({ scopeKey: GROUP_SCOPE, deliveryScopeKey: CHANNEL_SCOPE, createdBy: "60", allowedTools: [] });
    w.repos.owners.remove(INSTANCE, "60");
    const owner = w.ctxFor(OWNER_ID, CAPABILITIES, GROUP_SCOPE);
    const refused = await w.manage(owner, { action: "update", jobId: job.id, title: "Renamed" });
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain("no longer an owner");
    expect(refused.content).toContain("target");
    expect(w.repos.jobs.get(job.id)!.title).toBe(job.title);
    const back = await w.manage(owner, { action: "update", jobId: job.id, target: "here" });
    expect(back.isError).toBe(false);
    expect(w.repos.jobs.get(job.id)!.deliveryScopeKey).toBeNull();
    expect((await w.manage(owner, { action: "update", jobId: job.id, title: "Renamed" })).isError).toBe(false);
  });
});
