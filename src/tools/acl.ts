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
  subjectType: z.enum(["user", "role"]).describe("'user' 针对个人；'role' 针对角色组"),
  subjectId: z
    .string()
    .trim()
    .min(1)
    .describe("subjectType='user' 时为平台用户 id（user_id）字符串；'role' 时只能是 'chat_admin'（本群管理员）或 'everyone'"),
};

const TargetScope = z
  .string()
  .trim()
  .optional()
  .describe("仅主人可用：目标作用域键，形如 '<通道实例>:chat:<chat_id>'、'<通道实例>:dm:<user_id>'、'<通道实例>:channel:<chat_id>' 或 'global'；留空表示当前会话");

/** Non-owners are pinned to the current scope; the owner may address any valid scope. */
function resolveScope(ctx: ToolContext, requested: string | undefined): string {
  if (!ctx.caller.isOwner || !requested) return ctx.scope.key;
  if (!isValidScopeKey(requested)) throw new ToolError(`无效的作用域：${requested}`);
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
      throw new ToolError("角色只能是 'chat_admin' 或 'everyone'。");
    }
    return subjectId;
  }
  if (!isValidRawId(subjectId)) throw new ToolError("subjectId 必须是平台用户 id。若只知道用户名，请先调用 user_resolve。");
  const instanceId = instanceIdOfScope(scopeKey) ?? ctx.scope.instanceId;
  if (ctx.services.owners.isOwner(instanceId, subjectId)) throw new ToolError("主人天然拥有全部权限，无需授权或撤销。");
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
    "在当前会话作用域内给用户或角色授予能力（chat=对话、mod=群管、acl=授权管理、task=自动任务、code=隔离代码沙盒）。非主人只能授予自己拥有的 chat/mod。",
  schema: z.object({
    ...Subject,
    capabilities: z
      .array(z.enum(GRANTABLE_CAPABILITIES))
      .min(1)
      .describe("要授予的能力，如仅聊天传 ['chat']，允许群管传 ['chat','mod']"),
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
    if (denied.length) throw new ToolError(`无权授予：${denied.join(", ")}（只能授予自己拥有的 chat/mod）。`);
    const scopeType = scopeTypeOf(scopeKey);
    if (args.capabilities.includes("mod")) {
      if (scopeType !== "chat" && scopeType !== "global") throw new ToolError("mod 能力只在群组作用域中生效。");
      if (args.subjectType === "role" && args.subjectId === "everyone") {
        throw new ToolError("不能把 mod 能力授予 everyone。");
      }
    }
    if (args.subjectType === "role" && args.subjectId === "chat_admin" && scopeType !== "chat" && scopeType !== "global") {
      throw new ToolError("chat_admin 角色只在群组作用域中有意义。");
    }
    const grantedBy = ctx.caller.id ?? ANONYMOUS_ADMIN_ACTOR;
    const rule = ctx.services.repos.acl.grant(scopeKey, args.subjectType, subjectId, args.capabilities, grantedBy);
    return { ok: true, rule: describeRule(ctx, rule) };
  },
});

export const aclRevoke = defineTool({
  name: "acl_revoke",
  description: "撤销用户或角色在当前会话作用域的部分能力；不传 capabilities 表示撤销其全部（自己有权管理的）能力。",
  schema: z.object({
    ...Subject,
    capabilities: z.array(z.enum(GRANTABLE_CAPABILITIES)).min(1).optional().describe("要撤销的能力；留空表示全部"),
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
        if (denied.length) throw new ToolError(`无权撤销：${denied.join(", ")}。`);
      } else {
        caps = allowed;
      }
    }
    const { removed, remaining } = ctx.services.repos.acl.revoke(scopeKey, args.subjectType, subjectId, caps);
    if (!removed) return { ok: false, note: "该主体在此作用域没有授权记录。" };
    return { ok: true, scope: scopeKey, remaining: remaining ? describeRule(ctx, remaining) : null };
  },
});

export const aclList = defineTool({
  name: "acl_list",
  description: "列出当前会话作用域内的授权规则；主人可指定其他作用域，或传 all=true 查看全部作用域。",
  schema: z.object({
    targetScopeKey: TargetScope,
    all: z.boolean().optional().describe("仅主人可用：列出所有作用域的授权"),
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
      note: "主人天然拥有全部能力，不在列表中。",
    };
  },
});

export const ACL_TOOLS = [aclGrant, aclRevoke, aclList];
