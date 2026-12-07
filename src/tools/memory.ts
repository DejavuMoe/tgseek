import { z } from "zod";
import { MEMORY_CATEGORIES, type Memory, type MemoryCategory } from "../db/repo/memories";
import { formatLocal } from "../util/time";
import { defineTool, ToolError, type ToolContext } from "./types";

export const MAX_MEMORIES_PER_SCOPE = 2000;
/** Pinned memories are injected into every prompt of the scope, so they are capped. */
export const MAX_PINNED_PER_SCOPE = 5;
const DAY_MS = 86_400_000;

const CATEGORY_HELP = "类别：fact 事实（默认）、preference 偏好、rule 群规/约定、event 有时效的事件或计划";

function view(ctx: ToolContext, m: Memory) {
  const target = m.targetUserId ? ctx.services.repos.acl.getUser(m.targetUserId) : null;
  const tz = ctx.services.timeZone;
  return {
    id: m.id,
    fact: m.fact,
    category: m.category,
    pinned: m.pinned || undefined,
    about: m.targetUserId ? { tgId: m.targetUserId, name: target?.displayName } : undefined,
    expiresAt: m.expiresAt ? formatLocal(m.expiresAt, tz) : undefined,
    createdAt: formatLocal(m.createdAt, tz),
    updatedAt: m.updatedAt ? formatLocal(m.updatedAt, tz) : undefined,
  };
}

/** Group memories need mod; in a private chat the user manages their own memories. */
function canManage(ctx: ToolContext): boolean {
  return (
    ctx.caller.caps.has("mod") ||
    ctx.caller.caps.has("system") ||
    (ctx.scope.type === "dm" && ctx.caller.id !== null && ctx.scope.key === `dm:${ctx.caller.id}`)
  );
}

/** Pinning in a group is mod-only so members cannot push text into every prompt; in a DM it is the user's own. */
function assertCanPin(ctx: ToolContext): void {
  if (!canManage(ctx)) throw new ToolError("只有群管理（mod）可以置顶群记忆；普通成员可以保存不置顶的记忆。");
}

function assertPinRoom(ctx: ToolContext, excludeId?: number): void {
  const { memories } = ctx.services.repos;
  let n = memories.countPinned(ctx.scope.key);
  if (excludeId !== undefined && memories.get(ctx.scope.key, excludeId)?.pinned) n -= 1;
  if (n >= MAX_PINNED_PER_SCOPE) {
    throw new ToolError(`本会话的置顶记忆已达上限 ${MAX_PINNED_PER_SCOPE} 条，请先取消置顶或删除一条。`);
  }
}

const Category = z.enum(MEMORY_CATEGORIES);
const ExpiresInDays = z.number().int().min(1).max(365);

