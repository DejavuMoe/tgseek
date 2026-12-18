import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ChannelDriverRegistry } from "../src/channels/drivers";
import { ChannelManager } from "../src/channels/manager";
import { ChannelRegistry } from "../src/channels/registry";
import type { AppConfig } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import { createKernel } from "../src/kernel";
import { PlaybookRegistry } from "../src/playbooks";
import { createPluginManager, MarketplaceService, OFFICIAL_SOURCE, PluginEngine, registerHostVirtualModules } from "../src/plugins";
import { PluginHooks } from "../src/plugins/hooks";
import { PluginLlmGateway } from "../src/plugins/host";
import { PluginScopes } from "../src/plugins/scopes";
import { defineChannelDriver, definePlugin, PluginHttpError, PluginStorageError as HostStorageError, PluginToolError, type PluginApi, type ChannelInstanceContext } from "../src/sdk";
import * as contract from "../src/sdk/contract";
import { PluginStorageError } from "../src/sdk/contract/errors";
import { playbookToolRunner } from "../src/sdk/contract/playbook";
import { toPluginDefinition } from "../src/sdk/runtime";
import { createTestHost, TEST_CHAT } from "../src/sdk/testing";
import { SecretsVault } from "../src/secrets/vault";
import { SkillManager } from "../src/skills/manager";
import { ToolExecutor } from "../src/tools/executor";
import { TaskTracker } from "../src/util/tasks";
import { FakeLlm, freshRepos, logLines, makePort, silentLog, TEST_KEY } from "./helpers";
import { manifestOf, pluginPackage, sha256Of } from "./plugin-bundles";

registerHostVirtualModules();
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

const meta = { id: "demo", name: "Demo", description: "Test plugin", version: "1.0.0" };
const settings = z.object({ port: z.string().transform(Number), label: z.string().default("default") });

function world() {
  const dataDir = mkdtempSync(join(tmpdir(), "du80-"));
  const repos = freshRepos();
  cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }), () => repos.db.close());
  const channels = new ChannelRegistry(silentLog);
  const drivers = new ChannelDriverRegistry(channels, repos.channels);
  const instances = new ChannelManager({ channels, drivers, repo: repos.channels });
  const served = new Map<string, string>();
  const http = new ReadOnlyHttpClient({
    lookup: async () => ["93.184.216.34"],
    fetchImpl: (async (url: URL) => new Response(served.get(url.href))) as unknown as typeof fetch,
  });
  const scopes = new PluginScopes(repos.pluginScopes);
  const hooks = new PluginHooks({ scopes, log: silentLog });
  const { port, fake } = makePort(repos);
  const llm = new PluginLlmGateway({ ...repos, llm: new FakeLlm(() => ({ text: "ok" })), timeZone: "UTC" });
  const ctx = createKernel({
    pluginHost: { scopes, hooks, port, llm },
    repos, channels, channelDrivers: drivers, http, log: silentLog, playbooks: new PlaybookRegistry(),
    tasks: new TaskTracker(), tools: new ToolExecutor([], silentLog), appConfig: { timeZone: "UTC" } as AppConfig,
    secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
  }, silentLog);
  const manager = createPluginManager(ctx, silentLog);
  cleanup.push(() => drivers.stopAll(), () => manager.disposeAll());
  const engine = new PluginEngine({ dataDir, repos, manager, coreVersion: "1.0.0" });
  const skills = new SkillManager({ repo: repos.skills, dataDir, log: silentLog });
  const market = new MarketplaceService(repos.settings, http, engine, silentLog, { skills, coreVersion: "1.0.0" });
  const install = (pkg = pluginPackage()) => engine.install(pkg, {
    approval: { approved: true, permissionsHash: engine.preview(engine.parseManifest(pkg.manifest)).permissionsHash },
  });
  return { install, repos, instances, channels, manager, engine, skills, market, served, http, llm, fake };
}

