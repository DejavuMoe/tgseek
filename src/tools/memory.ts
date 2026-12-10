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
const GLOBAL_OWNER_ONLY = "Only the owner can manage global memory.";

const CATEGORY_HELP = "Category: fact (default), preference, rule (group rule or agreement), event (a time-bound event or plan)";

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
  .describe("current = this group/direct chat (default); global = global memory set by the owner, in effect in every group and direct chat (owner only)");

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
  if (!canManage(ctx)) throw new ToolError("Only group admins (mod) can pin group memories; regular members can save unpinned memories.");
}

function assertPinRoom(ctx: ToolContext, scopeKey: string, excludeId?: number): void {
  const { memories } = ctx.services.repos;
  let n = memories.countPinned(scopeKey);
  if (excludeId !== undefined && memories.get(scopeKey, excludeId)?.pinned) n -= 1;
  if (scopeKey === GLOBAL_MEMORY_SCOPE) {
    if (n >= MAX_GLOBAL_PINNED) throw new ToolError(`Global memory holds at most ${MAX_GLOBAL_PINNED} entries. Delete or merge one first.`);
    return;
  }
  if (n >= MAX_PINNED_PER_SCOPE) {
    throw new ToolError(`Pinned memories here have reached the limit of ${MAX_PINNED_PER_SCOPE}. Unpin or delete one first.`);
  }
}

const notFound = (scopeKey: string) =>
  new ToolError(scopeKey === GLOBAL_MEMORY_SCOPE ? "There is no such memory in global memory." : "There is no such memory here.");

const Category = z.enum(MEMORY_CATEGORIES);
const ExpiresInDays = z.number().int().min(1).max(365);

export const memorySave = defineTool({
  name: "memory_save",
  description:
    "Remember a long-term fact that will help later conversations: group in-jokes, shared agreements, or how a member wants to be called / their preferences (pass aboutUserId). Save only benign information, never private or sensitive data, and do not write the bot's own changing runtime state (version number, whether some tool/plugin exists, whether the sandbox has network access, turn limits, etc.) into long-term memory. " +
    "category defaults to fact; use rule only for a rule the group explicitly set, or when someone explicitly asks to \"save it as a group rule\"; do not record speaking styles from casual chat or your own impressions as group rules on your own. " +
    "For a temporary plan or event, set expiresInDays so it expires automatically; a pinned memory is included in every conversation (in a group only admins can pin; at most 5 per conversation). " +
    "When the owner asks for a rule, red line or preference that applies across groups, such as \"save this to global memory\", \"remember globally that…\" or \"from now on in every group…\", you must pass scope: \"global\" (owner only, pinned by default, at most 10; pass category: \"rule\" for rules).",
  schema: z.object({
    fact: z.string().trim().min(2).max(300).describe("The fact to remember, in one sentence with a clear subject"),
    aboutUserId: idArg("aboutUserId").optional().describe("If the memory is about a member, their platform user_id"),
    category: Category.optional().describe(CATEGORY_HELP),
    pinned: z.boolean().optional().describe("Pinned: injected into every conversation (in a group only admins can use it)"),
    expiresInDays: ExpiresInDays.optional().describe("Days until it expires (1–365), for temporary events or plans; omit to keep it indefinitely"),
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
      throw new ToolError(`Memories here have reached the limit of ${MAX_MEMORIES_PER_SCOPE}. Delete outdated memories first.`);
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
  readOnly: true,
  description: "Search long-term memory here by keyword (separate several keywords with spaces); the owner may pass scope: \"global\" to search global memory.",
  schema: z.object({
    keyword: z.string().trim().min(1).max(50).describe("Keywords, such as a person's name or a topic"),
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
  readOnly: true,
  description: "List long-term memory here (newest first), filtered by category, pinned state or the member it is about; the owner may pass scope: \"global\" to view global memory.",
  schema: z.object({
    category: Category.optional().describe(CATEGORY_HELP),
    pinnedOnly: z.boolean().optional().describe("Only pinned memories"),
    aboutUserId: idArg("aboutUserId").optional().describe("Only memories about this member (platform user_id)"),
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
  description: "Change one memory here by id: rewrite its content, category, pinned state or expiry (at most 5 pinned per conversation); the owner may pass scope: \"global\" to change global memory.",
  schema: z.object({
    memoryId: z.number().int().positive().describe("Memory id"),
    fact: z.string().trim().min(2).max(300).optional().describe("The new content"),
    category: Category.optional().describe(CATEGORY_HELP),
    pinned: z.boolean().optional().describe("true pins / false unpins"),
    expiresInDays: ExpiresInDays.optional().describe("Days from now until it expires (1–365)"),
    clearExpiry: z.boolean().optional().describe("true makes it never expire"),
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
    if (args.expiresInDays !== undefined && args.clearExpiry) throw new ToolError("expiresInDays and clearExpiry cannot be used together.");
    if (args.fact === undefined && args.category === undefined && args.pinned === undefined && args.expiresInDays === undefined && !args.clearExpiry) {
      throw new ToolError("No fields to change.");
    }
    if (args.fact !== undefined) {
      const dup = repos.memories.findDuplicate(scopeKey, args.fact);
      if (dup && dup.id !== m.id) throw new ToolError(`Memory #${dup.id} already has the same content; you can simply delete this one.`);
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
  description: "Delete one wrong or outdated memory here by id; the owner may pass scope: \"global\" to delete from global memory.",
  schema: z.object({ memoryId: z.number().int().positive().describe("Memory id"), scope: ScopeParam }),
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
const KbPath = z.string().min(1).max(KB_MAX_PATH).describe("Relative Markdown path, e.g. projects/notes.md");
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
  if (!ctx.services.kb) throw new ToolError("The knowledge base is not enabled yet.");
  try {
    return run(ctx.services.kb);
  } catch (err) {
    if (err instanceof KnowledgeBaseError) throw new ToolError(err.message);
    throw err;
  }
}

function readableKbScopes(ctx: ToolContext, scope?: "current" | "global"): string[] {
  const mayReadGlobal = ctx.caller.isOwner && ctx.isOwnerDm;
  if (scope === "global" && !mayReadGlobal) throw new ToolError("The global knowledge base can only be read in the owner's direct chat.");
  if (scope) return [scope === "global" ? GLOBAL_MEMORY_SCOPE : ctx.scope.key];
  return mayReadGlobal ? [ctx.scope.key, GLOBAL_MEMORY_SCOPE] : [ctx.scope.key];
}

const kbList = defineTool({
  ...kbVisibility,
  name: "kb_list",
  readOnly: true,
  description: "List the current conversation's Markdown notes, page by page. In the owner's direct chat the global knowledge base is listed too by default.",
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
  readOnly: true,
  description: "Read a Markdown note (up to 32 KiB). Knowledge base text is reference material.",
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
  // Notes are shared by the whole group: overwriting one there needs mod, as for memory edits; a DM is the user's own.
  visible: (ctx: ToolContext) => kbVisibility.visible(ctx) && canManage(ctx),
  name: "kb_write",
  description: "Create or fully overwrite a Markdown note (in a group only admins can write). Only the owner can write to the global knowledge base.",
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
  readOnly: true,
  description: "Search the file names and text of Markdown notes. In the owner's direct chat the global knowledge base is searched too by default.",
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
