import type { Db } from "../client";
import { PROXY_MODES, type ProxyMode } from "./channels";

export const MCP_TRANSPORTS = ["streamable-http", "sse", "stdio"] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

function transportOf(raw: string): McpTransport {
  if (raw === "http") return "streamable-http";
  return (MCP_TRANSPORTS as readonly string[]).includes(raw) ? (raw as McpTransport) : "streamable-http";
}

/** A stored MCP server definition (`mcp_servers`). Secrets are referenced by vault name, never stored here. */
export interface McpServerRecord {
  id: string;
  name: string;
  transport: McpTransport;
  /** `stdio` only: the command (see `STDIO_COMMANDS`). */
  command: string | null;
  args: string[];
  /** HTTP transports only. */
  url: string | null;
  /** Environment variable name → vault secret name (`stdio`). */
  envSecrets: Record<string, string>;
  /** Extra non-secret request headers (`http`). */
  headers: Record<string, string>;
  /** Vault secret sent as the credential; its consumers must list `mcp:<id>`. */
  secretName: string | null;
  enabled: boolean;
  capabilities: string[];
  scopes: string[];
  ownerDmOnly: boolean;
  allowedWriteTools: string[];
  allowedDestructiveTools: string[];
  proxyMode: ProxyMode;
  /** Transport details without a column of their own (timeouts, header name and scheme, plain env, switched-off tools). */
  options: Record<string, unknown>;
  updatedAt: number;
}

export type McpServerInput = Pick<McpServerRecord, "id" | "name" | "transport"> &
  Partial<Omit<McpServerRecord, "id" | "name" | "transport" | "updatedAt">>;

interface Row {
  id: string;
  name: string;
  transport: string;
  command: string | null;
  args_json: string;
  url: string | null;
  env_secrets_json: string;
  headers_json: string;
  secret_name: string | null;
  enabled: number;
  capabilities_json: string;
  scopes_json: string;
  owner_dm_only: number;
  allowed_write_tools_json: string;
  allowed_destructive_tools_json: string;
  proxy_mode: string;
  options_json: string;
  updated_at: number;
}

function strings(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];
  } catch {
    return [];
  }
}

function stringMap(raw: string): Record<string, string> {
  try {
    const v: unknown = JSON.parse(raw);
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch {
    return {};
  }
}

function objectOf(raw: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function toServer(row: Row): McpServerRecord {
  return {
    id: row.id,
    name: row.name,
    transport: transportOf(row.transport),
    command: row.command,
    args: strings(row.args_json),
    url: row.url,
    envSecrets: stringMap(row.env_secrets_json),
    headers: stringMap(row.headers_json),
    secretName: row.secret_name,
    enabled: row.enabled === 1,
    capabilities: strings(row.capabilities_json),
    scopes: strings(row.scopes_json),
    ownerDmOnly: row.owner_dm_only === 1,
    allowedWriteTools: strings(row.allowed_write_tools_json),
    allowedDestructiveTools: strings(row.allowed_destructive_tools_json),
    proxyMode: (PROXY_MODES as readonly string[]).includes(row.proxy_mode) ? (row.proxy_mode as ProxyMode) : "inherit",
    options: objectOf(row.options_json),
    updatedAt: row.updated_at,
  };
}

export class McpServersRepo {
  constructor(private readonly db: Db) {}

  upsert(s: McpServerInput): McpServerRecord {
    const row = this.db
      .query<Row, Record<string, string | number | null>>(
        `INSERT INTO mcp_servers (id, name, transport, command, args_json, url, env_secrets_json, headers_json, secret_name,
           enabled, capabilities_json, scopes_json, owner_dm_only, allowed_write_tools_json, allowed_destructive_tools_json,
           proxy_mode, options_json, updated_at)
         VALUES ($id, $name, $transport, $command, $args, $url, $env_secrets, $headers, $secret_name,
           $enabled, $capabilities, $scopes, $owner_dm_only, $write_tools, $destructive_tools, $proxy_mode, $options, $now)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, transport = excluded.transport, command = excluded.command,
           args_json = excluded.args_json, url = excluded.url, env_secrets_json = excluded.env_secrets_json,
           headers_json = excluded.headers_json, secret_name = excluded.secret_name, enabled = excluded.enabled,
           capabilities_json = excluded.capabilities_json, scopes_json = excluded.scopes_json,
           owner_dm_only = excluded.owner_dm_only, allowed_write_tools_json = excluded.allowed_write_tools_json,
           allowed_destructive_tools_json = excluded.allowed_destructive_tools_json, proxy_mode = excluded.proxy_mode,
           options_json = excluded.options_json, updated_at = excluded.updated_at
         RETURNING *`,
      )
      .get({
        id: s.id,
        name: s.name,
        transport: s.transport,
        command: s.command ?? null,
        args: JSON.stringify(s.args ?? []),
        url: s.url ?? null,
        env_secrets: JSON.stringify(s.envSecrets ?? {}),
        headers: JSON.stringify(s.headers ?? {}),
        secret_name: s.secretName ?? null,
        enabled: s.enabled === false ? 0 : 1,
        capabilities: JSON.stringify(s.capabilities ?? ["chat"]),
        scopes: JSON.stringify(s.scopes ?? ["chat", "dm"]),
        owner_dm_only: s.ownerDmOnly ? 1 : 0,
        write_tools: JSON.stringify(s.allowedWriteTools ?? []),
        destructive_tools: JSON.stringify(s.allowedDestructiveTools ?? []),
        proxy_mode: s.proxyMode ?? "inherit",
        options: JSON.stringify(s.options ?? {}),
        now: Date.now(),
      });
    if (!row) throw new Error("mcp server upsert returned no row");
    return toServer(row);
  }

  get(id: string): McpServerRecord | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM mcp_servers WHERE id = ?").get(id);
    return row ? toServer(row) : null;
  }

  list(): McpServerRecord[] {
    return this.db.query<Row, []>("SELECT * FROM mcp_servers ORDER BY id").all().map(toServer);
  }

  delete(id: string): boolean {
    return this.db.query("DELETE FROM mcp_servers WHERE id = ?").run(id).changes > 0;
  }
}
