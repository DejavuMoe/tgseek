import { expect, test } from "bun:test";
import {
  ChannelFormatError, ChannelToolResult, ConnectorTooLargeError, defineChannelDriver, defineChannelTool,
  defineCommand, defineKbImporter, definePlaybook, definePlugin, defineTool, effectiveRisk, isPlugin, normalizePermissions, permissionsHash, PlaybookAbortError,
  playbookToolRunner, PluginBudgetError, PluginPermissionError, PluginScopeError, PluginStorageError,
  PluginToolError, ReadOnlyViolationError, z, type InboundEvent, type PluginApi, type PluginLlmRequest,
  type PluginPermissions, type ToolContext,
} from "../src/sdk/contract";
import { inboundInstanceId } from "../src/sdk/contract/channel";
import { createTestHost, TEST_CHAT, TEST_DM, TEST_USER, type TestHostOptions } from "../src/sdk/testing";
import { FakeChannel } from "./helpers";

const meta = { id: "sample", name: "Sample", description: "SDK test", version: "1.0.0" };
const url = "https://example.org/feed";
const media = { kind: "document", filename: "note.txt", bytes: new Uint8Array([65]), caption: "note" } as const;

async function mount(permissions: Partial<PluginPermissions>, setup?: (api: PluginApi) => void, options?: TestHostOptions) {
  let api!: PluginApi;
  const plugin = definePlugin({ ...meta, permissions, setup(handle) { api = handle; setup?.(api); } });
  const host = await createTestHost(plugin, options);
  return { host, api };
}

test("only defined plugins are branded and settings are parsed before setup", async () => {
  let starts = 0;
  const spec = { ...meta, configSchema: z.object({ size: z.number().default(3) }), setup() { starts++; } };
  expect(() => definePlugin({ ...spec, schemaVersion: -1 as never })).toThrow(/schemaVersion/);
  const plugin = definePlugin(spec);
  expect(isPlugin(plugin)).toBe(true);
  expect(isPlugin({ ...plugin })).toBe(false);
  await expect(createTestHost(plugin, { config: { size: "large" } })).rejects.toThrow();
  expect(starts).toBe(0);
  expect((await createTestHost(plugin)).config).toEqual({ size: 3 });
  expect(starts).toBe(1);
});

test("storage snapshots JSON, keeps namespaces separate and refuses invalid writes", async () => {
  const { api, host } = await mount({ storage: ["plugin", "chat"] });
  const store = api.storage;
  const key = "k".repeat(200);
  const input = { list: [1] };
  store.set(key, input);
  input.list.push(2);
  expect(host.storage().get(key)).toEqual({ list: [1] });
  const chat = host.playbookContext({}).storage;
  chat.set("p2", 2);
  chat.set("p1", 1);
  chat.set("q", null);
  expect(host.storage(TEST_CHAT).keys("p")).toEqual(["p1", "p2"]);
  expect(store.keys()).toEqual([key]);
  expect(chat.delete("q")).toBe(true);
  expect(chat.delete("q")).toBe(false);
  expect(chat.get("q")).toBeUndefined();
  for (const bad of ["", "k".repeat(257)]) expect(() => store.set(bad, 1)).toThrow(PluginStorageError);
  for (const value of [undefined, 1n]) expect(() => store.set(key, value)).toThrow(PluginStorageError);
  expect(store.get(key)).toEqual({ list: [1] });
  const denied = await mount({});
  expect(() => denied.api.storage.keys()).toThrow(PluginPermissionError);
  expect(() => denied.host.playbookContext({}).storage.set("x", 1)).toThrow(PluginPermissionError);
});

