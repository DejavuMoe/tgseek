/**
 * MCP servers configured by the operator (`mcp_servers`), their sessions and
 * the tools they contribute.
 *
 * Each enabled server is connected over its transport, its tools are listed
 * and the permitted ones are registered with the `ToolExecutor` as
 * `mcp_<server>_<tool>`. Registration follows per-tool switches:
 *
 * - read-only tools (`readOnlyHint`) are offered unless switched off;
 * - other tools only when listed in `allowedWriteTools`;
 * - destructive tools (`destructiveHint`) only when listed in
 *   `allowedDestructiveTools`, the dangerous-plugin switch is on and the server
 *   is limited to the owner's direct chat.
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
}

export interface McpToolView {
  name: string;
  remoteName: string;
  description: string;
  readOnly: boolean;
  destructive: boolean;
  /** Not switched off by the operator. */
  enabled: boolean;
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
    },
  };
}

export class McpManager {
  private readonly servers = new Map<string, McpServerConfig>();
  private readonly running = new Map<string, RunningServer>();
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
    for (const id of [...this.running.keys()]) this.unregister(id);
  }

  async create(input: unknown): Promise<McpServerView> {
    const server = this.parse(input);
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
    const writeAllowed = tool.readOnly || server.allowedWriteTools.includes(tool.remoteName) || server.allowedDestructiveTools.includes(tool.remoteName);
    const destructiveAllowed = !tool.destructive ||
      (server.allowedDestructiveTools.includes(tool.remoteName) && this.dangerousAllowed() && server.ownerDmOnly);
    return { enabled, writeAllowed, destructiveAllowed, registered: server.enabled && enabled && writeAllowed && destructiveAllowed };
  }

  private allowed(server: McpServerConfig, tool: McpToolView): boolean {
    return this.policyOf(server, tool).registered;
  }

  async syncServer(id: string): Promise<McpServerView> {
    const server = this.requireServer(id);
    this.unregister(id);
    if (this.closed) return this.view(server);

    const running: RunningServer = {
      disposers: [], tools: [], status: server.enabled ? "idle" : "disabled", lastSyncAt: null, lastError: null,
    };
    this.running.set(id, running);
    try {
      const client = new McpClient(server, this.options);
      running.client = client;
      const tools = await client.discover();
      if (this.running.get(id) === running) {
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
      }
    }
    return this.view(this.requireServer(id));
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
