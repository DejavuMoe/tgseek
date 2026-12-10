/**
 * Legacy MCP HTTP+SSE transport (protocol 2024-11-05).
 *
 * The client opens one `GET` event stream. The server first sends an
 * `endpoint` event naming the URL that accepts JSON-RPC `POST`s; responses
 * come back as `message` events on the stream. The endpoint must share the
 * stream's origin, so a server cannot redirect the credential elsewhere.
 */
import { BRIDGE_ERROR_HEADER } from "../web/socks";
import {
  credentialHeaders,
  MCP_MAX_BYTES,
  pinDestination,
  proxyFor,
  readEvents,
  registerTransport,
  resultOf,
  rpcResponse,
  type McpClientOptions,
  type McpTransport,
} from "./client";
import type { McpServerConfig } from "./types";

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

export class SseTransport implements McpTransport {
  private readonly abort = new AbortController();
  private readonly pending = new Map<number, Pending>();
  private endpoint: Promise<URL> | undefined;
  private nextId = 0;
  private failure: Error | null = null;
  private closing = false;
  onDead?: (error: Error) => void;
  readonly secrets: string[] = [];

  constructor(private readonly config: McpServerConfig, private readonly options: McpClientOptions) {}

  close(): void {
    this.closing = true;
    this.fail(new Error("MCP session closed."));
    this.abort.abort();
  }

  async request(method: string, params: object | undefined, deadline: AbortSignal): Promise<unknown> {
    const signal = AbortSignal.any([this.abort.signal, deadline]);
    const id = ++this.nextId;
    const answer = new Promise<unknown>((resolve, reject) => this.pending.set(id, { resolve, reject }));
    answer.catch(() => undefined);
    const onAbort = () => this.pending.get(id)?.reject(new Error("MCP request timed out or was cancelled."));
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      await this.post({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }, signal);
      return await answer;
    } catch (error) {
      if (signal.aborted) throw new Error("MCP request timed out or was cancelled.");
      if (error instanceof Error && error.message.startsWith("MCP ")) throw error;
      throw new Error("MCP request failed.");
    } finally {
      signal.removeEventListener("abort", onAbort);
      this.pending.delete(id);
    }
  }

  async notify(method: string, params: object | undefined, deadline: AbortSignal): Promise<void> {
    const signal = AbortSignal.any([this.abort.signal, deadline]);
    try {
      await this.post({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }, signal);
    } catch (error) {
      if (signal.aborted) throw new Error("MCP request timed out or was cancelled.");
      if (error instanceof Error && error.message.startsWith("MCP ")) throw error;
      throw new Error("MCP request failed.");
    }
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const entry of this.pending.values()) entry.reject(this.failure);
    this.pending.clear();
  }

  /** Opens the event stream once and resolves with the POST endpoint it announces. */
  private connect(signal: AbortSignal): Promise<URL> {
    if (this.failure) return Promise.reject(this.failure);
    this.endpoint ??= this.open();
    return Promise.race([
      this.endpoint,
      new Promise<never>((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    ]);
  }

  private async open(): Promise<URL> {
    const origin = new URL(this.config.url ?? "");
    const signal = this.abort.signal;
    const { url, host, serverName } = await pinDestination(origin, this.config.allowPrivateNetwork, signal);
    const { headers, secret } = credentialHeaders(this.config, this.options, origin.href);
    if (secret && !this.secrets.includes(secret)) this.secrets.push(secret);
    headers.set("Accept", "text/event-stream");
    if (host) headers.set("Host", host);
    const response = await fetch(url, { method: "GET", headers, signal, redirect: "manual", proxy: proxyFor(this.config, this.options), tls: { serverName } });
    const mime = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (!response.ok || response.headers.has(BRIDGE_ERROR_HEADER) || mime !== "text/event-stream" || !response.body) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`MCP HTTP request failed (${response.status}).`);
    }
    const endpoint = Promise.withResolvers<URL>();
    endpoint.promise.catch(() => undefined);
    void (async () => {
      try {
        for await (const event of readEvents(response.body!, MCP_MAX_BYTES)) {
          if (event.event === "endpoint") {
            const next = URL.parse(event.data.trim(), origin.href);
            if (!next || next.origin !== origin.origin) throw new Error("MCP SSE endpoint is not on the server's origin.");
            endpoint.resolve(next);
            continue;
          }
          if (event.event !== "message" || !event.data.trim()) continue;
          let payload: unknown;
          try {
            payload = JSON.parse(event.data);
          } catch {
            continue;
          }
          const message = rpcResponse.safeParse(payload);
          if (!message.success || typeof message.data.id !== "number") continue;
          const entry = this.pending.get(message.data.id);
          if (!entry) continue;
          try {
            entry.resolve(resultOf(payload, message.data.id));
          } catch (error) {
            entry.reject(error as Error);
          }
        }
        throw new Error("MCP event stream ended.");
      } catch (error) {
        const failure = error instanceof Error && error.message.startsWith("MCP ") ? error : new Error("MCP event stream failed.");
        endpoint.reject(failure);
        this.fail(failure);
        // The stream carries every response: once it is gone the session is dead.
        if (!this.closing) this.onDead?.(failure);
      }
    })();
    return endpoint.promise;
  }

  private async post(message: object, signal: AbortSignal): Promise<void> {
    const target = await this.connect(signal);
    const { url, host, serverName } = await pinDestination(target, this.config.allowPrivateNetwork, signal);
    const { headers } = credentialHeaders(this.config, this.options, target.href);
    headers.set("Content-Type", "application/json");
    if (host) headers.set("Host", host);
    const response = await fetch(url, {
      method: "POST", headers, signal, redirect: "manual", proxy: proxyFor(this.config, this.options), tls: { serverName },
      body: JSON.stringify(message),
    });
    void response.body?.cancel().catch(() => undefined);
    if (!response.ok || response.headers.has(BRIDGE_ERROR_HEADER)) throw new Error(`MCP HTTP request failed (${response.status}).`);
  }
}

registerTransport("sse", (config, options) => new SseTransport(config, options));