test("HTTP records only authorized requests, preserves metadata and bounds UTF-8 text", async () => {
  const { api, host } = await mount({ network: ["example.org"], secrets: ["token"] }, undefined, {
    secrets: { reader: "token", other: "different" },
    http: ({ method, graphql, url }) => {
      if (method === "HEAD") return new Response(null, { status: 204, headers: { etag: "v1" } });
      if (graphql) return { json: graphql.variables ? { data: graphql.variables } : { errors: ["missing id"] } };
      if (url.endsWith("/text")) return "茶";
      if (url.endsWith("/missing")) return { status: 404, text: "missing" };
      return { json: { ok: true } };
    },
  });
  const auth = { secret: "reader" };
  expect(api.secrets.consumer).toBe("plugin:sample");
  expect(api.secrets.has("reader")).toBe(true);
  expect(api.secrets.has("other")).toBe(false);
  await expect(api.http.getText("file:///tmp/sample")).rejects.toThrow(PluginToolError);
  await expect(api.http.head("https://other.org")).rejects.toThrow(PluginPermissionError);
  await expect(api.http.getJson(url, { auth: { secret: "other" } })).rejects.toThrow(PluginPermissionError);
  for (const op of ["mutation", "subscription"]) {
    await expect(api.http.graphql(url, op + " { x }")).rejects.toThrow(ReadOnlyViolationError);
  }
  expect(host.requests).toEqual([]);
  expect((await api.http.head(url)).headers.get("etag")).toBe("v1");
  expect((await api.http.getJson(url, { auth })).data).toEqual({ ok: true });
  expect(host.requests[1]).toMatchObject({ method: "GET", url, auth });
  expect(await api.http.getJson(url + "/missing")).toMatchObject({ ok: false, status: 404, data: null, rawText: "missing" });
  await expect(api.http.getText(url + "/text", { maxBytes: 2 })).rejects.toThrow(ConnectorTooLargeError);
  expect((await api.http.getText(url + "/text", { maxBytes: 3 })).text).toBe("茶");
  expect(await api.http.graphql(url, "query { x }", { id: 2 })).toEqual({ id: 2 });
  expect(host.requests.at(-1)).toMatchObject({ method: "POST", graphql: { variables: { id: 2 } } });
  await expect(api.http.graphql(url, "query { x }")).rejects.toThrow(/missing id/);
});

test("model admission checks scope, serializes charges and recovers after a refused call", async () => {
  const { api, host } = await mount({ storage: ["memory"], automation: ["llm"] }, undefined, {
    llmBudget: 5, llm: (r) => r.system ? "ok" : { text: "ok", inputTokens: 3, outputTokens: 2 },
  });
  const req: PluginLlmRequest = { scopeKey: TEST_CHAT, purpose: "summary", messages: [{ role: "user", content: "hi" }] };
  const generate = async (changes = {}) => api.llm.generate({ ...req, ...changes });
  await expect(generate()).rejects.toThrow(PluginScopeError);
  host.enable(TEST_CHAT);
  await expect(generate({ purpose: "X" })).rejects.toThrow(PluginToolError);
  await expect(generate({ messages: [] })).rejects.toThrow(PluginToolError);
  const [first, second] = await Promise.allSettled([generate(), generate()]);
  expect(first).toMatchObject({ status: "fulfilled", value: { budget: { remaining: 0 } } });
  expect(second.status === "rejected" && second.reason).toBeInstanceOf(PluginBudgetError);
  expect(host.llmCalls).toEqual([req]);
  expect(api.llm.budget()).toEqual({ limit: 5, used: 5, remaining: 0 });
  host.llmUsed = 0;
  expect((await generate({ system: "a" })).usage).toEqual({ inputTokens: 1, outputTokens: 1 });
  expect(host.llmUsed).toBe(2);
});

test("history, learning and normalized memory follow the conversation switch and approval mode", async () => {
  const permissions = { storage: ["memory", "chat-history"], automation: ["learning-signal"] };
  const { api, host } = await mount(permissions, undefined, { now: () => 100 });
  expect(() => host.enable("bad:scope:1")).toThrow(PluginToolError);
  expect(api.conversations.isEnabled("global")).toBe(false);
  host.seedHistory(TEST_CHAT, [{ text: "old" }, { text: "new" }]);
  const entry = host.seedMemory(TEST_CHAT, "Tea", { about: "guest" });
  host.seedMemory(TEST_DM, "Tea in private");
  expect(() => api.history.recent(TEST_CHAT)).toThrow(PluginScopeError);
  host.enable(TEST_CHAT);
  expect(api.conversations.list()).toEqual([TEST_CHAT]);
  expect(api.history.recent(TEST_CHAT, 1)).toMatchObject([{ text: "new", at: 100 }]);
  expect(await api.memory.search(TEST_CHAT, "tea")).toEqual([entry]);
  expect(await api.memory.save(TEST_CHAT, " Tea ")).toEqual({ status: "duplicate", id: entry.id });
  expect(await api.memory.save(TEST_CHAT, " ")).toMatchObject({ status: "refused" });
  expect(await api.memory.save(TEST_CHAT, "likes   coffee")).toMatchObject({ status: "saved" });
  expect(host.memories(TEST_CHAT)[1]).toMatchObject({ fact: "likes coffee", source: "plugin:sample" });
  const signal = { scopeKey: TEST_CHAT, outcome: "failure", turnId: "t1" } as const;
  expect(api.learning.signal(signal)).toBe(true);
  host.disable(TEST_CHAT);
  expect(api.learning.signal(signal)).toBe(false);
  expect(host.signals).toEqual([signal]);
  await expect(api.memory.search(TEST_CHAT, "")).rejects.toThrow(PluginScopeError);
  const review = await mount(permissions, undefined, { enabledIn: [TEST_CHAT], memoryMode: "confirm" });
  expect(await review.api.memory.save(TEST_CHAT, "fact")).toEqual({ status: "pending" });
  expect(review.host.pendingMemories).toEqual([{ scopeKey: TEST_CHAT, fact: "fact" }]);
  expect(review.host.memories(TEST_CHAT)).toEqual([]);
});

