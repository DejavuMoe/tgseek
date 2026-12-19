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
 *
 * Notifications from the server (a JSON-RPC message with a `method` and no
 * `id`) reach `McpTransport.onNotification`. Only the method name is acted on
 * (`notifications/tools/list_changed` by `McpManager`); a payload never
 * reaches a prompt, a tool result or a log above debug.
 *
 * Resources are read-only: `resources/list` and `resources/read` only, and
 * only when the server advertised them; no subscriptions and no templates.
 */
import { z } from "zod";
import { redact } from "../logger";
import type { SecretsVault } from "../secrets/vault";
import { BRIDGE_ERROR_HEADER } from "../web/socks";
import { isIP } from "node:net";
import { isPublicIp, pinPublicDestination, privateDestination, type LookupFn } from "../web/ssrf";
import { mcpToolSchema, type McpServerConfig } from "./types";
import type { StdioSandboxOptions, StdioTransport } from "./stdio-client";

export const MCP_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
/** Largest single JSON-RPC message accepted from a server. */
export const MCP_MAX_BYTES = 512 * 1024;
/** Largest resource `readResource` returns (decoded bytes, all contents together); a larger one is refused. */
export const MCP_RESOURCE_MAX_BYTES = 5 * 1024 * 1024;
/** Largest `resources/read` message: a 5 MiB blob is about 6.7 MiB of base64. */
export const MCP_RESOURCE_MESSAGE_MAX_BYTES = 8 * 1024 * 1024;
const MAX_TOOLS = 500;
const MAX_PAGES = 20;
/** Resources one listing returns at most; more mark the listing incomplete. */
export const MCP_MAX_RESOURCES = 500;
/** Content entries of one `resources/read` result taken at most. */
const MAX_RESOURCE_CONTENTS = 50;

