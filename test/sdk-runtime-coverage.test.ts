import { afterEach, expect, spyOn, test } from "bun:test";
import { OwnerDirectory } from "../src/auth";
import { ChannelDriverRegistry } from "../src/channels/drivers";
import { ChannelRegistry } from "../src/channels/registry";
import type { AppConfig } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import { ActionTokenStore } from "../src/format/action-tokens";
import { KbSyncService } from "../src/kb/sync";
import { createKernel, PluginManager } from "../src/kernel";
import { PlaybookRegistry, PlaybookRunner } from "../src/playbooks";
import { PluginHooks, PluginScopes } from "../src/plugins";
import { PluginLlmGateway } from "../src/plugins/host";
import { PluginWebhookRegistry } from "../src/plugins/webhooks";
import { scopeFromKey } from "../src/scope";
import {
  ConnectorTooLargeError, defineChannelDriver, defineCommand, defineKbImporter, definePlaybook, definePlugin, defineTool,
  PluginBudgetError, PluginPermissionError, PluginScopeError, PluginStorageError, PluginToolError, ReadOnlyViolationError,
  z, type ChannelInstanceContext, type PlaybookContext, type PluginApi, type PluginPermissions, type ToolContext,
} from "../src/sdk";
import { MIN_INTERVAL_MS, STORAGE_LIMITS, toPluginDefinition } from "../src/sdk/runtime";
import { SecretsVault } from "../src/secrets/vault";
import { searchSettingsSchema } from "../src/settings";
import { ToolExecutor } from "../src/tools/executor";
import { TaskTracker } from "../src/util/tasks";
import { SearchService } from "../src/web/search";
import { FakeChannel, FakeLlm, freshRepos, GROUP_ID, groupScope, makePort, makeServices, OWNER_ID, silentLog, TEST_KEY, toolCtx } from "./helpers";

const id = "sample";
const group = groupScope(GROUP_ID);
const user = { id: "7", name: "Alice" };
const message = { scopeKey: group, messageId: "1", sender: user, text: "hello", at: 1, attachments: [] };
const media = { kind: "document", bytes: new Uint8Array([65]), filename: "a.txt", mime: "text/plain", caption: "A" } as const;
const command = defineCommand({
  name: "sample", description: "Read\n sample", descriptions: { en: "English" }, usage: " <arg> ", anyOf: ["chat"],
  async handler(ctx) { await ctx.reply(ctx.args); },
});
const tool = defineTool({ name: "sample_read", description: "Read", anyOf: ["chat"], schema: z.object({}), async execute() { return "ok"; } });
const search = { name: "Sample\n Search", async search({ query }: { query: string }) { return [{ title: query, url: "https://example.org" }]; } };
const importer = defineKbImporter({
  id: "feed", name: "Feed", description: "Read feed", sourceSchema: z.object({}),
  async fetch(_, ctx) {
    ctx.storage.set("previous", ctx.previous.size);
    return { documents: [], complete: !ctx.signal.aborted };
  },
});
const request = { purpose: "summary", messages: [{ role: "user" as const, content: "summary" }], scopeKey: group };
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function world(permissions: Partial<PluginPermissions>, setup?: (api: PluginApi) => void | Promise<void>) {
  const repos = freshRepos({ owner: true });
  const scopes = new PluginScopes(repos.pluginScopes);
  const hooks = new PluginHooks({ scopes, log: silentLog });
  const actions = new ActionTokenStore();
  const { port, fake } = makePort(repos);
  const services = makeServices(repos, port);
  const llm = new FakeLlm(() => ({ text: "done", usage: { inputTokens: 3, outputTokens: 2 } }));
  const gateway = new PluginLlmGateway({ llm, usage: repos.usage, plugins: repos.plugins, timeZone: "UTC" });
  const tasks = new TaskTracker();
  const tools = new ToolExecutor([], silentLog);
  const channels = new ChannelRegistry(silentLog);
  const channelDrivers = new ChannelDriverRegistry(channels, repos.channels, {}, silentLog, {}, tools);
  const pluginWebhooks = new PluginWebhookRegistry();
  const playbooks = new PlaybookRegistry();
  const secrets = new SecretsVault(repos.secrets, { key: TEST_KEY });
  const http = new ReadOnlyHttpClient({ isAllowedIp: ip => ip === "127.0.0.1" });
  const searchService = new SearchService({
    settings: () => searchSettingsSchema.parse({}),
    llm: { resolveForRequest() { throw new Error("no model"); }, generate: llm.generate.bind(llm) },
  });
  const kb = new KbSyncService({
    repos, tasks, log: silentLog, importer: { async importFile() { throw new Error("unexpected import"); } },
    files: { async remove() { throw new Error("unexpected file removal"); } },
  });
  const ctx = createKernel({
    repos, tasks, tools, channels, channelDrivers, pluginWebhooks, playbooks, secrets, http, log: silentLog,
    appConfig: { timeZone: "UTC" } as AppConfig,
    pluginHost: {
      scopes, hooks, actions, port, llm: gateway, search: searchService, kbImporters: kb,
      history: () => [message], memory: { search: async () => [], save: async () => ({ status: "saved", id: 1 }) },
    },
  }, silentLog);
  let api!: PluginApi;
  const plugin = definePlugin({
    id, name: "Sample", description: "Coverage", version: "1.0.0", permissions,
    setup(handle) { api = handle; return setup?.(api); },
  });
  const def = toPluginDefinition(plugin);
  const manager = new PluginManager(ctx, [def], silentLog);
  cleanup.push(async () => {
    await manager.disposeAll();
    await channelDrivers.stopAll();
    repos.db.close();
  });
  return {
    repos, tasks, tools, channels, channelDrivers, pluginWebhooks, playbooks, secrets, http, searchService, kb,
    scopes, hooks, actions, port, fake, llm, manager, def, get api() { return api; },
    enable: () => manager.enable(id), context: toolCtx(services, { scopeKey: group }),
  };
}