test("tool calls check capabilities and arguments, copy images, and close the attachment handle", async () => {
  let kept: ToolContext["images"];
  const tool = defineTool({
    name: "show_photo", description: "show", anyOf: ["mod"], schema: z.object({ n: z.number() }),
    async execute(args, ctx) {
      kept = ctx.images;
      const bytes = new TextEncoder().encode("GIF89a");
      const result = [ctx.images?.attach(new Uint8Array([0])), ctx.images?.attach(bytes), ctx.images?.attach(bytes)];
      bytes.fill(0);
      return { args, result, remaining: ctx.images?.remaining, turn: ctx.turn };
    },
  });
  const { host, api } = await mount({ tools: [tool.name] }, (api) => api.tool(tool));
  expect(() => api.tool(tool)).toThrow(/twice/);
  expect(() => api.tool({ ...tool, name: "other_tool" })).toThrow(PluginPermissionError);
  const opts = { caller: { isOwner: true }, images: 1, turn: { id: "turn" } };
  await expect(host.callTool(tool.name)).rejects.toThrow(/capability/);
  await expect(host.callTool(tool.name, {}, opts)).rejects.toThrow(/Invalid arguments/);
  await expect(host.callTool(tool.name, {}, { scopeKey: "test:channel:1" })).rejects.toThrow(/kind/);
  expect(await host.callTool(tool.name, { n: 3, extra: 4 }, opts)).toEqual({
    args: { n: 3 }, result: [false, 1, false], remaining: 0, turn: opts.turn,
  });
  expect(host.toolImages).toEqual([new TextEncoder().encode("GIF89a")]);
  expect(kept!.remaining).toBe(0);
  expect(kept!.attach(host.toolImages[0]!)).toBe(false);
  await host.callTool(tool.name, { n: 1 }, { ...opts, images: 0 });
  expect(kept).toBeUndefined();
});

test("commands preserve thread and reply targets, route private actions and surface expected errors", async () => {
  const button = { text: "OK", action: "accept", data: "42", onlyFor: TEST_USER.id };
  const command = defineCommand({
    name: "choose", description: "Choose", anyOf: ["system"],
    async handler(ctx) {
      if (!ctx.args) throw new PluginToolError("Choose a value");
      await ctx.reply(ctx.args, { buttons: [[button, { text: "link", url }]] });
    },
  });
  const { api, host } = await mount({ automation: ["command:choose"] }, (api) => {
    api.command(command);
    api.on("action", async (event, ctx) => {
      await ctx.edit(event.action + ":" + event.data);
      await ctx.replyMedia(media);
    });
  });
  expect(() => api.command({ ...command, name: "help" })).toThrow(/reserved/);
  expect(() => api.command(command)).toThrow(/twice/);
  expect(() => host.command("choose")).toThrow(/not a command/);
  expect((await host.command("/choose x"))[0]?.markdown).toContain("direct chat");
  const opts = { scopeKey: TEST_DM, caller: { isOwner: true }, threadId: "t", messageId: "src" };
  expect((await host.command("/choose", opts))[0]?.markdown).toBe("Choose a value");
  const [msg] = await host.command("/CHOOSE@bot  blue", opts);
  expect(msg).toMatchObject({ scopeKey: TEST_DM, markdown: "blue", threadId: "t", replyTo: "src" });
  expect(() => host.press(msg!, "link")).toThrow(/action button/);
  expect(await host.press(msg!, "accept", { user: { id: "other", name: "Other" } })).toEqual([]);
  expect(msg!.edited).toBeUndefined();
  expect(await host.press(msg!, "OK")).toMatchObject([{ media, markdown: "note" }]);
  expect(msg).toMatchObject({ edited: true, markdown: "accept:42", buttons: [] });
});

