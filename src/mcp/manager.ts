/**
 * MCP servers configured by the operator (`mcp_servers`), their sessions and
 * the tools they contribute.
 *
 * Each enabled server is connected over its transport, its tools are listed
 * and the permitted ones are registered with the `ToolExecutor` as
 * `mcp_<server>_<tool>`. Registration follows per-tool switches; a tool
 * switched off (`disabledTools`) is never offered:
 *
 * - read-only tools (`readOnlyHint`) only when listed in `allowedReadTools`,
 *   or when the operator marked the server `trusted`: the server's own hint
 *   never enables a tool by itself, so a new tool waits for the operator;
 * - other tools only when listed in `allowedWriteTools`;
 * - destructive tools (`destructiveHint`) only when listed in
 *   `allowedDestructiveTools`, the dangerous-plugin switch is on and the server
 *   is limited to the owner's direct chat.
 *
 * A server stored before approvals existed (`allowedReadTools: null`) keeps
 * its read-only tools: its first sync records them as approved.
 *
 * A session that ends on its own (the stdio process exited, the SSE stream
 * closed, the HTTP server dropped the session) shows as `error`, its tools are
 * withdrawn, and it reconnects with exponential backoff (from 5 s, at most
 * 5 min apart) — as does a failed sync — until it connects, the server is
 * disabled or removed, or the manager closes.
 *
 * RBAC (`capabilities`, `scopes`, `ownerDmOnly`) is enforced by the executor
 * like any other tool, and re-checked at call time.
 */
import { z } from "zod";
import type { McpServerRecord, McpServersRepo } from "../db/repo/mcp-servers";
import { redact, type Logger } from "../logger";
import { ToolError } from "../tools/types";
import type { ToolExecutor } from "../tools/executor";
import { McpClient, type McpClientOptions } from "./client";
import "./sse-client";
import "./stdio-client";
import { mcpServerConfigSchema, type McpServerConfig, type mcpToolSchema } from "./types";

const MAX_SERVERS = 100;
/** First reconnect delay; it doubles with every failed attempt up to `RECONNECT_MAX_MS`. */
export const RECONNECT_BASE_MS = 5_000;
export const RECONNECT_MAX_MS = 5 * 60_000;
/** A session that lived this long counts as healthy: its next reconnect starts the backoff over. */
const STABLE_SESSION_MS = 60_000;
const argsSchema = z.record(z.string(), z.unknown());
type RemoteTool = z.output<typeof mcpToolSchema>;
type McpStatus = "idle" | "connected" | "error" | "disabled";

interface RunningServer {
  client?: McpClient;
  disposers: (() => void)[];
  tools: McpToolView[];
  status: McpStatus;
  lastSyncAt: number | null;
  lastError: string | null;
  /** When the session became `connected`. */
  connectedAt?: number;
}

export interface McpToolView {
  name: string;
  remoteName: string;
  description: string;
  readOnly: boolean;
  destructive: boolean;
  /** Not switched off by the operator. */
  enabled: boolean;
  /** Approved to be offered: a read-only tool by `allowedReadTools` or a trusted server, any other by `allowedWriteTools`. */
  writeAllowed: boolean;
  destructiveAllowed: boolean;
  registered: boolean;
}

export interface McpServerView extends Omit<McpServerConfig, "secretName"> {
  secretName: string | null;
  status: McpStatus;
  lastSyncAt: number | null;
  lastError: string | null;
  tools: McpToolView[];
}

export class McpManagerError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export interface McpManagerOptions extends McpClientOptions {
  /** Read on every check, so the runtime switch applies at once. */
  allowDangerousPlugins: boolean | (() => boolean);
  log: Logger;
  /** First reconnect delay (default `RECONNECT_BASE_MS`; tests shorten it). */
  reconnectBaseMs?: number;
}

