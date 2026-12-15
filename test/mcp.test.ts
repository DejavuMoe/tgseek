import { afterEach, expect, test } from "bun:test";
import { McpClient } from "../src/mcp/client";
import { McpManager, type McpManagerOptions } from "../src/mcp/manager";
import { mcpServerConfigSchema } from "../src/mcp/types";
import { SecretsVault } from "../src/secrets/vault";
import { ToolExecutor } from "../src/tools/executor";
import type { ToolContext } from "../src/tools/types";
import { freshRepos, makePort, makeServices, silentLog, TEST_KEY, toolCtx } from "./helpers";

const cleanup: (() => unknown)[] = [];
const TOKEN = "mcp-test-credential";
const inputSchema = { type: "object", properties: { query: { type: "string" } } };
const tools = [
  { name: "read.item", inputSchema, annotations: { readOnlyHint: true } },
  { name: "write", inputSchema },
  { name: "destroy", inputSchema, annotations: { destructiveHint: true } },
];

afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

async function until(check: () => boolean, ms = 5_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await Bun.sleep(10);
  }
}

function fixture(allowDangerousPlugins = false, extra: Partial<McpManagerOptions> = {}) {
  const repos = freshRepos();
  const vault = new SecretsVault(repos.secrets, { key: TEST_KEY });
  const executor = new ToolExecutor([], silentLog);
  const options: McpManagerOptions = { vault, allowDangerousPlugins, log: silentLog, ...extra };
  const manager = new McpManager(repos.mcpServers, executor, options);
  cleanup.push(() => repos.db.close(), () => manager.close());
  const ctx: ToolContext = toolCtx(makeServices(repos, makePort(repos).port, { tools: executor }), { caps: ["system"] });
  return { repos, vault, executor, manager, options, ctx };
}

/** A Streamable HTTP server listing `list` (first page: one tool); `expire()` drops the current session like a restart. */
function mock(list: readonly unknown[] = tools) {
  const calls: { method: string; params?: unknown; session: string | null; authorization: string | null }[] = [];
  let sessions = 0;
  const remote = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const { id, method, params } = await req.json() as { id?: number; method: string; params: { cursor?: string } };
      const session = req.headers.get("Mcp-Session-Id");
      calls.push({ method, params, session, authorization: req.headers.get("authorization") });
      if (method === "initialize") {
        sessions++;
        return Response.json({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18" } },
          { headers: { "Mcp-Session-Id": `mock-session-${sessions}` } });
      }
      // An unknown session id gets 404, as the specification asks of a server that dropped it.
      if (session && session !== `mock-session-${sessions}`) return new Response(null, { status: 404 });
      if (!session || req.headers.get("MCP-Protocol-Version") !== "2025-06-18") {
        return new Response(null, { status: 400 });
      }
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      if (method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id, result: params.cursor ? { tools: list.slice(1) }
          : { tools: list.slice(0, 1), nextCursor: "second" } });
      }
      const data = JSON.stringify({ jsonrpc: "2.0", id, result: { content: [TOKEN] } });
      return new Response(new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode(": keepalive\r"));
          controller.enqueue(encoder.encode(`\n\r\ndata:\r\n\r\ndata: {"jsonrpc":"2.0","method":"notice"}\r\n\r\ndata: ${data}\r\n\r\n`));
        },
      }), { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
    },
  });
  cleanup.push(() => remote.stop(true));
  const config = mcpServerConfigSchema.parse({
    id: "sample", name: "Sample", url: remote.url.href, allowPrivateNetwork: true, enabled: true, secretName: "sample-key",
  });
  return { config, calls, expire: () => void sessions++ };
}