function channelPlugin(wait = Promise.resolve(), cleanup?: (ctx: ChannelInstanceContext) => Promise<void>) {
  const entered = Promise.withResolvers<AbortSignal>();
  const contexts: ChannelInstanceContext[] = [];
  const events: unknown[] = [];
  const plugin = definePlugin({
    ...meta, permissions: { channel: ["echo"], storage: ["plugin"] },
    setup(api) {
      api.channel(defineChannelDriver({
        ...meta, platform: "echo", instanceConfigSchema: settings,
        capabilities: {
          richFormat: "plain", maxMessageLength: 1000, supportsThreads: false, supportsEdit: false,
          supportsDelete: false, supportsFiles: false, supportsTyping: false, supportsButtons: false, supportsModeration: false,
        },
        async createInstance(ctx) {
          contexts.push(ctx);
          entered.resolve(ctx.signal);
          await wait;
          return {
            port: { identity: { platform: "echo", id: "bot", name: "Bot" }, async send() { return "1"; } },
            async start() { events.push(ctx.config); },
            async stop() { events.push(ctx.signal.aborted); await cleanup?.(ctx); },
          };
        },
      }));
    },
  });
  return { plugin, entered, events, contexts };
}

const instance = { id: "echo1", name: "Echo", platform: "echo", config: { port: "42" }, enabled: true };

const endpoint = "https://demo.example/data";

test("the SDK entry exports the storage and button limits", () => {
  expect(contract.BUTTONS_PER_ROW).toBe(8);
  expect(contract.STORAGE_KEY_CHARS).toBe(200);
});

for (const mock of [false, true]) {
  const label = mock ? "mock" : "runtime";
  const StorageError = mock ? PluginStorageError : HostStorageError;
  const HttpError = mock ? contract.PluginHttpError : PluginHttpError;
  const ToolError = mock ? contract.PluginToolError : PluginToolError;

  test(`${label} allows a final storage flush and logs only until async disposal finishes`, async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const flushed: unknown[] = [];
    let api!: PluginApi;
    const plugin = definePlugin({
      ...meta, permissions: { storage: ["plugin"], network: ["demo.example"], automation: ["notify", "llm"] },
      setup(current) {
        api = current;
        api.onDispose(async () => {
          entered.resolve();
          await release.promise;
          api.storage.set("final", "saved");
          flushed.push(api.storage.get("final"));
          api.log.warn("du80 final plugin log");
        });
      },
    });
    const w = world();
    const host = mock ? await createTestHost(plugin, { http: () => "ok", llm: () => "ok" }) : undefined;
    if (!host) {
      w.manager.define(toPluginDefinition(plugin));
      await w.manager.enable("demo");
    }
    const start = logLines.length;
    const stopping = host ? host.stop() : w.manager.disable("demo");
    await entered.promise;
    try {
      await expect(api.http.getText(endpoint)).rejects.toBeInstanceOf(HttpError);
      await expect(api.llm.generate({ purpose: "test", messages: [{ role: "user", content: "hi" }] })).rejects.toBeInstanceOf(ToolError);
      expect(await api.notify.sendMarkdown(TEST_CHAT, "hi")).toBe(false);
      expect(() => api.onDispose(() => {})).toThrow(ToolError);
    } finally {
      release.resolve();
      await stopping;
    }
    expect(flushed).toEqual(["saved"]);
    expect(host ? host.storage().get("final") : JSON.parse(w.repos.pluginKv.get("demo", "", "final")!)).toBe("saved");
    api.log.warn("du80 late plugin log");
    const logs = host ? host.logs.map((entry) => entry.message) : logLines.slice(start).map((line) => JSON.parse(line).msg);
    expect(logs).toContain("du80 final plugin log");
    expect(logs).not.toContain("du80 late plugin log");
    const { set, get, keys, delete: remove } = api.storage;
    for (const call of [() => set("final", 0), () => get("final"), () => keys(), () => remove("final")]) expect(call).toThrow(StorageError);
    for (const call of [() => api.http.getText(endpoint), () => api.http.getJson(endpoint), () => api.http.head(endpoint), () => api.http.graphql(endpoint, "{ ok }")]) {
      await expect(call()).rejects.toBeInstanceOf(HttpError);
    }
    if (host) {
      expect(host.requests).toHaveLength(0);
      expect(host.llmCalls).toHaveLength(0);
    }
  });

  test(`${label} lets adapter.stop flush after abort and then closes its handles`, async () => {
    const w = world();
    const start = logLines.length;
    const flushed: unknown[] = [];
    const { plugin, contexts } = channelPlugin(Promise.resolve(), async (ctx) => {
      await Promise.resolve();
      flushed.push(ctx.signal.aborted);
      ctx.storage.set("last", "done");
      flushed.push(ctx.storage.get("last"));
      ctx.log.warn("du80 final channel log");
    });
    const host = mock ? await createTestHost(plugin) : undefined;
    if (host) {
      const channel = await host.channel({ config: instance.config });
      await channel.stop();
    } else {
      await w.channels.startAll(() => undefined);
      w.manager.define(toPluginDefinition(plugin));
      await w.manager.enable("demo");
      await w.instances.create(instance);
      await w.manager.disable("demo");
    }
    expect(flushed).toEqual([true, "done"]);
    const ctx = contexts[0]!;
    ctx.log.warn("du80 late channel log");
    const logs = host ? host.logs.map((entry) => entry.message) : logLines.slice(start).map((line) => JSON.parse(line).msg);
    expect(logs).toContain("du80 final channel log");
    expect(logs).not.toContain("du80 late channel log");
    expect(() => ctx.storage.get("last")).toThrow(StorageError);
    expect(() => ctx.storage.set("last", "late")).toThrow(StorageError);
    await expect(ctx.http.fetch(endpoint)).rejects.toBeInstanceOf(HttpError);
    await host?.stop();
  });
}

