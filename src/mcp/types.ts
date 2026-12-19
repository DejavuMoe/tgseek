import { z } from "zod";
import { CAPABILITIES } from "../scope";
import { SECRET_NAME_RE } from "../secrets/vault";

/** `streamable-http` (MCP 2025-03-26+), `sse` (legacy HTTP+SSE, 2024-11-05) and `stdio` (local child process). */
export const MCP_TRANSPORTS = ["streamable-http", "sse", "stdio"] as const;

/** Commands a `stdio` server may run. Bare names only, looked up on `PATH`; no shell is involved. */
export const STDIO_COMMANDS = ["bunx", "npx", "uvx", "bun", "node", "uv", "python3"] as const;

export const MCP_PROXY_MODES = ["inherit", "proxy", "direct"] as const;

const headerName = z.string().max(128).regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/)
  .refine((name) => !/^(?:mcp-|proxy-|sec-|host$|connection$|content-|transfer-encoding$|accept$|origin$|cookie$|expect$|upgrade$|te$|trailer$|keep-alive$)/i.test(name));
const headerValue = z.string().max(4096).regex(/^[\x20-\x7e]*$/);
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)
  .refine((name) => !/^(?:PATH|HOME|PWD|LD_[A-Z_]*|DYLD_[A-Z_]*|NODE_OPTIONS|BUN_OPTIONS|PYTHONPATH|PYTHONSTARTUP)$/i.test(name));
const toolName = z.string().min(1).max(256);

const fields = z.strictObject({
  name: z.string().trim().min(1).max(128),
  transport: z.enum(MCP_TRANSPORTS),
  /** `streamable-http` and `sse`: the endpoint (`sse`: the event-stream URL). */
  url: z.url({ protocol: /^https?$/ }).max(2048).refine((value) => {
    const url = new URL(value);
    return !url.username && !url.password && !url.hash;
  }).nullable(),
  /** `stdio`: one of `STDIO_COMMANDS`. */
  command: z.enum(STDIO_COMMANDS).nullable(),
  args: z.array(z.string().max(1024).regex(/^[^\0\r\n]*$/)).max(64),
  /** `stdio`: plain environment variables (never secrets). */
  env: z.record(envName, z.string().max(4096).regex(/^[^\0]*$/)),
  /** `stdio`: environment variable → vault secret name (consumer `mcp:<id>`). */
  envSecrets: z.record(envName, z.string().regex(SECRET_NAME_RE)),
  /** HTTP transports: extra non-secret request headers. */
  headers: z.record(headerName, headerValue),
  enabled: z.boolean(),
  allowPrivateNetwork: z.boolean(),
  /** HTTP transports: vault secret sent as `headerName: headerScheme <secret>`. */
  secretName: z.string().regex(SECRET_NAME_RE).nullable().optional(),
  headerName,
  headerScheme: z.string().max(64).regex(/^[A-Za-z0-9._~-]*$/),
  capabilities: z.array(z.enum(CAPABILITIES)).min(1).max(CAPABILITIES.length),
  scopes: z.array(z.enum(["chat", "channel", "dm", "global"])).min(1).max(4),
  ownerDmOnly: z.boolean(),
  /**
   * The operator trusts this server's own `readOnlyHint`: its read-only tools are offered without approval.
   * Off by default: a server's annotation alone never enables a tool.
   */
  trusted: z.boolean(),
  /** Read-only remote tools the operator approved (needed unless `trusted`). */
  allowedReadTools: z.array(toolName).max(500),
  /** Remote tools without `readOnlyHint` that may be offered. */
  allowedWriteTools: z.array(toolName).max(500),
  /** Remote tools with `destructiveHint` that may be offered (also needs the dangerous-plugin switch and `ownerDmOnly`). */
  allowedDestructiveTools: z.array(toolName).max(500),
  /** Remote tools switched off by the operator, whatever their hints. */
  disabledTools: z.array(toolName).max(500),
  /**
   * Remote tools that are offered, but whose every call waits for an operator's approval by button
   * (`ApprovalService`): the call runs only once approved, never in an unattended run. A destructive tool here still
   * needs the dangerous-plugin switch and `ownerDmOnly`.
   */
  askTools: z.array(toolName).max(500),
  /**
   * The server's resources may be read (read-only) by the knowledge-base source "MCP resources". Off by default;
   * resources never reach a tool or a prompt any other way.
   */
  resources: z.boolean(),
  /** HTTP transports: egress through the web proxy (`inherit` follows the web policy). */
  proxyMode: z.enum(MCP_PROXY_MODES),
  timeoutMs: z.number().int().min(1).max(120_000),
});

export const mcpServerPatchSchema = fields.partial();

export const mcpServerConfigSchema = fields.extend({
  id: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/),
  transport: fields.shape.transport.default("streamable-http"),
  url: fields.shape.url.default(null),
  command: fields.shape.command.default(null),
  args: fields.shape.args.default([]),
  env: fields.shape.env.default({}),
  envSecrets: fields.shape.envSecrets.default({}),
  headers: fields.shape.headers.default({}),
  enabled: fields.shape.enabled.default(false),
  allowPrivateNetwork: fields.shape.allowPrivateNetwork.default(false),
  headerName: fields.shape.headerName.default("Authorization"),
  headerScheme: fields.shape.headerScheme.default("Bearer"),
  capabilities: fields.shape.capabilities.default(["system"]),
  scopes: fields.shape.scopes.default(["dm"]),
  ownerDmOnly: fields.shape.ownerDmOnly.default(true),
  trusted: fields.shape.trusted.default(false),
  /**
   * `null` only for a server stored before tool approval existed: its read-only tools stay offered,
   * and its first sync records them as approved (`McpManager`). Tools that appear later wait.
   */
  allowedReadTools: fields.shape.allowedReadTools.nullable().default([]),
  allowedWriteTools: fields.shape.allowedWriteTools.default([]),
  allowedDestructiveTools: fields.shape.allowedDestructiveTools.default([]),
  disabledTools: fields.shape.disabledTools.default([]),
  askTools: fields.shape.askTools.default([]),
  resources: fields.shape.resources.default(false),
  proxyMode: fields.shape.proxyMode.default("inherit"),
  timeoutMs: fields.shape.timeoutMs.default(20_000),
}).superRefine((server, ctx) => {
  if (server.transport === "stdio") {
    if (!server.command) ctx.addIssue({ code: "custom", path: ["command"], message: "stdio servers need a command" });
  } else if (!server.url) {
    ctx.addIssue({ code: "custom", path: ["url"], message: "HTTP servers need a URL" });
  }
});

export type McpServerConfig = z.output<typeof mcpServerConfigSchema>;

export const mcpToolSchema = z.object({
  name: z.string().min(1).max(256),
  description: z.string().max(16_000).optional(),
  inputSchema: z.looseObject({ type: z.literal("object") }),
  annotations: z.object({
    readOnlyHint: z.boolean().optional(),
    destructiveHint: z.boolean().optional(),
  }).optional(),
});
