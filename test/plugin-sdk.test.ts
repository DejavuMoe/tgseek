import { afterAll, describe, expect, test } from "bun:test";
import { z } from "zod";
import chatNotes from "../examples/plugins/chat-notes";
import type { AppConfig } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import type { Repos } from "../src/db/repo";
import { createKernel, PluginManager } from "../src/kernel";
import { PlaybookRegistry, type AnyPlaybookDefinition } from "../src/playbooks";
import { createPluginManager } from "../src/plugins";
import { CAPABILITIES, scopeForChat, type Capability } from "../src/scope";
import {
  definePlugin,
  defineTool,
  PluginStorageError,
  PluginToolError,
  type AnyExtensionPlugin,
  type PluginApi,
} from "../src/sdk";
import { STORAGE_LIMITS, toPluginDefinition } from "../src/sdk/runtime";
import { SecretsVault } from "../src/secrets/vault";
import { ToolExecutor } from "../src/tools/executor";
import type { ToolContext } from "../src/tools/types";
import { isPublicIp } from "../src/web/ssrf";
import { TaskTracker } from "../src/util/tasks";
import { freshRepos, GROUP_ID, makePort, makeServices, OWNER_ID, silentLog } from "./helpers";

const ENCRYPTION_KEY = "plugin-sdk-test-key-0123456789abcdef";
const OTHER_GROUP = -100456;
const allowLocal = (ip: string) => ip === "127.0.0.1" || isPublicIp(ip);
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    return Response.json({ auth: req.headers.get("authorization"), key: req.headers.get("x-api-key") });
  },
});
afterAll(() => server.stop(true));
const base = `http://127.0.0.1:${server.port}`;

function harness(plugins: AnyExtensionPlugin[]) {
  const repos = freshRepos();
  const tools = new ToolExecutor([], silentLog);
  const playbooks = new PlaybookRegistry();
  const secrets = new SecretsVault(repos.secrets, { encryptionKey: ENCRYPTION_KEY });
  const http = new ReadOnlyHttpClient({ isAllowedIp: allowLocal });
  const ctx = createKernel(
    { repos, tools, playbooks, secrets, http, tasks: new TaskTracker(), log: silentLog, appConfig: { timeZone: "Asia/Taipei" } as AppConfig },
    silentLog,
  );
  const manager = new PluginManager(ctx, plugins.map(toPluginDefinition), silentLog);
  const services = makeServices(repos, makePort(repos).port);
  const call = (name: string, args: Record<string, unknown>, context: ToolContext) =>
    tools.execute({ id: "t", name, argumentsJson: JSON.stringify(args) }, context);
  const context = (chatId: number, caps: readonly Capability[], userId = 7): ToolContext => ({
    caller: { id: userId, displayName: `u${userId}`, isOwner: userId === OWNER_ID, caps: new Set(caps) },
    scope: scopeForChat({ id: chatId, type: chatId > 0 ? "private" : "supergroup" }),
    chatTitle: `chat ${chatId}`,
    isOwnerDm: userId === OWNER_ID && chatId === OWNER_ID,
    services,
    log: silentLog,
  });
  return { repos, tools, playbooks, secrets, manager, call, context };
}

/** A plugin that hands its `PluginApi` to the test. */
function probe(id: string, setup: (api: PluginApi<{ n: number }>) => void, defaultEnabled = false) {
  return definePlugin({
    id,
    name: id,
    description: "probe",
    version: "0.0.1",
    defaultEnabled,
    config: z.object({ n: z.number().int().default(1) }),
    setup,
  });
}

const echoTool = (name: string, anyOf: [Capability, ...Capability[]] = ["chat"]) =>
  defineTool({ name, description: "echo", schema: z.object({ q: z.string().default("") }), anyOf, execute: async ({ q }) => ({ q }) });

const demoPlaybook: AnyPlaybookDefinition = {
  id: "demo-watch",
  title: "Demo",
  description: "demo",
  schemaVersion: 1,
  paramsSchema: z.object({}),
  stateSchema: z.object({}),
  collect: async () => ({ collected: null, coverageGaps: [] }),
  render: () => ({ outcome: "skipped", summary: "", nextState: {} }),
};