test("observers need opt-in and notify; messages, media and buttons are routed to the original chat", async () => {
  const { host, api } = await mount({ automation: ["observe:message", "event:member", "event:reaction", "notify"] }, (api) => {
    api.on("message", async (m, ctx) => { await ctx.reply(m.text); });
    api.on("member", async (m, ctx) => { await ctx.reply(m.kind); });
    api.on("reaction", async (_, ctx) => { await ctx.replyMedia(media); });
  });
  expect(await host.message({ text: "ignored" })).toEqual([]);
  expect(await host.member({ kind: "left" })).toEqual([]);
  expect(await host.reaction({ messageId: "m" })).toEqual([]);
  expect(await api.notify.sendMedia(TEST_CHAT, media)).toBe(false);
  host.enable(TEST_CHAT);
  expect(await host.message({ text: "hello", threadId: "1" })).toMatchObject([{ markdown: "hello", threadId: "1" }]);
  expect(await host.member({ kind: "joined" })).toMatchObject([{ markdown: "joined" }]);
  expect(await host.reaction({ messageId: "m" })).toMatchObject([{ media }]);
  const link = { text: "link", url };
  for (const buttons of [[], [{ ...link, text: "" }], [{ ...link, url: "file:///tmp" }],
    [{ text: "bad", action: "?" }], [{ text: "bad", action: "ok", data: "a".repeat(257) }]]) {
    await expect(api.notify.sendMarkdown(TEST_CHAT, "bad", { buttons: [buttons] })).rejects.toThrow(PluginToolError);
  }
  await api.notify.sendMarkdown(TEST_CHAT, " pick ", { buttons: [Array(4).fill(link)], silent: true });
  await api.notify.sendMedia(TEST_CHAT, media);
  expect(host.sent).toHaveLength(5);
  expect(host.sent[3]).toMatchObject({ markdown: "pick", silent: true, buttons: [Array(4).fill(link)] });
  const denied = await mount({ automation: ["observe:message"] }, api => {
    api.on("message", async (_, ctx) => { await ctx.reply("no"); });
  });
  denied.host.enable(TEST_CHAT);
  await expect(denied.host.message({ text: "hello" })).rejects.toThrow(PluginPermissionError);
});

test("providers validate sources and reuse previous paths, timers and webhooks share plugin state", async () => {
  const search = { name: "lookup", async search({ query, count }: { query: string; count: number }) { return [{ title: query + count, url }]; } };
  const importer = defineKbImporter({
    id: "feed", name: "Feed", sourceSchema: z.object({ path: z.string() }),
    async fetch({ path }, ctx) {
      ctx.storage.set("latest", path);
      return { documents: [], unchanged: ctx.previous.has(path) ? [path] : [], complete: true };
    },
  });
  const order: string[] = [];
  let signal!: AbortSignal;
  const { api, host } = await mount({
    automation: ["provider:search", "provider:kb-import", "webhook", "interval", "skills"], storage: ["plugin"],
  }, (api) => {
    api.provide("search", search);
    api.provide("kb-importer", importer);
    api.skill({ id: "guide", name: "Guide", description: "How", content: "Steps" });
    api.every(60_000, (s) => { signal = s; api.log.info("tick"); });
    api.webhook(async (req) => {
      api.goals.emitWebhook("changed", await req.text());
      return new Response("accepted");
    });
    api.onDispose(() => { order.push("first"); });
    api.onDispose(() => { order.push("last"); });
  });
  expect(host.searchProvider).toBe(search);
  expect(host.skills[0]?.id).toBe("guide");
  expect(() => api.every(59_999, () => {})).toThrow(/interval/);
  expect(() => api.provide("search", search)).toThrow(/already/);
  expect(() => api.provide("kb-importer", importer)).toThrow(/twice/);
  expect(await host.search("term")).toEqual([{ title: "term5", url }]);
  await expect(host.fetchKb("feed", {})).rejects.toThrow();
  expect(await host.fetchKb("feed", { path: "a.md" }, new Map([["a.md", "hash"]]))).toMatchObject({ unchanged: ["a.md"] });
  expect(host.storage().get("latest")).toBe("a.md");
  expect(await (await host.webhook(new Request(url, { method: "POST", body: "new" }))).text()).toBe("accepted");
  expect(host.goalEvents).toEqual([{ tag: "changed", context: "new" }]);
  await host.tick();
  expect(host.logs).toEqual([{ level: "info", message: "tick" }]);
  expect(signal.aborted).toBe(false);
  await host.stop();
  await host.stop();
  expect(signal.aborted).toBe(true);
  expect(order).toEqual(["last", "first"]);
});

