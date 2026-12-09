/**
 * MCP client: one JSON-RPC 2.0 session over one of three transports.
 *
 * - `streamable-http` (this file): POST per message, JSON or SSE response.
 * - `sse` (`sse-client.ts`): legacy HTTP+SSE — a long-lived event stream plus POSTs to its `endpoint`.
 * - `stdio` (`stdio-client.ts`): a local child process speaking newline-delimited JSON.
 *
 * Every transport has the same guarantees: a request timeout, a response size
 * cap, SSRF-checked and pinned destinations for HTTP (unless the operator
 * allows private networks), vault credentials released only to `mcp:<id>`,
 * and results scrubbed of the credential and anything secret-shaped.
 */
import { isIP } from "node:net";
import { z } from "zod";
import { redact } from "../logger";
import type { SecretsVault } from "../secrets/vault";
import { BRIDGE_ERROR_HEADER } from "../web/socks";
import { assertPublicUrl, systemLookup } from "../web/ssrf";
import { mcpToolSchema, type McpServerConfig } from "./types";

export const MCP_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
/** Largest single JSON-RPC message accepted from a server. */
export const MCP_MAX_BYTES = 512 * 1024;
const MAX_TOOLS = 500;
const MAX_PAGES = 20;

export const rpcResponse = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.number(), z.string()]),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
const toolPage = z.object({
  tools: z.array(mcpToolSchema).max(MAX_TOOLS),
  nextCursor: z.string().min(1).max(4096).optional(),
});

export type FetchProxy = Exclude<Bun.FetchProxyOption, false>;

export interface McpClientOptions {
  vault: Pick<SecretsVault, "resolveForMcp">;
  /** Fixed proxy for public HTTP destinations (tests); `egress` wins when set. */
  proxy?: Bun.FetchProxyOption;
  /** Per-request proxy decision (the `ProxyRouter`); throws when the route is closed. */
  egress?: (mode: McpServerConfig["proxyMode"]) => { proxy?: FetchProxy };
  /** `<DATA_DIR>`; stdio servers run in `<DATA_DIR>/mcp-work/<id>`. */
  dataDir?: string;
}

/** One connected transport: requests and notifications, already framed. */
export interface McpTransport {
  request(method: string, params: object | undefined, signal: AbortSignal): Promise<unknown>;
  notify(method: string, params: object | undefined, signal: AbortSignal): Promise<void>;
  /** Called once the server picked a protocol version. */
  negotiated?(version: string): void;
  close(): void;
}

export function resultOf(payload: unknown, id: number | string): unknown {
  const parsed = rpcResponse.safeParse(payload);
  if (!parsed.success || parsed.data.id !== id) throw new Error("Invalid MCP response.");
  if (parsed.data.error !== undefined) throw new Error("MCP server returned a JSON-RPC error.");
  if (parsed.data.result === undefined) throw new Error("MCP response is missing its result.");
  return parsed.data.result;
}

/** Scrubs a credential (and anything secret-shaped) from every string of a server result. */
export function clean(value: unknown, secrets: readonly string[] = []): unknown {
  if (typeof value === "string") {
    let text = value;
    for (const secret of secrets) if (secret) text = text.replaceAll(secret, "<redacted>");
    return redact(text);
  }
  if (Array.isArray(value)) return value.map((item) => clean(item, secrets));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [clean(key, secrets), clean(item, secrets)]));
  }
  return value;
}

/** Rejects with `signal.reason` once `signal` aborts. */
function cancelled(signal: AbortSignal): { promise: Promise<never>; dispose(): void } {
  let onAbort: () => void = () => {};
  const promise = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  promise.catch(() => undefined);
  return { promise, dispose: () => signal.removeEventListener("abort", onAbort) };
}

/**
 * Resolves and checks an HTTP destination, then pins the checked address for
 * the connection (proxy CONNECT included): returns the URL to fetch plus the
 * `Host` header and TLS server name of the original host.
 */
export async function pinDestination(endpoint: URL, allowPrivateNetwork: boolean, signal: AbortSignal):
  Promise<{ url: URL; host?: string; serverName: string }> {
  const serverName = endpoint.hostname.replace(/^\[|\]$/g, "");
  const url = new URL(endpoint);
  if (allowPrivateNetwork) return { url, serverName };
  const host = serverName;
  const abort = cancelled(signal);
  try {
    await assertPublicUrl(url, async () => {
      signal.throwIfAborted();
      const ips = await Promise.race([systemLookup(host), abort.promise]);
      const address = ips.find((ip) => isIP(ip) === 4) ?? ips[0];
      if (address) url.hostname = isIP(address) === 6 ? `[${address}]` : address;
      return ips;
    });
  } catch {
    throw new Error("MCP destination is blocked or could not be resolved.");
  } finally {
    abort.dispose();
  }
  return { url, host: endpoint.host, serverName };
}