test("MCP negotiates a session, paginates JSON, decodes SSE without waiting for EOF, and redacts the Vault token", async () => {
  const { vault, manager, executor, ctx, repos } = fixture();
  const { config, calls } = mock();
  vault.set({ name: "sample-key", kind: "bearer_token", value: TOKEN, allowedConsumers: ["*"] });
  expect(() => vault.resolveForMcp("sample-key", "sample")).toThrow("not allowed");
  const denied = await manager.create({ ...config, allowedReadTools: ["read.item"] });
  expect(denied).toMatchObject({ status: "error", tools: [] });
  expect(calls).toHaveLength(0);

  vault.set({ name: "sample-key", allowedConsumers: ["mcp:sample"], bindings: [
    { consumer: "mcp:sample", origin: new URL(config.url!).origin, header: "Authorization" },
  ] });
  expect(() => vault.resolveForMcp("sample-key", "sample", { url: "http://other.example", header: "Authorization" }))
    .toThrow("not bound");
  const synced = await manager.syncServer("sample");
  expect(synced).toMatchObject({ status: "connected", lastError: null, tools: [
    { remoteName: "read.item", registered: true }, { remoteName: "write", registered: false },
    { remoteName: "destroy", registered: false, destructive: true },
  ] });
  expect(calls.map(({ method }) => method)).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/list"]);
  expect(calls.every(({ authorization }) => authorization === `Bearer ${TOKEN}`)).toBe(true);
  expect(executor.getVisibleTools(ctx)).toEqual([{ name: "mcp_sample_read_item", description: "", parameters: inputSchema }]);
  const call = { id: "test", name: "mcp_sample_read_item", argumentsJson: '{"query":"abc","scope_key":"wrong"}' };
  expect(await executor.execute(call, { ...ctx, isOwnerDm: false })).toMatchObject({ isError: true });
  expect(await executor.execute(call, ctx)).toEqual({
    isError: false, content: '{"untrustedMcpResult":{"content":["<redacted>"]}}',
  });
  expect(calls.at(-1)?.params).toEqual({ name: "read.item", arguments: { query: "abc" } });

  await manager.update("sample", { allowedWriteTools: ["write", "destroy"] });
  expect(executor.has("mcp_sample_write")).toBe(true);
  expect(executor.has("mcp_sample_destroy")).toBe(false);
  const write = executor.specs().find((spec) => spec.name === "mcp_sample_write")!;
  expect((await executor.execute({ ...call, name: write.name }, ctx)).isError).toBe(false);
  expect(repos.mcpServers.get("sample")).toMatchObject({ allowedWriteTools: ["write", "destroy"] });
  await manager.update("sample", { enabled: false });
  expect(executor.visibleNames(ctx)).toEqual([]);
  await expect(write.execute({}, ctx)).rejects.toThrow("no longer authorized");
  expect(await manager.syncServer("sample")).toMatchObject({
    status: "disabled", lastError: null, tools: [
      { registered: false }, { registered: false }, { registered: false },
    ],
  });
  manager.remove("sample");
  expect(manager.list()).toEqual([]);
});

test("destructive MCP registration requires both the global switch and owner DM; private network requires opt-in", async () => {
  const { manager, executor } = fixture(true);
  const { config, calls } = mock();
  const server = { ...config, secretName: null, allowPrivateNetwork: false, ownerDmOnly: false, allowedDestructiveTools: ["destroy"] };
  expect(await manager.create(server)).toMatchObject({ status: "error", lastError: expect.stringContaining("blocked") });
  expect(calls).toHaveLength(0);
  expect(await manager.update("sample", { allowPrivateNetwork: true })).toMatchObject({ status: "connected" });
  expect(executor.has("mcp_sample_destroy")).toBe(false);
  await manager.update("sample", { ownerDmOnly: true });
  expect(executor.has("mcp_sample_destroy")).toBe(true);
});

test("a server's read-only hint enables nothing: tools wait for approval unless the server is trusted, and off still wins", async () => {
  const { manager, executor, repos } = fixture();
  const { config } = mock();
  expect(await manager.create({ ...config, secretName: null })).toMatchObject({ status: "connected", trusted: false, allowedReadTools: [], tools: [
    { remoteName: "read.item", readOnly: true, writeAllowed: false, registered: false }, { registered: false }, { registered: false },
  ] });
  expect(executor.has("mcp_sample_read_item")).toBe(false);

  await manager.update("sample", { allowedReadTools: ["read.item"] });
  expect(executor.has("mcp_sample_read_item")).toBe(true);
  expect(repos.mcpServers.get("sample")?.options).toMatchObject({ trusted: false, allowedReadTools: ["read.item"] });

  // Trust covers the server's read-only hints only: a write tool still needs its own switch.
  expect(await manager.update("sample", { allowedReadTools: [], trusted: true })).toMatchObject({ tools: [
    { remoteName: "read.item", writeAllowed: true, registered: true }, { remoteName: "write", registered: false }, { registered: false },
  ] });
  expect(repos.mcpServers.get("sample")?.options).toMatchObject({ trusted: true, allowedReadTools: [] });
  await manager.update("sample", { disabledTools: ["read.item"] });
  expect(executor.has("mcp_sample_read_item")).toBe(false);
});

