import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { z } from "zod";
import chatNotes from "./fixtures/plugins/chat-notes";
import type { AppConfig } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import type { Repos } from "../src/db/repo";
import { createKernel, PluginManager } from "../src/kernel";
import { PlaybookRegistry, PlaybookRunner } from "../src/playbooks";
import { createPluginManager } from "../src/plugins";
import { errorText } from "../src/i18n";
import { OwnerDirectory } from "../src/auth";
import { CAPABILITIES, type Capability } from "../src/scope";
import {
  definePlugin,
  type PlaybookDefinition,
  type PlaybookContext,
  defineTool,
  PluginPermissionError,
  PluginStorageError,
  PluginToolError,
  type AnyPlugin,
  type PluginApi,
  type PluginPermissions,
} from "../src/sdk";
import { STORAGE_LIMITS, toPluginDefinition } from "../src/sdk/runtime";
import { SecretsVault } from "../src/secrets/vault";
import { ToolExecutor } from "../src/tools/executor";
import type { ToolContext } from "../src/tools/types";
import { createPlaybookPreview } from "../src/web-admin/routes";
import { isPublicIp } from "../src/web/ssrf";
import { TaskTracker } from "../src/util/tasks";
import { webToolkit } from "./fixtures/plugins/web-toolkit";
import { dmScope, FakeLlm, freshRepos, GROUP_ID, groupScope, makePort, makeServices, OWNER_ID, silentLog, TEST_KEY, toolCtx } from "./helpers";

const OTHER_GROUP = "-100456";
const allowLocal = (ip: string) => ip === "127.0.0.1" || isPublicIp(ip);
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
let receivedHeaders: Headers;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    receivedHeaders = req.headers;
    return Response.json({ auth: req.headers.get("authorization"), key: req.headers.get("x-api-key") });
  },
});
afterAll(() => server.stop(true));
const base = `http://127.0.0.1:${server.port}`;

function harness(plugins: AnyPlugin[]) {
  const repos = freshRepos();
  const tools = new ToolExecutor([], silentLog);
  const playbooks = new PlaybookRegistry();
  const secrets = new SecretsVault(repos.secrets, { key: TEST_KEY });
  const http = new ReadOnlyHttpClient({ isAllowedIp: allowLocal });
  const ctx = createKernel(
    {
      repos, tools, playbooks, secrets, http, tasks: new TaskTracker(), log: silentLog,
      appConfig: { timeZone: "Asia/Taipei" } as AppConfig,
    },
    silentLog,
  );
  const manager = new PluginManager(ctx, plugins.map((plugin) => toPluginDefinition(plugin)), silentLog);
  const services = makeServices(repos, makePort(repos).port);
  const call = (name: string, args: Record<string, unknown>, context: ToolContext) =>
    tools.execute({ id: "t", name, argumentsJson: JSON.stringify(args) }, context);
  /** Ids starting with "-" are groups; anything else is the direct chat with that user. */
  const context = (chatId: string, caps: readonly Capability[], userId = "7"): ToolContext =>
    toolCtx(services, { callerId: userId, caps, scopeKey: chatId.startsWith("-") ? groupScope(chatId) : dmScope(chatId), chatTitle: `chat ${chatId}` });
  return { repos, tools, playbooks, secrets, http, manager, call, context };
}

/** What the probes below may use, unless a test narrows it. */
const PROBE_PERMISSIONS: Partial<PluginPermissions> = {
  tools: ["demo_echo", "held_call", "lookup_item", "no_caps", "ok_tool", "ops_status", "other_tool", "shared_tool", "slow_tool"],
  storage: ["plugin", "chat"],
  network: ["*"],
  secrets: ["*"],
  automation: ["interval", "playbook:demo-watch"],
};

/** A plugin that hands its `PluginApi` to the test. */
function probe(id: string, setup: (api: PluginApi<{ n: number }>) => void | Promise<void>, permissions = PROBE_PERMISSIONS) {
  return definePlugin({
    id,
    name: id,
    description: "probe",
    version: "0.0.1",
    permissions,
    configSchema: z.object({ n: z.number().int().default(1) }),
    setup,
  });
}

const echoTool = (name: string, anyOf: [Capability, ...Capability[]] = ["chat"]) =>
  defineTool({ name, description: "echo", schema: z.object({ q: z.string().default("") }), anyOf, execute: async ({ q }) => ({ q }) });

