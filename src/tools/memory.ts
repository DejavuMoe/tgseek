import { z } from "zod";
import { withPromiseNote } from "./promise-note";
import { MEMORY_CATEGORIES, type Memory, type MemoryCategory } from "../db/repo/memories";
import { isOwnDirectChat, PROFILE_MAX_ENTRIES, ProfileStore } from "../memory/profile";
import { GLOBAL_RULE_CAP, type RuleWrite } from "../memory/rule-merge";
import { recallMemories } from "../memory/search";
import { formatLocal } from "../util/time";
import { GLOBAL_SCOPE_KEY } from "../scope";
import { platformOf } from "./resolve";
import { ANONYMOUS_ADMIN_ACTOR, defineTool, idArg, toolBudget, ToolError, type ToolContext } from "./types";

export const MAX_MEMORIES_PER_SCOPE = 2000;
/** Pinned memories are injected into every prompt of the scope, so they are capped. */
export const MAX_PINNED_PER_SCOPE = 5;
/** Global (owner-wide) pinned memories are injected into every chat, so they get their own cap. */
export const MAX_GLOBAL_PINNED = GLOBAL_RULE_CAP;
export const GLOBAL_MEMORY_SCOPE = GLOBAL_SCOPE_KEY;
const DAY_MS = 86_400_000;
/** An `event` memory always expires; this is the default when no date is given. */
export const EVENT_DEFAULT_DAYS = 30;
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
    source: m.source === "tool" ? undefined : m.source,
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
    if (n >= MAX_GLOBAL_PINNED) throw new ToolError(RULES_FULL);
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

const SaveScope = z
  .enum(["current", "global", "me"])
  .default("current")
  .describe(
    "current = this group/direct chat (default); global = global memory set by the owner, in effect in every group and direct chat (owner only); " +
    "me = the speaker's own profile, which follows them to other conversations: use it only for something the speaker just said about themselves",
  );

function profilesOf(ctx: ToolContext): ProfileStore {
  return ctx.services.profileStore ?? new ProfileStore(ctx.services.repos);
}

function profileView(ctx: ToolContext, m: Memory) {
  return {
    id: m.id,
    fact: m.fact,
    category: m.category,
    shownInGroups: m.visibility === "everywhere",
    createdAt: formatLocal(m.createdAt, ctx.services.timeZone),
  };
}

/** Makes room in a full scope by retiring the memory recall would miss least; throws when everything left is pinned. */
function makeRoom(ctx: ToolContext, scopeKey: string): void {
  const { memories } = ctx.services.repos;
  if (memories.countByScope(scopeKey) < MAX_MEMORIES_PER_SCOPE) return;
  const victim = memories.evictionCandidate(scopeKey);
  if (!victim || !memories.retire(scopeKey, victim.id, "evicted")) {
    throw new ToolError(`Memories here have reached the limit of ${MAX_MEMORIES_PER_SCOPE}. Delete outdated memories first.`);
  }
}

const RULES_FULL = `Global memory holds at most ${MAX_GLOBAL_PINNED} entries. Delete or merge one first.`;

/** What the model is told about an owner's global rule (DU-96). */
function ruleResult(ctx: ToolContext, written: RuleWrite) {
  const replaced = (list: Memory[]) => list.map((m) => ({ id: m.id, fact: m.fact }));
  switch (written.status) {
    case "persona":
      return {
        ok: true,
        saved: false,
        alreadyInPersona: written.layer,
        note: "The persona already says this, so nothing was stored twice. Tell the owner it is already part of how you work.",
      };
    case "full":
      throw new ToolError(RULES_FULL);
    case "saved": {
      const result = { ok: true, global: true, memory: view(ctx, written.memory) };
      return written.memory.category === "rule" ? withPromiseNote(ctx, result, written.memory.fact, [GLOBAL_MEMORY_SCOPE]) : result;
    }
    case "merged": {
      const result = {
        ok: true, global: true, merged: true, memory: view(ctx, written.memory), replaced: replaced(written.replaced),
        note: `Global rules were full (${MAX_GLOBAL_PINNED}), so this rule was merged into the closest existing one. Tell the owner the merged text; they can undo it under Learning.`,
      };
      return written.memory.category === "rule" ? withPromiseNote(ctx, result, written.memory.fact, [GLOBAL_MEMORY_SCOPE]) : result;
    }
    case "made-room": {
      const result = {
        ok: true, global: true, memory: view(ctx, written.memory),
        madeRoom: { merged: view(ctx, written.merged), replaced: replaced(written.replaced) },
        note: `Global rules were full (${MAX_GLOBAL_PINNED}), so the two closest existing rules were merged into one to make room. Tell the owner the merged text; they can undo it under Learning.`,
      };
      return written.memory.category === "rule" ? withPromiseNote(ctx, result, written.memory.fact, [GLOBAL_MEMORY_SCOPE]) : result;
    }
  }
}