test("mock closes handles even when one cleanup fails and drops a late HTTP result", async () => {
  let api!: PluginApi;
  const response = Promise.withResolvers<string>();
  const entered = Promise.withResolvers<void>();
  const host = await createTestHost(definePlugin({
    ...meta, permissions: { storage: ["plugin"], network: ["demo.example"] },
    setup(current) {
      api = current;
      api.onDispose(async () => {
        await Promise.resolve();
        api.storage.set("flushed", true);
      });
      api.onDispose(() => { throw Error("cleanup failed"); });
    },
  }), { http: () => { entered.resolve(); return response.promise; } });
  const request = api.http.getJson(endpoint);
  await entered.promise;
  await expect(host.stop()).rejects.toThrow("cleanup failed");
  response.resolve("{}");
  await expect(request).rejects.toBeInstanceOf(contract.PluginHttpError);
  expect(host.storage().get("flushed")).toBe(true);
  expect(() => api.storage.keys()).toThrow(PluginStorageError);
});

async function mounted() {
  const w = world();
  const mounts: PluginApi[] = [];
  w.served.set(endpoint, '{"data":{"ok":true}}');
  w.manager.define(toPluginDefinition(definePlugin({
    ...meta, permissions: {
      storage: ["plugin"], network: ["demo.example"], automation: ["llm", "notify", "interval", "webhook"],
    },
    setup(api) {
      mounts.push(api);
      api.storage.set("saved", mounts.length);
    },
  })));
  await w.manager.enable("demo");
  return { ...w, mounts, api: mounts[0]! };
}

for (const operation of ["disable", "reload"] as const) {
  test(`retained storage cannot read or change keys after ${operation}`, async () => {
    const { api, repos, manager, mounts } = await mounted();
    const { get, set, delete: remove, keys } = api.storage;
    expect(get("saved")).toBe(1);
    await manager[operation]("demo");
    for (const call of [() => set("saved", 0), () => get("saved"), () => remove("saved"), () => keys()]) {
      expect(call).toThrow(HostStorageError);
    }
    expect(repos.pluginKv.get("demo", "", "saved")).toBe(String(mounts.length));
    if (operation === "reload") expect(mounts[1]!.storage.get("saved")).toBe(2);
  });

  test(`retained HTTP refuses every method before transport after ${operation}`, async () => {
    const { api, manager, http, mounts } = await mounted();
    const { getText, getJson, head, graphql } = api.http;
    expect((await getText(endpoint)).ok).toBe(true);
    await manager[operation]("demo");
    const bytes = spyOn(http, "getBytes");
    const json = spyOn(http, "requestJson");
    const graph = spyOn(http, "graphqlQuery");
    for (const call of [() => getText(endpoint), () => getJson(endpoint), () => head(endpoint), () => graphql(endpoint, "{ ok }")]) {
      await expect(call()).rejects.toBeInstanceOf(PluginHttpError);
    }
    expect(bytes).not.toHaveBeenCalled();
    expect(json).not.toHaveBeenCalled();
    expect(graph).not.toHaveBeenCalled();
    if (operation === "reload") expect((await mounts[1]!.http.getJson(endpoint)).ok).toBe(true);
  });

  test(`retained facade refuses model, chat, secret and registration access after ${operation}`, async () => {
    const { api, manager, llm, fake } = await mounted();
    await manager[operation]("demo");
    const generate = spyOn(llm, "generate");
    const budget = spyOn(llm, "budget");
    await expect(api.llm.generate({ purpose: "test", messages: [{ role: "user", content: "hi" }] })).rejects.toBeInstanceOf(PluginToolError);
    expect(await api.notify.sendMarkdown(TEST_CHAT, "hi")).toBe(false);
    expect(api.goals.emitWebhook("test", "")).toBe(0);
    expect(fake.calls).toHaveLength(0);
    expect(() => api.llm.budget()).toThrow(PluginToolError);
    expect(generate).not.toHaveBeenCalled();
    expect(budget).not.toHaveBeenCalled();
    expect(() => api.conversations.list()).toThrow(PluginToolError);
    expect(api.conversations.isEnabled(TEST_CHAT)).toBe(false);
    expect(() => api.secrets.has("key")).toThrow(PluginToolError);
    expect(() => api.on("action", () => {})).toThrow(PluginToolError);
    expect(() => api.every(60_000, () => {})).toThrow(PluginToolError);
    expect(() => api.webhook(() => new Response())).toThrow(PluginToolError);
    expect(() => api.onDispose(() => {})).toThrow(PluginToolError);
  });
}