test("failed setup rolls back all effects, and a successful retry disposes once", async () => {
  let fail = true;
  let disposed = 0;
  const w = world({ tools: [tool.name], automation: ["command:sample", "webhook", "interval", "event:member"] }, api => {
    api.onDispose(() => { disposed++; });
    api.tool(tool);
    api.command(command);
    api.on("member", () => {});
    api.webhook(() => new Response("ok"));
    api.every(MIN_INTERVAL_MS, () => {});
    if (fail) throw new Error("setup failed");
  });
  const empty = () => {
    expect(w.tools.has(tool.name)).toBe(false);
    expect(w.hooks.has("member")).toBe(false);
    expect(w.hooks.allCommands()).toEqual([]);
    expect(w.pluginWebhooks.has(id)).toBe(false);
    expect(w.def.contributions?.()).toMatchObject({ tools: [], events: [], intervals: 0 });
  };
  await expect(w.enable()).rejects.toThrow(/setup failed/);
  empty();
  expect(disposed).toBe(1);
  fail = false;
  await w.enable();
  expect(w.def.contributions?.()).toMatchObject({ tools: [tool.name], events: ["member"], intervals: 1 });
  await w.manager.disposeAll();
  await w.manager.disposeAll();
  empty();
  expect(disposed).toBe(2);
});

test("an empty grant refuses privileged operations before registration or dispatch", async () => {
  const w = world({});
  await w.enable();
  const { api } = w;
  for (const attempt of [
    () => api.tool(tool), () => api.channel({ platform: "demo" } as never), () => api.storage.get("k"),
    () => api.history.recent(group), () => api.command(command), () => api.on("message", () => {}),
    () => api.on("member", () => {}), () => api.on("reaction", () => {}), () => api.every(60_000, () => {}),
    () => api.webhook(() => new Response()), () => api.provide("search", search), () => api.provide("kb-importer", importer),
    () => api.llm.budget(), () => api.goals.emitWebhook("tag", "text"),
  ]) expect(attempt).toThrow(PluginPermissionError);
  expect(() => api.command({ ...command, name: "help" })).toThrow(/reserved/);
  await expect(api.http.head("https://example.org")).rejects.toThrow(PluginPermissionError);
  await expect(api.notify.sendMarkdown(group, "no")).rejects.toThrow(PluginPermissionError);
  await expect(api.memory.save(group, "no")).rejects.toThrow(PluginPermissionError);
  await expect(api.llm.generate(request)).rejects.toThrow(PluginPermissionError);
  expect(w.llm.calls).toEqual([]);
  expect(w.tools.has(tool.name)).toBe(false);
});