/** Stored row → validated configuration (columns plus `options_json`). */
export function configOfRecord(record: McpServerRecord): McpServerConfig {
  const options = record.options;
  return mcpServerConfigSchema.parse({
    id: record.id,
    name: record.name,
    transport: record.transport,
    url: record.url,
    command: record.command,
    args: record.args,
    env: options.env ?? {},
    envSecrets: record.envSecrets,
    headers: record.headers,
    enabled: record.enabled,
    allowPrivateNetwork: options.allowPrivateNetwork ?? false,
    secretName: record.secretName,
    ...(typeof options.headerName === "string" ? { headerName: options.headerName } : {}),
    ...(typeof options.headerScheme === "string" ? { headerScheme: options.headerScheme } : {}),
    capabilities: record.capabilities,
    scopes: record.scopes,
    ownerDmOnly: record.ownerDmOnly,
    trusted: options.trusted === true,
    // Missing on rows stored before tool approvals: `null` until the first sync records them.
    allowedReadTools: Array.isArray(options.allowedReadTools) ? options.allowedReadTools : null,
    allowedWriteTools: record.allowedWriteTools,
    allowedDestructiveTools: record.allowedDestructiveTools,
    disabledTools: options.disabledTools ?? [],
    proxyMode: record.proxyMode,
    ...(typeof options.timeoutMs === "number" ? { timeoutMs: options.timeoutMs } : {}),
  });
}

function recordOfConfig(config: McpServerConfig) {
  return {
    id: config.id,
    name: config.name,
    transport: config.transport,
    command: config.command,
    args: config.args,
    url: config.url,
    envSecrets: config.envSecrets,
    headers: config.headers,
    secretName: config.secretName ?? null,
    enabled: config.enabled,
    capabilities: config.capabilities,
    scopes: config.scopes,
    ownerDmOnly: config.ownerDmOnly,
    allowedWriteTools: config.allowedWriteTools,
    allowedDestructiveTools: config.allowedDestructiveTools,
    proxyMode: config.proxyMode,
    options: {
      env: config.env,
      allowPrivateNetwork: config.allowPrivateNetwork,
      headerName: config.headerName,
      headerScheme: config.headerScheme,
      disabledTools: config.disabledTools,
      timeoutMs: config.timeoutMs,
      trusted: config.trusted,
      // Left out while `null`, so a server stored before approvals stays recognizable until its first sync.
      ...(config.allowedReadTools !== null ? { allowedReadTools: config.allowedReadTools } : {}),
    },
  };
}

export class McpManager {
  private readonly servers = new Map<string, McpServerConfig>();
  private readonly running = new Map<string, RunningServer>();
  /** Pending reconnects, at most one per server. */
  private readonly reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Failed connects (or short-lived sessions) in a row, for the backoff. */
  private readonly failures = new Map<string, number>();
  private closed = false;

  constructor(
    private readonly repo: Pick<McpServersRepo, "list" | "upsert" | "delete">,
    private readonly executor: ToolExecutor,
    private readonly options: McpManagerOptions,
  ) {
    for (const record of repo.list().slice(0, MAX_SERVERS)) {
      try {
        this.servers.set(record.id, configOfRecord(record));
      } catch {
        this.options.log.warn("Stored MCP server configuration is invalid.", { serverId: record.id });
      }
    }
  }

  list(): McpServerView[] {
    return [...this.servers.values()].map((server) => this.view(server));
  }

  get(id: string): McpServerView {
    return this.view(this.requireServer(id));
  }

  view(server: McpServerConfig): McpServerView {
    const running = this.running.get(server.id);
    return {
      ...server, secretName: server.secretName ?? null,
      status: running?.status ?? (server.enabled ? "idle" : "disabled"),
      lastSyncAt: running?.lastSyncAt ?? null,
      lastError: running?.lastError ?? null,
      tools: running?.tools ?? [],
    };
  }

  async start(): Promise<void> {
    await Promise.allSettled([...this.servers.values()].filter((server) => server.enabled).map((server) => this.syncServer(server.id)));
  }

  close(): void {
    this.closed = true;
    for (const id of [...this.reconnectTimers.keys()]) this.cancelReconnect(id);
    for (const id of [...this.running.keys()]) this.unregister(id);
  }

  async create(input: unknown): Promise<McpServerView> {
    const parsed = this.parse(input);
    // Only rows stored before tool approvals may carry `null`; a new server starts with nothing approved.
    const server = parsed.allowedReadTools === null ? { ...parsed, allowedReadTools: [] } : parsed;
    if (this.servers.has(server.id)) throw new McpManagerError("MCP server ID already exists.", 409);
    if (this.servers.size >= MAX_SERVERS) throw new McpManagerError("MCP server limit reached.", 409);
    return this.save(server);
  }

  async update(id: string, patch: Partial<Omit<McpServerConfig, "id">>): Promise<McpServerView> {
    return this.save(this.parse({ ...this.requireServer(id), ...patch, id }));
  }

  remove(id: string): void {
    this.requireServer(id);
    this.repo.delete(id);
    this.servers.delete(id);
    this.cancelReconnect(id);
    this.failures.delete(id);
    this.unregister(id);
  }