test("a failed setup closes its handles while allowing initialization", async () => {
  const { manager, served } = world();
  served.set(endpoint, "ready");
  let kept!: PluginApi;
  manager.define(toPluginDefinition(definePlugin({
    ...meta, permissions: { network: ["demo.example"], storage: ["plugin"] },
    async setup(api) {
      kept = api;
      api.storage.set("test", (await api.http.getText(endpoint)).text);
      expect(api.storage.get("test")).toBe("ready");
      throw Error("setup failed");
    },
  })));
  await expect(manager.enable("demo")).rejects.toThrow("setup failed");
  expect(() => kept.storage.keys()).toThrow(HostStorageError);
  await expect(kept.http.head(endpoint)).rejects.toBeInstanceOf(PluginHttpError);
});

test("in-flight HTTP combines caller and mount cancellation and refuses late data", async () => {
  const { manager, http, api } = await mounted();
  const entered = Promise.withResolvers<AbortSignal | undefined>();
  const release = Promise.withResolvers<void>();
  const original = http.getBytes.bind(http);
  spyOn(http, "getBytes").mockImplementation(async (input) => {
    const result = await original(input);
    entered.resolve(input.signal);
    await release.promise;
    return result;
  });
  const caller = new AbortController();
  const request = api.http.getText(endpoint, { signal: caller.signal });
  const signal = await entered.promise;
  await manager.disable("demo");
  release.resolve();
  expect(caller.signal.aborted).toBe(false);
  expect(signal?.aborted).toBe(true);
  await expect(request).rejects.toBeInstanceOf(PluginHttpError);
});

test("retained channel instance cannot use host services after restart or disable", async () => {
  const { manager, instances, channels } = world();
  const { plugin, contexts } = channelPlugin();
  await channels.startAll(() => undefined);
  manager.define(toPluginDefinition(plugin));
  await manager.enable("demo");
  await instances.create(instance);
  await instances.restart(instance.id);
  await manager.disable("demo");
  expect(contexts).toHaveLength(2);
  for (const ctx of contexts) {
    expect(ctx.signal.aborted).toBe(true);
    expect(() => ctx.storage.keys()).toThrow(HostStorageError);
    expect(() => ctx.secrets.resolve("key")).toThrow(PluginToolError);
    expect(() => ctx.secrets.has("key")).toThrow(PluginToolError);
    expect(() => ctx.actions.lookup("token")).toThrow(PluginToolError);
    expect(() => ctx.verification.isPending(TEST_CHAT, "7")).toThrow(PluginToolError);
    await expect(ctx.http.fetch(endpoint)).rejects.toBeInstanceOf(PluginHttpError);
    expect(() => ctx.ws.connect("wss://demo.example")).toThrow(PluginToolError);
  }
});

test("DU80-01 disposal aborts pending creation and discards the late adapter", async () => {
  const { manager, instances, channels, repos } = world();
  const release = Promise.withResolvers<void>();
  const { plugin, entered, events } = channelPlugin(release.promise);
  await channels.startAll(() => undefined);
  manager.define(toPluginDefinition(plugin));
  await manager.enable("demo");
  repos.channels.create({ ...instance, pluginId: "demo" });
  const starting = instances.restart(instance.id);
  const signal = await entered.promise;
  await manager.disable("demo");
  const aborted = signal.aborted;
  release.resolve();
  await starting;
  expect(aborted).toBe(true);
  expect(events).toEqual([true]);
  expect(channels.get(instance.id)).toBeUndefined();
});

