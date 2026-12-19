import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePlugin, PluginPermissionError, PluginToolError, SDK_VERSION, type PluginTtsProvider, type PluginWebSocket } from "@tgseek/sdk";
import { createTestHost, type PluginWebSocket as TestWebSocket, type PluginWebSocketOptions } from "@tgseek/sdk/testing";
import type { AppConfig } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import { createKernel, PluginManager } from "../src/kernel";
import { PluginMediaProviders } from "../src/llm/plugin-media";
import { McpManager } from "../src/mcp/manager";
import { stdioConfined } from "../src/mcp/stdio-client";
import { PlaybookRegistry } from "../src/playbooks";
import { PluginHooks, PluginScopes } from "../src/plugins";
import { toPluginDefinition } from "../src/sdk/runtime";
import { SecretsVault } from "../src/secrets/vault";
import { RuntimeSettings } from "../src/settings";
import { ToolExecutor } from "../src/tools/executor";
import { TaskTracker } from "../src/util/tasks";
import { ProxyRouter } from "../src/web/proxy-router";
import { freshRepos, silentLog, TEST_KEY } from "./helpers";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const endpoint = "wss://speech.example.invalid/voice";
type MediaContext = Parameters<PluginTtsProvider["synthesize"]>[1];

function voice(network: string[], run: (ctx: MediaContext) => Promise<void>) {
  return definePlugin({
    id: "voice-box", name: "Voice", description: "Tests media sockets.", version: "1.0.0",
    permissions: { automation: ["provider:tts"], network },
    setup(api) {
      expect("ws" in api).toBe(false);
      api.ttsProvider({
        name: "Speech",
        async synthesize(_, ctx) {
          await run(ctx);
          return { bytes: new Uint8Array(1), mime: "audio/mpeg", format: "mp3" };
        },
      });
    },
  });
}

test("SDK 2.7.0 exports media socket types from both entry points and the mock checks grants before connecting", async () => {
  expect(SDK_VERSION).toBe("2.7.0");
  const calls: unknown[] = [];
  const socket = {} as WebSocket;
  const plugin = voice(["*.example.invalid"], async ({ ws, http, signal }) => {
    const transport: TestWebSocket = ws satisfies PluginWebSocket;
    expect(http.getText).toBeFunction();
    expect(signal.aborted).toBe(false);
    expect(() => transport.connect("ws://speech.example.invalid")).toThrow();
    expect(() => transport.connect("wss://example.invalid")).toThrow(PluginPermissionError);
    expect(transport.connect(endpoint, { protocols: "audio" })).toBe(socket);
  });
  const host = await createTestHost(plugin, {
    wsConnect(url, options?: PluginWebSocketOptions) {
      calls.push([url, options]);
      return socket;
    },
  });
  await host.synthesize("hello");
  expect(calls).toEqual([[endpoint, { protocols: "audio" }]]);
  await host.stop();
});

async function mounted(network: string[] = ["*.example.invalid"]) {
  const repos = freshRepos();
  const settings = new RuntimeSettings(repos.settings);
  const router = new ProxyRouter({ settings, log: silentLog });
  await router.start();
  const media = new PluginMediaProviders();
  const scopes = new PluginScopes(repos.pluginScopes);
  const ctx = createKernel({
    repos, tools: new ToolExecutor([], silentLog), playbooks: new PlaybookRegistry(), secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
    http: new ReadOnlyHttpClient({ route: () => router.route("webAndPlugins") }),
    tasks: new TaskTracker(), log: silentLog, appConfig: { timeZone: "UTC" } as AppConfig,
    pluginHost: { scopes, hooks: new PluginHooks({ scopes, log: silentLog }), media },
  }, silentLog);
  let current: MediaContext;
  const plugin = voice(network, async (context) => {
    current = context;
    await new Promise<void>(resolve => context.signal.addEventListener("abort", () => resolve(), { once: true }));
  });
  const manager = new PluginManager(ctx, [toPluginDefinition(plugin)], silentLog);
  cleanups.push(() => repos.db.close(), () => router.stop(), () => manager.disposeAll());
  await manager.enable(plugin.id);
  function start() {
    const controller = new AbortController();
    const done = media.get("tts", plugin.id)!.call({ text: "hello" }, controller.signal);
    return { ...current, controller, done };
  }
  return { settings, router, start, disable: () => manager.disable(plugin.id) };
}

test("a real provider rejects plaintext, undeclared hosts, credentials, malformed headers and subprotocols", async () => {
  const { start } = await mounted();
  const { ws, http, signal } = start();
  expect(http.getText).toBeFunction();
  expect("mediaSocketRoute" in http).toBe(false);
  expect(signal.aborted).toBe(false);
  for (const scheme of ["ws:", "http:", "https:", "file:"]) {
    expect(() => ws.connect(endpoint.replace("wss:", scheme))).toThrow(PluginToolError);
  }
  expect(() => ws.connect("wss://other.invalid")).toThrow(PluginPermissionError);
  expect(() => ws.connect("wss://user:pass@speech.example.invalid")).toThrow(PluginToolError);
  expect(() => ws.connect(endpoint, { headers: { "x-bad\r": "a" } })).toThrow("Invalid WebSocket header");
  expect(() => ws.connect(endpoint, { headers: { "X-Test": "x\r\nvalue" } })).toThrow("Invalid WebSocket header");
  expect(() => ws.connect(endpoint, { protocols: ["x\ny"] })).toThrow("Invalid WebSocket protocol");
});

test("a wildcard grant still excludes internal names and non-public IP literals", async () => {
  const { start } = await mounted(["*"]);
  const { ws } = start();
  for (const host of ["localhost", "localhost.", "a.local", "a.internal", "127.0.0.1", "127.1", "169.254.169.254", "[::1]", "[::ffff:127.0.0.1]"]) {
    expect(() => ws.connect(`wss://${host}/`)).toThrow("public WebSocket host");
  }
});