/** Headers shared by the HTTP transports: the operator's extra headers and the vault credential. */
export function credentialHeaders(config: McpServerConfig, options: McpClientOptions, target: string): { headers: Headers; secret?: string } {
  const headers = new Headers();
  for (const [key, value] of Object.entries(config.headers)) headers.set(key, value);
  const { secretName, headerName, headerScheme } = config;
  const secret = secretName ? options.vault.resolveForMcp(secretName, config.id, { url: target, header: headerName }).value : undefined;
  if (secret !== undefined) {
    if (!/^[\x20-\x7e]+$/.test(secret)) throw new Error("MCP secret is not a valid HTTP header value.");
    headers.set(headerName, headerScheme ? `${headerScheme} ${secret}` : secret);
  }
  return { headers, ...(secret !== undefined ? { secret } : {}) };
}

/** The proxy option of one HTTP request; private-network servers are always reached directly. */
export function proxyFor(config: McpServerConfig, options: McpClientOptions): Bun.FetchProxyOption {
  if (config.allowPrivateNetwork) return false;
  if (options.egress) {
    try {
      return options.egress(config.proxyMode).proxy ?? false;
    } catch {
      throw new Error("MCP egress refused: the web proxy is required but unavailable.");
    }
  }
  return options.proxy ?? false;
}

/**
 * Reads one JSON-RPC response from a streamable-HTTP reply (`application/json`
 * or `text/event-stream`), without waiting for the stream to end.
 */
export async function readResponse(response: Response, id: number): Promise<unknown> {
  const mime = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (mime !== "application/json" && mime !== "text/event-stream") throw new Error("Unsupported MCP response type.");
  if (!response.body) throw new Error("Empty MCP response.");
  if (mime === "application/json") {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let pending = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        bytes += value?.byteLength ?? 0;
        if (bytes > MCP_MAX_BYTES) throw new Error("MCP response exceeded 512 KiB.");
        pending += decoder.decode(value, { stream: !done });
        if (done) return resultOf(JSON.parse(pending), id);
      }
    } finally {
      void reader.cancel().catch(() => undefined);
    }
  }
  for await (const event of readEvents(response.body)) {
    if (!event.data.trim()) continue;
    const payload: unknown = JSON.parse(event.data);
    const message = rpcResponse.safeParse(payload);
    if (message.success && message.data.id === id) return resultOf(payload, id);
  }
  throw new Error("MCP stream ended before the response.");
}

export interface SseEvent {
  event: string;
  data: string;
}

/**
 * Server-sent events of a byte stream: `event:` and `data:` fields, any line
 * ending, at most `MCP_MAX_BYTES` per event and per buffered line. The stream
 * is cancelled when the consumer stops iterating.
 */
export async function* readEvents(body: ReadableStream<Uint8Array>, maxBytes = MCP_MAX_BYTES): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let data: string[] = [];
  let name = "";
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      if (pending.length > maxBytes) throw new Error("MCP response exceeded 512 KiB.");
      for (;;) {
        const end = pending.search(/[\r\n]/);
        if (end < 0 || (!done && pending[end] === "\r" && end === pending.length - 1)) break;
        const line = pending.slice(0, end);
        const width = pending.slice(end, end + 2) === "\r\n" ? 2 : 1;
        pending = pending.slice(end + width);
        if (line === "") {
          if (data.length) yield { event: name || "message", data: data.join("\n") };
          data = [];
          name = "";
          size = 0;
          continue;
        }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const content = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "data") {
          size += content.length;
          if (size > maxBytes) throw new Error("MCP response exceeded 512 KiB.");
          data.push(content);
        } else if (field === "event") {
          name = content;
        }
      }
      if (done) return;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

/** Streamable HTTP: one POST per message, `Mcp-Session-Id` kept from `initialize`. */
export class StreamableHttpTransport implements McpTransport {
  private readonly abort = new AbortController();
  private sessionId: string | null = null;
  private protocolVersion?: string;
  private nextId = 0;
  readonly secrets: string[] = [];

  constructor(private readonly config: McpServerConfig, private readonly options: McpClientOptions) {}

  negotiated(version: string): void {
    this.protocolVersion = version;
  }