for (const failRestore of [false, true]) {
  test(`DU80-02 manifest failure, reverse mount fails = ${failRestore}`, async () => {
    const { install, engine, repos, manager } = world();
    const old = pluginPackage({ setup: failRestore ? 'if (seen.events.length > 1) throw Error("remount failed");' : "" });
    old.bundle = new TextEncoder().encode(old.source.replace(/configSchema: .+/, "configSchema: z.strictObject({}),"));
    await install(old);
    await engine.enable("demo");
    const next = pluginPackage({ version: "2.0.0" });
    engine.store.saveManifest = () => { throw Error("write failed"); };
    await expect(engine.install(next)).rejects.toThrow(failRestore ? /rollback/i : /write failed/);
    const version = failRestore ? "2.0.0" : "1.0.0";
    expect(manager.status().find((s) => s.id === "demo")).toMatchObject({ version, active: true });
    expect(engine.manifestOf("demo")?.version).toBe(version);
    expect(repos.plugins.get("demo")?.version).toBe(version);
    expect(engine.store.verify("demo", next.sha256)).toBe(failRestore);
  });
}

test("DU80-02 an unconfirmed reverse swap must not delete the running bundle", async () => {
  const { engine, manager, install } = world();
  await install();
  await engine.enable("demo");
  const next = pluginPackage({ version: "2.0.0" });
  engine.store.saveManifest = () => {
    manager.replace = async () => manager.status().find((s) => s.id === "demo")!;
    throw Error("write failed");
  };
  await expect(engine.install(next)).rejects.toThrow(/rollback/i);
  expect(engine.store.verify("demo", next.sha256)).toBe(true);
});

test("DU80-03 startup respects disable, configure and uninstall during earlier setup", async () => {
  const { install, engine, manager, repos } = world();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const seen: unknown[] = [];
  for (const id of ["first", "off", "edited"]) {
    manager.define({ ...meta, id, defaultEnabled: false, configSchema: z.object({ label: z.string() }),
      async apply(_ctx, config) {
        if (id === "first") { entered.resolve(); await release.promise; }
        else seen.push(config);
      },
    });
    repos.plugins.upsert(id, true, { label: "old" });
  }
  await install();
  repos.plugins.upsert("demo", true);
  const boot = engine.startEnabled();
  await entered.promise;
  await engine.disable("off");
  await engine.configure("edited", { label: "new" });
  await engine.uninstall("demo");
  release.resolve();
  await boot;
  expect(seen).toEqual([{ label: "new" }]);
  expect(engine.get("off")?.enabled).toBe(false);
  expect(engine.get("demo")).toBeUndefined();
});

test("DU80-04 late handlers belong to the retired queue and diagnostics survive remount", async () => {
  const hooks = new PluginHooks({ scopes: { isEnabled: () => true }, log: silentLog, timeoutMs: 20 });
  const wait = Promise.withResolvers<void>();
  const emit = () => hooks.emit("message", TEST_CHAT, {
    scopeKey: TEST_CHAT, messageId: "1", sender: { id: "1", name: "A" }, text: "a", attachments: [], at: 1,
  });
  const dispose = hooks.on("message", "demo", () => wait.promise);
  for (let i = 0; i < 3; i++) emit();
  await hooks.idle();
  dispose();
  hooks.on("message", "demo", () => {});
  emit();
  await hooks.idle();
  expect(hooks.stats("demo")).toMatchObject({ timedOut: 3, delivered: 1, retiredPending: 3 });
  wait.resolve();
  emit();
  await hooks.idle();
  expect(hooks.stats("demo")).toEqual({ timedOut: 3, delivered: 2, failed: 0, dropped: 0 });
});

test("DU80-04 repeated stalled mounts have a shared bound and discard queued events", async () => {
  const hooks = new PluginHooks({ scopes: { isEnabled: () => true }, log: silentLog });
  const release = Promise.withResolvers<void>();
  const emit = () => hooks.emit("message", TEST_CHAT, {
    scopeKey: TEST_CHAT, messageId: "1", sender: { id: "1", name: "A" }, text: "a", attachments: [], at: 1,
  });
  for (let i = 0; i < 6; i++) {
    const entered = Promise.withResolvers<void>();
    const dispose = hooks.on("message", "demo", () => { entered.resolve(); return release.promise; });
    emit();
    await entered.promise;
    emit();
    dispose();
  }
  hooks.on("message", "demo", () => {});
  emit();
  await hooks.idle();
  expect(hooks.stats("demo")).toMatchObject({ retiredPending: 6, dropped: 7, delivered: 0 });
  release.resolve();
  await hooks.idle();
});

