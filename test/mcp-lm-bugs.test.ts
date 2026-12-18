import { afterEach, expect, test } from "bun:test";
import { sourceDocumentHash } from "../src/kb/sync";
import { MCP_RESOURCE_MESSAGE_MAX_BYTES, readEvents, readResponse } from "../src/mcp/client";
import { mcpResourceImporter } from "../src/mcp/kb-importer";
import { McpManager } from "../src/mcp/manager";
import { SseTransport } from "../src/mcp/sse-client";
import { StdioTransport } from "../src/mcp/stdio-client";
import { mcpServerConfigSchema } from "../src/mcp/types";
import { ToolExecutor } from "../src/tools/executor";
import { freshRepos, silentLog } from "./helpers";

const config = mcpServerConfigSchema.parse({
  id: "legacy", name: "Legacy", transport: "sse", url: "http://127.0.0.1/sse", allowPrivateNetwork: true, enabled: true,
});
const vault = { resolveForMcp(): never { throw new Error("unexpected credential lookup"); } };
const headers = { "Content-Type": "text/event-stream" };
const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function pipe() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
  return { stream, write: (text: string) => controller.enqueue(Buffer.from(text)), close: () => controller.close() };
}

function legacy(reply: (method: string, id: number, output: ReturnType<typeof pipe>) => void) {
  const output = pipe();
  output.write("event: endpoint\ndata: /post\n\n");
  const original = globalThis.fetch;
  cleanup.push(() => { globalThis.fetch = original; });
  globalThis.fetch = (async (_url, init) => {
    if (init?.method === "GET") return new Response(output.stream, { headers });
    const { id, method } = JSON.parse(String(init?.body));
    if (id) reply(method, id, output);
    // Let the GET reader process all events and EOF before the POST acknowledgement.
    await new Promise<void>((resolve) => setImmediate(resolve));
    return new Response(null, { status: 202 });
  }) as typeof fetch;
  const transport = new SseTransport(config, { vault });
  cleanup.push(() => transport.close());
  return transport;
}

const frame = (message: object) => `data: ${JSON.stringify({ jsonrpc: "2.0", ...message })}\n\n`;

test("LM-04: GET ends after tools/list but before POST acknowledgement", async () => {
  legacy((method, id, output) => {
    if (method === "initialize") output.write(frame({ id, result: { protocolVersion: "2024-11-05" } }));
    else {
      output.write(frame({ id, result: { tools: [{ name: "echo", inputSchema: { type: "object" } }] } }));
      output.close();
    }
  });
  const repos = freshRepos();
  const manager = new McpManager(repos.mcpServers, new ToolExecutor([], silentLog), { vault, log: silentLog, allowDangerousPlugins: false });
  cleanup.push(() => repos.db.close(), () => manager.close());
  expect(await manager.create(config)).toMatchObject({ status: "error", tools: [], lastError: "MCP event stream ended." });
  expect(manager["reconnectTimers"].size).toBe(1);
  expect(manager["failures"].get(config.id)).toBe(1);
});

const collision = frame({ id: 1, method: "ping" }) + frame({ id: 1, method: "roots/list" }) + frame({ id: 1, result: "ok" });

test("LM-20: HTTP server requests cannot consume a matching response id", async () => {
  expect(await readResponse(new Response(collision, { headers }), 1)).toBe("ok");
});

test("LM-20: legacy server requests cannot consume a matching response id", async () => {
  const transport = legacy((_, __, output) => output.write(collision));
  expect(await transport.request("ping", {}, AbortSignal.timeout(1000))).toBe("ok");
});

async function events(...chunks: (string | Uint8Array)[]) {
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const chunk of chunks) c.enqueue(Buffer.from(chunk));
      c.close();
    },
  });
  const data = [];
  for await (const event of readEvents(stream, 17)) data.push(event.data);
  return data;
}

test("LM-21: coalesced SSE events have independent limits", async () => {
  expect(await events("data: a\n\ndata: b\n\n")).toEqual(["a", "b"]);
  expect(await events("data: a\n\n", "data: b\n\n")).toEqual(["a", "b"]);
});

test("LM-22: SSE caps UTF-8 lines and unfinished fragments", async () => {
  await expect(events("data: 中中中中\n\n")).rejects.toThrow("exceeded");
  await expect(events("data: 中中", "中中")).rejects.toThrow("exceeded");
});