export const memorySave = defineTool({
  name: "memory_save",
  description:
    "记住一条关于当前会话的长期事实：群梗、共识、约定，或某位群友的称呼/偏好（传 aboutTgId）。只记录良性、对之后聊天有用的信息，不记录隐私或敏感数据。临时的计划/活动可设 expiresInDays 到期自动失效；pinned 置顶后每次对话都会带上（群里仅管理可置顶，每个会话最多 5 条）。",
  schema: z.object({
    fact: z.string().trim().min(2).max(300).describe("要记住的事实，一句话，写清主语"),
    aboutTgId: z.number().int().positive().optional().describe("若这条记忆是关于某位成员的，填其数字 tg_id"),
    category: Category.optional().describe(CATEGORY_HELP),
    pinned: z.boolean().optional().describe("置顶：每次对话都注入（群里仅管理可用）"),
    expiresInDays: ExpiresInDays.optional().describe("多少天后过期（1–365），适合临时活动或计划；不填则长期有效"),
  }),
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  async execute(args, ctx) {
    const { repos } = ctx.services;
    const scopeKey = ctx.scope.key;
    if (args.pinned) assertCanPin(ctx);
    const existing = repos.memories.findDuplicate(scopeKey, args.fact);
    if (existing) return { ok: true, deduplicated: true, memory: view(ctx, existing) };
    if (repos.memories.countByScope(scopeKey) >= MAX_MEMORIES_PER_SCOPE) {
      throw new ToolError(`本会话的记忆已达上限 ${MAX_MEMORIES_PER_SCOPE} 条，请先删除过时的记忆。`);
    }
    if (args.pinned) assertPinRoom(ctx);
    const saved = repos.memories.save({
      scopeKey,
      targetUserId: args.aboutTgId ?? null,
      fact: args.fact,
      createdBy: ctx.caller.id ?? ctx.services.ownerId,
      category: args.category ?? "fact",
      pinned: args.pinned ?? false,
      expiresAt: args.expiresInDays ? Date.now() + args.expiresInDays * DAY_MS : null,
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

export const memoryList = defineTool({
  name: "memory_list",
  description: "列出当前会话的长期记忆（最新在前），可按类别、是否置顶、关于哪位成员筛选。",
  schema: z.object({
    category: Category.optional().describe(CATEGORY_HELP),
    pinnedOnly: z.boolean().optional().describe("只看置顶记忆"),
    aboutTgId: z.number().int().positive().optional().describe("只看关于这位成员（数字 tg_id）的记忆"),
    limit: z.number().int().min(1).max(30).default(15),
  }),
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  async execute(args, ctx) {
    const { memories } = ctx.services.repos;
    const list = memories.listFiltered(ctx.scope.key, {
      category: args.category,
      pinnedOnly: args.pinnedOnly,
      targetUserId: args.aboutTgId,
      limit: args.limit,
    });
    return {
      total: memories.countByScope(ctx.scope.key),
      pinned: memories.countPinned(ctx.scope.key),
      count: list.length,
      memories: list.map((m) => view(ctx, m)),
    };
  },
});

export const memoryUpdate = defineTool({
  name: "memory_update",
  description: "按 id 修改当前会话的一条记忆：改写内容、类别、置顶状态或有效期（每个会话最多 5 条置顶）。",
  schema: z.object({
    memoryId: z.number().int().positive().describe("记忆 id"),
    fact: z.string().trim().min(2).max(300).optional().describe("新的内容"),
    category: Category.optional().describe(CATEGORY_HELP),
    pinned: z.boolean().optional().describe("true 置顶 / false 取消置顶"),
    expiresInDays: ExpiresInDays.optional().describe("从现在起多少天后过期（1–365）"),
    clearExpiry: z.boolean().optional().describe("true 表示改为长期有效"),
  }),
  anyOf: ["mod", "system", "chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  visible: canManage,
  async execute(args, ctx) {
    const { repos } = ctx.services;
    const scopeKey = ctx.scope.key;
    const m = repos.memories.get(scopeKey, args.memoryId);
    if (!m) throw new ToolError("当前会话中不存在该记忆。");
    if (args.expiresInDays !== undefined && args.clearExpiry) throw new ToolError("expiresInDays 和 clearExpiry 不能同时使用。");
    if (args.fact === undefined && args.category === undefined && args.pinned === undefined && args.expiresInDays === undefined && !args.clearExpiry) {
      throw new ToolError("没有要修改的字段。");
    }
    if (args.fact !== undefined) {
      const dup = repos.memories.findDuplicate(scopeKey, args.fact);
      if (dup && dup.id !== m.id) throw new ToolError(`已有相同内容的记忆 #${dup.id}，可以直接删除本条。`);
    }
    if (args.pinned && !m.pinned) assertPinRoom(ctx, m.id);
    const updated = repos.memories.update(scopeKey, m.id, {
      fact: args.fact,
      category: args.category as MemoryCategory | undefined,
      pinned: args.pinned,
      expiresAt: args.clearExpiry ? null : args.expiresInDays ? Date.now() + args.expiresInDays * DAY_MS : undefined,
    });
    if (!updated) throw new ToolError("当前会话中不存在该记忆。");
    return { ok: true, before: view(ctx, m), memory: view(ctx, updated) };
  },
});

export const memoryDelete = defineTool({
  name: "memory_delete",
  description: "按 id 删除当前会话中错误或过时的一条记忆。",
  schema: z.object({ memoryId: z.number().int().positive().describe("记忆 id") }),
  anyOf: ["mod", "system", "chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  visible: canManage,
  async execute(args, ctx) {
    const { repos } = ctx.services;
    const m = repos.memories.get(ctx.scope.key, args.memoryId);
    if (!m) throw new ToolError("当前会话中不存在该记忆。");
    repos.memories.delete(ctx.scope.key, args.memoryId);
    return { ok: true, deleted: view(ctx, m) };
  },
});

export const MEMORY_TOOLS = [memorySave, memorySearch, memoryList, memoryUpdate, memoryDelete];
