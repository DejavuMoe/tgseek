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
 * `notifications/tools/list_changed` lists the tools again on the open session
 * and registers them under the same switches: a tool that is gone is
 * withdrawn, a new one is offered only if it is already approved (a new tool
 * of a server that is not trusted waits for the operator, as after a manual
 * sync). Refreshes start about 1 s after a notification and at most once per
 * 10 s per server; a notification in between schedules one more. A refresh
 * that fails keeps the tools registered before it. Only the method name of a
 * notification is used.
 *
 * Resources are read only by the knowledge-base source "MCP resources", and
 * only from a server the operator switched them on for (`resources`).
 *
 * RBAC (`capabilities`, `scopes`, `ownerDmOnly`) is enforced by the executor
 * like any other tool, and re-checked at call time.
 */
import { z } from "zod";
import type { ApprovalDecision, ApprovalRefusal, ApprovalService } from "../agent/approvals";
import type { McpServerRecord, McpServersRepo } from "../db/repo/mcp-servers";
import { t } from "../i18n";
import { redact, type Logger } from "../logger";
import type { Capability, Scope } from "../scope";
import { ToolError, type ToolContext } from "../tools/types";
import type { ToolExecutor } from "../tools/executor";
import { McpClient, type McpClientOptions } from "./client";
import "./sse-client";
import { missingStdioCommands } from "./stdio-client";
import { mcpServerConfigSchema, type McpServerConfig, type mcpToolSchema } from "./types";

const MAX_SERVERS = 100;
/** First reconnect delay; it doubles with every failed attempt up to `RECONNECT_MAX_MS`. */
export const RECONNECT_BASE_MS = 5_000;
export const RECONNECT_MAX_MS = 5 * 60_000;
/** A session that lived this long counts as healthy: its next reconnect starts the backoff over. */
const STABLE_SESSION_MS = 60_000;
/** A tool list refresh waits this long after `notifications/tools/list_changed`, so a burst becomes one refresh. */
export const LIST_CHANGED_DEBOUNCE_MS = 1_000;
/** Refreshes of one server's tool list start at least this far apart. */
export const LIST_CHANGED_MIN_INTERVAL_MS = 10_000;
const LIST_CHANGED = "notifications/tools/list_changed";
const argsSchema = z.record(z.string(), z.unknown());
/** What the model reads about a tool on `askTools`. */
const ASK_NOTE = "Each call waits for an operator's approval by button; the tool does not run before that.";
/** Refusal of a tool on `askTools` where nobody can approve it. */
export const MCP_UNATTENDED_REFUSAL = "This MCP tool requires interactive approval and cannot run unattended.";
/** What a call of a tool on `askTools` is frozen as, until it is approved. */
const askPayloadSchema = z.strictObject({
  serverId: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/),
  remoteToolName: z.string().min(1).max(256),
  args: z.record(z.string(), z.unknown()),
});
type AskPayload = z.output<typeof askPayloadSchema>;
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
  /** A tool list refresh is scheduled (`notifications/tools/list_changed`). */
  refreshTimer?: ReturnType<typeof setTimeout>;
  /** When the last refresh started. */
  refreshedAt?: number;
  refreshing?: boolean;
  /** A notification arrived while a refresh ran: one more follows it. */
  refreshAgain?: boolean;
}

/** Why the resources of a server cannot be read right now. */
export type McpResourceUnavailable = "missing" | "disabled" | "off" | "disconnected" | "unsupported";

/** The resources of one server, as the knowledge-base source reads them. */
export type McpResourceSession = Pick<McpClient, "listResources" | "readResource">;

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
  /** Every call waits for an operator's approval by button (`askTools`). */
  askRequired: boolean;
  registered: boolean;
}

export interface McpServerView extends Omit<McpServerConfig, "secretName"> {
  secretName: string | null;
  status: McpStatus;
  confinement?: McpClient["confinement"];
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
  /** Delay of a tool list refresh after a notification (default `LIST_CHANGED_DEBOUNCE_MS`; tests shorten it). */
  listChangedDebounceMs?: number;
  /** Least time between two refreshes of one server (default `LIST_CHANGED_MIN_INTERVAL_MS`; tests shorten it). */
  listChangedIntervalMs?: number;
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
    askTools: Array.isArray(options.askTools) ? options.askTools : [],
    resources: options.resources === true,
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
      askTools: config.askTools,
      timeoutMs: config.timeoutMs,
      trusted: config.trusted,
      resources: config.resources,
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
  /** The approval gate of tools on `askTools`; without it such a tool refuses every call. */
  private approvals?: Pick<ApprovalService, "submit" | "handle">;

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