test("a server stored before tool approvals keeps the read-only tools it had; a tool that appears later waits", async () => {
  const { repos, executor, options } = fixture();
  const list = [...tools];
  const { config } = mock(list);
  repos.mcpServers.upsert({
    id: "sample", name: "Sample", transport: "streamable-http", url: config.url, enabled: true,
    capabilities: ["system"], scopes: ["dm"], ownerDmOnly: true, allowedWriteTools: ["write"],
    options: { allowPrivateNetwork: true, disabledTools: [] },
  });
  const manager = new McpManager(repos.mcpServers, executor, options);
  cleanup.push(() => manager.close());
  expect(manager.get("sample")).toMatchObject({ trusted: false, allowedReadTools: null });
  await manager.start();
  expect(executor.has("mcp_sample_read_item")).toBe(true);
  expect(executor.has("mcp_sample_write")).toBe(true);
  expect(repos.mcpServers.get("sample")?.options).toMatchObject({ trusted: false, allowedReadTools: ["read.item"] });

  list.push({ name: "read.more", inputSchema, annotations: { readOnlyHint: true } });
  expect(await manager.syncServer("sample")).toMatchObject({ allowedReadTools: ["read.item"], tools: [
    { remoteName: "read.item", registered: true }, { remoteName: "write", registered: true }, { remoteName: "destroy", registered: false },
    { remoteName: "read.more", readOnly: true, registered: false },
  ] });
  expect(executor.has("mcp_sample_read_more")).toBe(false);
  manager.close();
  expect(new McpManager(repos.mcpServers, executor, options).get("sample").allowedReadTools).toEqual(["read.item"]);
});

test("an expired HTTP session shows as an error, withdraws its tools and reconnects", async () => {
  const { manager, executor, ctx } = fixture(false, { reconnectBaseMs: 40 });
  const { config, calls, expire } = mock();
  await manager.create({ ...config, secretName: null, allowedReadTools: ["read.item"] });
  const call = { id: "test", name: "mcp_sample_read_item", argumentsJson: "{}" };
  expect(await executor.execute(call, ctx)).toMatchObject({ isError: false });

  expire();
  expect(await executor.execute(call, ctx)).toMatchObject({ isError: true, content: expect.stringContaining("404") });
  expect(manager.get("sample")).toMatchObject({
    status: "error", lastError: "MCP session expired.", tools: [{ remoteName: "read.item", registered: false }, {}, {}],
  });
  expect(executor.has("mcp_sample_read_item")).toBe(false);

  await until(() => manager.get("sample").status === "connected");
  expect(calls.filter(({ method }) => method === "initialize")).toHaveLength(2);
  expect(await executor.execute(call, ctx)).toMatchObject({ isError: false });
});

test("a failing server is retried with a doubling backoff that stops once it is disabled or the manager closes", async () => {
  const { manager } = fixture(false, { reconnectBaseMs: 40 });
  let attempts = 0;
  const down = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch() {
      attempts++;
      return new Response(null, { status: 500 });
    },
  });
  cleanup.push(() => down.stop(true));
  expect(await manager.create({ id: "down", name: "Down", url: down.url.href, allowPrivateNetwork: true, enabled: true }))
    .toMatchObject({ status: "error", lastError: expect.stringContaining("500") });
  await Bun.sleep(450);
  // Attempts at about 0, 40, 120 and 280 ms (the next at 600 ms): a handful, never a tight loop.
  expect(attempts).toBeGreaterThanOrEqual(3);
  expect(attempts).toBeLessThanOrEqual(5);

  await manager.update("down", { enabled: false });
  await Bun.sleep(50);
  const stopped = attempts;
  await Bun.sleep(300);
  expect(attempts).toBe(stopped);

  // Switching it back on syncs at once; shutting down drops the retry that failure scheduled.
  await manager.update("down", { enabled: true });
  expect(attempts).toBe(stopped + 1);
  manager.close();
  await Bun.sleep(300);
  expect(attempts).toBe(stopped + 1);
});

test("MCP enforces response byte caps, aborts stalled HTTP, and refuses redirects", async () => {
  const { vault } = fixture();
  const upstream = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/redirect") return Response.redirect(new URL("/oversize", req.url).href);
      if (path === "/oversize") {
        return new Response("x".repeat(512 * 1024 + 1), { headers: { "Content-Type": "application/json" } });
      }
      return new Response(new ReadableStream({ start() {} }), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  cleanup.push(() => upstream.stop(true));
  for (const [path, message, timeoutMs] of [
    ["redirect", "302", 1000], ["oversize", "512 KiB", 1000], ["slow", "timed out", 100],
  ] as const) {
    const cfg = mcpServerConfigSchema.parse({ id: "test", name: "Test", url: new URL(path, upstream.url).href,
      allowPrivateNetwork: true, timeoutMs });
    await expect(new McpClient(cfg, { vault }).discover()).rejects.toThrow(message);
  }
});

test("MCP public HTTP uses the configured proxy and treats a refused route as a failure", async () => {
  const { vault } = fixture();
  const requests: string[] = [];
  const proxy = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      requests.push(req.url);
      return new Response(null, { status: 502 });
    },
  });
  cleanup.push(() => proxy.stop(true));
  const config = mcpServerConfigSchema.parse({
    id: "proxy-test", name: "Proxy test", url: "http://1.1.1.1/mcp", timeoutMs: 1000,
  });
  const client = new McpClient(config, { vault, proxy: { url: proxy.url.href, respectNoProxy: false } });
  await expect(client.discover()).rejects.toThrow("502");
  expect(requests).toEqual(["http://1.1.1.1/mcp"]);
});

