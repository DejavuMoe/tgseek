import { z } from "zod";
import type { AclRule, SubjectType } from "../db/repo/acl";
import {
  DELEGABLE_CAPABILITIES,
  GLOBAL_SCOPE_KEY,
  GRANTABLE_CAPABILITIES,
  globalSubjectId,
  instanceIdOfScope,
  isValidRawId,
  isValidScopeKey,
  ROLE_SUBJECTS,
  scopeTypeOf,
  type GrantableCapability,
} from "../scope";
import { describeUser } from "./resolve";
import { ANONYMOUS_ADMIN_ACTOR, defineTool, ToolError, type ToolContext } from "./types";

const Subject = {
  subjectType: z.enum(["user", "role"]).describe("'user' targets one person; 'role' targets a role group"),
  subjectId: z
    .string()
    .trim()
    .min(1)
    .describe("For subjectType='user', the platform user id (user_id) as a string; for 'role', only 'chat_admin' (this group's admins) or 'everyone'"),
};

const TargetScope = z
  .string()
  .trim()
  .optional()
  .describe("Owner only: target scope key, such as '<channel instance>:chat:<chat_id>', '<channel instance>:dm:<user_id>', '<channel instance>:channel:<chat_id>' or 'global'; leave empty for the current conversation");

/** Non-owners are pinned to the current scope; the owner may address any valid scope. */
function resolveScope(ctx: ToolContext, requested: string | undefined): string {
  if (!ctx.caller.isOwner || !requested) return ctx.scope.key;
  if (!isValidScopeKey(requested)) throw new ToolError(`Invalid scope: ${requested}`);
  return requested;
}

/**
 * Checks the subject and returns the id it is stored under. A user id only
 * means something on one channel instance: rules in a conversation scope keep
 * the bare id, rules in `global` are stored as `<instanceId>:<userId>`.
 */
function storedSubjectId(ctx: ToolContext, scopeKey: string, subjectType: SubjectType, subjectId: string): string {
  if (subjectType === "role") {
    if (!(ROLE_SUBJECTS as readonly string[]).includes(subjectId)) {
      throw new ToolError("The role must be 'chat_admin' or 'everyone'.");
    }
    return subjectId;
  }
  if (!isValidRawId(subjectId)) throw new ToolError("subjectId must be a platform user id. If you only know the username, call user_resolve first.");
  const instanceId = instanceIdOfScope(scopeKey) ?? ctx.scope.instanceId;
  if (ctx.services.owners.isOwner(instanceId, subjectId)) throw new ToolError("The owner always has every permission; there is nothing to grant or revoke.");
  return scopeKey === GLOBAL_SCOPE_KEY ? globalSubjectId(instanceId, subjectId) : subjectId;
}

/** Which capabilities this caller may hand out / take away. */
function delegableBy(ctx: ToolContext): readonly GrantableCapability[] {
  if (ctx.caller.isOwner) return GRANTABLE_CAPABILITIES;
  return DELEGABLE_CAPABILITIES.filter((c) => ctx.caller.caps.has(c));
}

function describeRule(ctx: ToolContext, r: AclRule) {
  let displayName: string | undefined;
  if (r.subjectType === "user") {
    // `global` user rules carry their channel instance in front of the id.
    const sep = r.scopeKey === GLOBAL_SCOPE_KEY ? r.subjectId.indexOf(":") : -1;
    const instanceId = sep > 0 ? r.subjectId.slice(0, sep) : (instanceIdOfScope(r.scopeKey) ?? ctx.scope.instanceId);
    const name = describeUser(ctx, sep > 0 ? r.subjectId.slice(sep + 1) : r.subjectId, instanceId);
    if (!name.startsWith("user_id ")) displayName = name;
  }
  return {
    scope: r.scopeKey,
    subject: r.subjectType === "role" ? `role:${r.subjectId}` : `user:${r.subjectId}`,
    displayName,
    capabilities: r.capabilities,
    grantedBy: r.grantedBy,
  };
}