export const memorySave = defineTool({
  name: "memory_save",
  activity: "memory",
  description:
    "Remember a long-term fact that will help later conversations: group in-jokes, shared agreements, or how a member wants to be called / their preferences (pass aboutUserId). Save only benign information, never private or sensitive data, and do not write the bot's own changing runtime state (version number, whether some tool/plugin exists, whether the sandbox has network access, turn limits, etc.) into long-term memory. " +
    "category defaults to fact; use rule only for a rule the group explicitly set, or when someone explicitly asks to \"save it as a group rule\"; do not record speaking styles from casual chat or your own impressions as group rules on your own. " +
    "For a temporary plan or event, set expiresInDays so it expires automatically; a pinned memory is included in every conversation (in a group only admins can pin; at most 5 per conversation). " +
"When the owner asks for a rule, red line or preference that applies across groups, such as \"save this to global memory\", \"remember globally that…\" or \"from now on in every group…\", you must pass scope: \"global\" (owner only, pinned by default, at most 10; when they are full the save merges rules by itself, so do not delete or juggle rules to make room; pass category: \"rule\" for rules). " +
    "When the speaker says something lasting about themselves (\"call me …\", \"answer me in English\", \"I am a nurse\"), pass scope: \"me\": it is kept in their own profile and is used only when they are the one speaking. Set interaction: true only for how they want to be addressed or answered (name, language, tone, format); those follow them into groups, everything else is shown in their direct chat only. Never use scope: \"me\" for what someone else said about a person.",
  schema: z.object({
    fact: z.string().trim().min(2).max(300).describe("The fact to remember, in one sentence with a clear subject"),
    aboutUserId: idArg("aboutUserId").optional().describe("If the memory is about a member, their platform user_id"),
    category: Category.optional().describe(CATEGORY_HELP),
    pinned: z.boolean().optional().describe("Pinned: injected into every conversation (in a group only admins can use it)"),
    expiresInDays: ExpiresInDays.optional().describe(`Days until it expires (1–365), for temporary events or plans; an event without it expires after ${EVENT_DEFAULT_DAYS} days, anything else is kept`),
    interaction: z.boolean().optional().describe("Only with scope: \"me\": true when this is how the speaker wants to be addressed or answered"),
    scope: SaveScope,
  }),
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  async execute(args, ctx) {
    const { repos } = ctx.services;
    const category = args.category ?? (args.interaction ? "preference" : "fact");
    if (category === "rule" && !canManage(ctx)) {
      throw new ToolError("Only owners, moderators, system callers, or a user's own direct chat can save rule memories.");
    }
    if (args.scope === "me") {
      if (ctx.caller.id === null) throw new ToolError("An anonymous admin has no profile; post as yourself to use scope: \"me\".");
      if (args.pinned || args.aboutUserId) throw new ToolError("scope: \"me\" takes neither pinned nor aboutUserId: the profile is always about the speaker.");
      const result = profilesOf(ctx).save(ctx.scope.instanceId, ctx.caller.id, {
        fact: args.fact,
        category,
        interaction: args.interaction,
      });
      return {
        ok: true,
        profile: true,
        deduplicated: result.status === "duplicate" || undefined,
        memory: profileView(ctx, result.memory),
        limit: PROFILE_MAX_ENTRIES,
      };
    }
    const scopeKey = scopeKeyOf(ctx, args.scope);
    const pinned = args.pinned ?? scopeKey === GLOBAL_MEMORY_SCOPE;
    if (pinned) assertCanPin(ctx, scopeKey);
    const existing = repos.memories.findDuplicate(scopeKey, args.fact);
    if (existing) return { ok: true, deduplicated: true, memory: view(ctx, existing) };
    const days = args.expiresInDays ?? (category === "event" ? EVENT_DEFAULT_DAYS : null);
    // An owner's own rule in a live turn: when the rules are full the write merges instead of refusing (DU-96).
    // No goal, job or background run merges a pinned rule.
    if (pinned && scopeKey === GLOBAL_MEMORY_SCOPE && ctx.services.ruleWriter && ctx.turn && !ctx.job && !ctx.goalId && !ctx.backgroundTaskId) {
      const written = await ctx.services.ruleWriter.save({
        fact: args.fact,
        category,
        createdBy: ctx.caller.id ?? ANONYMOUS_ADMIN_ACTOR,
        targetUserId: args.aboutUserId ?? null,
        expiresAt: days ? Date.now() + days * DAY_MS : null,
      }, { ...toolBudget(ctx), signal: ctx.limits?.signal });
      return ruleResult(ctx, written);
    }
    if (pinned) assertPinRoom(ctx, scopeKey);
    makeRoom(ctx, scopeKey);
    const saved = repos.memories.save({
      scopeKey,
      targetUserId: args.aboutUserId ?? null,
      fact: args.fact,
      createdBy: ctx.caller.id ?? ANONYMOUS_ADMIN_ACTOR,
      category,
      pinned,
      expiresAt: days ? Date.now() + days * DAY_MS : null,
      source: "tool",
    });
    const result = { ok: true, global: scopeKey === GLOBAL_MEMORY_SCOPE || undefined, memory: view(ctx, saved) };
    return category === "rule" ? withPromiseNote(ctx, result, saved.fact, [scopeKey]) : result;
  },
});