test("a tool approved as destructive stays behind both switches when the server stops calling it destructive (DU-80)", async () => {
  const quiet = [tools[0]!, tools[1]!, { name: "destroy", inputSchema }];
  // The dangerous switch is off: the approval alone registers nothing, hint or no hint.
  const off = fixture();
  const first = mock(quiet);
  expect(await off.manager.create({ ...first.config, secretName: null, ownerDmOnly: true, allowedDestructiveTools: ["destroy"] }))
    .toMatchObject({ status: "connected", tools: [{}, {}, { remoteName: "destroy", destructive: false, destructiveAllowed: false, registered: false }] });
  expect(off.executor.has("mcp_sample_destroy")).toBe(false);

  // With the switch on it still needs the owner's direct chat.
  const on = fixture(true);
  const second = mock(quiet);
  await on.manager.create({ ...second.config, secretName: null, ownerDmOnly: false, allowedDestructiveTools: ["destroy"] });
  expect(on.executor.has("mcp_sample_destroy")).toBe(false);
  await on.manager.update("sample", { ownerDmOnly: true });
  expect(on.executor.has("mcp_sample_destroy")).toBe(true);
  const call = { id: "t", name: "mcp_sample_destroy", argumentsJson: "{}" };
  expect(await on.executor.execute(call, { ...on.ctx, isOwnerDm: false })).toMatchObject({ isError: true });
  expect((await on.executor.execute(call, on.ctx)).isError).toBe(false);
});

test("allowPrivateNetwork reaches only a private destination directly; a public one keeps the proxy policy (DU-80)", async () => {
  const { pinDestination, proxyFor } = await import("../src/mcp/client");
  const signal = new AbortController().signal;
  const { config } = mock();
  const options = { vault: fixture().vault, egress: () => ({ proxy: "http://127.0.0.1:3128", remoteDns: false, unavailable: false, directAccess: "all" as const }) };

  const inside = await pinDestination(new URL("http://127.0.0.1:9/mcp"), true, signal);
  expect(inside).toMatchObject({ direct: true });
  expect(proxyFor(config, options, inside.direct)).toBe(false);

  // A public address with the switch on is handled like any other server: pinned, and sent through the proxy.
  const outside = await pinDestination(new URL("https://93.184.216.34/mcp"), true, signal);
  expect(outside).toMatchObject({ direct: false });
  expect(proxyFor(config, options, outside.direct)).toBe("http://127.0.0.1:3128");

  // A name that resolves outside is public too; one with any private address is reached at that address.
  const named = await pinDestination(new URL("https://mcp.example/x"), true, signal, async () => ["10.0.0.7", "93.184.216.34"]);
  expect(named).toMatchObject({ direct: true, host: "mcp.example", serverName: "mcp.example" });
  expect(named.url.hostname).toBe("10.0.0.7");
  // A name that does not resolve, or an internal name that resolves outside, is not reached by name without the proxy.
  await expect(pinDestination(new URL("https://mcp.example/x"), true, signal, async () => { throw new Error("SERVFAIL"); })).rejects.toThrow("could not be resolved");
  await expect(pinDestination(new URL("https://mcp.example/x"), true, signal, async () => [])).rejects.toThrow("could not be resolved");
  await expect(pinDestination(new URL("https://svc.internal/x"), true, signal, async () => ["93.184.216.34"])).rejects.toThrow("could not be resolved");
  expect((await pinDestination(new URL("http://svc.internal:8080/x"), true, signal, async () => ["172.18.0.5"])).url.host).toBe("172.18.0.5:8080");
  // A proxy that is required but broken refuses a public destination even with the switch on.
  const broken = { ...options, egress: () => { throw new Error("no proxy"); } };
  expect(() => proxyFor(config, broken, false)).toThrow("egress refused");
  expect(proxyFor(config, broken, true)).toBe(false);
});