test("channel instances isolate events, secrets, HTTP and storage, and stop independently", async () => {
  const driver = defineChannelDriver({
    platform: "demo", name: "Demo", description: "Test", capabilities: new FakeChannel().capabilities,
    instanceConfigSchema: z.object({ label: z.string().default("default") }),
    createInstance(ctx) {
      ctx.reportStatus({ label: ctx.config.label });
      const native = defineChannelTool({
        name: "demo_send", description: "send", anyOf: ["chat"], schema: z.object({}),
        async execute() { return new ChannelToolResult(ctx.instanceId, { kind: "text", certainty: "sent" }); },
      });
      return Object.assign(new FakeChannel(ctx.instanceId, ctx.platform), { tools: [native] });
    },
  });
  const { host } = await mount({ channel: ["demo"], network: ["example.org"], storage: ["plugin"], tools: ["demo_send"] }, api => api.channel(driver));
  await expect(host.channel({ instanceId: "bad id" })).rejects.toThrow(/invalid/);
  await expect(host.channel({ platform: "other" })).rejects.toThrow(/driver/);
  const a = await host.channel({ platform: "demo", secrets: { key: "fixture" }, http: () => new Response("ok") });
  const b = await host.channel({ instanceId: "second" });
  const { ctx } = a;
  expect(a.statuses).toEqual([{ label: "default" }]);
  expect(ctx.secrets.has("key")).toBe(true);
  expect(ctx.secrets.resolve("key")).toBe("fixture");
  expect(() => b.ctx.secrets.resolve("key")).toThrow(PluginPermissionError);
  ctx.storage.set("cursor", 7);
  expect(ctx.storage.get("cursor")).toBe(7);
  expect(ctx.storage.keys()).toEqual(["cursor"]);
  expect(b.ctx.storage.keys()).toEqual([]);
  expect(ctx.storage.delete("cursor")).toBe(true);
  await expect(ctx.http.fetch("https://other.org")).rejects.toThrow(PluginPermissionError);
  expect(await (await ctx.http.fetch(url, { method: "POST", body: "data" })).text()).toBe("ok");
  expect(await a.requests[0]!.text()).toBe("data");
  expect(() => ctx.ws.connect("wss://example.org")).toThrow(/WebSocket/);
  expect(ctx.actions.lookup("unknown")).toBeNull();
  expect(ctx.verification.isPending(TEST_CHAT, "1")).toBe(false);
  const base = { instanceId: ctx.instanceId, platform: "demo", chatId: "1", chatType: "group", chatTitle: "G", timestampMs: 1, messageId: "m" } as const;
  const user = { ...TEST_USER, isBot: false };
  const events: InboundEvent[] = [
    { type: "message", message: { ...base, sender: user, kind: "text", text: "hi", attachments: [] } },
    { type: "member", event: { ...base, user, kind: "joined" } },
    { type: "action", action: { ...base, actionId: "a", data: "v", user } },
    { type: "reaction", reaction: { ...base, user, added: ["+"], removed: [] } },
    { type: "service", service: { ...base, kind: "pinned" } },
  ];
  for (const event of events) {
    expect(inboundInstanceId(event)).toBe(ctx.instanceId);
    expect(await ctx.inbound.dispatch(event)).toBe(true);
    await expect(b.ctx.inbound.dispatch(event)).rejects.toThrow(/instance/);
  }
  expect(a.events).toEqual(events);
  expect(b.events).toEqual([]);
  expect(ChannelToolResult.is(new ChannelToolResult("ok", { kind: "media", certainty: "uncertain" }))).toBe(true);
  expect(ChannelToolResult.is({ data: "ok" })).toBe(false);
  expect(new ChannelFormatError("markup").name).toBe("ChannelFormatError");
  await a.stop();
  expect(await ctx.inbound.dispatch(events[0]!)).toBe(false);
  expect(ctx.signal.aborted).toBe(true);
  expect(b.ctx.signal.aborted).toBe(false);
  await host.stop();
  expect(b.ctx.signal.aborted).toBe(true);
});

