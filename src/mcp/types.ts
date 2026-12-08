import { z } from "zod";
import { CAPABILITIES } from "../scope";
import { SECRET_NAME_RE } from "../secrets/vault";

const headerName = z.string().max(128).regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/)
  .refine((name) => !/^(?:mcp-|proxy-|sec-|host$|connection$|content-|transfer-encoding$|accept$|origin$|cookie$|expect$|upgrade$|te$|trailer$|keep-alive$)/i.test(name));

const fields = z.strictObject({
  name: z.string().trim().min(1).max(128),
  url: z.url({ protocol: /^https?$/ }).max(2048).refine((value) => {
    const url = new URL(value);
    return !url.username && !url.password && !url.hash;
  }),
  enabled: z.boolean(),
  allowPrivateNetwork: z.boolean(),
  secretName: z.string().regex(SECRET_NAME_RE).nullable().optional(),
  headerName,
  headerScheme: z.string().max(64).regex(/^[A-Za-z0-9._~-]*$/),
  capabilities: z.array(z.enum(CAPABILITIES)).min(1).max(CAPABILITIES.length),
  scopes: z.array(z.enum(["chat", "channel", "dm", "global"])).min(1).max(4),
  ownerDmOnly: z.boolean(),
  allowedWriteTools: z.array(z.string().min(1).max(256)).max(500),
  timeoutMs: z.number().int().min(1).max(60_000),
});

export const mcpServerPatchSchema = fields.partial();

export const mcpServerConfigSchema = fields.extend({
  id: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/),
  enabled: fields.shape.enabled.default(false),
  allowPrivateNetwork: fields.shape.allowPrivateNetwork.default(false),
  headerName: fields.shape.headerName.default("Authorization"),
  headerScheme: fields.shape.headerScheme.default("Bearer"),
  capabilities: fields.shape.capabilities.default(["system"]),
  scopes: fields.shape.scopes.default(["dm"]),
  ownerDmOnly: fields.shape.ownerDmOnly.default(true),
  allowedWriteTools: fields.shape.allowedWriteTools.default([]),
  timeoutMs: fields.shape.timeoutMs.default(20_000),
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