  close(): void {
    this.abort.abort();
  }

  request(method: string, params: object | undefined, signal: AbortSignal): Promise<unknown> {
    return this.send(method, params, signal, false);
  }

  async notify(method: string, params: object | undefined, signal: AbortSignal): Promise<void> {
    await this.send(method, params, signal, true);
  }

  private async send(method: string, params: object | undefined, deadline: AbortSignal, notification: boolean): Promise<unknown> {
    const signal = AbortSignal.any([this.abort.signal, deadline]);
    const endpoint = new URL(this.config.url ?? "");
    try {
      const { url, host, serverName } = await pinDestination(endpoint, this.config.allowPrivateNetwork, signal);
      signal.throwIfAborted();
      const { headers, secret } = credentialHeaders(this.config, this.options, this.config.url ?? "");
      if (secret && !this.secrets.includes(secret)) this.secrets.push(secret);
      headers.set("Content-Type", "application/json");
      headers.set("Accept", "application/json, text/event-stream");
      if (host) headers.set("Host", host);
      if (this.sessionId) headers.set("Mcp-Session-Id", this.sessionId);
      if (this.protocolVersion) headers.set("MCP-Protocol-Version", this.protocolVersion);
      const id = ++this.nextId;
      const response = await fetch(url, {
        method: "POST", headers, signal, redirect: "manual",
        proxy: proxyFor(this.config, this.options),
        tls: { serverName },
        body: JSON.stringify({ jsonrpc: "2.0", ...(!notification && { id }), method, ...(params !== undefined ? { params } : {}) }),
      });
      try {
        if (!response.ok || response.headers.has(BRIDGE_ERROR_HEADER)) throw new Error(`MCP HTTP request failed (${response.status}).`);
        if (method === "initialize") this.sessionId = response.headers.get("Mcp-Session-Id");
        if (notification) return undefined;
        return await readResponse(response, id);
      } finally {
        if (response.body && !response.body.locked) void response.body.cancel().catch(() => undefined);
      }
    } catch (error) {
      if (signal.aborted) throw new Error("MCP request timed out or was cancelled.");
      if (error instanceof Error && error.message.startsWith("MCP ")) throw error;
      throw new Error("MCP request failed.");
    }
  }
}

/** Builds the transport a server's configuration asks for. */
export type TransportFactory = (config: McpServerConfig, options: McpClientOptions) => McpTransport & { secrets?: readonly string[] };

let factories: Partial<Record<McpServerConfig["transport"], TransportFactory>> = {
  "streamable-http": (config, options) => new StreamableHttpTransport(config, options),
};

/** Registers the factory of a transport kind (`sse-client.ts`, `stdio-client.ts` register themselves). */
export function registerTransport(kind: McpServerConfig["transport"], factory: TransportFactory): void {
  factories = { ...factories, [kind]: factory };
}

/** An MCP session: `initialize`, tool discovery with pagination, and tool calls. */
export class McpClient {
  private readonly transport: McpTransport & { secrets?: readonly string[] };

  constructor(private readonly config: McpServerConfig, options: McpClientOptions) {
    const factory = factories[config.transport];
    if (!factory) throw new Error(`MCP transport ${config.transport} is not available.`);
    this.transport = factory(config, options);
  }

  close(): void {
    this.transport.close();
  }

  async discover(): Promise<z.output<typeof mcpToolSchema>[]> {
    const deadline = AbortSignal.timeout(this.config.timeoutMs);
    const result = await this.transport.request("initialize", {
      protocolVersion: MCP_VERSIONS[0], capabilities: {}, clientInfo: { name: "tgseek", version: "1" },
    }, deadline);
    const version = z.object({ protocolVersion: z.enum(MCP_VERSIONS) }).parse(result).protocolVersion;
    this.transport.negotiated?.(version);
    await this.transport.notify("notifications/initialized", undefined, deadline);

    const tools = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const raw = await this.transport.request("tools/list", cursor === undefined ? {} : { cursor }, deadline);
      const result = toolPage.parse(clean(raw, this.transport.secrets ?? []));
      tools.push(...result.tools);
      if (tools.length > MAX_TOOLS) break;
      cursor = result.nextCursor;
      if (!cursor) return tools;
    }
    throw new Error("MCP tool list exceeded the discovery limit.");
  }

  async call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(this.config.timeoutMs);
    const result = await this.transport.request("tools/call", { name, arguments: args }, signal ? AbortSignal.any([signal, timeout]) : timeout);
    return clean(result, this.transport.secrets ?? []);
  }
}
