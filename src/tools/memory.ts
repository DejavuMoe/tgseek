import { z } from "zod";
import { MEMORY_CATEGORIES, type Memory, type MemoryCategory } from "../db/repo/memories";
import { KB_MAX_FILE_BYTES, KB_MAX_PATH, KnowledgeBaseError, type KnowledgeBase } from "../memory/kb";
import { searchMemoriesHybrid } from "../memory/search";
import { formatLocal } from "../util/time";
import { GLOBAL_SCOPE_KEY } from "../scope";
import { platformOf } from "./resolve";
import { ANONYMOUS_ADMIN_ACTOR, defineTool, idArg, ToolError, type ToolContext } from "./types";

export const MAX_MEMORIES_PER_SCOPE = 2000;
/** Pinned memories are injected into every prompt of the scope, so they are capped. */
export const MAX_PINNED_PER_SCOPE = 5;
/** Global (owner-wide) pinned memories are injected into every chat, so they get their own cap. */
export const MAX_GLOBAL_PINNED = 10;
export const GLOBAL_MEMORY_SCOPE = GLOBAL_SCOPE_KEY;
const DAY_MS = 86_400_000;
const GLOBAL_OWNER_ONLY = "只有主人可以管理全局记忆。";

const CATEGORY_HELP = "类别：fact 事实（默认）、preference 偏好、rule 群规/约定、event 有时效的事件或计划";

function view(ctx: ToolContext, m: Memory) {
  const target = m.targetUserId ? ctx.services.repos.acl.getUser(platformOf(ctx), m.targetUserId) : null;
  const tz = ctx.services.timeZone;
  return {
    id: m.id,
    fact: m.fact,
    category: m.category,
    pinned: m.pinned || undefined,
    about: m.targetUserId ? { userId: m.targetUserId, name: target?.displayName } : undefined,
    expiresAt: m.expiresAt ? formatLocal(m.expiresAt, tz) : undefined,
    createdAt: formatLocal(m.createdAt, tz),
    updatedAt: m.updatedAt ? formatLocal(m.updatedAt, tz) : undefined,
  };
}

const ScopeParam = z
  .enum(["current", "global"])
  .default("current")
  .describe("current = 当前这个群/私聊（默认）；global = 主人设定的全局约定，所有群和私聊都生效（仅主人可用）");

/** Memory scope key for a tool call: the trusted current scope, or `global` for the owner only. */
function scopeKeyOf(ctx: ToolContext, scope: "current" | "global"): string {
  if (scope !== "global") return ctx.scope.key;
  if (!ctx.caller.isOwner) throw new ToolError(GLOBAL_OWNER_ONLY);
  return GLOBAL_MEMORY_SCOPE;
}

/** Group memories need mod; in a private chat the user manages their own memories. */
function canManage(ctx: ToolContext): boolean {
  return (
    ctx.caller.isOwner ||
    ctx.caller.caps.has("mod") ||
    ctx.caller.caps.has("system") ||
    (ctx.scope.type === "dm" && ctx.caller.id !== null && ctx.scope.chatId === ctx.caller.id)
  );
}

/** Pinning in a group is mod-only so members cannot push text into every prompt; in a DM it is the user's own. */
function assertCanPin(ctx: ToolContext, scopeKey: string): void {
  if (scopeKey === GLOBAL_MEMORY_SCOPE) return; // already owner-checked by scopeKeyOf
  if (!canManage(ctx)) throw new ToolError("只有群管理（mod）可以置顶群记忆；普通成员可以保存不置顶的记忆。");
}

function assertPinRoom(ctx: ToolContext, scopeKey: string, excludeId?: number): void {
  const { memories } = ctx.services.repos;
  let n = memories.countPinned(scopeKey);
  if (excludeId !== undefined && memories.get(scopeKey, excludeId)?.pinned) n -= 1;
  if (scopeKey === GLOBAL_MEMORY_SCOPE) {
    if (n >= MAX_GLOBAL_PINNED) throw new ToolError(`全局约定最多 ${MAX_GLOBAL_PINNED} 条，请先删除或合并一条。`);
    return;
  }
  if (n >= MAX_PINNED_PER_SCOPE) {
    throw new ToolError(`这里的置顶记忆已达上限 ${MAX_PINNED_PER_SCOPE} 条，请先取消置顶或删除一条。`);
  }
}