test("LM-22: SSE includes joined newlines in the event budget", async () => {
  expect(await events(...Array(18).fill("data:\n"), "\n")).toEqual(["\n".repeat(17)]);
  await expect(events(...Array(19).fill("data:\n"), "\n")).rejects.toThrow("exceeded");
  await expect(events("data: 中中中\n", "data: 中中中\n\n")).rejects.toThrow("exceeded");
});

test("LM-22: a resource response does not raise the HTTP notification byte limit", async () => {
  const body = frame({ method: "notifications/tools/list_changed", params: "中".repeat(180_000) }) + frame({ id: 1, result: "ok" });
  const notifications: string[] = [];
  expect(await readResponse(new Response(body, { headers }), 1, {
    maxBytes: MCP_RESOURCE_MESSAGE_MAX_BYTES, onNotification: (method) => notifications.push(method),
  })).toBe("ok");
  expect(notifications).toEqual([]);
});

test("LM-23: CR-only event is dispatched while the stream is still open", async () => {
  const output = pipe();
  output.write("data: ok\r\r");
  const reader = readEvents(output.stream);
  const next = reader.next();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const result = await Promise.race([next, Promise.resolve(null)]);
  output.close();
  await reader.return(undefined);
  expect(result?.value?.data).toBe("ok");
});

test("LM-23: split CRLF and split UTF-8 preserve multiline events", async () => {
  const bytes = Buffer.from("data: 中\r\ndata: ok\r\n\r\n");
  expect(await events(...Array.from(bytes, (b) => Uint8Array.of(b)))).toEqual(["中\nok"]);
});

const response = JSON.stringify({ jsonrpc: "2.0", id: 1, result: "中中中" });
test("LM-22: legacy response uses the matching request byte limit", async () => {
  const transport = legacy((_, __, output) => output.write(`data: ${response}\n\n`));
  await expect(transport.request("ping", {}, AbortSignal.timeout(1000), response.length)).rejects.toThrow("exceeded");
});

function stdio() {
  const stdout = pipe();
  const stderr = pipe();
  const signals: string[] = [];
  const deaths: Error[] = [];
  const transport = new StdioTransport(config, { vault });
  transport.onDead = (error) => deaths.push(error);
  const child = {
    stdout: stdout.stream, stderr: stderr.stream, stdin: { write() {}, flush() {} },
    exitCode: null, signalCode: null, exited: new Promise(() => {}), kill: (signal: string) => signals.push(signal),
  } as unknown as Bun.Subprocess<"pipe", "pipe", "pipe">;
  transport["child"] = child;
  cleanup.push(() => transport.close());
  return { stdout, stderr, signals, deaths, transport, read: () => transport["readStdout"](child), diagnostics: () => transport["readStderr"](child) };
}

test("LM-19: unexpected stdout EOF rejects pending work and stops a still-live child once", async () => {
  const { transport, stdout, read, signals, deaths } = stdio();
  const pending = transport.request("ping", {}, AbortSignal.timeout(1000));
  stdout.close();
  await Promise.all([read(), expect(pending).rejects.toThrow("stdout")]);
  expect(deaths).toHaveLength(1);
  await expect(transport.request("ping", {}, AbortSignal.timeout(1000))).rejects.toThrow("stdout");
  transport.close();
  expect(signals).toEqual(["SIGTERM"]);
});

test("LM-22: stdio response uses its untrimmed UTF-8 byte count", async () => {
  const { transport, stdout, read } = stdio();
  const pending = transport.request("ping", {}, AbortSignal.timeout(1000), Buffer.byteLength(response));
  stdout.write(`  ${response}\n`);
  stdout.close();
  await Promise.all([read(), expect(pending).rejects.toThrow("exceeded")]);
});

test("LM-22: stderr retains at most 2048 UTF-8 bytes without a broken character", async () => {
  const { transport, stderr, diagnostics } = stdio();
  stderr.write("中".repeat(1000));
  stderr.close();
  await diagnostics();
  expect(transport.stderr).toBe("中".repeat(682));
});

test("LM-24: matching normalized metadata skips the document before charging the run budget", async () => {
  const uri = "file:///a.md";
  const importer = mcpResourceImporter({
    resourceSession: () => ({ ok: true, session: {
      listResources: async () => ({ complete: true, resources: [{ uri, title: "  Title  here " }] }),
      readResource: async () => [{ uri, text: "hi" }],
    } }),
  });
  const previous = new Map([["a.md", sourceDocumentHash("markdown", "Title here", "hi")]]);
  const result = await importer.fetch({ server: "docs", max: 1 }, { previous, signal: AbortSignal.timeout(1000) });
  expect(result).toMatchObject({ documents: [], unchanged: ["a.md"], complete: true });
});