test("storage enforces UTF-8 value and cross-scope entry limits, including overwrites at capacity", async () => {
  const w = world({ storage: ["plugin"] });
  await w.enable();
  const store = w.api.storage;
  const repo = w.repos.pluginKv;
  for (const bad of ["", "k".repeat(201), null as never]) {
    expect(() => store.set(bad, 0)).toThrow(PluginStorageError);
    expect(() => store.get(bad)).toThrow(PluginStorageError);
    expect(() => store.delete(bad)).toThrow(PluginStorageError);
  }
  expect(() => store.set("value", undefined)).toThrow(PluginStorageError);
  const value = "é".repeat((STORAGE_LIMITS.valueBytes - 2) / 2);
  const key = "k".repeat(200);
  store.set(key, value);
  expect(() => store.set(key, value + "a")).toThrow(PluginStorageError);
  expect(store.get(key)).toBe(value);
  store.set("a%2", 2);
  store.set("a%1", 1);
  store.set("abc", 3);
  expect(store.keys("a%")).toEqual(["a%1", "a%2"]);
  repo.set(id, "", "broken", "{");
  expect(store.get("broken")).toBeUndefined();
  w.repos.db.transaction(() => {
    for (let i = repo.count(id); i < STORAGE_LIMITS.entries; i++) repo.set(id, group, String(i), "1");
  })();
  expect(() => store.set("new", 1)).toThrow(PluginStorageError);
  store.set(key, { updated: true });
  expect(store.get(key)).toEqual({ updated: true });
  expect(store.delete(key)).toBe(true);
  expect(store.delete(key)).toBe(false);
  store.set("new", 1);
  expect(repo.count(id)).toBe(STORAGE_LIMITS.entries);
});

test("real HTTP restricts methods, redirects, token consumers and byte counts, and honors cancellation", async () => {
  const seen: Array<[string, string | null]> = [];
  using server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      seen.push([req.method, req.headers.get("authorization")]);
      if (req.url.endsWith("/wait")) return new Promise<Response>(resolve => {
        req.signal.addEventListener("abort", () => resolve(new Response()), { once: true });
      });
      if (req.url.endsWith("/redirect")) return Response.redirect("https://other.example.org");
      return Response.json({ data: { ok: true }, auth: req.headers.get("authorization") });
    },
  });
  const url = server.url.origin;
  const w = world({ network: ["127.0.0.1"], secrets: ["bearer"] });
  await w.enable();
  const { http, secrets } = w.api;
  for (const [name, consumer] of [["reader", "plugin:sample"], ["other", "plugin:other"], ["wild", "*"]] as const) {
    w.secrets.set({ name, kind: "bearer", value: "fixture-" + name, allowedConsumers: [consumer] });
  }
  expect(secrets.has("reader")).toBe(true);
  for (const secret of ["other", "wild", "missing"]) {
    expect(secrets.has(secret)).toBe(false);
    await expect(http.getText(url, { auth: { secret } })).rejects.toThrow(PluginToolError);
  }
  await expect(w.http.requestJson({ url, method: "POST" as never })).rejects.toThrow(ReadOnlyViolationError);
  await expect(http.graphql(url, "mutation { write }")).rejects.toThrow(ReadOnlyViolationError);
  await expect(http.head("https://other.example.org")).rejects.toThrow(PluginPermissionError);
  expect(seen).toEqual([]);
  const auth = { secret: "reader" };
  expect((await http.getText(url, { auth })).text).not.toContain("fixture-reader");
  expect((await http.getJson(url, { auth })).rawText).not.toContain("fixture-reader");
  expect((await http.head(url)).status).toBe(200);
  expect(await http.graphql(url, "query { ok }")).toEqual({ ok: true });
  expect(seen).toEqual([["GET", "Bearer fixture-reader"], ["GET", "Bearer fixture-reader"], ["HEAD", null], ["POST", null]]);
  await expect(http.getText(url + "/redirect")).rejects.toThrow(PluginPermissionError);
  await expect(http.getText(url, { maxBytes: 2 })).rejects.toThrow(ConnectorTooLargeError);
  const before = seen.length;
  await expect(http.getJson(url, { signal: AbortSignal.abort(new Error("cancelled")) })).rejects.toThrow();
  expect(seen).toHaveLength(before);
  const deadline = AbortSignal.timeout(50);
  await expect(http.getText(url + "/wait", { signal: deadline })).rejects.toThrow();
  expect(deadline.aborted).toBe(true);
});