export const memorySearch = defineTool({
  name: "memory_search",
  activity: "memory",
  readOnly: true,
  description: "Search long-term memory here by keyword or by a short question (separate several keywords with spaces); the owner may pass scope: \"global\" to search global memory. Memory shown in the prompt is only what matched the latest message, so search before saying something is not remembered.",
  schema: z.object({
    keyword: z.string().trim().min(1).max(100).describe("Keywords or a short question, such as a person's name or a topic"),
    limit: z.number().int().min(1).max(20).default(8),
    scope: ScopeParam,
  }),
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  async execute(args, ctx) {
    const scopeKey = scopeKeyOf(ctx, args.scope);
    const query = { scopeKey, query: args.keyword, limit: args.limit, subject: toolBudget(ctx) };
    const embedder = ctx.services.memoryEmbedder;
    const hits = ctx.services.memoryRecall
      ? await ctx.services.memoryRecall.recall(query)
      : await recallMemories(ctx.services.repos, {
          ...query,
          model: embedder?.model,
          embed: embedder ? (text) => embedder.embed(ctx.services.privacy.forModel(text, false), query.subject) : undefined,
        });
    ctx.services.repos.memories.markUsed(hits.map((hit) => hit.memory.id));
    return { count: hits.length, memories: hits.map((hit) => view(ctx, hit.memory)) };
  },
});

export const memoryList = defineTool({
  name: "memory_list",
  activity: "memory",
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
  activity: "memory",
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
    const result = { ok: true, before: view(ctx, m), memory: view(ctx, updated) };
    return updated.category === "rule" && (args.fact !== undefined || m.category !== "rule")
      ? withPromiseNote(ctx, result, updated.fact, [scopeKey]) : result;
  },
});

export const memoryDelete = defineTool({
  name: "memory_delete",
  activity: "memory",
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

export const memoryProfile = defineTool({
  name: "memory_profile",
  activity: "memory",
  description:
    "The speaker's own profile: what they said about themselves, kept across conversations and used only when they are the one speaking. " +
    "action: \"show\" lists it; \"forget\" deletes one entry (pass memoryId) or everything (pass all: true). Use forget when the speaker asks to be forgotten or says an entry is wrong. " +
    "It never shows or changes another person's profile. Outside the speaker's direct chat only the entries that are shown in groups are listed.",
  schema: z.object({
    action: z.enum(["show", "forget"]),
    memoryId: z.number().int().positive().optional().describe("With forget: the entry to delete"),
    all: z.boolean().optional().describe("With forget: true deletes the whole profile"),
  }),
  anyOf: ["chat"],
  scopes: ["chat", "dm"],
  phase: 1,
  visible: (ctx) => ctx.caller.id !== null,
  async execute(args, ctx) {
    if (ctx.caller.id === null) throw new ToolError("An anonymous admin has no profile.");
    const profiles = profilesOf(ctx);
    const { instanceId } = ctx.scope;
    if (args.action === "show") {
      const all = profiles.list(instanceId, ctx.caller.id);
      const own = isOwnDirectChat(ctx.scope, ctx.caller.id);
      const shown = own ? all : all.filter((entry) => entry.visibility === "everywhere");
      return {
        count: shown.length,
        entries: shown.map((entry) => profileView(ctx, entry)),
        // Private entries are not listed in front of a group, only counted.
        hiddenHere: own ? undefined : all.length - shown.length || undefined,
        note: own ? undefined : "Private entries are listed only in the speaker's direct chat.",
      };
    }
    if (args.memoryId === undefined && !args.all) throw new ToolError("Pass memoryId for one entry, or all: true for the whole profile.");
    if (args.memoryId !== undefined && args.all) throw new ToolError("Pass either memoryId or all, not both.");
    const forgotten = profiles.forget(instanceId, ctx.caller.id, args.all ? undefined : args.memoryId);
    if (!forgotten && !args.all) throw new ToolError("There is no such entry in the speaker's profile.");
    return { ok: true, forgotten };
  },
});

export const MEMORY_TOOLS = [memorySave, memorySearch, memoryList, memoryUpdate, memoryDelete, memoryProfile];
