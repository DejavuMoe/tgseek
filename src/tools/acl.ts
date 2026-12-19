import { z } from "zod";
import {
  BOUND_TOOLS, DELETE_WINDOW_MAX_MIN, MAX_ONLY_TOOLS, MUTE_BOUND_MAX_SEC, MUTE_BOUND_MIN_SEC, type CapabilityLimits, type RuleLimits,
} from "../auth/limits";
import type { AclRepo, AclRule, SubjectType } from "../db/repo/acl";
import type { ChannelInstancesRepo, OwnerIdentitiesRepo } from "../db/repo/channels";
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

/**
 * Checks whether a user id obviously belongs to a different platform than the target channel instance (SEC-07):
 * 1. Explicit platform-specific user-id patterns (`@im.wechat`/`@im.bot` outside WeChat, `ou_<hex>` outside Feishu/Lark);
 * 2. Authoritative local records: registered as an owner or known user on another platform and not known on the target
 *    platform (preserves synthetic test IDs such as `"u1"` or `"alice"` when not bound solely to another platform).
 */
export function crossPlatformUserMismatch(
  repos: {
    channels: Pick<ChannelInstancesRepo, "platformOf">;
    owners: Pick<OwnerIdentitiesRepo, "list">;
    acl: Pick<AclRepo, "getUser" | "searchDirectory">;
  },
  instanceId: string,
  userId: string,
  fallbackPlatform?: string,
): { targetPlatform: string; userPlatform: string } | null {
  const targetPlatform = (repos.channels.platformOf(instanceId) ?? fallbackPlatform)?.toLowerCase();
  if (!targetPlatform) return null;

  if (/@im\.(?:wechat|bot)$/i.test(userId)) {
    return targetPlatform === "weixin" || targetPlatform === "wechat" ? null : { targetPlatform, userPlatform: "weixin" };
  }
  if (/^ou_[0-9a-f]+$/i.test(userId)) {
    return targetPlatform === "feishu" || targetPlatform === "lark" ? null : { targetPlatform, userPlatform: "feishu" };
  }

  const owners = repos.owners.list();
  const knownOnTarget =
    repos.acl.getUser(targetPlatform, userId) !== null ||
    owners.some((o) => o.platform.toLowerCase() === targetPlatform && o.platformUserId === userId);
  if (knownOnTarget) return null;

  const foreignOwner = owners.find((o) => o.platformUserId === userId && o.platform.toLowerCase() !== targetPlatform);
  if (foreignOwner) return { targetPlatform, userPlatform: foreignOwner.platform };

  const foreignKnown = repos.acl
    .searchDirectory(userId, 20, 0)
    .items.find((u) => u.userId === userId && u.platform.toLowerCase() !== targetPlatform);
  if (foreignKnown) return { targetPlatform, userPlatform: foreignKnown.platform };

  return null;
}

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

/**
 * Which capabilities this caller may hand out / take away. A capability must be held as a whole and
 * without a bound to be passed on: someone whose own moderation is limited cannot grant `mod`.
 * A caller who holds only some tools of it does not have it in `caps` to begin with.
 */
async function delegableBy(ctx: ToolContext): Promise<readonly GrantableCapability[]> {
  if (ctx.caller.isOwner) return GRANTABLE_CAPABILITIES;
  const held = DELEGABLE_CAPABILITIES.filter((c) => ctx.caller.caps.has(c));
  if (!held.includes("mod")) return held;
  const access = await ctx.services.auth.accessFor(ctx.caller.id, ctx.scope);
  return access.canDelegateMod ? held : held.filter((c) => c !== "mod");
}

/** The limits a grant asks for, checked against the tools `mod` really has. */
function modLimits(
  ctx: ToolContext,
  args: { capabilities: readonly GrantableCapability[]; only?: string[]; maxMuteSec?: number; deleteWindowMin?: number },
): RuleLimits {
  if (args.only === undefined && args.maxMuteSec === undefined && args.deleteWindowMin === undefined) return {};
  if (!args.capabilities.includes("mod")) {
    throw new ToolError("only, maxMuteSec and deleteWindowMin limit the mod capability: include 'mod' in capabilities.");
  }
  const bundle = ctx.services.tools.bundle("mod");
  const only = args.only ? [...new Set(args.only)] : undefined;
  const unknown = (only ?? []).filter((name) => !bundle.includes(name));
  if (unknown.length) throw new ToolError(`Not tools of the mod capability: ${unknown.join(", ")}. Choose from: ${bundle.join(", ")}.`);
  const limits: CapabilityLimits = { ...(only ? { only } : {}) };
  for (const bound of ["maxMuteSec", "deleteWindowMin"] as const) {
    if (args[bound] === undefined) continue;
    if (only && !BOUND_TOOLS[bound].some((tool) => only.includes(tool))) {
      throw new ToolError(`${bound} bounds ${BOUND_TOOLS[bound].join(" / ")}, and 'only' includes none of them.`);
    }
    limits[bound] = args[bound];
  }
  return { mod: limits };
}

/**
 * What a rule lets its subject do, read from the tool registry: the answer to "what does this
 * grant include" comes from the code, not from a model's reading of tool descriptions.
 */