test("executor validates input, scrubs failures and separates copied model images from tool text", async () => {
  let saved!: ToolContext;
  let calls = 0;
  const gif = new TextEncoder().encode("GIF89a000000");
  const w = world({ tools: [tool.name], storage: ["chat"] }, api => api.tool({
    ...tool, schema: z.object({ mode: z.enum(["image", "error", "failure"]) }),
    async execute({ mode }, ctx) {
      saved = ctx;
      calls++;
      if (mode === "error") throw new PluginToolError("Choose a smaller file");
      if (mode === "failure") throw new Error("Bearer sample-secret-12345");
      if (!ctx.images) return "text only";
      const copy = gif.slice();
      const results = [ctx.images.attach(new Uint8Array()), ctx.images.attach(new Uint8Array([1])),
        ctx.images.attach(new Proxy(copy, {})), ctx.images.attach(copy), ctx.images.attach(copy)];
      copy.fill(0);
      return { results, remaining: ctx.images.remaining };
    },
  }));
  await w.enable();
  const ctx = w.context;
  ctx.limits = { remainingImages: 1 };
  ctx.turn = { turnId: "t", threadId: "1", replyToUserId: "2", replyToMessageId: "3", triggerMessageId: "4" };
  const run = (mode: string) => w.tools.execute({ name: tool.name, id: "1", argumentsJson: JSON.stringify({ mode }) }, ctx);
  expect((await run("bad")).isError).toBe(true);
  expect(calls).toBe(0);
  expect(await run("error")).toMatchObject({ isError: true, content: "Choose a smaller file" });
  const failure = await run("failure");
  expect(failure.isError).toBe(true);
  expect(failure.content).not.toContain("sample-secret-12345");
  expect((await run("image")).images).toBeUndefined();
  w.repos.providers.upsert({ id: "test", protocol: "openai", baseUrl: "https://llm.example", apiKey: "mock", extraHeaders: {}, enabled: true });
  w.repos.providers.assignSlot({ slot: "chat", providerId: "test", modelId: "gpt-4o", temperature: 0.5, maxTokens: 100, timeoutMs: 5000 });
  const result = await run("image");
  expect(result.images).toEqual([{ type: "image", mimeType: "image/gif", base64: Buffer.from(gif).toString("base64") }]);
  expect(JSON.parse(result.content)).toEqual({ results: [false, false, false, 8, false], remaining: 0 });
  expect(saved.turn).toEqual({ id: "t", threadId: "1", replyToUserId: "2", replyToMessageId: "3", triggerMessageId: "4" });
  expect(saved.images!.remaining).toBe(0);
  expect(saved.images!.attach(gif)).toBe(false);
  const retained = w.tools.specs().find(t => t.name === tool.name)!;
  await w.manager.disable(id);
  expect(saved.signal.aborted).toBe(true);
  expect(() => saved.storage.keys()).toThrow(PluginScopeError);
  await expect(retained.execute({}, ctx)).rejects.toThrow(/unavailable/);
});

test("conversation reads and model charges require opt-in and a live generation", async () => {
  const w = world({ storage: ["chat-history", "memory"], automation: ["llm", "notify"] });
  w.repos.plugins.upsert(id, true);
  w.repos.plugins.setLlmBudget(id, 3);
  await w.enable();
  const { api } = w;
  await expect(api.llm.generate(request)).rejects.toThrow(PluginScopeError);
  expect(api.conversations.isEnabled(group)).toBe(false);
  w.scopes.set(id, group, true, OWNER_ID);
  expect(api.history.recent(group)).toEqual([message]);
  expect((await api.llm.generate(request)).text).toBe("done");
  expect(api.llm.budget()).toEqual({ used: 3, remaining: 0, limit: 3 });
  await expect(api.llm.generate(request)).rejects.toThrow(PluginBudgetError);
  expect(w.llm.calls).toMatchObject([{ purpose: "plugin:sample", scopeKey: group, slot: "fast" }]);
  await w.manager.disable(id);
  await w.enable();
  expect(w.api.history.recent(group)).toEqual([message]);
  expect(() => api.history.recent(group)).toThrow(/not active/);
  await expect(api.memory.search(group, "k")).rejects.toThrow(/not active/);
  expect(await api.memory.save(group, "fact")).toMatchObject({ status: "refused" });
  await expect(api.llm.generate(request)).rejects.toThrow(/not active/);
  expect(await api.notify.sendMarkdown(group, "late")).toBe(false);
  expect(await api.notify.sendMedia(group, media)).toBe(false);
  expect(w.fake.calls).toEqual([]);
});

