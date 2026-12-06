import { z } from "zod";
import type { Memory } from "../db/repo/memories";
import { formatLocal } from "../util/time";
import { defineTool, ToolError, type ToolContext } from "./types";

export const MAX_MEMORIES_PER_SCOPE = 2000;

function view(ctx: ToolContext, m: Memory) {
  const target = m.targetUserId ? ctx.services.repos.acl.getUser(m.targetUserId) : null;
  return {
    id: m.id,
    fact: m.fact,
    about: m.targetUserId ? { tgId: m.targetUserId, name: target?.displayName } : undefined,
    createdAt: formatLocal(m.createdAt, ctx.services.timeZone),
  };
}

export const memorySave = defineTool({
  name: "memory_save",
  description:
    "记住一条关于当前会话的长期事实：群梗、共识、约定，或某位群友的称呼/偏好（传 aboutTgId）。只记录良性、对之后聊天有用的信息，不记录隐私或敏感数据。",
  schema: z.object({
    fact: z.string().trim().min(2).max(300).describe("要记住的事实，一句话，写清主语"),
    aboutTgId: z.number().int().positive().optional().describe("若这条记忆是关于某位成员的，填其数字 tg_id"),
  }),
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  async execute(args, ctx) {
    const { repos } = ctx.services;
    const scopeKey = ctx.scope.key;
    const existing = repos.memories.search(scopeKey, args.fact, 3).find((m) => m.fact === args.fact);
    if (existing) return { ok: true, deduplicated: true, memory: view(ctx, existing) };
    if (repos.memories.countByScope(scopeKey) >= MAX_MEMORIES_PER_SCOPE) {
      throw new ToolError(`本会话的记忆已达上限 ${MAX_MEMORIES_PER_SCOPE} 条，请先删除过时的记忆。`);
    }
    const saved = repos.memories.save({
      scopeKey,
      targetUserId: args.aboutTgId ?? null,
      fact: args.fact,
      createdBy: ctx.caller.id ?? ctx.services.ownerId,
    });
    return { ok: true, memory: view(ctx, saved) };
  },
});

export const memorySearch = defineTool({
  name: "memory_search",
  description: "按关键词检索当前会话的长期记忆（多个关键词用空格分隔）。",
  schema: z.object({
    keyword: z.string().trim().min(1).max(50).describe("关键词，例如人名、话题"),
    limit: z.number().int().min(1).max(20).default(8),
  }),
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  async execute(args, ctx) {
    const hits = ctx.services.repos.memories.search(ctx.scope.key, args.keyword, args.limit);
    return { count: hits.length, memories: hits.map((m) => view(ctx, m)) };
  },
});

export const memoryDelete = defineTool({
  name: "memory_delete",
  description: "按 id 删除当前会话中错误或过时的一条记忆。",
  schema: z.object({ memoryId: z.number().int().positive().describe("记忆 id") }),
  anyOf: ["mod", "system", "chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  // Group memories need mod; in a private chat the user manages their own memories.
  visible: (ctx) =>
    ctx.caller.caps.has("mod") ||
    ctx.caller.caps.has("system") ||
    (ctx.scope.type === "dm" && ctx.caller.id !== null && ctx.scope.key === `dm:${ctx.caller.id}`),
  async execute(args, ctx) {
    const { repos } = ctx.services;
    const m = repos.memories.get(ctx.scope.key, args.memoryId);
    if (!m) throw new ToolError("当前会话中不存在该记忆。");
    repos.memories.delete(ctx.scope.key, args.memoryId);
    return { ok: true, deleted: view(ctx, m) };
  },
});

export const MEMORY_TOOLS = [memorySave, memorySearch, memoryDelete];