  /** Re-applies the dangerous-plugin switch to every connected server (runtime settings changed). */
  async refreshPolicies(): Promise<void> {
    await Promise.allSettled([...this.servers.values()].filter((server) => server.enabled).map((server) => this.syncServer(server.id)));
  }

  private parse(input: unknown): McpServerConfig {
    const parsed = mcpServerConfigSchema.safeParse(input);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new McpManagerError(`Invalid MCP server configuration${issue ? ` (${issue.path.join(".") || "server"}: ${issue.message})` : ""}.`, 400);
    }
    return parsed.data;
  }

  private requireServer(id: string): McpServerConfig {
    const server = this.servers.get(id);
    if (!server) throw new McpManagerError("MCP server not found.", 404);
    return server;
  }

  private save(server: McpServerConfig): Promise<McpServerView> {
    this.repo.upsert(recordOfConfig(server));
    this.servers.set(server.id, server);
    if (!server.enabled) {
      this.cancelReconnect(server.id);
      this.failures.delete(server.id);
      this.unregister(server.id);
      return Promise.resolve(this.view(server));
    }
    return this.syncServer(server.id);
  }

  private unregister(id: string): void {
    const running = this.running.get(id);
    if (!running) return;
    this.running.delete(id);
    running.client?.close();
    for (const dispose of running.disposers) dispose();
  }

  private dangerousAllowed(): boolean {
    const { allowDangerousPlugins } = this.options;
    return typeof allowDangerousPlugins === "function" ? allowDangerousPlugins() : allowDangerousPlugins;
  }

  private policyOf(server: McpServerConfig, tool: Pick<McpToolView, "readOnly" | "destructive" | "remoteName">) {
    const enabled = !server.disabledTools.includes(tool.remoteName);
    // The server's own read-only hint is a claim, not an approval: it counts only on a trusted server.
    const readApproved = tool.readOnly &&
      (server.trusted || server.allowedReadTools === null || server.allowedReadTools.includes(tool.remoteName));
    const writeAllowed = readApproved || server.allowedWriteTools.includes(tool.remoteName) || server.allowedDestructiveTools.includes(tool.remoteName);
    const destructiveAllowed = !tool.destructive ||
      (server.allowedDestructiveTools.includes(tool.remoteName) && this.dangerousAllowed() && server.ownerDmOnly);
    return { enabled, writeAllowed, destructiveAllowed, registered: server.enabled && enabled && writeAllowed && destructiveAllowed };
  }

  private allowed(server: McpServerConfig, tool: McpToolView): boolean {
    return this.policyOf(server, tool).registered;
  }

  /** Reconnects now (operator sync, startup, policy refresh): a pending backoff is dropped and starts over. */
  async syncServer(id: string): Promise<McpServerView> {
    this.requireServer(id);
    this.failures.delete(id);
    return this.connect(id);
  }

  private async connect(id: string): Promise<McpServerView> {
    this.cancelReconnect(id);
    let server = this.requireServer(id);
    this.unregister(id);
    if (this.closed) return this.view(server);

    const running: RunningServer = {
      disposers: [], tools: [], status: server.enabled ? "idle" : "disabled", lastSyncAt: null, lastError: null,
    };
    this.running.set(id, running);
    try {
      const client = new McpClient(server, this.options, (error) => this.sessionDied(id, running, error));
      running.client = client;
      const tools = await client.discover();
      if (this.running.get(id) === running) {
        server = this.adoptReadTools(server, tools);
        const names = new Set<string>();
        for (const tool of tools) {
          const view = this.describe(server, tool);
          if (names.has(view.name)) throw new Error("MCP tool names collide after sanitization.");
          names.add(view.name);
          if (view.registered) {
            running.disposers.push(this.executor.register({
              name: view.name,
              description: view.description,
              schema: argsSchema,
              parameters: tool.inputSchema,
              anyOf: server.capabilities,
              scopes: server.scopes,
              ownerDmOnly: server.ownerDmOnly,
              phase: 3,
              execute: async (args: Record<string, unknown>, ctx) => {
                const current = this.servers.get(id);
                if (current !== server || this.running.get(id) !== running ||
                    !this.allowed(current, view) || (view.destructive && !ctx.isOwnerDm)) {
                  throw new ToolError("MCP tool is no longer authorized.");
                }
                const { chat_id, scope_key, chatId, scopeKey, ...safeArgs } = args;
                try {
                  return { untrustedMcpResult: await client.call(view.remoteName, safeArgs, ctx.limits?.signal) };
                } catch (error) {
                  throw new ToolError(redact(error instanceof Error ? error.message : "MCP tool call failed."));
                }
              },
            }));
          }
          running.tools.push(view);
        }
        running.status = server.enabled ? "connected" : "disabled";
        if (!server.enabled) client.close();
        running.lastSyncAt = Date.now();
        running.connectedAt = running.lastSyncAt;
      }
    } catch (error) {
      if (this.running.get(id) === running) {
        this.unregister(id);
        const lastError = error instanceof z.ZodError ? "MCP response failed protocol validation."
          : redact(error instanceof Error ? error.message : "MCP sync failed.");
        this.running.set(id, {
          status: server.enabled ? "error" : "disabled", lastSyncAt: Date.now(), lastError, tools: [], disposers: [],
        });
        this.options.log.warn("MCP server sync failed", { serverId: id, transport: server.transport, reason: lastError });
        this.scheduleReconnect(id);
      }
    }
    return this.view(this.requireServer(id));
  }

  /**
   * A server stored before tool approvals (`allowedReadTools: null`) had its read-only tools offered on the
   * server's word. Its first sync records exactly those as approved, so nothing the operator relied on
   * disappears, while tools that appear later wait for approval.
   */
  private adoptReadTools(server: McpServerConfig, tools: readonly RemoteTool[]): McpServerConfig {
    if (server.allowedReadTools !== null || this.servers.get(server.id) !== server) return server;
    const allowedReadTools = [...new Set(tools.filter((tool) => tool.annotations?.readOnlyHint === true).map((tool) => tool.name))]
      .slice(0, 500);
    const adopted: McpServerConfig = { ...server, allowedReadTools };
    this.repo.upsert(recordOfConfig(adopted));
    this.servers.set(server.id, adopted);
    this.options.log.info("MCP read-only tools recorded as approved", { serverId: server.id, tools: allowedReadTools.length });
    return adopted;
  }

  /**
   * The session of a connected server ended on its own: withdraw its tools, show the error, reconnect later.
   * The dead client is closed when the reconnect (or a disable, removal or shutdown) replaces it; closing it here
   * would turn the failing call's own error into a cancellation.
   */
  private sessionDied(id: string, running: RunningServer, error: Error): void {
    if (this.closed || this.running.get(id) !== running || running.status !== "connected") return;
    for (const dispose of running.disposers) dispose();
    running.disposers = [];
    running.status = "error";
    running.lastError = redact(error.message);
    running.tools = running.tools.map((tool) => ({ ...tool, registered: false }));
    if (Date.now() - (running.connectedAt ?? 0) >= STABLE_SESSION_MS) this.failures.delete(id);
    this.options.log.warn("MCP session ended", { serverId: id, transport: this.servers.get(id)?.transport, reason: running.lastError });
    this.scheduleReconnect(id);
  }

  /** Retries an enabled server after a backoff that doubles per failure, from `reconnectBaseMs` up to `RECONNECT_MAX_MS`. */
  private scheduleReconnect(id: string): void {
    if (this.closed || !this.servers.get(id)?.enabled || this.reconnectTimers.has(id)) return;
    const attempt = (this.failures.get(id) ?? 0) + 1;
    this.failures.set(id, attempt);
    const base = this.options.reconnectBaseMs ?? RECONNECT_BASE_MS;
    const delay = Math.min(base * 2 ** Math.min(attempt - 1, 16), RECONNECT_MAX_MS);
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(id);
      if (this.closed || !this.servers.get(id)?.enabled) return;
      void this.connect(id).catch(() => undefined);
    }, delay);
    timer.unref?.();
    this.reconnectTimers.set(id, timer);
  }

  private cancelReconnect(id: string): void {
    const timer = this.reconnectTimers.get(id);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.reconnectTimers.delete(id);
  }

  private describe(server: McpServerConfig, tool: RemoteTool): McpToolView {
    const suffix = tool.name.replace(/[^a-zA-Z0-9_-]/g, "_");
    const name = `mcp_${server.id}_${suffix}`.slice(0, 64);
    const base = {
      name, remoteName: tool.name, description: tool.description ?? "",
      readOnly: tool.annotations?.readOnlyHint === true,
      destructive: tool.annotations?.destructiveHint === true,
    };
    return { ...base, ...this.policyOf(server, base) };
  }
}