test("commands, observer replies and action edits follow the scope until unmounted", async () => {
  const edits: boolean[] = [];
  const w = world({ automation: ["command:sample", "observe:message", "event:member", "event:reaction", "notify"] }, api => {
    api.command(command);
    api.on("message", async (_, ctx) => { await ctx.reply("received"); });
    api.on("member", async (_, ctx) => { await ctx.replyMedia(media, { silent: true, replyTo: "1", threadId: "t" }); });
    api.on("reaction", async (ev, ctx) => { await ctx.reply(ev.added.join()); });
    api.on("action", async (ev, ctx) => { edits.push(await ctx.edit(ev.data)); });
  });
  await w.enable();
  expect(w.hooks.commandsFor(group)).toEqual([]);
  w.scopes.set(id, group, true, OWNER_ID);
  const entry = w.hooks.command("sample", group)!;
  expect(entry).toMatchObject({ description: "Read sample", usage: "<arg>", descriptions: { en: "English" } });
  const invoke = () => entry.run({
    scope: scopeFromKey(group), chatTitle: "Group", caller: { ...user, isOwner: false, caps: new Set(["chat"]) },
    isOwnerDm: false, command: "sample", args: "echo", messageId: "1", threadId: "t",
  });
  await invoke();
  const event = { scopeKey: group, at: 1, user };
  w.hooks.emit("message", group, { ...message, threadId: "t" });
  w.hooks.emit("member", group, { ...event, kind: "joined" });
  w.hooks.emit("reaction", group, { ...event, messageId: "1", added: ["like"], removed: [] });
  await w.hooks.idle();
  expect(w.hooks.stats(id)).toMatchObject({ delivered: 3, failed: 0 });
  expect(w.fake.calls.filter(c => c.method === "send")).toHaveLength(3);
  expect(await w.api.notify.sendMarkdown(group, "choose", {
    silent: true, buttons: [[{ text: "OK", action: "ok", data: "updated" }]],
  })).toBe(true);
  const opts = w.fake.calls.at(-1)!.args[2] as { buttons: [[{ data: string }]] };
  const token = w.actions.get(opts.buttons[0][0].data)!;
  const press = () => token.run(scopeFromKey(group), "7", { messageId: "12", fromName: "Alice" });
  await press();
  expect(w.fake.calls.at(-1)).toMatchObject({ method: "edit" });
  w.fake.handlers.edit = () => { throw new Error("gone"); };
  await press();
  w.scopes.set(id, group, false, OWNER_ID);
  await press();
  expect(edits).toEqual([true, false]);
  await expect(invoke()).rejects.toThrow(/unavailable/);
  await w.manager.disable(id);
  expect(w.hooks.allCommands()).toEqual([]);
  expect(w.hooks.has("reaction")).toBe(false);
  await expect(invoke()).rejects.toThrow(/unavailable/);
});