  /** Allowed stdio commands that are not available now (the image has no Python until an owner installs one). */
  missingStdioCommands(): string[] {
    return missingStdioCommands(this.options.dataDir);
  }

  get(id: string): McpServerView {
    return this.view(this.requireServer(id));
  }

  view(server: McpServerConfig): McpServerView {
    const running = this.running.get(server.id);
    return {
      ...server, secretName: server.secretName ?? null,
      status: running?.status ?? (server.enabled ? "idle" : "disabled"),
      confinement: running?.status === "connected" ? running.client?.confinement ?? null : null,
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
    clearTimeout(running.refreshTimer);
    running.refreshTimer = undefined;
    running.client?.close();
    for (const dispose of running.disposers) dispose();
  }

  private dangerousAllowed(): boolean {
    const { allowDangerousPlugins } = this.options;
    return typeof allowDangerousPlugins === "function" ? allowDangerousPlugins() : allowDangerousPlugins;
  }

  private policyOf(server: McpServerConfig, tool: Pick<McpToolView, "readOnly" | "destructive" | "remoteName">) {
    const enabled = !server.disabledTools.includes(tool.remoteName);
    // A tool on `askTools` is offered, but each call waits for an operator's button (`ApprovalService`).
    const askRequired = server.askTools.includes(tool.remoteName);
    // The server's own read-only hint is a claim, not an approval: it counts only on a trusted server.
    const readApproved = tool.readOnly &&
      (server.trusted || server.allowedReadTools === null || server.allowedReadTools.includes(tool.remoteName));
    const writeAllowed = readApproved || askRequired || server.allowedWriteTools.includes(tool.remoteName) ||
      server.allowedDestructiveTools.includes(tool.remoteName);
    const destructiveAllowed = !this.isDestructive(server, tool) ||
      ((server.allowedDestructiveTools.includes(tool.remoteName) || askRequired) && this.dangerousAllowed() && server.ownerDmOnly);
    return { enabled, writeAllowed, destructiveAllowed, askRequired, registered: server.enabled && enabled && writeAllowed && destructiveAllowed };
  }

  /**
   * A tool the operator approved as destructive stays destructive whatever the server says now: the hint is the
   * server's claim, and dropping it must not lift the dangerous switch or the owner's direct chat.
   */
  private isDestructive(server: McpServerConfig, tool: Pick<McpToolView, "destructive" | "remoteName">): boolean {
    return tool.destructive || server.allowedDestructiveTools.includes(tool.remoteName);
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
      let death: Error | undefined;
      const client = new McpClient(server, this.options, (error) => {
        death = error;
        this.sessionDied(id, running, error);
      }, (method) => {
        // Only the method counts; the parameters are the server's and go nowhere.
        if (method === LIST_CHANGED) this.toolsChanged(id, running);
      });
      running.client = client;
      const tools = await client.discover();
      if (death) throw death;
      if (this.running.get(id) === running) {
        server = this.adoptReadTools(server, tools);
        this.registerTools(id, server, server, running, client, tools);
        running.status = server.enabled ? "connected" : "disabled";
        if (!server.enabled) client.close();
        running.lastSyncAt = Date.now();
        running.connectedAt = running.lastSyncAt;
        if (running.refreshAgain) {
          running.refreshAgain = false;
          this.toolsChanged(id, running);
        }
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
   * Registers the permitted `tools` of a session in place of what it registered before. Everything is checked
   * first (names that collide after sanitization or with a tool of someone else), so a list that cannot be
   * registered changes nothing. `policy` decides what is offered; `server` is the stored configuration the
   * registrations are bound to (a call is refused once it is replaced).
   */
  private registerTools(
    id: string, server: McpServerConfig, policy: McpServerConfig, running: RunningServer, client: McpClient, tools: readonly RemoteTool[],
  ): void {
    const owned = new Set(running.tools.filter((tool) => tool.registered).map((tool) => tool.name));
    const names = new Set<string>();
    const views: { view: McpToolView; tool: RemoteTool }[] = [];
    for (const tool of tools) {
      const view = this.describe(policy, tool);
      if (names.has(view.name)) throw new Error("MCP tool names collide after sanitization.");
      names.add(view.name);
      if (view.registered && this.executor.has(view.name) && !owned.has(view.name)) throw new Error("MCP tool name is already taken by another tool.");
      views.push({ view, tool });
    }
    for (const dispose of running.disposers) dispose();
    running.disposers = [];
    for (const { view, tool } of views) {
      if (!view.registered) continue;
      running.disposers.push(this.executor.register({
        name: view.name,
        description: view.askRequired ? `${view.description}${view.description ? " " : ""}${ASK_NOTE}`.trim() : view.description,
        schema: argsSchema,
        parameters: tool.inputSchema,
        anyOf: server.capabilities,
        scopes: server.scopes,
        ownerDmOnly: server.ownerDmOnly,
        phase: 3,
        group: `mcp:${id}`,
        execute: async (args: Record<string, unknown>, ctx) => {
          const current = this.servers.get(id);
          if (current !== server || this.running.get(id) !== running ||
              !this.allowed(current, view) || (this.isDestructive(current, view) && !ctx.isOwnerDm)) {
            throw new ToolError("MCP tool is no longer authorized.");
          }
          const { chat_id, scope_key, chatId, scopeKey, ...safeArgs } = args;
          if (view.askRequired) return this.askApproval(current, view, safeArgs, ctx);
          try {
            const result = await client.call(view.remoteName, safeArgs, ctx.limits?.signal);
            if (result && typeof result === "object" && "isError" in result && result.isError === true) {
              throw new ToolError("The MCP server reported that this operation failed.");
            }
            return { untrustedMcpResult: result };
          } catch (error) {
            throw new ToolError(redact(error instanceof Error ? error.message : "MCP tool call failed."));
          }
        },
      }));
    }
    running.tools = views.map(({ view }) => view);
  }

  /**
   * `notifications/tools/list_changed` from a connected session: schedules one refresh about
   * `LIST_CHANGED_DEBOUNCE_MS` later and never sooner than `LIST_CHANGED_MIN_INTERVAL_MS` after the last one.
   * Notifications while one is scheduled join it; one during a refresh schedules a single further refresh.
   */
  private toolsChanged(id: string, running: RunningServer): void {
    if (this.closed || this.running.get(id) !== running) return;
    // Still connecting: the list being read may already be stale, so one refresh follows the connect.
    if (running.status === "idle") running.refreshAgain = true;
    if (running.status !== "connected") return;
    if (running.refreshing) {
      running.refreshAgain = true;
      return;
    }
    if (running.refreshTimer !== undefined) return;
    const debounce = this.options.listChangedDebounceMs ?? LIST_CHANGED_DEBOUNCE_MS;
    const gap = this.options.listChangedIntervalMs ?? LIST_CHANGED_MIN_INTERVAL_MS;
    const delay = Math.max(debounce, running.refreshedAt === undefined ? 0 : running.refreshedAt + gap - Date.now());
    running.refreshTimer = setTimeout(() => {
      running.refreshTimer = undefined;
      void this.refreshTools(id, running);
    }, delay);
    running.refreshTimer.unref?.();
  }

  /** Lists the tools of the open session again and registers them under the current switches; a failure keeps what was registered. */
  private async refreshTools(id: string, running: RunningServer): Promise<void> {
    const server = this.servers.get(id);
    const client = running.client;
    if (this.closed || !server?.enabled || !client || this.running.get(id) !== running || running.status !== "connected") return;
    running.refreshing = true;
    running.refreshedAt = Date.now();
    try {
      const tools = await client.listTools();
      // A sync, an edit, a disable or the session's end in the meantime: that path owns the registration now.
      if (this.closed || this.servers.get(id) !== server || this.running.get(id) !== running || running.status !== "connected") return;
      // A server still stored without approvals keeps exactly the read-only tools it already offers; a new one waits.
      const policy = server.allowedReadTools !== null ? server : {
        ...server, allowedReadTools: running.tools.filter((tool) => tool.readOnly && tool.registered).map((tool) => tool.remoteName),
      };
      this.registerTools(id, server, policy, running, client, tools);
      running.lastSyncAt = Date.now();
      this.options.log.debug("MCP tool list refreshed", { serverId: id, tools: running.tools.length, registered: running.disposers.length });
    } catch (error) {
      const reason = error instanceof z.ZodError ? "MCP response failed protocol validation."
        : redact(error instanceof Error ? error.message : "MCP tool list refresh failed.");
      this.options.log.warn("MCP tool list refresh failed; the previous tools stay", { serverId: id, reason });
    } finally {
      running.refreshing = false;
      if (running.refreshAgain) {
        running.refreshAgain = false;
        this.toolsChanged(id, running);
      }
    }
  }

  /** Lets tools on `askTools` ask for approval, and runs them once approved (`mcp_tool` requests); returns a disposer. */
  useApprovals(approvals: Pick<ApprovalService, "submit" | "handle">): () => void {
    const dispose = approvals.handle<AskPayload>("mcp_tool", {
      parse: (payload) => askPayloadSchema.parse(payload),
      check: (decision) => Promise.resolve(this.checkApproved(decision)),
      run: (decision) => this.runApproved(decision),
    });
    this.approvals = approvals;
    return () => {
      dispose();
      if (this.approvals === approvals) this.approvals = undefined;
    };
  }

  /**
   * A call of a tool on `askTools`: frozen with its exact arguments and posted as a card. Nothing runs here, and
   * nothing is posted where nobody could press the button (a scheduled job, a goal, a background task, an event).
   */
  private async askApproval(server: McpServerConfig, view: McpToolView, args: Record<string, unknown>, ctx: ToolContext) {
    const callerId = ctx.caller.id;
    if (!ctx.turn || ctx.job || ctx.goalId || ctx.backgroundTaskId || ctx.untrustedInput || callerId === null) {
      throw new ToolError(MCP_UNATTENDED_REFUSAL);
    }
    const gate = this.approvals;
    if (!gate) throw new ToolError("This MCP tool requires an operator's approval, which is not available here; it was not run.");
    const submitted = await gate.submit({
      kind: "mcp_tool",
      scopeKey: ctx.scope.key,
      requiredCaps: this.approverCaps(server, view, ctx.scope.type),
      requester: { id: callerId, name: ctx.caller.displayName },
      action: (locale) => t(locale, "approval.mcp.action", { tool: view.remoteName, server: server.name }),
      details: JSON.stringify(args),
      payload: { serverId: server.id, remoteToolName: view.remoteName, args } satisfies AskPayload,
      ...(ctx.turn.threadId ? { threadId: ctx.turn.threadId } : {}),
      ...(ctx.turn.triggerMessageId ? { replyTo: ctx.turn.triggerMessageId } : {}),
    });
    if (!submitted.ok) {
      throw new ToolError(submitted.reason === "no_buttons"
        ? "This MCP tool needs an operator's approval by button, and this chat platform cannot show buttons; it was not run."
        : "The approval request could not be posted; the MCP tool was not run.");
    }
    return {
      status: "awaiting_approval",
      approvalId: submitted.approvalId,
      message: "Approval requested from an authorized operator via buttons.",
      note: "The tool has not run. Do not claim it did: its outcome is posted in this chat once someone approves or declines it.",
    };
  }

  /** The tool of an approved call as it stands now: the server on and connected, the tool still offered. */
  private liveTool(payload: AskPayload): { server: McpServerConfig; view: McpToolView; client: McpClient } | null {
    const server = this.servers.get(payload.serverId);
    const running = this.running.get(payload.serverId);
    if (this.closed || !server?.enabled || !running?.client || running.status !== "connected") return null;
    const view = running.tools.find((tool) => tool.remoteName === payload.remoteToolName);
    if (!view || !this.allowed(server, view)) return null;
    return { server, view, client: running.client };
  }

  /** Live checks of an approved call against today's configuration and the approver's own standing. */
  private checkApproved({ payload, scope, approver }: ApprovalDecision<AskPayload>): ApprovalRefusal | null {
    const live = this.liveTool(payload);
    if (!live) return { key: "approval.closed.mcpGone" };
    const { server, view } = live;
    const ownerDm = scope.type === "dm" && scope.chatId === approver.id && approver.isOwner;
    if (!(server.scopes as readonly string[]).includes(scope.type)) return { key: "approval.closed.mcpGone" };
    if ((server.ownerDmOnly || this.isDestructive(server, view)) && !ownerDm) return { key: "approval.closed.mcpGone" };
    const required = this.approverCaps(server, view, scope.type);
    const holds = required === "owner" ? approver.isOwner : required.every((cap) => approver.caps.has(cap));
    return holds ? null : { key: "approval.refused.authority", keep: true };
  }

  /**
   * Who may approve a call of a tool on `askTools`: an operator, never just someone who may call it. An owner for an
   * owner-only, `system` or destructive tool; a group's moderators (or an owner) for a server that grants `mod` in a
   * group; an owner everywhere else (a tool ordinary members may call is never approved by an ordinary member).
   * One capability at most, so an approver needs exactly what this says (the token and the gate check "every").
   */
  private approverCaps(server: McpServerConfig, view: Pick<McpToolView, "destructive" | "remoteName">, scopeType: Scope["type"]): "owner" | readonly Capability[] {
    if (server.ownerDmOnly || server.capabilities.includes("system") || this.isDestructive(server, view)) return "owner";
    if (scopeType === "chat" && server.capabilities.includes("mod")) return ["mod"];
    return "owner";
  }

  /** Runs an approved call once, with its frozen arguments; the result is redacted before anyone sees it. */
  private async runApproved({ payload }: ApprovalDecision<AskPayload>): Promise<string> {
    const live = this.liveTool(payload);
    if (!live) throw new ToolError("MCP tool is no longer authorized.");
    let result: unknown;
    try {
      result = await live.client.call(payload.remoteToolName, payload.args);
    } catch (error) {
      throw new ToolError(redact(error instanceof Error ? error.message : "MCP tool call failed."));
    }
    if (result && typeof result === "object" && "isError" in result && result.isError === true) {
      throw new ToolError("The MCP server reported that this operation failed.");
    }
    return redact(JSON.stringify(result) ?? "");
  }

  /**
   * The resources of a server for the knowledge-base source "MCP resources": only a server that exists, is
   * enabled, has `resources` switched on, is connected and advertised resources at `initialize`.
   */
  resourceSession(id: string): { ok: true; session: McpResourceSession } | { ok: false; reason: McpResourceUnavailable } {
    const server = this.servers.get(id);
    if (!server) return { ok: false, reason: "missing" };
    if (!server.enabled) return { ok: false, reason: "disabled" };
    if (!server.resources) return { ok: false, reason: "off" };
    const running = this.running.get(id);
    const client = running?.client;
    if (!running || !client || running.status !== "connected") return { ok: false, reason: "disconnected" };
    if (!client.features.resources) return { ok: false, reason: "unsupported" };
    // Each call checks again: the operator may switch resources off, or the session may end, during a run.
    const live = () => {
      const current = this.servers.get(id);
      if (this.running.get(id) !== running || running.status !== "connected" || !current?.enabled || !current.resources) {
        throw new Error("MCP resources are no longer available for this server.");
      }
    };
    return {
      ok: true,
      session: {
        listResources: (signal) => {
          live();
          return client.listResources(signal);
        },
        readResource: (uri, signal) => {
          live();
          return client.readResource(uri, signal);
        },
      },
    };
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
    clearTimeout(running.refreshTimer);
    running.refreshTimer = undefined;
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
    const stem = `mcp_${server.id}_${suffix}`;
    // mod.only binds grants to a name. Include the original identity even when normalization is lossy.
    const name = server.capabilities.includes("mod")
      ? stem.slice(0, 43) + "_" + new Bun.CryptoHasher("sha256").update(JSON.stringify([server.id, tool.name])).digest("hex").slice(0, 20)
      : stem.slice(0, 64);
    const base = {
      name, remoteName: tool.name, description: tool.description ?? "",
      readOnly: tool.annotations?.readOnlyHint === true,
      destructive: tool.annotations?.destructiveHint === true,
    };
    return { ...base, ...this.policyOf(server, base) };
  }
}