describe("extension plugins", () => {
  test("tools run through the executor with trusted, chat-scoped storage", async () => {
    const h = harness([chatNotes]);
    using _db = h.repos.db;
    const status = await h.manager.enable("chat-notes", { maxNotes: 2 });
    expect(status).toMatchObject({ kind: "extension", version: "1.0.0", active: true, contributes: { tools: ["notes_add", "notes_list", "notes_clear"] } });

    const group = h.context(GROUP_ID, ["chat"]);
    for (const text of ["a", "b", "c"]) expect((await h.call("notes_add", { text }, group)).isError).toBe(false);
    const listed = JSON.parse((await h.call("notes_list", {}, group)).content);
    expect(listed.notes.map((n: { text: string }) => n.text)).toEqual(["c", "b"]); // maxNotes from config

    // Another chat sees nothing, even with the same plugin and key.
    expect(JSON.parse((await h.call("notes_list", {}, h.context(OTHER_GROUP, ["chat"]))).content).total).toBe(0);

    // RBAC: no capability, no tool; `notes_clear` needs `mod`.
    expect((await h.call("notes_list", {}, h.context(GROUP_ID, []))).content).toContain("不存在或当前用户无权使用");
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
    expect(h.manager.status()[0]?.contributes).toEqual({ tools: ["demo_echo"], playbooks: ["demo-watch"], intervals: 1 });

    await h.manager.disable("demo");
    expect(h.tools.has("demo_echo")).toBe(false);
    expect(h.playbooks.get("demo-watch")).toBeUndefined();
    expect(seen?.aborted).toBe(true);
    expect(disposed).toBe(1);
    expect(h.manager.status()[0]?.contributes).toEqual({ tools: [], playbooks: [], intervals: 0 });

    await h.manager.enable("demo");
    await h.manager.reload("demo", { n: 2 });
    expect(h.tools.has("demo_echo")).toBe(true);
    expect(disposed).toBe(2);
    await h.manager.disable("demo");
  });

  test("unsafe declarations abort the mount and leave nothing registered", async () => {
    const cases: Array<[string, (api: PluginApi<{ n: number }>) => void, string]> = [
      ["bad-name", (api) => { api.tool(echoTool("ok_tool")); api.tool(echoTool("sys_shadow")); }, "invalid name"],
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
    const h = harness([probe("first", (api) => api.tool(echoTool("shared_tool"))), probe("second", (api) => api.tool(echoTool("shared_tool")))]);
    using _db = h.repos.db;
    await h.manager.enable("first");
    await expect(h.manager.enable("second")).rejects.toThrow("duplicate tool name");
    expect(() => toPluginDefinition(probe("Not Valid", () => {}))).toThrow("invalid extension plugin id");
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
    h.secrets.set({ name: "svc-token", kind: "bearer", value: "tok-123", allowedPlaybooks: ["plugin:fetcher"] });
    h.secrets.set({ name: "wild", kind: "bearer", value: "tok-wild", allowedPlaybooks: ["*"] });

    const plain = await api.http.getJson<{ auth: string | null }>(`${base}/a`);
    expect(plain.data?.auth).toBeNull();
    expect((await api.http.getJson<{ auth: string }>(`${base}/a`, { auth: { secret: "svc-token" } })).data?.auth).toBe("Bearer tok-123");
    const custom = await api.http.getJson<{ key: string }>(`${base}/a`, { auth: { secret: "svc-token", header: "X-Api-Key", scheme: "" } });
    expect(custom.data?.key).toBe("tok-123");
    // `*` covers playbooks, never plugins.
    await expect(api.http.getJson(`${base}/a`, { auth: { secret: "wild" } })).rejects.toBeInstanceOf(PluginToolError);
    await expect(api.http.getJson(`${base}/a`, { auth: { secret: "missing" } })).rejects.toThrow("没有授权给插件 fetcher");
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
    expect(result.content).toContain("超过 1 秒");
    expect(signal?.aborted).toBe(true);
  });

  test("the manifest mounts extensions right after playbooks-builtin", () => {
    const repos = freshRepos();
    using _db = repos.db;
    const manager = createPluginManager(createKernel({}, silentLog), silentLog, [], [chatNotes]);
    expect(manager.definitions().map((d) => d.id)).toEqual(["playbooks-builtin", "chat-notes", "channel-telegram", "web-admin"]);
    expect(manager.status().find((s) => s.id === "chat-notes")).toMatchObject({ kind: "extension", enabled: false, version: "1.0.0" });
  });
});