test("provider and webhook registrations reject duplicates, drain, and retire their callbacks", async () => {
  const w = world({ storage: ["plugin"], automation: ["provider:search", "provider:kb-import", "webhook"] }, api => {
    api.provide("search", search);
    api.provide("kb-importer", importer);
    api.webhook(req => new Response(req.method));
  });
  using searches = spyOn(w.searchService, "registerProvider");
  using imports = spyOn(w.kb, "registerImporter");
  using webhooks = spyOn(w.pluginWebhooks, "register");
  await w.enable();
  const backend = searches.mock.calls[0]![1];
  const feed = imports.mock.calls[0]![0];
  const handler = webhooks.mock.calls[0]![1];
  const signal = new AbortController().signal;
  const query = { query: "term", count: 1 };
  const run = { signal, previous: new Map([["a", "hash"]]) };
  const req = new Request("https://example.org");
  expect(w.searchService.pluginProviders()).toEqual([{ pluginId: id, name: "Sample Search" }]);
  expect(w.kb.importerViews()).toMatchObject([{ pluginId: id, id: "feed" }]);
  expect(await backend.search(query, signal)).toEqual([{ title: "term", url: "https://example.org" }]);
  expect((await feed.fetch({}, run)).complete).toBe(true);
  expect(w.api.storage.get("previous")).toBe(1);
  expect(await (await w.pluginWebhooks.handle(id, req))!.text()).toBe("GET");
  expect(() => w.api.provide("search", search)).toThrow(/already/);
  expect(() => w.api.provide("kb-importer", importer)).toThrow(/twice/);
  expect(() => w.api.webhook(handler)).toThrow(/already/);
  await w.manager.disable(id);
  expect(w.searchService.pluginProviders()).toEqual([]);
  expect(w.kb.importerViews()).toEqual([]);
  expect(await w.pluginWebhooks.handle(id, req)).toBeNull();
  expect(() => backend.search(query, signal)).toThrow(/not active/);
  expect(() => feed.fetch({}, run)).toThrow(/not active/);
  expect((await handler(req)).status).toBe(503);
});

test("an immediate interval skips overlapping ticks and clears its timer on stop", async () => {
  const gate = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const w = world({ automation: ["interval"] }, api => {
    api.every(MIN_INTERVAL_MS, async signal => { signals.push(signal); await gate.promise; }, { immediate: true });
  });
  using timers = spyOn(globalThis, "setInterval");
  using clears = spyOn(globalThis, "clearInterval");
  await w.enable();
  expect(() => w.api.every(MIN_INTERVAL_MS - 1, () => {})).toThrow(/at least/);
  const index = timers.mock.calls.findIndex(([, ms]) => ms === MIN_INTERVAL_MS);
  const tick = timers.mock.calls[index]![0] as () => void;
  tick();
  expect(signals).toHaveLength(1);
  gate.resolve();
  expect(await w.tasks.idle(1000)).toBe(true);
  tick();
  expect(signals).toHaveLength(2);
  await w.manager.disable(id);
  expect(clears).toHaveBeenCalledWith(timers.mock.results[index]!.value);
  expect(signals.every(s => s.aborted)).toBe(true);
  tick();
  expect(signals).toHaveLength(2);
});

test("a driver creates an isolated instance with its own vault consumer and removes its native tools", async () => {
  let instance!: ChannelInstanceContext;
  const driver = defineChannelDriver({
    platform: "demo", name: "Demo", description: "Test channel", capabilities: new FakeChannel().capabilities,
    instanceConfigSchema: z.object({}),
    createInstance(ctx) {
      instance = ctx;
      return Object.assign(new FakeChannel(ctx.instanceId, ctx.platform), { tools: [tool] });
    },
  });
  const w = world({ channel: ["demo"], secrets: ["bearer"], tools: [tool.name], storage: ["plugin"] }, api => api.channel(driver));
  await w.enable();
  w.secrets.set({ name: "channel-key", kind: "bearer", value: "sample-channel-key", allowedConsumers: ["channel:d1"] });
  w.repos.channels.create({ id: "d1", name: "Test", platform: "demo", pluginId: id, config: {}, enabled: true });
  await w.channelDrivers.apply("d1");
  expect(w.channelDrivers.isRunning("d1")).toBe(true);
  expect(instance.secrets.resolve("channel-key")).toBe("sample-channel-key");
  expect(w.api.secrets.has("channel-key")).toBe(false);
  instance.storage.set("cursor", 1);
  expect(w.api.storage.get("cursor")).toBeUndefined();
  expect(w.repos.pluginKv.get(id, "channel:d1", "cursor")).toBe("1");
  const ctx = toolCtx(w.context.services, { scopeKey: "d1:chat:-1", caps: ["chat"] });
  const result = await w.tools.execute({ id: "call", name: tool.name, argumentsJson: "{}" }, ctx);
  expect(result.isError).toBe(false);
  expect(result.content).toContain("ok");
  await w.manager.disable(id);
  expect(instance.signal.aborted).toBe(true);
  expect(w.channelDrivers.list()).toEqual([]);
  expect(w.channels.has("d1")).toBe(false);
  expect(w.tools.has(tool.name)).toBe(false);
});