/** `512 KiB`, `8 MiB`: the size named in a "response exceeded" error. */
export function sizeLabel(bytes: number): string {
  return bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} MiB` : `${Math.round(bytes / 1024)} KiB`;
}

/** Hears a server notification: its method and its untrusted parameters. */
export type NotificationHandler = (method: string, params: unknown) => void;

/** The notification a parsed message is, or null (a response, a request from the server, or no JSON-RPC at all). */
export function notificationOf(payload: unknown): { method: string; params: unknown } | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const message = payload as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string" || message.id !== undefined) return null;
  if (message.method.length === 0 || message.method.length > 256) return null;
  return { method: message.method, params: message.params };
}

/** Hands a notification to its handler; a handler that throws never breaks the reader. */
export function deliverNotification(handler: NotificationHandler | undefined, payload: unknown): boolean {
  const notification = notificationOf(payload);
  if (!notification) return false;
  try {
    handler?.(notification.method, notification.params);
  } catch { /* the handler's own problem */ }
  return true;
}

export const rpcResponse = z.object({
  jsonrpc: z.literal("2.0"),
  // Server requests have an independent id space, even when the numeric id matches ours.
  method: z.never().optional(),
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
  /** Where the Linux sandbox launcher that confines stdio servers is, and their limits (DU-82; tests override it). */
  stdioSandbox?: StdioSandboxOptions;
}

/** One connected transport: requests and notifications, already framed. */
export interface McpTransport {
  /** `maxBytes`: the largest response message accepted for this request (default `MCP_MAX_BYTES`). */
  request(method: string, params: object | undefined, signal: AbortSignal, maxBytes?: number): Promise<unknown>;
  notify(method: string, params: object | undefined, signal: AbortSignal): Promise<void>;
  /** Called once the server picked a protocol version. */
  negotiated?(version: string): void;
  /**
   * Opens the channel the server sends notifications on outside a response, where the transport has a
   * separate one (Streamable HTTP: the `GET` event stream). Best effort: a refusal means no such channel.
   */
  listen?(): void;
  /**
   * Set by `McpClient`: told at most once when the session ends on its own (the process exited,
   * the event stream closed, the server dropped the session). Never called after `close()`.
   */
  onDead?: (error: Error) => void;
  /** Set by `McpClient`: every notification the server sends (a message with a `method` and no `id`). */
  onNotification?: NotificationHandler;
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

/**
 * Resolves and checks an HTTP destination, then pins the checked address for
 * the connection (proxy CONNECT included): returns the URL to fetch plus the
 * `Host` header and TLS server name of the original host.
 */
export async function pinDestination(endpoint: URL, allowPrivateNetwork: boolean, signal: AbortSignal, lookup?: LookupFn):
  Promise<{ url: URL; host?: string; serverName: string; direct: boolean }> {
  if (allowPrivateNetwork) {
    // The switch allows a private address; it is not a way around the proxy. Only a destination that really is
    // private is reached directly, at the private address that was seen; a public one is treated like any other.
    const seen = await privateDestination(endpoint, lookup);
    signal.throwIfAborted();
    if (seen.private) {
      const serverName = endpoint.hostname.replace(/^\[|\]$/g, "");
      const url = new URL(endpoint);
      const inside = seen.addresses.filter((address) => !isPublicIp(address));
      const address = inside.find((ip) => isIP(ip) === 4) ?? inside[0];
      if (isIP(serverName)) return { url, serverName, direct: true };
      // No private address was seen (the name did not resolve, or an internal name resolved outside): connecting
      // by name would let a second lookup choose the address, with no proxy in between.
      if (!address) throw new Error("MCP destination is blocked or could not be resolved.");
      url.hostname = isIP(address) === 6 ? `[${address}]` : address;
      return { url, host: endpoint.host, serverName, direct: true };
    }
  }
  try {
    return { ...(await pinPublicDestination(endpoint, signal)), direct: false };
  } catch {
    throw new Error("MCP destination is blocked or could not be resolved.");
  }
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
export function proxyFor(config: McpServerConfig, options: McpClientOptions, direct: boolean): Bun.FetchProxyOption {
  // `direct` comes from `pinDestination`: true only for a destination on the operator's own network.
  if (direct) return false;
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
 * or `text/event-stream`), without waiting for the stream to end. Notifications
 * the server sends on the stream before the response go to `onNotification`.
 */
export async function readResponse(
  response: Response,
  id: number,
  options: { maxBytes?: number; onNotification?: NotificationHandler } = {},
): Promise<unknown> {
  const maxBytes = options.maxBytes ?? MCP_MAX_BYTES;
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
        if (bytes > maxBytes) throw new Error(`MCP response exceeded ${sizeLabel(maxBytes)}.`);
        pending += decoder.decode(value, { stream: !done });
        if (done) return resultOf(JSON.parse(pending), id);
      }
    } finally {
      void reader.cancel().catch(() => undefined);
    }
  }
  for await (const event of readEvents(response.body, maxBytes)) {
    if (!event.data.trim()) continue;
    const payload: unknown = JSON.parse(event.data);
    const message = rpcResponse.safeParse(payload);
    if (message.success && message.data.id === id) return resultOf(payload, id);
    if (Buffer.byteLength(event.data) <= MCP_MAX_BYTES) deliverNotification(options.onNotification, payload);
  }
  throw new Error("MCP stream ended before the response.");
}

export interface SseEvent {
  event: string;
  data: string;
}

/**
 * Server-sent events of a byte stream: `event:` and `data:` fields, any line
 * ending, at most `maxBytes` per event and per buffered line (a function is
 * asked again for every chunk: a shared stream accepts a larger event only
 * while a request that may need one is waiting). The stream is cancelled when
 * the consumer stops iterating.
 */
export async function* readEvents(body: ReadableStream<Uint8Array>, maxBytes: number | (() => number) = MCP_MAX_BYTES): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const limit = typeof maxBytes === "function" ? maxBytes : () => maxBytes;
  let pending = "";
  let lineBytes = 0;
  let skipLF = false;
  let data: string[] = [];
  let name = "";
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      if (!value.byteLength) continue;
      // CR and LF cannot occur inside a UTF-8 character. Charge fragments before decoding.
      let start = skipLF && value[0] === 10 ? 1 : 0;
      skipLF = false;
      for (let end = start; end < value.length; end++) {
        if (value[end] !== 13 && value[end] !== 10) continue;
        const max = limit();
        if (lineBytes + end - start > max) throw new Error(`MCP response exceeded ${sizeLabel(max)}.`);
        const line = pending + decoder.decode(value.subarray(start, end));
        pending = "";
        lineBytes = 0;
        if (value[end] === 13) {
          if (end + 1 === value.length) skipLF = true;
          else if (value[end + 1] === 10) end++;
        }
        start = end + 1;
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
          size += Buffer.byteLength(content) + (data.length ? 1 : 0);
          if (size > max) throw new Error(`MCP response exceeded ${sizeLabel(max)}.`);
          data.push(content);
        } else if (field === "event") {
          name = content;
        }
      }
      if (start < value.length) {
        lineBytes += value.length - start;
        const max = limit();
        if (lineBytes > max) throw new Error(`MCP response exceeded ${sizeLabel(max)}.`);
        pending += decoder.decode(value.subarray(start), { stream: true });
      }
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

/**
 * Streamable HTTP: one POST per message, `Mcp-Session-Id` kept from `initialize`. Notifications arrive on the
 * event stream of a POST response, and on the standalone `GET` stream once `listen()` opened it.
 */
export class StreamableHttpTransport implements McpTransport {
  private readonly abort = new AbortController();
  private sessionId: string | null = null;
  private protocolVersion?: string;
  private nextId = 0;
  private ended = false;
  private listening = false;
  onDead?: (error: Error) => void;
  onNotification?: NotificationHandler;
  readonly secrets: string[] = [];

  constructor(private readonly config: McpServerConfig, private readonly options: McpClientOptions) {}

  negotiated(version: string): void {
    this.protocolVersion = version;
  }

  close(): void {
    this.ended = true;
    this.abort.abort();
  }

  private dead(error: Error): void {
    if (this.ended) return;
    this.ended = true;
    this.onDead?.(error);
  }

  request(method: string, params: object | undefined, signal: AbortSignal, maxBytes?: number): Promise<unknown> {
    return this.send(method, params, signal, false, maxBytes);
  }

  async notify(method: string, params: object | undefined, signal: AbortSignal): Promise<void> {
    await this.send(method, params, signal, true);
  }

  /**
   * The checked destination and the headers every request of the session carries: the operator's headers, the
   * vault credential, the pinned `Host`, the session id and the negotiated protocol version.
   */
  private async prepare(signal: AbortSignal): Promise<{ url: URL; headers: Headers; serverName: string; session: string | null; direct: boolean }> {
    const endpoint = new URL(this.config.url ?? "");
    const { url, host, serverName, direct } = await pinDestination(endpoint, this.config.allowPrivateNetwork, signal);
    signal.throwIfAborted();
    const { headers, secret } = credentialHeaders(this.config, this.options, this.config.url ?? "");
    if (secret && !this.secrets.includes(secret)) this.secrets.push(secret);
    if (host) headers.set("Host", host);
    const session = this.sessionId;
    if (session) headers.set("Mcp-Session-Id", session);
    if (this.protocolVersion) headers.set("MCP-Protocol-Version", this.protocolVersion);
    return { url, headers, serverName, session, direct };
  }

  private async send(method: string, params: object | undefined, deadline: AbortSignal, notification: boolean, maxBytes?: number): Promise<unknown> {
    const signal = AbortSignal.any([this.abort.signal, deadline]);
    try {
      const { url, headers, serverName, session, direct } = await this.prepare(signal);
      headers.set("Content-Type", "application/json");
      headers.set("Accept", "application/json, text/event-stream");
      const id = ++this.nextId;
      const response = await fetch(url, {
        method: "POST", headers, signal, redirect: "manual",
        proxy: proxyFor(this.config, this.options, direct),
        tls: { serverName },
        body: JSON.stringify({ jsonrpc: "2.0", ...(!notification && { id }), method, ...(params !== undefined ? { params } : {}) }),
      });
      try {
        // 404 to a request carrying a session id: the server dropped the session (restart, expiry); a new one must be initialized.
        if (response.status === 404 && session && !response.headers.has(BRIDGE_ERROR_HEADER)) this.dead(new Error("MCP session expired."));
        if (!response.ok || response.headers.has(BRIDGE_ERROR_HEADER)) throw new Error(`MCP HTTP request failed (${response.status}).`);
        if (method === "initialize") this.sessionId = response.headers.get("Mcp-Session-Id");
        if (notification) return undefined;
        return await readResponse(response, id, { ...(maxBytes !== undefined ? { maxBytes } : {}), onNotification: (m, p) => this.onNotification?.(m, p) });
      } finally {
        if (response.body && !response.body.locked) void response.body.cancel().catch(() => undefined);
      }
    } catch (error) {
      if (signal.aborted) throw new Error("MCP request timed out or was cancelled.");
      if (error instanceof Error && error.message.startsWith("MCP ")) throw error;
      throw new Error("MCP request failed.");
    }
  }

  /**
   * Opens the standalone `GET` event stream once per session, with the same destination checks, proxy route,
   * credential and session headers as a POST. Best effort: a refusal (`405`, `404`), a failure or the stream's
   * end means no notifications outside responses; it never ends the session, is not retried, and is aborted
   * by `close()`. Requests the server sends on it are not answered.
   */
  listen(): void {
    if (this.listening || this.ended) return;
    this.listening = true;
    void this.stream().catch(() => undefined);
  }

  private async stream(): Promise<void> {
    const signal = this.abort.signal;
    const { url, headers, serverName, direct } = await this.prepare(signal);
    headers.set("Accept", "text/event-stream");
    const response = await fetch(url, {
      method: "GET", headers, signal, redirect: "manual", proxy: proxyFor(this.config, this.options, direct), tls: { serverName },
    });
    const mime = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (!response.ok || response.headers.has(BRIDGE_ERROR_HEADER) || mime !== "text/event-stream" || !response.body) {
      void response.body?.cancel().catch(() => undefined);
      return;
    }
    for await (const event of readEvents(response.body)) {
      if (!event.data.trim()) continue;
      let payload: unknown;
      try {
        payload = JSON.parse(event.data);
      } catch {
        continue;
      }
      deliverNotification((m, p) => this.onNotification?.(m, p), payload);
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

/** What the server's `initialize` result advertised, as far as this client acts on it. */
export interface McpServerFeatures {
  /** `capabilities.tools.listChanged === true`: it sends `notifications/tools/list_changed`. */
  toolsListChanged: boolean;
  /** `capabilities.resources` is present: `resources/list` and `resources/read` are available. */
  resources: boolean;
}

/** One entry of `resources/list`; `name` and `title` are scrubbed like a tool list, the URI is kept as sent. */
export interface McpResource {
  uri: string;
  name?: string;
  title?: string;
  mimeType?: string;
  size?: number;
}

/** One entry of a `resources/read` result: `text` as sent, or `blob` decoded from base64 into `bytes`. */
export interface McpResourceContent {
  uri: string;
  mimeType?: string;
  text?: string;
  bytes?: Uint8Array;
}

const optionalText = (max: number) => z.string().max(max).optional().catch(undefined);
const resourceEntry = z.object({
  uri: z.string().min(1).max(4096),
  name: optionalText(1024),
  title: optionalText(1024),
  mimeType: optionalText(256),
  size: z.number().nonnegative().optional().catch(undefined),
});
const resourcePage = z.object({
  resources: z.array(z.unknown()).max(MCP_MAX_RESOURCES),
  nextCursor: z.string().min(1).max(4096).optional(),
});
const resourceRead = z.object({
  contents: z.array(z.object({
    uri: z.string().max(4096).optional(),
    mimeType: z.string().max(256).optional(),
    text: z.string().optional(),
    blob: z.string().optional(),
  })).max(MAX_RESOURCE_CONTENTS),
});
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** An MCP session: `initialize`, tool discovery with pagination, tool calls, and read-only resources. */
export class McpClient {
  private readonly transport: McpTransport & { secrets?: readonly string[] } & Partial<Pick<StdioTransport, "confined" | "network">>;
  private advertised: McpServerFeatures = { toolsListChanged: false, resources: false };

  /**
   * `onDead` hears when the session ends on its own (see `McpTransport.onDead`); the client is unusable afterwards.
   * `onNotification` hears the server's notifications; only the method should be acted on.
   */
  constructor(private readonly config: McpServerConfig, options: McpClientOptions, onDead?: (error: Error) => void, onNotification?: NotificationHandler) {
    const factory = factories[config.transport];
    if (!factory) throw new Error(`MCP transport ${config.transport} is not available.`);
    this.transport = factory(config, options);
    if (onDead) this.transport.onDead = onDead;
    if (onNotification) this.transport.onNotification = onNotification;
  }

  /** What the server advertised at `initialize` (nothing before it). */
  get features(): McpServerFeatures {
    return { ...this.advertised };
  }

  get confinement(): { confined: boolean; network: string | null } | null {
    const { confined, network } = this.transport;
    return this.config.transport === "stdio" && confined !== undefined ? { confined, network: network ?? null } : null;
  }

  close(): void {
    this.transport.close();
  }

  /** `initialize` (declaring no client capabilities: this client offers no roots, sampling or elicitation) and tool discovery. */
  async discover(): Promise<z.output<typeof mcpToolSchema>[]> {
    const deadline = AbortSignal.timeout(this.config.timeoutMs);
    const result = await this.transport.request("initialize", {
      protocolVersion: MCP_VERSIONS[0], capabilities: {}, clientInfo: { name: "tgseek", version: "1" },
    }, deadline);
    const version = z.object({ protocolVersion: z.enum(MCP_VERSIONS) }).parse(result).protocolVersion;
    const capabilities = isObject(result) && isObject(result.capabilities) ? result.capabilities : {};
    this.advertised = {
      toolsListChanged: isObject(capabilities.tools) && capabilities.tools.listChanged === true,
      resources: isObject(capabilities.resources),
    };
    this.transport.negotiated?.(version);
    await this.transport.notify("notifications/initialized", undefined, deadline);
    // Only a server that says it announces tool changes gets a standing stream (Streamable HTTP's `GET`).
    if (this.advertised.toolsListChanged) this.transport.listen?.();
    if (this.advertised.resources && !isObject(capabilities.tools)) return [];
    return this.tools(deadline);
  }

  /** Lists the tools again on the open session (after `notifications/tools/list_changed`). */
  listTools(): Promise<z.output<typeof mcpToolSchema>[]> {
    return this.tools(AbortSignal.timeout(this.config.timeoutMs));
  }

  private async tools(deadline: AbortSignal): Promise<z.output<typeof mcpToolSchema>[]> {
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

  private deadline(signal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(this.config.timeoutMs);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }

  /**
   * Pages `resources/list` (each page within the server's timeout): at most `MCP_MAX_RESOURCES` entries and 20
   * pages. `complete` is false when the list was cut off at either limit or an entry was malformed (it is left out).
   */
  async listResources(signal?: AbortSignal): Promise<{ resources: McpResource[]; complete: boolean }> {
    if (!this.advertised.resources) throw new Error("MCP server does not offer resources.");
    const resources: McpResource[] = [];
    const secrets = this.transport.secrets ?? [];
    let complete = true;
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const raw = await this.transport.request("resources/list", cursor === undefined ? {} : { cursor }, this.deadline(signal));
      const result = resourcePage.parse(raw);
      for (const item of result.resources) {
        const entry = resourceEntry.safeParse(item);
        if (!entry.success) {
          complete = false;
          continue;
        }
        if (resources.length >= MCP_MAX_RESOURCES) return { resources, complete: false };
        const { uri, name, title, mimeType, size } = entry.data;
        // Names are display text and scrubbed like a tool list; the URI goes back to the server as it came.
        resources.push({
          uri,
          ...(name !== undefined ? { name: clean(name, secrets) as string } : {}),
          ...(title !== undefined ? { title: clean(title, secrets) as string } : {}),
          ...(mimeType !== undefined ? { mimeType } : {}),
          ...(size !== undefined ? { size } : {}),
        });
      }
      cursor = result.nextCursor;
      if (!cursor) return { resources, complete };
    }
    return { resources, complete: false };
  }

  /**
   * `resources/read` of one URI. Text contents come back as sent, `blob` contents decoded from base64; nothing
   * is scrubbed here (the knowledge-base import refuses a document that carries a stored secret). A resource
   * larger than `MCP_RESOURCE_MAX_BYTES` in all is refused.
   */
  async readResource(uri: string, signal?: AbortSignal): Promise<McpResourceContent[]> {
    if (!this.advertised.resources) throw new Error("MCP server does not offer resources.");
    const raw = await this.transport.request("resources/read", { uri }, this.deadline(signal), MCP_RESOURCE_MESSAGE_MAX_BYTES);
    const result = resourceRead.parse(raw);
    let total = 0;
    const contents: McpResourceContent[] = [];
    for (const item of result.contents) {
      const base = { uri: item.uri ?? uri, ...(item.mimeType !== undefined ? { mimeType: item.mimeType } : {}) };
      if (typeof item.text === "string") {
        total += Buffer.byteLength(item.text);
        if (total > MCP_RESOURCE_MAX_BYTES) throw new Error(`MCP resource exceeds ${sizeLabel(MCP_RESOURCE_MAX_BYTES)}.`);
        contents.push({ ...base, text: item.text });
      } else if (typeof item.blob === "string") {
        const blob = item.blob.replace(/\s+/g, "");
        const padding = blob.endsWith("==") ? 2 : blob.endsWith("=") ? 1 : 0;
        if (!BASE64_RE.test(blob) || blob.length % 4 === 1 || (padding && blob.length % 4 !== 0)) {
          throw new Error("MCP resource blob is not valid base64.");
        }
        total += Math.floor((blob.length * 3) / 4) - padding;
        if (total > MCP_RESOURCE_MAX_BYTES) throw new Error(`MCP resource exceeds ${sizeLabel(MCP_RESOURCE_MAX_BYTES)}.`);
        contents.push({ ...base, bytes: new Uint8Array(Buffer.from(blob, "base64")) });
      }
    }
    return contents;
  }
}