test("DU80-05 plugin stores schema input across enable, reload and rollback", async () => {
  const { engine, manager, repos } = world();
  const seen: unknown[] = [];
  manager.define(toPluginDefinition(definePlugin({ ...meta, configSchema: settings, setup(api) {
    if (api.config.port === 0) throw Error("bad port");
    seen.push(api.config);
  } })));
  await engine.configure("demo", instance.config);
  expect(repos.plugins.get("demo")?.config).toEqual(instance.config);
  await engine.enable("demo");
  await engine.reload("demo");
  await expect(engine.configure("demo", { port: "0" })).rejects.toThrow("bad port");
  await engine.disable("demo");
  await engine.enable("demo");
  expect(seen).toEqual(Array(4).fill({ port: 42, label: "default" }));
});

test("DU80-05 channel stores schema input across create, update and restart", async () => {
  const { manager, instances, channels } = world();
  const { plugin, events } = channelPlugin();
  await channels.startAll(() => undefined);
  manager.define(toPluginDefinition(plugin));
  await manager.enable("demo");
  expect((await instances.create(instance)).config).toEqual(instance.config);
  await instances.update(instance.id, { config: { port: "43" } });
  await instances.restart(instance.id);
  expect(events).toEqual([{ port: 42, label: "default" }, true, { port: 43, label: "default" }, true, { port: 43, label: "default" }]);
});

for (const fail of [false, true]) {
  test(`DU80-06 timer starts at readiness after 59 seconds, failure = ${fail}`, async () => {
    const { manager } = world();
    let now = 0;
    const due: number[] = [];
    const ticks: number[] = [];
    const schedule = globalThis.setInterval;
    const timer = spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms: number) => {
      due.push(now + ms);
      return schedule(fn, ms);
    }) as unknown as typeof setInterval);
    try {
      manager.define(toPluginDefinition(definePlugin({ ...meta, permissions: { automation: ["interval"] },
        async setup(api) {
          api.every(60_000, async () => { ticks.push(now); }, { immediate: true });
          await Promise.resolve();
          now = 59_000;
          if (fail) throw Error("setup failed");
        },
      })));
      if (fail) await expect(manager.enable("demo")).rejects.toThrow("setup failed");
      else await manager.enable("demo");
      expect(due).toEqual(fail ? [] : [119_000]);
      expect(ticks).toEqual(fail ? [] : [59_000]);
    } finally { timer.mockRestore(); }
  });
}

for (const reported of [true, false]) {
  test(`DU80-07 one charge across local midnight, reported = ${reported}`, async () => {
    const { repos } = world();
    let now = Date.UTC(2026, 0, 1, 15, 59);
    const record = (tokens: number) => repos.usage.record({
      createdAt: now, slot: "fast", purpose: "plugin:demo", scopeKey: null, providerId: "p", modelId: "m",
      inputTokens: tokens, outputTokens: 0,
    });
    record(1000);
    const text = "x".repeat(40);
    const llm = new FakeLlm(() => {
      now += 60_000;
      if (reported) record(100);
      return { text };
    });
    const gateway = new PluginLlmGateway({ ...repos, llm, timeZone: "Asia/Taipei", now: () => now });
    const reply = await gateway.generate("demo", { purpose: "test", messages: [{ role: "user", content: text }] }, new AbortController().signal);
    expect(reply.budget.used).toBe(reported ? 100 : 20);
  });
}

test("DU80-08 SQLite prefixes agree with the mock including emoji and literal wildcards", async () => {
  const { repos: { pluginKv } } = world();
  const host = await createTestHost(definePlugin({ ...meta, setup() {} }));
  for (const key of ["🐋note", "%a", "_a", "abc"]) {
    pluginKv.set("demo", "", key, "1");
    host.storage().set(key, 1);
  }
  for (const prefix of ["", "%", "_", "a", "🐋"]) expect(pluginKv.keys("demo", "", prefix)).toEqual(host.storage().keys(prefix));
});