test("playbook contexts collect gaps and analysis tools return structured failures and bounded results", async () => {
  const book = definePlaybook({
    id: "watch", title: "Watch", description: "Watch", schemaVersion: 1,
    paramsSchema: z.object({}), stateSchema: z.object({}),
    async collect(ctx) {
      ctx.addGap({ area: "feed", reason: "offline" });
      return { collected: null, coverageGaps: [] };
    },
    render: () => ({ outcome: "skipped", summary: "", nextState: {} }),
  });
  const { host } = await mount({ automation: ["playbook:watch"] }, api => api.playbook(book));
  const ctx = host.playbookContext({});
  await host.playbooks.get("watch")!.collect(ctx, null);
  expect(new PlaybookAbortError("offline", ctx.gaps).coverageGaps).toEqual([{ area: "feed", reason: "offline" }]);
  await expect(ctx.analysis({ messages: [] })).rejects.toThrow(/analysis/);
  expect(() => ctx.githubReaders({})).toThrow(/githubReaders/);
  const outcomes: boolean[] = [];
  const runner = playbookToolRunner([{
    name: "read", description: "Read", schema: z.object({ n: z.number().default(1) }),
    async run({ n }) {
      if (n < 0) throw new Error("offline");
      return n > 1 ? "x".repeat(n) : { n };
    },
  }], (_, ok) => outcomes.push(ok));
  expect(runner.definitions()[0]?.parameters.type).toBe("object");
  const run = (argumentsJson: string, name = "read") => runner.run({ name, argumentsJson, id: "1" });
  expect((await run("", "unknown")).isError).toBe(true);
  expect((await run("{")).isError).toBe(true);
  expect((await run('{"n":false}')).content).toContain("Invalid arguments");
  expect(await run("")).toEqual({ content: '{"n":1}', isError: false });
  expect(await run('{"n":-1}')).toEqual({ content: "The tool failed: offline", isError: true });
  expect((await run('{"n":24001}')).content).toBe("x".repeat(24000) + "…(truncated)");
  expect(outcomes).toEqual([false, true, false, true]);
});

test("approval hashes follow canonical permission order and distinguish risk or broader network grants", () => {
  const permissions = normalizePermissions({ network: ["b.example.org", "a.example.org"] });
  const grant = { permissions, risk: "standard" as const };
  expect(permissions.network).toEqual(["a.example.org", "b.example.org"]);
  expect(permissionsHash(grant)).toBe(permissionsHash({ ...grant, permissions: { ...permissions, network: [...permissions.network].reverse() } }));
  expect(permissionsHash(grant)).not.toBe(permissionsHash({ ...grant, risk: "elevated" }));
  expect(permissionsHash(grant)).not.toBe(permissionsHash({ ...grant, permissions: { ...permissions, network: ["*.example.org"] } }));
  expect(effectiveRisk({ risk: "safe", permissions })).toBe("standard");
  expect(effectiveRisk({ risk: "safe", permissions: normalizePermissions({ automation: ["observe:message"] }) })).toBe("elevated");
});

test("invalid registrations leave no callable command, importer, skill or provider", async () => {
  const { api, host } = await mount({ automation: ["command:empty", "provider:kb-import", "skills"] });
  expect(() => api.command({ name: "empty", description: " ", anyOf: ["chat"], handler() {} })).toThrow(/description/);
  expect(() => api.skill({ ...meta, content: "" })).toThrow(/content/);
  expect(() => api.provide("kb-importer", { id: "bad id", name: "Bad", sourceSchema: z.object({}),
    async fetch() { return { documents: [], complete: false }; } })).toThrow(/importer/);
  expect(() => api.provide("unknown" as never, {} as never)).toThrow(/unknown provider/);
  expect(host.commands.size).toBe(0);
  expect(host.skills).toEqual([]);
  await expect(host.fetchKb("bad id", {})).rejects.toThrow(/no knowledge-base/);
  await expect(host.search("term")).rejects.toThrow(/no search/);
  await expect(host.webhook(new Request(url))).rejects.toThrow(/no webhook/);
});