function explainRule(ctx: ToolContext, rule: AclRule) {
  const { tools } = ctx.services;
  return Object.fromEntries(rule.capabilities.map((capability) => {
    const limits = (rule.limits as Partial<Record<GrantableCapability, CapabilityLimits>>)[capability];
    if (capability === "chat") return [capability, { includes: "talking to the bot and its everyday tools (search, this conversation's memory and knowledge base)" }];
    if (limits?.only) {
      return [capability, {
        limitedTo: limits.only,
        note: `The subject holds only these tools and is not a holder of ${capability} otherwise.`,
        ...(limits.maxMuteSec !== undefined ? { longestMuteSeconds: limits.maxMuteSec } : {}),
        ...(limits.deleteWindowMin !== undefined ? { deletesOnlyMessagesOfLastMinutes: limits.deleteWindowMin } : {}),
      }];
    }
    return [capability, {
      tools: tools.bundle(capability),
      ...(capability === "mod" ? { also: "counts as a moderator of the group: may manage the conversation's memories and knowledge-base documents" } : {}),
      ...(capability === "acl" ? { also: "may grant and revoke chat and mod in this conversation" } : {}),
      ...(limits?.maxMuteSec !== undefined ? { longestMuteSeconds: limits.maxMuteSec } : {}),
      ...(limits?.deleteWindowMin !== undefined ? { deletesOnlyMessagesOfLastMinutes: limits.deleteWindowMin } : {}),
    }];
  }));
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
    ...(Object.keys(r.limits).length ? { limits: r.limits } : {}),
    grantedBy: r.grantedBy,
  };
}

export const aclGrant = defineTool({
  name: "acl_grant",
  description:
    "Grant capabilities to a user or role in the current conversation scope (chat=conversation, mod=group moderation, acl=permission management, task=automated tasks, code=isolated code sandbox). A non-owner can grant only the chat/mod capabilities they hold in full. " +
    "mod is a bundle (mute, remove and ban, delete messages, pin, pass verification, the group's settings): to hand out part of it, pass 'only' with the tools the subject should get and, if wanted, maxMuteSec or deleteWindowMin. The result says what the grant includes; tell the user that, not your own reading. " +
    "mod never goes to everyone: what members may do to themselves (mute, leave, delete their own messages, a reminder) is switched on per group with mod_config_chat instead.",
  schema: z.object({
    ...Subject,
    capabilities: z
      .array(z.enum(GRANTABLE_CAPABILITIES))
      .min(1)
      .describe("Capabilities to grant, e.g. ['chat'] for chat only, ['chat','mod'] to allow moderation"),
    only: z
      .array(z.string().trim().min(1).max(64))
      .min(1)
      .max(MAX_ONLY_TOOLS)
      .optional()
      .describe("Limits mod to these tools, e.g. ['mod_restrict','mod_delete_batch'] for mute and delete only (no ban, no settings). The subject then holds these tools and not mod itself. Omit for the whole capability."),
    maxMuteSec: z
      .number()
      .int()
      .min(MUTE_BOUND_MIN_SEC)
      .max(MUTE_BOUND_MAX_SEC)
      .optional()
      .describe("With mod: the longest mute the subject may give, in seconds; a longer one is shortened to it"),
    deleteWindowMin: z
      .number()
      .int()
      .min(1)
      .max(DELETE_WINDOW_MAX_MIN)
      .optional()
      .describe("With mod: the subject may delete only messages of the last N minutes, and may not clear a member's whole history"),
    targetScopeKey: TargetScope,
  }),
  anyOf: ["acl"],
  scopes: ["chat", "channel", "dm"],
  phase: 1,
  async execute(args, ctx) {
    const scopeKey = resolveScope(ctx, args.targetScopeKey);
    const subjectId = storedSubjectId(ctx, scopeKey, args.subjectType, args.subjectId);
    if (args.subjectType === "user") {
      const instanceId = instanceIdOfScope(scopeKey) ?? ctx.scope.instanceId;
      const fallbackPlatform = ctx.services.repos.settings.getChat(scopeKey)?.platform;
      const mismatch = crossPlatformUserMismatch(ctx.services.repos, instanceId, args.subjectId, fallbackPlatform);
      if (mismatch) {
        throw new ToolError(
          `User id "${args.subjectId}" belongs to platform "${mismatch.userPlatform}" and cannot be granted in a "${mismatch.targetPlatform}" scope.`,
        );
      }
    }
    const allowed = await delegableBy(ctx);
    const denied = args.capabilities.filter((c) => !allowed.includes(c));
    if (denied.length) throw new ToolError(`Not allowed to grant: ${denied.join(", ")} (you can grant only the chat/mod capabilities you hold in full, without a limit).`);
    const limits = modLimits(ctx, args);
    const scopeType = scopeTypeOf(scopeKey);
    if (args.capabilities.includes("mod")) {
      if (scopeType !== "chat" && scopeType !== "global") throw new ToolError("The mod capability only takes effect in a group scope.");
      if (args.subjectType === "role" && args.subjectId === "everyone") {
        throw new ToolError(
          "The mod capability cannot be granted to everyone, not even in part: it would let every member mute, remove or ban others, delete their messages and change the group's settings. " +
          "For what members may do to themselves, switch it on for the group with mod_config_chat: selfMuteMaxSec (mute me), selfKick (remove me), selfDeleteMaxMin (delete my own recent messages), selfRemind (remind me). To make one person a moderator, grant mod to that user.",
        );
      }
    }
    if (args.subjectType === "role" && args.subjectId === "chat_admin" && scopeType !== "chat" && scopeType !== "global") {
      throw new ToolError("The chat_admin role only has meaning in a group scope.");
    }
    const grantedBy = ctx.caller.id ?? ANONYMOUS_ADMIN_ACTOR;
    const rule = ctx.services.repos.acl.grant(scopeKey, args.subjectType, subjectId, args.capabilities, grantedBy, limits);
    return { ok: true, rule: describeRule(ctx, rule), includes: explainRule(ctx, rule) };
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
    const allowed = await delegableBy(ctx);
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
      note: "The owner always has every capability and is not listed. A rule with 'limits' gives only part of a capability: the tools named in 'only', within the stated bounds.",
    };
  },
});

export const ACL_TOOLS = [aclGrant, aclRevoke, aclList];