const demoPlaybook: PlaybookDefinition = {
  id: "demo-watch",
  title: "Demo",
  description: "demo",
  schemaVersion: 1,
  paramsSchema: z.object({}),
  stateSchema: z.object({}),
  collect: async () => ({ collected: null, coverageGaps: [] }),
  render: () => ({ outcome: "skipped", summary: "", nextState: {} }),
};

function playbookFixture(h: ReturnType<typeof harness>, chatId = GROUP_ID) {
  const job = h.repos.jobs.create({
    jobKind: "playbook", playbookId: demoPlaybook.id, scopeKey: groupScope(chatId), createdBy: OWNER_ID,
    title: "test", cronExpr: null, runAt: Date.now(), allowedTools: [], instructionPrompt: "", params: {},
  });
  const deps = {
    registry: h.playbooks, taskStates: h.repos.taskStates, port: makePort(h.repos).port,
    llm: new FakeLlm(() => { throw Error("unexpected LLM invocation"); }), http: h.http,
    vault: h.secrets, log: silentLog, timeZone: "UTC", owners: new OwnerDirectory(h.repos.owners),
  };
  return { job, deps };
}

describe("extension plugins", () => {
  test("tools run through the executor with trusted, chat-scoped storage", async () => {
    const h = harness([chatNotes]);
    using _db = h.repos.db;
    const status = await h.manager.enable("chat-notes", { maxNotes: 2 });
    expect(status).toMatchObject({ kind: "extension", version: "1.0.0", active: true, contributes: { tools: ["notes_add", "notes_list", "notes_clear"] },
      source: "compiled", risk: "safe", category: "productivity" });

    const group = h.context(GROUP_ID, ["chat"]);
    for (const text of ["a", "b", "c"]) expect((await h.call("notes_add", { text }, group)).isError).toBe(false);
    const listed = JSON.parse((await h.call("notes_list", {}, group)).content);
    expect(listed.notes.map((n: { text: string }) => n.text)).toEqual(["c", "b"]); // maxNotes from config

    // Another chat sees nothing, even with the same plugin and key.
    expect(JSON.parse((await h.call("notes_list", {}, h.context(OTHER_GROUP, ["chat"]))).content).total).toBe(0);

    // RBAC: no capability, no tool; `notes_clear` needs `mod`.
    expect((await h.call("notes_list", {}, h.context(GROUP_ID, []))).content).toContain("does not exist or the current user may not use it");
    expect((await h.call("notes_clear", { confirm: true }, group)).isError).toBe(true);
    const cleared = await h.call("notes_clear", { confirm: true }, h.context(GROUP_ID, ["mod"]));
    expect(cleared).toMatchObject({ isError: false });
    expect((await h.call("notes_clear", { confirm: true }, h.context(GROUP_ID, ["mod"]))).content).toBe("这个会话还没有笔记。");
  });

  test("disable undoes tools, playbooks, intervals and dispose hooks; reload registers again", async () => {
    let runs = 0;
    let disposed = 0;
    let seen: AbortSignal | undefined;
    const plugin = probe("demo", (api) => {
      api.tool(echoTool("demo_echo"));
      api.playbook(demoPlaybook);
      api.every(60_000, (signal) => {
        runs++;
        seen = signal;
      }, { immediate: true });
      api.onDispose(() => disposed++);
    });
    const h = harness([plugin]);
    using _db = h.repos.db;
    await h.manager.enable("demo");
    await tick(5);
    expect(runs).toBe(1);
    expect(h.tools.has("demo_echo")).toBe(true);
    expect(h.playbooks.get("demo-watch")).toBeDefined();
    expect(h.manager.status()[0]?.contributes).toEqual({ tools: ["demo_echo"], playbooks: ["demo-watch"], channels: [], intervals: 1, commands: [], events: [], skills: [], providers: [] });

    await h.manager.disable("demo");
    expect(h.tools.has("demo_echo")).toBe(false);
    expect(h.playbooks.get("demo-watch")).toBeUndefined();
    expect(seen?.aborted).toBe(true);
    expect(disposed).toBe(1);
    expect(h.manager.status()[0]?.contributes).toEqual({ tools: [], playbooks: [], channels: [], intervals: 0, commands: [], events: [], skills: [], providers: [] });

    await h.manager.enable("demo");
    await h.manager.reload("demo", { n: 2 });
    expect(h.tools.has("demo_echo")).toBe(true);
    expect(disposed).toBe(2);
    await h.manager.disable("demo");
  });

  test("all SDK playbook stages receive scoped storage and plugin-authorized HTTP only", async () => {
    const stages: string[] = [];
    const verify = (ctx: PlaybookContext, stage: string) => {
      stages.push(stage);
      expect(Object.keys(ctx).sort()).toEqual(["addGap", "analysis", "byOwner", "githubReaders", "http", "instructionPrompt", "lastSuccessfulRunAt", "now", "params", "signal", "storage", "timeZone"].sort());
      expect(Object.keys(ctx.http).sort()).toEqual(["getJson", "getText", "graphql", "head"]);
    };
    const plugin = probe("isolated", (api) => api.playbook({
      ...demoPlaybook,
      async collect(ctx) {
        verify(ctx, "collect");
        const count = ctx.storage.get<number>("count") ?? 0;
        ctx.storage.set("count", count + 1);
        await expect(ctx.http.head(base, { auth: { secret: "wild" } })).rejects.toThrow("is not granted");
        expect((await ctx.http.head(base, { auth: { secret: "explicit" } })).status).toBe(200);
        return { collected: count, coverageGaps: [] };
      },
      async analyze(ctx) { verify(ctx, "analyze"); },
      render(ctx) { verify(ctx, "render"); return { outcome: "skipped", summary: "done", nextState: {} }; },
    }));
    const h = harness([plugin]);
    using _db = h.repos.db;
    for (const [name, allowed] of [["wild", "*"], ["explicit", "plugin:isolated"]] as const) {
      h.secrets.set({ name, kind: "bearer", value: "sdk-test-value", allowedConsumers: [allowed] });
    }
    await h.manager.startDefaults();
    await h.manager.enable("isolated");
    for (const chatId of [GROUP_ID, OTHER_GROUP]) {
      const { job, deps } = playbookFixture(h, chatId);
      expect((await new PlaybookRunner(deps).run(job)).status).toBe("skipped");
      expect(h.repos.pluginKv.get("isolated", job.scopeKey, "count")).toBe("1");
    }
    expect(stages).toEqual(["collect", "analyze", "render", "collect", "analyze", "render"]);
    await h.manager.disposeAll();
  });

  test("only owner jobs resolve plugin credentials, including handles captured at setup", async () => {
    const h = harness([probe("fetcher", (api) => api.playbook({
      ...demoPlaybook,
      paramsSchema: z.object({ captured: z.boolean().optional() }),
      async collect(ctx: PlaybookContext<{ captured?: boolean }>) {
        const auth = { secret: "explicit" };
        const http = ctx.params.captured ? api.http : ctx.http;
        await http.head(base, { auth });
        return { collected: null, coverageGaps: [] };
      },
    }))]);
    using _db = h.repos.db;
    await h.manager.enable("fetcher");
    h.secrets.set({ name: "explicit", kind: "bearer", value: "fixture-token", allowedConsumers: ["plugin:fetcher"] });
    using resolve = spyOn(h.secrets, "resolveForPlugin");
    const { job, deps } = playbookFixture(h);
    const runner = new PlaybookRunner(deps);
    expect((await runner.run(job)).status).toBe("skipped");
    expect(resolve).toHaveBeenCalledWith("explicit", "fetcher", { url: base, header: "Authorization" });
    resolve.mockClear();
    for (const captured of [false, true]) {
      expect(await runner.run({ ...job, createdBy: "7", params: { captured } }))
        .toMatchObject({ status: "failed", error: "只有主人创建的任务可以使用凭据。" });
    }
    expect(resolve).not.toHaveBeenCalled();
    await h.manager.disposeAll();
  });

  test("preview stages can read plugin storage but cannot overwrite or delete persisted keys", async () => {
    const h = harness([probe("preview", (api) => api.playbook({
      ...demoPlaybook,
      async collect(ctx) {
        expect(ctx.storage.get("existing")).toBe("original");
        expect(() => ctx.storage.set("existing", "changed")).toThrow(PluginStorageError);
        return { collected: null, coverageGaps: [] };
      },
      async analyze(ctx) {
        expect(() => ctx.storage.delete("existing")).toThrow(PluginStorageError);
      },
      render() {
        expect(() => api.storage.set("global", 1)).toThrow(PluginStorageError);
        return { outcome: "deliver", summary: "preview", nextState: {} };
      },
    }))]);
    using _db = h.repos.db;
    await h.manager.enable("preview");
    const { job, deps } = playbookFixture(h);
    h.repos.pluginKv.set("preview", job.scopeKey, "existing", JSON.stringify("original"));
    const preview = createPlaybookPreview(deps);
    expect(await preview(job, new AbortController().signal)).toMatchObject({ status: "success" });
    expect(h.repos.pluginKv.get("preview", job.scopeKey, "existing")).toBe(JSON.stringify("original"));
    expect(h.repos.pluginKv.count("preview")).toBe(1);
    await h.manager.disposeAll();
  });

  test("templates stay hidden until async setup succeeds, including on failed mounts", async () => {
    const ready = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const plugin = probe("pending-watch", async (api) => {
      api.playbook(demoPlaybook);
      ready.resolve();
      await finish.promise;
      throw new Error("setup failed");
    });
    const h = harness([plugin]);
    using _db = h.repos.db;
    const mounting = h.manager.enable("pending-watch");
    await ready.promise;
    expect(h.playbooks.list()).toEqual([]);
    finish.resolve();
    await expect(mounting).rejects.toThrow("setup failed");
    expect(h.playbooks.list()).toEqual([]);
  });

  test("unsafe declarations abort the mount and leave nothing registered", async () => {
    const cases: Array<[string, (api: PluginApi<{ n: number }>) => void, string]> = [
      ["bad-name", (api) => { api.tool(echoTool("ok_tool")); api.tool(echoTool("sys_shadow")); }, "the prefix sys_ is reserved for core tools"],
      ["bad-caps", (api) => { api.tool(echoTool("ok_tool")); api.tool({ ...echoTool("no_caps"), anyOf: [] as never }); }, "anyOf"],
      ["fast-loop", (api) => { api.tool(echoTool("ok_tool")); api.every(1_000, () => {}); }, "at least 60000"],
      ["bad-playbook", (api) => { api.tool(echoTool("ok_tool")); api.playbook({ ...demoPlaybook, id: "Bad Id" }); }, "invalid playbook id"],
    ];
    for (const [id, setup, message] of cases) {
      const h = harness([probe(id, setup)]);
      using _db = h.repos.db;
      await expect(h.manager.enable(id)).rejects.toThrow(message);
      expect(h.tools.has("ok_tool")).toBe(false);
      expect(h.manager.status()[0]).toMatchObject({ enabled: false, active: false, contributes: { tools: [] } });
    }
    // Duplicate names with core or other plugins fail the same way.
    const shared = { tools: ["shared_tool"] };
    const h = harness([probe("first", (api) => api.tool(echoTool("shared_tool")), shared), probe("second", (api) => api.tool(echoTool("shared_tool")), shared)]);
    using _db = h.repos.db;
    await h.manager.enable("first");
    await expect(h.manager.enable("second")).rejects.toThrow("duplicate tool name");
    expect(() => toPluginDefinition(probe("Not Valid", () => {}))).toThrow("invalid plugin id");
  });

  test("system tools are only offered in the owner's DM", async () => {
    const h = harness([probe("ops", (api) => api.tool(echoTool("ops_status", ["system"])))]);
    using _db = h.repos.db;
    await h.manager.enable("ops");
    const all = [...CAPABILITIES];
    expect(h.tools.visibleNames(h.context(OWNER_ID, all, OWNER_ID))).toContain("ops_status");
    expect(h.tools.visibleNames(h.context(GROUP_ID, all, OWNER_ID))).not.toContain("ops_status");
  });

  test("invalid config is rejected before mounting", async () => {
    const h = harness([probe("cfg", () => {})]);
    using _db = h.repos.db;
    await expect(h.manager.enable("cfg", { n: "many" })).rejects.toThrow("invalid config");
    expect(h.manager.status()[0]?.error).toContain("invalid config: n:");
  });

  test("storage enforces key, size and entry limits per plugin", async () => {
    let api!: PluginApi<{ n: number }>;
    const h = harness([probe("store", (a) => { api = a; })]);
    using _db = h.repos.db;
    await h.manager.enable("store");
    api.storage.set("k", { a: 1 });
    expect(api.storage.get("k")).toEqual({ a: 1 });
    expect(api.storage.keys()).toEqual(["k"]);
    expect(() => api.storage.set("", 1)).toThrow(PluginStorageError);
    expect(() => api.storage.set("x".repeat(201), 1)).toThrow(PluginStorageError);
    expect(() => api.storage.set("fn", () => 1)).toThrow("JSON-serializable");
    expect(() => api.storage.set("big", "x".repeat(STORAGE_LIMITS.valueBytes))).toThrow("KiB");

    const repo = (h.repos as Repos).pluginKv;
    h.repos.db.transaction(() => {
      for (let i = 1; i < STORAGE_LIMITS.entries; i++) repo.set("store", "chat:-1", `k${i}`, "1");
    })();
    expect(() => api.storage.set("one-more", 1)).toThrow(`${STORAGE_LIMITS.entries} entries`);
    api.storage.set("k", 2); // overwriting does not need a new entry
    expect(api.storage.delete("k")).toBe(true);
    expect(repo.count("other")).toBe(0);
  });

  test("http attaches vault secrets only when the owner allowed this plugin", async () => {
    let api!: PluginApi<{ n: number }>;
    const h = harness([probe("fetcher", (a) => { api = a; })]);
    using _db = h.repos.db;
    await h.manager.enable("fetcher");
    h.secrets.set({ name: "svc-token", kind: "bearer", value: "tok-123", allowedConsumers: ["plugin:fetcher"] });
    h.secrets.set({ name: "wild", kind: "bearer", value: "tok-wild", allowedConsumers: ["*"] });

    const plain = await api.http.getJson<{ auth: string | null }>(`${base}/a`);
    expect(plain.data?.auth).toBeNull();
    expect((await api.http.getJson<{ auth: string }>(`${base}/a`, { auth: { secret: "svc-token" } })).data?.auth).toBe("Bearer [redacted]");
    expect(receivedHeaders.get("authorization")).toBe("Bearer tok-123");
    const custom = await api.http.getJson<{ key: string }>(`${base}/a`, { auth: { secret: "svc-token", header: "X-Api-Key", scheme: "" } });
    expect(custom.data?.key).toBe("[redacted]");
    expect(receivedHeaders.get("x-api-key")).toBe("tok-123");
    // A text download takes a secret the same way, reports the response headers and never hands the value back.
    const text = await api.http.getText(`${base}/a`, { auth: { secret: "svc-token" } });
    expect(receivedHeaders.get("authorization")).toBe("Bearer tok-123");
    expect(text.headers.get("content-type")).toContain("json");
    expect(text.text).toContain("[redacted]");
    expect(text.text).not.toContain("tok-123");
    await expect(api.http.getText(`${base}/a`, { auth: { secret: "wild" } })).rejects.toBeInstanceOf(PluginToolError);
    // `*` covers playbooks, never plugins.
    await expect(api.http.getJson(`${base}/a`, { auth: { secret: "wild" } })).rejects.toBeInstanceOf(PluginToolError);
    const missing = await api.http.getJson(`${base}/a`, { auth: { secret: "missing" } }).catch((e: unknown) => e);
    expect((missing as Error).message).toContain("is not granted to plugin fetcher");
    expect(errorText(missing, "zh-CN")).toContain("没有授权给插件 fetcher");
  });

  test("tool grants only resolve inside the explicitly named owner tool", async () => {
    let api!: PluginApi<{ n: number }>;
    const h = harness([probe("fetcher", (plugin) => {
      api = plugin;
      for (const name of ["lookup_item", "other_tool"]) {
        api.tool(defineTool({
          name, description: "fetch fixture", schema: z.object({}), anyOf: ["chat"],
          async execute(_args, ctx) {
            return (await ctx.http.getJson(base, { auth: { secret: "tool-token" } })).data;
          },
        }));
      }
    })]);
    using _db = h.repos.db;
    await h.manager.enable("fetcher");
    h.secrets.set({ name: "tool-token", kind: "bearer_token", value: "tool-fixture-value", allowedConsumers: ["tool:lookup_item", "*"] });
    const owner = h.context(GROUP_ID, ["chat"], OWNER_ID);
    const member = h.context(GROUP_ID, ["chat"]);
    expect(await h.call("lookup_item", {}, owner)).toMatchObject({ isError: false });
    expect(receivedHeaders.get("authorization")).toBe("Bearer tool-fixture-value");
    expect(await h.call("lookup_item", {}, member)).toMatchObject({ isError: true });
    expect(await h.call("other_tool", {}, owner)).toMatchObject({ isError: true });
    await expect(api.http.getJson(base, { auth: { secret: "tool-token" } })).rejects.toBeInstanceOf(PluginToolError);
    await h.manager.disposeAll();
  });

  test("a slow tool is stopped at its timeout and its signal aborts", async () => {
    let signal: AbortSignal | undefined;
    const h = harness([probe("slow", (api) => api.tool(defineTool({
      name: "slow_tool",
      description: "never finishes",
      schema: z.object({}),
      anyOf: ["chat"],
      timeoutMs: 1_000,
      execute: (_args, ctx) => {
        signal = ctx.signal;
        return new Promise(() => {});
      },
    })))]);
    using _db = h.repos.db;
    await h.manager.enable("slow");
    const result = await h.call("slow_tool", {}, h.context(GROUP_ID, ["chat"]));
    expect(result).toMatchObject({ isError: true });
    expect(result.content).toContain("did not finish within 1 seconds");
    expect(signal?.aborted).toBe(true);
  });

  test("the core ships no plugin of its own, and nothing a plugin declares turns it on", async () => {
    const repos = freshRepos();
    using _db = repos.db;
    expect(createPluginManager(createKernel({}, silentLog), silentLog).definitions()).toEqual([]);
    const manager = createPluginManager(createKernel({}, silentLog), silentLog, [toPluginDefinition(chatNotes)]);
    expect(manager.definitions().map((d) => d.id)).toEqual(["chat-notes"]);
    expect((await manager.startDefaults()).map((status) => status.active)).toEqual([false]);
    expect(manager.status().find((s) => s.id === "chat-notes")).toMatchObject({ kind: "extension", enabled: false, version: "1.0.0" });
  });

  test("the facade refuses whatever the plugin's permissions do not cover", async () => {
    let api!: PluginApi<{ n: number }>;
    const narrow = { tools: ["ok_tool"], storage: ["chat"], network: ["api.example.com", "*.example.org"], secrets: ["bearer"] };
    const h = harness([probe("narrow", (a) => {
      api = a;
      a.tool(defineTool({
        name: "ok_tool", description: "uses chat storage", schema: z.object({}), anyOf: ["chat"],
        async execute(_args, ctx) {
          ctx.storage.set("seen", true);
          return { seen: ctx.storage.get("seen") };
        },
      }));
    }, narrow)]);
    using _db = h.repos.db;
    // The tier follows what is asked for: secrets make a plugin elevated whatever it declares.
    expect(await h.manager.enable("narrow")).toMatchObject({ risk: "elevated", active: true });
    expect(h.manager.definitions()[0]?.permissions).toEqual({
      channel: [], tools: ["ok_tool"], storage: ["chat"], network: ["*.example.org", "api.example.com"], secrets: ["bearer"], automation: [],
    });
    expect((await h.call("ok_tool", {}, h.context(GROUP_ID, ["chat"]))).content).toBe('{"seen":true}');

    expect(() => api.tool(echoTool("demo_echo"))).toThrow(PluginPermissionError);
    expect(() => api.playbook(demoPlaybook)).toThrow('no "automation" permission for playbook:demo-watch');
    expect(() => api.every(60_000, () => {})).toThrow('no "automation" permission for interval');
    expect(() => api.storage.get("k")).toThrow('no "storage" permission for plugin');
    expect(() => api.channel({} as never)).toThrow("invalid channel platform");
    expect(() => api.channel({ platform: "telegram" } as never)).toThrow('no "channel" permission for telegram');
    expect(h.tools.has("demo_echo")).toBe(false);
    expect(h.repos.pluginKv.count("narrow")).toBe(1);

    // Network: only the named host and subdomains of the wildcard; nothing is sent elsewhere.
    receivedHeaders = new Headers();
    await expect(api.http.getJson(`${base}/a`)).rejects.toThrow('no "network" permission for 127.0.0.1');
    await expect(api.http.getText("https://example.org/")).rejects.toBeInstanceOf(PluginPermissionError);
    await expect(api.http.head("https://evil.test/")).rejects.toBeInstanceOf(PluginPermissionError);
    expect([...receivedHeaders.keys()]).toEqual([]);

    // Secrets: the kind must be granted too, and a denial reads like any other.
    h.secrets.set({ name: "basic-login", kind: "basic", value: "user:fixture-pass", allowedConsumers: ["plugin:narrow"] });
    h.secrets.set({ name: "api-token", kind: "bearer", value: "fixture-bearer", allowedConsumers: ["plugin:narrow"] });
    expect(api.secrets).toMatchObject({ consumer: "plugin:narrow" });
    expect(api.secrets.has("api-token")).toBe(true);
    expect(api.secrets.has("basic-login")).toBe(false);
    expect(api.secrets.has("missing")).toBe(false);
    expect(Object.keys(api.secrets).sort()).toEqual(["consumer", "has"]);
    await h.manager.disposeAll();
  });

  test("a secret of a kind the plugin did not ask for is never attached", async () => {
    let api!: PluginApi<{ n: number }>;
    const h = harness([probe("kinds", (a) => { api = a; }, { network: ["*"], secrets: ["bearer"] })]);
    using _db = h.repos.db;
    await h.manager.enable("kinds");
    h.secrets.set({ name: "basic-login", kind: "basic", value: "user:fixture-pass", allowedConsumers: ["plugin:kinds"] });
    h.secrets.set({ name: "api-token", kind: "bearer", value: "fixture-bearer", allowedConsumers: ["plugin:kinds"] });
    receivedHeaders = new Headers();
    await expect(api.http.getJson(base, { auth: { secret: "basic-login" } })).rejects.toThrow("is not granted to plugin kinds");
    expect(receivedHeaders.get("authorization")).toBeNull();
    await api.http.getJson(base, { auth: { secret: "api-token" } });
    expect(receivedHeaders.get("authorization")).toBe("Bearer fixture-bearer");
  });
});

