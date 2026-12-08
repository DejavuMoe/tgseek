import { isIP } from "node:net";
import { z } from "zod";
import { redact } from "../logger";
import type { SecretsVault } from "../secrets/vault";
import { BRIDGE_ERROR_HEADER } from "../web/socks";
import { assertPublicUrl, systemLookup } from "../web/ssrf";
import { mcpToolSchema, type McpServerConfig } from "./types";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
const MAX_BYTES = 512 * 1024;
const MAX_TOOLS = 500;
const MAX_PAGES = 20;
const rpcResponse = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.number(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
const toolPage = z.object({
  tools: z.array(mcpToolSchema).max(MAX_TOOLS),
  nextCursor: z.string().min(1).max(4096).optional(),
});

export interface McpClientOptions {
  vault: Pick<SecretsVault, "resolveForMcp">;
  proxy?: Bun.FetchProxyOption;
}

async function readResponse(response: Response, id: number): Promise<unknown> {
  const mime = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (mime !== "application/json" && mime !== "text/event-stream") throw new Error("Unsupported MCP response type.");
  if (!response.body) throw new Error("Empty MCP response.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let pending = "";
  let event: string[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      bytes += value?.byteLength ?? 0;
      if (bytes > MAX_BYTES) throw new Error("MCP response exceeded 512 KiB.");
      pending += decoder.decode(value, { stream: !done });
      if (mime === "application/json") {
        if (done) return resultOf(JSON.parse(pending), id);
        continue;
      }
      for (;;) {
        const end = pending.search(/[\r\n]/);
        if (end < 0 || (!done && pending[end] === "\r" && end === pending.length - 1)) break;
        const line = pending.slice(0, end);
        const width = pending.slice(end, end + 2) === "\r\n" ? 2 : 1;
        pending = pending.slice(end + width);
        if (line.startsWith("data:")) event.push(line.slice(5).replace(/^ /, ""));
        if (line === "" && event.length) {
          const data = event.join("\n");
          event = [];
          if (!data.trim()) continue;
          const payload: unknown = JSON.parse(data);
          const message = rpcResponse.safeParse(payload);
          if (message.success && message.data.id === id) return resultOf(payload, id);
        }
      }
      if (done) throw new Error("MCP stream ended before the response.");
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

function resultOf(payload: unknown, id: number): unknown {
  const parsed = rpcResponse.safeParse(payload);
  if (!parsed.success || parsed.data.id !== id) throw new Error("Invalid MCP response.");
  if (parsed.data.error !== undefined) throw new Error("MCP server returned a JSON-RPC error.");
  if (parsed.data.result === undefined) throw new Error("MCP response is missing its result.");
  return parsed.data.result;
}

function clean(value: unknown, secret?: string): unknown {
  if (typeof value === "string") return redact(secret ? value.replaceAll(secret, "<redacted>") : value);
  if (Array.isArray(value)) return value.map((item) => clean(item, secret));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [clean(key, secret), clean(item, secret)]));
  }
  return value;
}

export class McpClient {
  private readonly abort = new AbortController();
  private sessionId: string | null = null;
  private protocolVersion?: string;
  private nextId = 0;

  constructor(private readonly config: McpServerConfig, private readonly options: McpClientOptions) {}

  close(): void {
    this.abort.abort();
  }

  async discover() {
    const deadline = AbortSignal.timeout(this.config.timeoutMs);
    const result = await this.send("initialize", {
      protocolVersion: VERSIONS[0], capabilities: {}, clientInfo: { name: "tgseek", version: "1" },
    }, deadline);
    this.protocolVersion = z.object({ protocolVersion: z.enum(VERSIONS) }).parse(result).protocolVersion;
    await this.send("notifications/initialized", undefined, deadline);

    const tools = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = toolPage.parse(await this.send("tools/list", cursor === undefined ? {} : { cursor }, deadline));
      tools.push(...result.tools);
      if (tools.length > MAX_TOOLS) break;
      cursor = result.nextCursor;
      if (!cursor) return tools;
    }
    throw new Error("MCP tool list exceeded the discovery limit.");
  }

  call(name: string, args: Record<string, unknown>): Promise<unknown> {
    return this.send("tools/call", { name, arguments: args });
  }

  private async send(method: string, params?: object, deadline = AbortSignal.timeout(this.config.timeoutMs)): Promise<unknown> {
    const signal = AbortSignal.any([this.abort.signal, deadline]);
    const endpoint = new URL(this.config.url);
    const url = new URL(endpoint);
    const headers = new Headers({ "Content-Type": "application/json", Accept: "application/json, text/event-stream" });

    if (!this.config.allowPrivateNetwork) {
      // Pin the validated address for the actual connection, including proxy CONNECT.
      const host = url.hostname.replace(/^\[|\]$/g, "");
      await assertPublicUrl(url, async () => {
        let onAbort: () => void = () => {};
        const cancelled = new Promise<never>((_, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
        });
        try {
          signal.throwIfAborted();
          const ips = await Promise.race([systemLookup(host), cancelled]);
          const address = ips.find((ip) => isIP(ip) === 4) ?? ips[0];
          if (address) url.hostname = isIP(address) === 6 ? `[${address}]` : address;
          return ips;
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
      }).catch(() => { throw new Error("MCP destination is blocked or could not be resolved."); });
      headers.set("Host", endpoint.host);
    }
    signal.throwIfAborted();
    if (this.sessionId) headers.set("Mcp-Session-Id", this.sessionId);
    if (this.protocolVersion) headers.set("MCP-Protocol-Version", this.protocolVersion);

    const { secretName, headerName, headerScheme } = this.config;
    const secret = secretName
      ? this.options.vault.resolveForMcp(secretName, this.config.id, { url: this.config.url, header: headerName }).value
      : undefined;
    if (secret !== undefined) {
      if (!/^[\x20-\x7e]+$/.test(secret)) throw new Error("MCP secret is not a valid HTTP header value.");
      headers.set(headerName, headerScheme ? `${headerScheme} ${secret}` : secret);
    }

    const id = ++this.nextId;
    const notification = method === "notifications/initialized";
    try {
      const response = await fetch(url, {
        method: "POST", headers, signal, redirect: "manual",
        proxy: this.config.allowPrivateNetwork ? false : this.options.proxy ?? false,
        tls: { serverName: endpoint.hostname.replace(/^\[|\]$/g, "") },
        body: JSON.stringify({ jsonrpc: "2.0", ...(!notification && { id }), method, params }),
      });
      try {
        if (!response.ok || response.headers.has(BRIDGE_ERROR_HEADER)) throw new Error(`MCP HTTP request failed (${response.status}).`);
        if (method === "initialize") this.sessionId = response.headers.get("Mcp-Session-Id");
        if (notification) return;
        return clean(await readResponse(response, id), secret);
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