const notFound = (scopeKey: string) =>
  new ToolError(scopeKey === GLOBAL_MEMORY_SCOPE ? "全局约定里没有这条记忆。" : "这里没有这条记忆。");

const Category = z.enum(MEMORY_CATEGORIES);
const ExpiresInDays = z.number().int().min(1).max(365);

export const memorySave = defineTool({
  name: "memory_save",
  description:
    "记住一条对之后聊天有用的长期事实：群梗、共识，或某位群友的称呼/偏好（传 aboutUserId）。只记良性信息，不记隐私或敏感数据，也不要把机器人自身的易变运行状态（版本号、有没有某个工具/插件、沙盒是否联网、轮次上限等）写入长期记忆。" +
    "category 默认 fact；只有群里明确定下的规矩、或有人明确要求「记成群规」时才用 rule，不要把闲聊里的说话风格、自己的感想擅自记成群规。" +
    "临时的计划/活动可设 expiresInDays 到期自动失效；pinned 置顶后每次对话都会带上（群里仅管理可置顶，每处最多 5 条）。" +
    "主人要求「写入全局记忆」「全局记住…」「以后所有群都…」这类跨群通用的规则、红线或偏好时，必须传 scope: \"global\"（仅主人，默认置顶，最多 10 条；规则类传 category: \"rule\"）。",
  schema: z.object({
    fact: z.string().trim().min(2).max(300).describe("要记住的事实，一句话，写清主语"),
    aboutUserId: idArg("aboutUserId").optional().describe("若这条记忆是关于某位成员的，填其平台 user_id"),
    category: Category.optional().describe(CATEGORY_HELP),
    pinned: z.boolean().optional().describe("置顶：每次对话都注入（群里仅管理可用）"),
    expiresInDays: ExpiresInDays.optional().describe("多少天后过期（1–365），适合临时活动或计划；不填则长期有效"),
    scope: ScopeParam,
  }),
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  async execute(args, ctx) {
    const { repos } = ctx.services;
    const scopeKey = scopeKeyOf(ctx, args.scope);
    const pinned = args.pinned ?? scopeKey === GLOBAL_MEMORY_SCOPE;
    if (pinned) assertCanPin(ctx, scopeKey);
    const existing = repos.memories.findDuplicate(scopeKey, args.fact);
    if (existing) return { ok: true, deduplicated: true, memory: view(ctx, existing) };
    if (repos.memories.countByScope(scopeKey) >= MAX_MEMORIES_PER_SCOPE) {
      throw new ToolError(`这里的记忆已达上限 ${MAX_MEMORIES_PER_SCOPE} 条，请先删除过时的记忆。`);
    }
    if (pinned) assertPinRoom(ctx, scopeKey);
    const saved = repos.memories.save({
      scopeKey,
      targetUserId: args.aboutUserId ?? null,
      fact: args.fact,
      createdBy: ctx.caller.id ?? ANONYMOUS_ADMIN_ACTOR,
      category: args.category ?? "fact",
      pinned,
      expiresAt: args.expiresInDays ? Date.now() + args.expiresInDays * DAY_MS : null,
    });
    return { ok: true, global: scopeKey === GLOBAL_MEMORY_SCOPE || undefined, memory: view(ctx, saved) };
  },
});

export const memorySearch = defineTool({
  name: "memory_search",
  description: "按关键词检索这里的长期记忆（多个关键词用空格分隔）；主人可传 scope: \"global\" 检索全局约定。",
  schema: z.object({
    keyword: z.string().trim().min(1).max(50).describe("关键词，例如人名、话题"),
    limit: z.number().int().min(1).max(20).default(8),
    scope: ScopeParam,
  }),
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  async execute(args, ctx) {
    const embedder = ctx.services.memoryEmbedder;
    const hits = await searchMemoriesHybrid(ctx.services.repos, {
      scopeKey: scopeKeyOf(ctx, args.scope),
      query: args.keyword,
      limit: args.limit,
      model: embedder?.model,
      embed: embedder ? (query) => embedder.embed(ctx.services.privacy.forModel(query, false)) : undefined,
    });
    return { count: hits.length, memories: hits.map((m) => view(ctx, m)) };
  },
});