test("web toolkit extracts own fields, preserves null, and formats an instant in the selected zone", async () => {
  const h = harness([webToolkit]);
  using _db = h.repos.db;
  expect((await h.manager.enable(webToolkit.id)).risk).toBe("safe");
  const caller = h.context(GROUP_ID, ["chat"]);
  for (const [path, value] of [["items.0.v", { found: true, value: null }], ["items.1", { found: false }], ["constructor", { found: false }]]) {
    expect(JSON.parse((await h.call("json_extract", { json: '{"items":[{"v":null}]}', path }, caller)).content)).toEqual(value);
  }
  expect((await h.call("timezone_format", { timestamp: 0, timeZone: "Asia/Taipei" }, caller)).content).toContain("08:00:00");
  expect((await h.call("timezone_format", { timestamp: 0, timeZone: "No/Such" }, caller)).isError).toBe(true);
  await h.manager.disposeAll();
});

test("reload and disable stop new calls, drain admitted tools, then dispose each generation once", async () => {
  const entered = Promise.withResolvers<void>();
  let release = Promise.withResolvers<void>();
  let holdMount = Promise.withResolvers<void>();
  let disposed = 0;
  const h = harness([probe("lifecycle", async api => {
    api.onDispose(() => { disposed++; });
    api.tool({ ...echoTool("held_call"), async execute() { entered.resolve(); await release.promise; return "ok"; } });
    await holdMount.promise;
  })]);
  using _db = h.repos.db;
  const state = () => h.manager.status()[0]!;
  const caller = h.context(GROUP_ID, ["chat"]);
  const mounting = h.manager.enable("lifecycle");
  await tick();
  expect(state()).toMatchObject({ state: "mounting", generation: 0 });
  expect(h.tools.visibleNames(caller)).toEqual([]);
  holdMount.resolve();
  expect(await mounting).toMatchObject({ state: "active", generation: 1 });
  const held = h.call("held_call", {}, caller);
  await entered.promise;
  holdMount = Promise.withResolvers<void>();
  const reload = h.manager.reload("lifecycle");
  await tick();
  expect(state()).toMatchObject({ state: "reloading", generation: 1 });
  expect((await h.call("held_call", {}, caller)).isError).toBe(true);
  expect(disposed).toBe(0);
  release.resolve();
  await held;
  holdMount.resolve();
  expect(await reload).toMatchObject({ state: "active", generation: 2 });
  release = Promise.withResolvers<void>();
  const finalCall = h.call("held_call", {}, caller);
  const disabling = h.manager.disable("lifecycle");
  await tick();
  expect(state().state).toBe("draining");
  expect(disposed).toBe(1);
  release.resolve();
  await finalCall;
  expect(await disabling).toMatchObject({ state: "disabled", generation: 2, active: false, lastStoppedAt: expect.any(Number) });
  expect(disposed).toBe(2);
});