export const aclGrant = defineTool({
  name: "acl_grant",
  description:
    "Grant capabilities to a user or role in the current conversation scope (chat=conversation, mod=group moderation, acl=permission management, task=automated tasks, code=isolated code sandbox). A non-owner can grant only the chat/mod capabilities they hold.",
  schema: z.object({
    ...Subject,
    capabilities: z
      .array(z.enum(GRANTABLE_CAPABILITIES))
      .min(1)
      .describe("Capabilities to grant, e.g. ['chat'] for chat only, ['chat','mod'] to allow moderation"),
    targetScopeKey: TargetScope,
  }),
  anyOf: ["acl"],
  scopes: ["chat", "channel", "dm"],
  phase: 1,
  async execute(args, ctx) {
    const scopeKey = resolveScope(ctx, args.targetScopeKey);
    const subjectId = storedSubjectId(ctx, scopeKey, args.subjectType, args.subjectId);
    const allowed = delegableBy(ctx);
    const denied = args.capabilities.filter((c) => !allowed.includes(c));
    if (denied.length) throw new ToolError(`Not allowed to grant: ${denied.join(", ")} (you can grant only the chat/mod capabilities you hold).`);
    const scopeType = scopeTypeOf(scopeKey);
    if (args.capabilities.includes("mod")) {
      if (scopeType !== "chat" && scopeType !== "global") throw new ToolError("The mod capability only takes effect in a group scope.");
      if (args.subjectType === "role" && args.subjectId === "everyone") {
        throw new ToolError("The mod capability cannot be granted to everyone.");
      }
    }
    if (args.subjectType === "role" && args.subjectId === "chat_admin" && scopeType !== "chat" && scopeType !== "global") {
      throw new ToolError("The chat_admin role only has meaning in a group scope.");
    }
    const grantedBy = ctx.caller.id ?? ANONYMOUS_ADMIN_ACTOR;
    const rule = ctx.services.repos.acl.grant(scopeKey, args.subjectType, subjectId, args.capabilities, grantedBy);
    return { ok: true, rule: describeRule(ctx, rule) };
  },
});

export const aclRevoke = defineTool({
  name: "acl_revoke",
  description: "Revoke some capabilities of a user or role in the current conversation scope; omit capabilities to revoke all of them (those you may manage).",
  schema: z.object({
    ...Subject,
    capabilities: z.array(z.enum(GRANTABLE_CAPABILITIES)).min(1).optional().describe("Capabilities to revoke; leave empty for all"),
    targetScopeKey: TargetScope,
  }),
  anyOf: ["acl"],
  scopes: ["chat", "channel", "dm"],
  phase: 1,
  async execute(args, ctx) {
    const scopeKey = resolveScope(ctx, args.targetScopeKey);
    const subjectId = storedSubjectId(ctx, scopeKey, args.subjectType, args.subjectId);
    const allowed = delegableBy(ctx);
    let caps: readonly GrantableCapability[] | undefined = args.capabilities;
    if (!ctx.caller.isOwner) {
      if (caps) {
        const denied = caps.filter((c) => !allowed.includes(c));
        if (denied.length) throw new ToolError(`Not allowed to revoke: ${denied.join(", ")}.`);
      } else {
        caps = allowed;
      }
    }
    const { removed, remaining } = ctx.services.repos.acl.revoke(scopeKey, args.subjectType, subjectId, caps);
    if (!removed) return { ok: false, note: "This subject has no grants in this scope." };
    return { ok: true, scope: scopeKey, remaining: remaining ? describeRule(ctx, remaining) : null };
  },
});

export const aclList = defineTool({
  name: "acl_list",
  readOnly: true,
  description: "List the permission rules in the current conversation scope; the owner may name another scope, or pass all=true to see every scope.",
  schema: z.object({
    targetScopeKey: TargetScope,
    all: z.boolean().optional().describe("Owner only: list the grants of every scope"),
  }),
  anyOf: ["acl"],
  scopes: ["chat", "channel", "dm"],
  phase: 1,
  async execute(args, ctx) {
    const { repos } = ctx.services;
    const rules = ctx.caller.isOwner && args.all ? repos.acl.list() : repos.acl.list(resolveScope(ctx, args.targetScopeKey));
    return {
      count: rules.length,
      rules: rules.slice(0, 100).map((r) => describeRule(ctx, r)),
      note: "The owner always has every capability and is not listed.",
    };
  },
});

export const ACL_TOOLS = [aclGrant, aclRevoke, aclList];
