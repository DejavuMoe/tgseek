import { z } from "zod";
import type { SettingsRepo } from "../db/repo/settings";
import { redact, type Logger } from "../logger";
import { ToolError } from "../tools/types";
import type { ToolExecutor } from "../tools/executor";
import { McpClient, type McpClientOptions } from "./client";
import { mcpServerConfigSchema, type McpServerConfig, type mcpToolSchema } from "./types";

const SETTINGS_KEY = "mcp.servers";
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

interface McpToolView {
  name: string;
  remoteName: string;
  description: string;
  readOnly: boolean;
  destructive: boolean;
  writeAllowed: boolean;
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

export class McpManager {
  private readonly servers = new Map<string, McpServerConfig>();
  private readonly running = new Map<string, RunningServer>();
  private closed = false;

  constructor(
    private readonly settings: Pick<SettingsRepo, "get" | "set">,
    private readonly executor: ToolExecutor,
    private readonly options: McpClientOptions & { allowDangerousPlugins: boolean; log: Logger },
  ) {
    const raw = settings.get(SETTINGS_KEY);
    if (raw === null) return;
    try {
      const servers = z.array(mcpServerConfigSchema).max(MAX_SERVERS).parse(JSON.parse(raw));
      if (new Set(servers.map(({ id }) => id)).size !== servers.length) throw new Error("Duplicate MCP server IDs.");
      for (const server of servers) this.servers.set(server.id, server);
    } catch {
      this.options.log.warn("Stored MCP configuration is invalid.");
    }
  }

  list(): McpServerView[] {
    return [...this.servers.values()].map((server) => this.view(server));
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
    for (const id of this.running.keys()) this.unregister(id);
  }

  create(server: McpServerConfig): Promise<McpServerView> {
    if (this.servers.has(server.id)) throw new McpManagerError("MCP server ID already exists.", 409);
    if (this.servers.size >= MAX_SERVERS) throw new McpManagerError("MCP server limit reached.", 409);
    return this.save(server);
  }

  update(id: string, patch: Partial<Omit<McpServerConfig, "id">>): Promise<McpServerView> {
    return this.save(mcpServerConfigSchema.parse({ ...this.requireServer(id), ...patch }));
  }

  remove(id: string): void {
    this.requireServer(id);
    this.settings.set(SETTINGS_KEY, JSON.stringify([...this.servers.values()].filter((server) => server.id !== id)));
    this.servers.delete(id);
    this.unregister(id);
  }

  private requireServer(id: string): McpServerConfig {
    const server = this.servers.get(id);
    if (!server) throw new McpManagerError("MCP server not found.", 404);
    return server;
  }

  private save(server: McpServerConfig): Promise<McpServerView> {
    const updated = new Map(this.servers).set(server.id, server);
    this.settings.set(SETTINGS_KEY, JSON.stringify([...updated.values()]));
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

  private writeAllowed(server: McpServerConfig, tool: Pick<McpToolView, "readOnly" | "remoteName">): boolean {
    return tool.readOnly || server.allowedWriteTools.includes(tool.remoteName);
  }

  private allowed(server: McpServerConfig, tool: McpToolView): boolean {
    return server.enabled && this.writeAllowed(server, tool) &&
      (!tool.destructive || (this.options.allowDangerousPlugins && server.ownerDmOnly));
  }

  async syncServer(id: string): Promise<McpServerView> {
    const server = this.requireServer(id);
    this.unregister(id);
    if (this.closed) return this.view(server);

    const client = new McpClient(server, this.options);
    const running: RunningServer = {
      client, disposers: [], tools: [], status: server.enabled ? "idle" : "disabled", lastSyncAt: null, lastError: null,
    };
    this.running.set(id, running);
    try {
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
                  return { untrustedMcpResult: await client.call(view.remoteName, safeArgs) };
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
        this.options.log.warn("MCP server sync failed", { serverId: id, reason: lastError });
      }
    }
    return this.view(this.requireServer(id));
  }

  private describe(server: McpServerConfig, tool: RemoteTool): McpToolView {
    const suffix = tool.name.replace(/[^a-zA-Z0-9_-]/g, "_");
    const name = `mcp_${server.id}_${suffix}`.slice(0, 64);
    const view = {
      name, remoteName: tool.name, description: tool.description ?? "",
      readOnly: tool.annotations?.readOnlyHint === true,
      destructive: tool.annotations?.destructiveHint === true,
      writeAllowed: false,
      registered: false,
    };
    view.writeAllowed = this.writeAllowed(server, view);
    view.registered = this.allowed(server, view);
    return view;
  }
}