test("playbook analysis accepts one bounded planner call per analysis stage", async () => {
  const request = { messages: [{ role: "user" as const, content: "Summarize" }] };
  const h = harness([probe("bounded", api => api.playbook({
    ...demoPlaybook,
    async collect(ctx) {
      await expect(ctx.analysis(request)).rejects.toThrow("Invalid playbook analysis");
      return { collected: null, coverageGaps: [] };
    },
    async analyze(ctx) {
      await expect(ctx.analysis({ ...request, maxIterations: 16 })).rejects.toThrow("Invalid playbook analysis");
      await ctx.analysis(request);
      await expect(ctx.analysis(request)).rejects.toThrow("Invalid playbook analysis");
    },
  }))]);
  using _db = h.repos.db;
  await h.manager.enable("bounded");
  const { job, deps } = playbookFixture(h);
  const llm = new FakeLlm(() => ({ text: "summary" }));
  expect((await new PlaybookRunner({ ...deps, llm }).run(job)).status).toBe("skipped");
  expect(llm.calls).toMatchObject([{ slot: "planner", sessionKey: `playbook:${job.id}` }]);
  await h.manager.disposeAll();
});

test("a plugin tool shows images to a model that can see them, recognised by content and within the caps", async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const seen: Array<{ offered: boolean; remaining?: number; attached: boolean[]; late?: boolean }> = [];
  let kept: { attach(bytes: Uint8Array): number | false; remaining: number } | undefined;
  const numbers: number[] = [];
  // A subclass that answers for its own length does not get past the size cap.
  class Lying extends Uint8Array { override get byteLength() { return 12; } }
  const lying = new Lying(4 * 1024 * 1024 + 1);
  lying.set(png);
  const plugin = probe("demo", (api) => {
    api.tool(defineTool({
      name: "demo_echo", description: "pictures", schema: z.object({ n: z.number().int().default(1) }), anyOf: ["chat"],
      execute: async ({ n }, ctx) => {
        const attached: boolean[] = [];
        // Not an image, too large, then real ones up to the cap.
        if (ctx.images) attached.push(!!ctx.images.attach(new TextEncoder().encode("<svg onload=x>")), !!ctx.images.attach(new Uint8Array(4 * 1024 * 1024 + 1)), !!ctx.images.attach(lying));
        for (let i = 0; i < n && ctx.images; i++) { const at = ctx.images.attach(png); attached.push(!!at); if (at) numbers.push(at); }
        seen.push({ offered: !!ctx.images, remaining: ctx.images?.remaining, attached });
        kept = ctx.images;
        return { shown: attached.filter(Boolean).length };
      },
    }));
  });
  const h = harness([plugin]);
  using _db = h.repos.db;
  await h.manager.enable("demo");
  const ctx = h.context(GROUP_ID, ["chat"]);

  // No chat model that sees images: nothing is offered, the tool still answers.
  expect(await h.call("demo_echo", {}, ctx)).toMatchObject({ isError: false });
  expect(seen.pop()).toEqual({ offered: false, remaining: undefined, attached: [] });

  h.repos.providers.upsert({ id: "test", protocol: "openai", baseUrl: "https://llm.example", apiKey: "mock", extraHeaders: {}, enabled: true });
  h.repos.providers.assignSlot({ slot: "chat", providerId: "test", modelId: "gpt-4o", temperature: 0.5, maxTokens: 100, timeoutMs: 5000 });
  const shown = await h.call("demo_echo", { n: 6 }, ctx);
  expect(seen.pop()).toEqual({ offered: true, remaining: 0, attached: [false, false, false, true, true, true, true, false, false] });
  expect(numbers.splice(0)).toEqual([1, 2, 3, 4]);
  expect(shown.images).toEqual(Array(4).fill({ type: "image", mimeType: "image/png", base64: Buffer.from(png).toString("base64") }));
  expect(shown.content).toContain('"shown":4');
  expect(shown.content).not.toContain(Buffer.from(png).toString("base64"));
  // A handle kept after the call attaches nothing.
  expect(kept!.attach(png)).toBe(false);
  expect(kept!.remaining).toBe(0);

  // The turn's own cap, and a scheduled job, come first.
  expect((await h.call("demo_echo", { n: 3 }, { ...ctx, limits: { remainingImages: 1 } })).images).toHaveLength(1);
  // The number is the one the agent loop writes: seven images came before this one.
  expect(numbers.splice(0)).toEqual([8]);
  expect((await h.call("demo_echo", { n: 3 }, { ...ctx, limits: { remainingImages: 0 } })).images).toBeUndefined();
  expect((await h.call("demo_echo", { n: 1 }, { ...ctx, job: { id: "j", title: "" } })).images).toBeUndefined();
  expect(seen.pop()!.offered).toBe(false);
  await h.manager.disposeAll();
});