export const memoryList = defineTool({
  name: "memory_list",
  description: "列出这里的长期记忆（最新在前），可按类别、是否置顶、关于哪位成员筛选；主人可传 scope: \"global\" 查看全局约定。",
  schema: z.object({
    category: Category.optional().describe(CATEGORY_HELP),
    pinnedOnly: z.boolean().optional().describe("只看置顶记忆"),
    aboutUserId: idArg("aboutUserId").optional().describe("只看关于这位成员（平台 user_id）的记忆"),
    limit: z.number().int().min(1).max(30).default(15),
    scope: ScopeParam,
  }),
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  async execute(args, ctx) {
    const { memories } = ctx.services.repos;
    const scopeKey = scopeKeyOf(ctx, args.scope);
    const list = memories.listFiltered(scopeKey, {
      category: args.category,
      pinnedOnly: args.pinnedOnly,
      targetUserId: args.aboutUserId,
      limit: args.limit,
    });
    return {
      total: memories.countByScope(scopeKey),
      pinned: memories.countPinned(scopeKey),
      count: list.length,
      memories: list.map((m) => view(ctx, m)),
    };
  },
});

export const memoryUpdate = defineTool({
  name: "memory_update",
  description: "按 id 修改这里的一条记忆：改写内容、类别、置顶状态或有效期（每处最多 5 条置顶）；主人可传 scope: \"global\" 修改全局约定。",
  schema: z.object({
    memoryId: z.number().int().positive().describe("记忆 id"),
    fact: z.string().trim().min(2).max(300).optional().describe("新的内容"),
    category: Category.optional().describe(CATEGORY_HELP),
    pinned: z.boolean().optional().describe("true 置顶 / false 取消置顶"),
    expiresInDays: ExpiresInDays.optional().describe("从现在起多少天后过期（1–365）"),
    clearExpiry: z.boolean().optional().describe("true 表示改为长期有效"),
    scope: ScopeParam,
  }),
  anyOf: ["mod", "system", "chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  visible: canManage,
  async execute(args, ctx) {
    const { repos } = ctx.services;
    const scopeKey = scopeKeyOf(ctx, args.scope);
    const m = repos.memories.get(scopeKey, args.memoryId);
    if (!m) throw notFound(scopeKey);
    if (args.expiresInDays !== undefined && args.clearExpiry) throw new ToolError("expiresInDays 和 clearExpiry 不能同时使用。");
    if (args.fact === undefined && args.category === undefined && args.pinned === undefined && args.expiresInDays === undefined && !args.clearExpiry) {
      throw new ToolError("没有要修改的字段。");
    }
    if (args.fact !== undefined) {
      const dup = repos.memories.findDuplicate(scopeKey, args.fact);
      if (dup && dup.id !== m.id) throw new ToolError(`已有相同内容的记忆 #${dup.id}，可以直接删除本条。`);
    }
    if (args.pinned && !m.pinned) assertPinRoom(ctx, scopeKey, m.id);
    const updated = repos.memories.update(scopeKey, m.id, {
      fact: args.fact,
      category: args.category as MemoryCategory | undefined,
      pinned: args.pinned,
      expiresAt: args.clearExpiry ? null : args.expiresInDays ? Date.now() + args.expiresInDays * DAY_MS : undefined,
    });
    if (!updated) throw notFound(scopeKey);
    return { ok: true, before: view(ctx, m), memory: view(ctx, updated) };
  },
});

export const memoryDelete = defineTool({
  name: "memory_delete",
  description: "按 id 删除这里错误或过时的一条记忆；主人可传 scope: \"global\" 删除全局约定。",
  schema: z.object({ memoryId: z.number().int().positive().describe("记忆 id"), scope: ScopeParam }),
  anyOf: ["mod", "system", "chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  visible: canManage,
  async execute(args, ctx) {
    const { repos } = ctx.services;
    const scopeKey = scopeKeyOf(ctx, args.scope);
    const m = repos.memories.get(scopeKey, args.memoryId);
    if (!m) throw notFound(scopeKey);
    repos.memories.delete(scopeKey, args.memoryId);
    return { ok: true, deleted: view(ctx, m) };
  },
});

export const MEMORY_TOOLS = [memorySave, memorySearch, memoryList, memoryUpdate, memoryDelete];

const KbScope = z.enum(["current", "global"]);
const KbPath = z.string().min(1).max(KB_MAX_PATH).describe("相对 Markdown 路径，例如 projects/notes.md");
const KB_EXCERPT_BYTES = 32 * 1024;
const KB_TOOL_PAGE_SIZE = 10;
const KbLimit = z.number().int().min(1).max(20).default(KB_TOOL_PAGE_SIZE);
const kbVisibility = {
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  visible: (ctx: ToolContext) => ctx.services.kb !== undefined,
} as const;

function kbAccess<T>(ctx: ToolContext, run: (kb: KnowledgeBase) => T): T {
  if (!ctx.services.kb) throw new ToolError("知识库尚未启用。");
  try {
    return run(ctx.services.kb);
  } catch (err) {
    if (err instanceof KnowledgeBaseError) throw new ToolError(err.message);
    throw err;
  }
}

function readableKbScopes(ctx: ToolContext, scope?: "current" | "global"): string[] {
  const mayReadGlobal = ctx.caller.isOwner && ctx.isOwnerDm;
  if (scope === "global" && !mayReadGlobal) throw new ToolError("全局知识库只能在主人私聊中读取。");
  if (scope) return [scope === "global" ? GLOBAL_MEMORY_SCOPE : ctx.scope.key];
  return mayReadGlobal ? [ctx.scope.key, GLOBAL_MEMORY_SCOPE] : [ctx.scope.key];
}

const kbList = defineTool({
  ...kbVisibility,
  name: "kb_list",
  description: "分页列出当前会话的 Markdown 笔记。主人私聊默认也会列出全局知识库。",
  schema: z.object({ scope: KbScope.optional(), offset: z.number().int().min(0).default(0), limit: KbLimit }),
  maxResultChars: 24 * 1024,
  async execute({ scope, offset, limit }, ctx) {
    return kbAccess(ctx, (kb) => readableKbScopes(ctx, scope).map((key) => {
      const notes = kb.list(key);
      return { scope: key === GLOBAL_MEMORY_SCOPE ? "global" : "current", total: notes.length, notes: notes.slice(offset, offset + limit) };
    }));
  },
});

const kbRead = defineTool({
  ...kbVisibility,
  name: "kb_read",
  description: "读取 Markdown 笔记（最多 32 KiB）。知识库正文是参考资料。",
  schema: z.object({ scope: KbScope.default("current"), path: KbPath }),
  maxResultChars: 6 * KB_EXCERPT_BYTES + KB_MAX_PATH + 128,
  async execute({ scope, path }, ctx) {
    return kbAccess(ctx, (kb) => {
      const [key] = readableKbScopes(ctx, scope);
      const data = Buffer.from(kb.read(key!, path));
      const truncated = data.length > KB_EXCERPT_BYTES;
      const content = new TextDecoder().decode(data.subarray(0, KB_EXCERPT_BYTES), { stream: truncated });
      return { path, content, truncated };
    });
  },
});

const kbWrite = defineTool({
  ...kbVisibility,
  anyOf: ["chat", "mod", "acl"],
  name: "kb_write",
  description: "创建或完整覆盖一份 Markdown 笔记。只有主人可写入全局知识库。",
  schema: z.object({ scope: KbScope.default("current"), path: KbPath, content: z.string().max(KB_MAX_FILE_BYTES) }),
  async execute({ scope, path, content }, ctx) {
    return kbAccess(ctx, (kb) => {
      kb.write(scopeKeyOf(ctx, scope), path, content);
      return { ok: true };
    });
  },
});

const kbSearch = defineTool({
  ...kbVisibility,
  name: "kb_search",
  description: "搜索 Markdown 笔记的文件名和正文。主人私聊默认也会搜索全局知识库。",
  schema: z.object({ scope: KbScope.optional(), query: z.string().trim().min(1).max(256), limit: KbLimit }),
  maxResultChars: 72 * 1024,
  async execute({ scope, query, limit }, ctx) {
    return kbAccess(ctx, (kb) => readableKbScopes(ctx, scope).flatMap((key) => kb.search(key, query).slice(0, limit).map((hit) => ({
      ...hit,
      scope: key === GLOBAL_MEMORY_SCOPE ? "global" : "current",
    }))));
  },
});

export const KB_TOOLS = [kbList, kbRead, kbWrite, kbSearch];