function loopbackProxy(settings: RuntimeSettings) {
  // Accept only the CONNECT handshake on loopback. No upstream server or public DNS is needed.
  const request = Promise.withResolvers<string>();
  const proxy = Bun.listen({
    hostname: "127.0.0.1", port: 0,
    socket: { data(_, bytes) { request.resolve(bytes.toString().split("\r\n")[0]!); } },
  });
  cleanups.push(() => proxy.stop(true));
  settings.update({ webProxy: `http://127.0.0.1:${proxy.port}` });
  return request.promise;
}

const closed = (ws: WebSocket) => new Promise<void>(resolve => ws.addEventListener("close", () => resolve(), { once: true }));

test("media sockets follow live webAndPlugins policy, share four slots and close on request abort and disable", async () => {
  const { settings, router, start, disable } = await mounted();
  const first = start();
  settings.update({ webDirectAccess: "none" });
  expect(() => first.ws.connect(endpoint)).toThrow(PluginToolError);
  settings.update({ proxyRouting: { ...settings.values.proxyRouting, webAndPlugins: "proxy" } });
  expect(() => first.ws.connect(endpoint)).toThrow("Network proxy is unavailable.");

  const request = loopbackProxy(settings);
  await router.settled();
  const second = start();
  const socket = first.ws.connect(endpoint, { protocols: ["audio"], headers: { Host: "ignore.invalid", "X-Client": "test" } });
  expect(await request).toBe("CONNECT speech.example.invalid:443 HTTP/1.1");
  const others = Array.from({ length: 3 }, () => second.ws.connect(endpoint));
  expect(() => second.ws.connect(endpoint)).toThrow("at most four");
  const firstClosed = closed(socket);
  first.controller.abort();
  await firstClosed;
  await first.done;
  expect(() => first.ws.connect(endpoint)).toThrow("ended");
  expect(others.every(s => s.readyState === WebSocket.CONNECTING)).toBe(true);
  others.push(second.ws.connect(endpoint));
  const stopped = Promise.all(others.map(closed));
  await disable();
  await stopped;
  await second.done;
  expect(second.signal.aborted).toBe(true);
  expect(others.every(s => s.readyState === WebSocket.CLOSED)).toBe(true);
});

test.each([
  ["abort", "normal"], ["disable", "normal"],
  ["abort", "overridden"], ["disable", "overridden"],
])("forged socket state and shadowed close cannot free a slot or prevent %s cleanup with %s Symbol.hasInstance", async (action, mode) => {
  const { settings, router, start, disable } = await mounted();
  const request = loopbackProxy(settings);
  await router.settled();
  const call = start();
  const original = Object.getOwnPropertyDescriptor(WebSocket, Symbol.hasInstance);
  let sockets: WebSocket[];
  try {
    if (mode === "overridden") Object.defineProperty(WebSocket, Symbol.hasInstance, { value: () => false, configurable: true });
    sockets = Array.from({ length: 4 }, () => call.ws.connect(endpoint));
  } finally {
    if (original) Object.defineProperty(WebSocket, Symbol.hasInstance, original);
    else Reflect.deleteProperty(WebSocket, Symbol.hasInstance);
  }
  await request;
  const socket = sockets[0]!;
  const state = Object.getOwnPropertyDescriptor(WebSocket.prototype, "readyState")!.get!;
  Object.defineProperty(socket, "readyState", { get: () => WebSocket.CLOSED });
  socket.dispatchEvent(new Event("close"));
  socket.dispatchEvent(new Event("error"));
  expect(state.call(socket)).toBe(WebSocket.CONNECTING);
  expect(() => call.ws.connect(endpoint)).toThrow("at most four");

  for (const s of sockets) s.close = () => {};
  const stopped = Promise.all(sockets.map(closed));
  if (action === "abort") call.controller.abort();
  else await disable();
  await stopped;
  await call.done;
  expect(sockets.every(s => state.call(s) === WebSocket.CLOSED)).toBe(true);
});

test("MCP exposes live stdio confinement only while connected", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "tgseek-mcp-view-"));
  const repos = freshRepos();
  const manager = new McpManager(repos.mcpServers, new ToolExecutor([], silentLog), {
    dataDir, allowDangerousPlugins: false, log: silentLog, vault: new SecretsVault(repos.secrets, { key: TEST_KEY }),
  });
  cleanups.push(() => rm(dataDir, { recursive: true, force: true, maxRetries: 4 }), () => repos.db.close(), () => manager.close());
  const script = `for await (const line of console) { const {id,method}=JSON.parse(line); if(id!=null) console.log(JSON.stringify({jsonrpc:"2.0",id,result:method==="initialize"?{protocolVersion:"2025-06-18"}:{tools:[]}})) }`;
  const view = await manager.create({ id: "local", name: "Local", transport: "stdio", command: "bun", args: ["-e", script], enabled: true });
  expect(view.status).toBe("connected");
  expect(view.confinement).toEqual(stdioConfined() ? { confined: true, network: "direct" } : { confined: false, network: null });
  expect((await manager.update("local", { enabled: false })).confinement).toBeNull();
  const remote = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const { id, method } = await req.json() as { id?: number; method: string };
      if (id === undefined) return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: "2.0", id, result: method === "initialize" ? { protocolVersion: "2025-06-18" } : { tools: [] } });
    },
  });
  cleanups.push(() => remote.stop(true));
  const http = await manager.create({ id: "remote", name: "Remote", url: remote.url.href, allowPrivateNetwork: true, enabled: true });
  expect(http).toMatchObject({ status: "connected", confinement: null });
});