for (const reverse of [false, true]) {
  test(`DU80-09 skip templates and future releases, reversed = ${reverse}`, async () => {
    const { install, market, served } = world();
    await install();
    await market.addSource("Second", "https://second.example/index");
    await market.addSource("Third", "https://third.example/index");
    const releases = [manifestOf({ version: "1.1.0" }), manifestOf({ version: "2.0.0", kind: "template" }),
      manifestOf({ version: "3.0.0", minCoreVersion: "9.0.0" })];
    if (reverse) releases.reverse();
    for (const [i, { url }] of market.listSources().entries()) {
      const item = { ...releases[i], manifestUrl: url, bundleUrl: url, sha256: sha256Of(url), bundleSha256: sha256Of(url) };
      served.set(url, JSON.stringify({ schemaVersion: 2, id: "source", name: "Source", items: [item] }));
    }
    expect((await market.fetchCatalog()).items).toHaveLength(3);
    expect((await market.upgradeFor("demo"))?.item.version).toBe("1.1.0");
  });
}

test("DU80-10 a deleted marketplace skill leaves no version on a local recreation", async () => {
  const { market, served, skills, repos } = world();
  const content = "---\nname: Demo\ndescription: A demo skill.\n---\n\nRead the diff.\n";
  const skillUrl = "https://demo.example/skill.md";
  const item = { ...manifestOf({ kind: "skill", version: "2.0.0" }), skillUrl, skillSha256: sha256Of(content) };
  served.set(OFFICIAL_SOURCE.url, JSON.stringify({ schemaVersion: 2, id: "official", name: "Official", items: [item] }));
  served.set(skillUrl, content);
  await market.installSkill("official", "demo");
  expect((await market.fetchCatalog()).items[0]?.installedVersion).toBe("2.0.0");
  expect(skills.delete("demo")).toBe(true);
  expect(JSON.parse(repos.settings.get("marketplace.skillVersions") ?? "{}")).not.toHaveProperty("demo");
  skills.create({ id: "demo", content });
  expect((await market.fetchCatalog()).items[0]?.installedVersion).toBe("0.0.0");
});

test("DU80-11 mock aborts before adapter.stop and stops only once", async () => {
  const { plugin, events } = channelPlugin();
  const host = await createTestHost(plugin);
  const channel = await host.channel({ config: instance.config });
  await channel.stop();
  await channel.stop();
  await host.stop();
  expect(events).toEqual([{ port: 42, label: "default" }, true]);
});

test("DU80-12 undefined tool result is JSON null with one completion", async () => {
  const calls: boolean[] = [];
  const runner = playbookToolRunner([{ name: "noop", description: "noop", schema: z.object({}), async run() {} }],
    (_, ok) => calls.push(ok));
  const result = await runner.run({ id: "1", name: "noop", argumentsJson: "{}" });
  expect(calls).toEqual([true]);
  expect(result).toEqual({ content: "null", isError: false });
});

test("DU80-13 mock accepts 4, 5 and 8 buttons and rejects 9", async () => {
  await createTestHost(definePlugin({ ...meta, permissions: { automation: ["notify"] }, async setup(api) {
    const send = (width: number) => api.notify.sendMarkdown(TEST_CHAT, "hi", {
      buttons: [Array.from({ length: width }, () => ({ text: "button", url: "https://example.org" }))],
    });
    for (const width of [4, 5, 8]) expect(await send(width)).toBe(true);
    await expect(send(9)).rejects.toThrow("8");
  } }), { enabledIn: [TEST_CHAT] });
});

test("DU80-14 mock checks 200/201 character storage keys on every operation", async () => {
  const host = await createTestHost(definePlugin({ ...meta, setup() {} }));
  const store = host.storage();
  const key = "a".repeat(200);
  store.set(key, 1);
  expect(store.get(key)).toBe(1);
  expect(store.delete(key)).toBe(true);
  expect(() => store.get(key + "a")).toThrow(PluginStorageError);
  expect(() => store.set(key + "a", 1)).toThrow(PluginStorageError);
  expect(() => store.delete(key + "a")).toThrow(PluginStorageError);
});

test("DU80-15 mock refuses a second webhook during setup", async () => {
  const plugin = definePlugin({ ...meta, permissions: { automation: ["webhook"] }, setup(api) {
    api.webhook(async () => new Response("first"));
    api.webhook(async () => new Response("second"));
  } });
  await expect(createTestHost(plugin)).rejects.toThrow("webhook handler is already registered");
});
