import { afterEach, expect, test } from "bun:test";
import { McpClient } from "../src/mcp/client";
import { McpManager } from "../src/mcp/manager";
import { mcpServerConfigSchema } from "../src/mcp/types";
import { SecretsVault } from "../src/secrets/vault";
import { ToolExecutor } from "../src/tools/executor";
import type { ToolContext } from "../src/tools/types";
import { serveSandbox } from "../sandbox/server";
import { freshRepos, makePort, makeServices, OWNER_ID, silentLog } from "./helpers";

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

function fixture(allowDangerousPlugins = false) {
  const repos = freshRepos();
  const vault = new SecretsVault(repos.secrets, { encryptionKey: "mcp-test-vault-key" });
  const executor = new ToolExecutor([], silentLog);
  const options = { vault, allowDangerousPlugins, log: silentLog };
  const manager = new McpManager(repos.settings, executor, options);
  cleanup.push(() => repos.db.close(), () => manager.close());
  const ctx: ToolContext = {
    caller: { id: OWNER_ID, isOwner: true, displayName: "Owner", caps: new Set(["system"]) },
    scope: { type: "dm", key: `dm:${OWNER_ID}`, chatId: OWNER_ID },
    isOwnerDm: true,
    chatTitle: "Owner",
    services: makeServices(repos, makePort(repos).port, { tools: executor }),
    log: silentLog,
  };
  return { repos, vault, executor, manager, options, ctx };
}

function mock() {
  const calls: { method: string; params?: unknown; session: string | null; authorization: string | null }[] = [];
  const remote = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const { id, method, params } = await req.json() as { id?: number; method: string; params: { cursor?: string } };
      const session = req.headers.get("Mcp-Session-Id");
      calls.push({ method, params, session, authorization: req.headers.get("authorization") });
      if (method === "initialize") {
        return Response.json({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18" } },
          { headers: { "Mcp-Session-Id": "mock-session" } });
      }
      if (session !== "mock-session" || req.headers.get("MCP-Protocol-Version") !== "2025-06-18") {
        return new Response(null, { status: 400 });
      }
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      if (method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id, result: params.cursor ? { tools: tools.slice(1) }
          : { tools: tools.slice(0, 1), nextCursor: "second" } });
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
  return { config, calls };
}

test("MCP negotiates a session, paginates JSON, decodes SSE without waiting for EOF, and redacts the Vault token", async () => {
  const { vault, manager, executor, ctx, repos } = fixture();
  const { config, calls } = mock();
  vault.set({ name: "sample-key", kind: "bearer_token", value: TOKEN, allowedPlaybooks: ["*"] });
  expect(() => vault.resolveForMcp("sample-key", "sample")).toThrow("not allowed");
  const denied = await manager.create(config);
  expect(denied).toMatchObject({ status: "error", tools: [] });
  expect(calls).toHaveLength(0);

  vault.set({ name: "sample-key", allowedPlaybooks: ["mcp:sample"], bindings: [
    { consumer: "mcp:sample", origin: new URL(config.url).origin, header: "Authorization" },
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
  expect(JSON.parse(repos.settings.get("mcp.servers")!)[0]).toMatchObject({ allowedWriteTools: ["write", "destroy"] });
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
  const server = { ...config, secretName: null, allowPrivateNetwork: false, ownerDmOnly: false, allowedWriteTools: ["destroy"] };
  expect(await manager.create(server)).toMatchObject({ status: "error", lastError: expect.stringContaining("blocked") });
  expect(calls).toHaveLength(0);
  expect(await manager.update("sample", { allowPrivateNetwork: true })).toMatchObject({ status: "connected" });
  expect(executor.has("mcp_sample_destroy")).toBe(false);
  await manager.update("sample", { ownerDmOnly: true });
  expect(executor.has("mcp_sample_destroy")).toBe(true);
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

test("sandbox MCP rejects unauthenticated requests and advertises the two policy levels", async () => {
  const sidecar = serveSandbox({ token: TOKEN, port: 0 });
  cleanup.push(() => sidecar.stop(true));
  expect((await fetch(new URL("mcp", sidecar.url), { method: "POST" })).status).toBe(401);
  const response = await fetch(new URL("mcp", sidecar.url), {
    method: "POST", headers: { Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  expect(await response.json()).toMatchObject({ result: { tools: [
    { name: "python_run", annotations: { readOnlyHint: true, destructiveHint: false } },
    { name: "bash_exec", annotations: { readOnlyHint: false, destructiveHint: true } },
  ] } });
});

const sandboxUrl = process.env.TGSEEK_TEST_SANDBOX_URL;
test.skipIf(!sandboxUrl)("container sandbox strips the environment, confines I/O, caps output and times out", async () => {
  const { vault } = fixture();
  vault.set({ name: "test-token", kind: "bearer_token", value: TOKEN, allowedPlaybooks: ["mcp:sandbox"] });
  const config = mcpServerConfigSchema.parse({
    id: "sandbox", name: "Sandbox", url: sandboxUrl, allowPrivateNetwork: true, secretName: "test-token",
  });
  const client = new McpClient(config, { vault });
  cleanup.push(() => client.close());
  await client.discover();
  const invoke = async (name: string, code: string) => {
    const result = await client.call(name, { code }) as { content: [{ text: string }] };
    return JSON.parse(result.content[0].text);
  };
  expect(await invoke("python_run", "import os; print(sorted(set(os.environ) - {'LC_CTYPE'}))")).toMatchObject({
    exitCode: 0, stdout: "['PATH']\n",
  });
  expect(await invoke("python_run", "open('/tmp/outside-run', 'w')")).toMatchObject({
    exitCode: 1, stderr: expect.stringContaining("PermissionError"),
  });
  expect(await invoke("python_run", "import socket; socket.socket()")).toMatchObject({
    exitCode: 1, stderr: expect.stringContaining("PermissionError"),
  });
  expect(await invoke("python_run", "open('/proc/1/environ').read()")).toMatchObject({
    exitCode: 1, stderr: expect.stringContaining("PermissionError"),
  });
  expect(await invoke("bash_exec", 'printf "sandbox shell"; test -z "$SANDBOX_AUTH_TOKEN"')).toMatchObject({
    exitCode: 0, stdout: "sandbox shell",
  });
  expect(await invoke("python_run", "print('x' * 100000)")).toMatchObject({
    stdout: "x".repeat(64 * 1024), outputLimited: true,
  });
  expect(await invoke("bash_exec", "sleep 99 & wait")).toMatchObject({ timedOut: true });
}, 25_000);