test("a playbook grants one planner call during analysis and retires stage-bound capabilities", async () => {
  let retained!: PlaybookContext;
  const w = world({ storage: ["chat"], automation: ["playbook:daily"] }, api => api.playbook(definePlaybook({
    id: "daily", title: "Daily", description: "Test run", schemaVersion: 1, paramsSchema: z.object({}), stateSchema: z.object({}),
    async collect(ctx) {
      retained = ctx;
      ctx.storage.set("run", ctx.now);
      await expect(ctx.analysis(request)).rejects.toThrow(/Invalid playbook/);
      return { collected: ctx.now, coverageGaps: [] };
    },
    async analyze(ctx, collected) {
      expect(ctx.storage.get("run")).toBe(collected);
      expect(ctx.githubReaders({}).github).toBeDefined();
      const reply = await ctx.analysis(request);
      await expect(ctx.analysis(request)).rejects.toThrow(/Invalid playbook/);
      return reply.text;
    },
    render(_, input) { return { outcome: "skipped", summary: input.analysis ?? "", nextState: {} }; },
  })));
  await w.enable();
  const job = w.repos.jobs.create({
    jobKind: "playbook", playbookId: "daily", scopeKey: group, createdBy: OWNER_ID,
    title: "test", cronExpr: null, runAt: Date.now(), allowedTools: [], instructionPrompt: "", params: {},
  });
  const runner = new PlaybookRunner({
    registry: w.playbooks, taskStates: w.repos.taskStates, port: w.port, llm: w.llm, http: w.http, vault: w.secrets,
    log: silentLog, timeZone: "UTC", owners: new OwnerDirectory(w.repos.owners),
  });
  expect((await runner.run(job)).status).toBe("skipped");
  expect(w.llm.calls).toMatchObject([{ slot: "planner", sessionKey: "playbook:" + job.id }]);
  expect(() => retained.githubReaders({})).toThrow(/ended/);
  await expect(retained.analysis(request)).rejects.toThrow(/ended/);
  await w.manager.disable(id);
  expect(w.playbooks.has("daily")).toBe(false);
});

test("a retained API cannot put registrations back after disable", async () => {
  const w = world({
    tools: [tool.name], automation: ["command:sample", "event:member", "webhook", "interval", "provider:search", "provider:kb-import"],
  });
  await w.enable();
  const { api } = w;
  await w.manager.disable(id);
  for (const register of [
    () => api.tool(tool), () => api.command(command), () => api.on("member", () => {}),
    () => api.webhook(() => new Response()), () => api.provide("search", search),
    () => api.provide("kb-importer", importer), () => api.every(MIN_INTERVAL_MS, () => {}),
  ]) expect(register).toThrow(/inactive/);
  expect(w.hooks.has("member")).toBe(false);
  expect(w.hooks.allCommands()).toEqual([]);
  expect(w.tools.has(tool.name)).toBe(false);
  expect(w.pluginWebhooks.has(id)).toBe(false);
  expect(w.searchService.pluginProviders()).toEqual([]);
  expect(w.kb.importerViews()).toEqual([]);
});

// Known lifecycle gaps in runtime.ts. Remove .failing when these handles honor the mount lifetime.
test.failing("a stopped plugin cannot write through its retained plugin-wide storage", async () => {
  const w = world({ storage: ["plugin"] });
  await w.enable();
  const { storage } = w.api;
  await w.manager.disable(id);
  expect(() => storage.set("late", "value")).toThrow();
  expect(w.repos.pluginKv.get(id, "", "late")).toBeNull();
});

test.failing("a stopped plugin cannot send a request through its retained HTTP handle", async () => {
  let received = 0;
  using server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch() { received++; return new Response("ok"); },
  });
  const w = world({ network: ["127.0.0.1"] });
  await w.enable();
  const { http } = w.api;
  await w.manager.disable(id);
  await expect(http.getText(server.url.origin)).rejects.toThrow();
  expect(received).toBe(0);
});
