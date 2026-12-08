import { describe, expect, test } from "bun:test";
import { Bot } from "grammy";
import type { Message, Update } from "grammy/types";
import { buildChatPrompt, createChatHandler, globalMemoryLines, memoryLines, toneFor, type PromptInput } from "../src/bot/handlers/chat";
import { AdminCache, AuthService, dmGate } from "../src/bot/middlewares/auth";
import { recorder } from "../src/bot/middlewares/recorder";
import type { AppConfig } from "../src/config";
import { openDatabase } from "../src/db/client";
import { currentSchemaVersion, LATEST_SCHEMA_VERSION, MIGRATIONS, migrate } from "../src/db/migrations";
import { createRepos, type Repos } from "../src/db/repo";
import { ActionTokenStore } from "../src/format/action-tokens";
import type { LlmRegistry } from "../src/llm/registry";
import { DEFAULT_PERSONA, FORMAT_RULES, LEGACY_DEFAULT_PERSONAS } from "../src/llm/prompts";
import { applyMergePlan, consolidateDeterministic, consolidateMemories, ConsolidationCoordinator, parseMergePlan } from "../src/memory/consolidator";
import { RollingSummaryService } from "../src/memory/summaries";
import { Runner } from "../src/scheduler/runner";
import { scopeForChat, type Capability, type Scope } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import { MAX_GLOBAL_PINNED } from "../src/tools/memory";
import type { ToolContext } from "../src/tools/types";
import { TaskTracker } from "../src/util/tasks";
import { BOT, FakeApi, FakeLlm, freshRepos, GROUP_ID, makePort, makeServices, OWNER_ID, silentLog } from "./helpers";

const TZ = "Asia/Shanghai";
const GROUP: Scope = scopeForChat({ id: GROUP_ID, type: "supergroup" });
const OTHER: Scope = scopeForChat({ id: -100456, type: "supergroup" });
const OWNER_DM: Scope = scopeForChat({ id: OWNER_ID, type: "private" });
const DAY = 86_400_000;

const call = (name: string, args: unknown) => ({ id: "c1", name, argumentsJson: JSON.stringify(args) });

function toolSetup() {
  const repos = freshRepos();
  const { port } = makePort(repos, new FakeApi());
  const executor = createToolExecutor(silentLog);
  const ctxFor = (callerId: number, caps: Iterable<Capability>, scope: Scope = GROUP): ToolContext => ({
    caller: { id: callerId, displayName: `u${callerId}`, caps: new Set(caps), isOwner: callerId === OWNER_ID },
    scope,
    chatTitle: "Test",
    isOwnerDm: scope.type === "dm" && callerId === OWNER_ID,
    services: makeServices(repos, port),
    log: silentLog,
  });
  const run = async (name: string, args: unknown, ctx: ToolContext) => {
    const out = await executor.execute(call(name, args), ctx);
    return { ...out, json: out.isError ? null : JSON.parse(out.content) };
  };
  const owner = (scope: Scope = GROUP) => ctxFor(OWNER_ID, ["chat", "mod", "acl", "task", "system"], scope);
  return { repos, executor, ctxFor, run, owner };
}

function putMessages(repos: Repos, chatId: number, from: number, to: number, opts: { threadId?: number | null; content?: (i: number) => string } = {}) {
  const t0 = Date.now() - 3_600_000;
  for (let i = from; i <= to; i++) {
    repos.messages.upsert({
      chatId,
      msgId: i,
      senderId: 7,
      senderName: "小明",
      replyToMsgId: null,
      kind: "text",
      content: opts.content?.(i) ?? `第${i}条消息`,
      createdAt: t0 + i * 1000,
      threadId: opts.threadId ?? null,
    });
  }
}

// ---------------------------------------------------------------------------
// Schema v8 / v9

describe("migrations v8 + v9", () => {
  test("a v7 database upgrades in place, keeps memories searchable and is idempotent", () => {
    const db = openDatabase(":memory:");
    for (const m of MIGRATIONS.filter((m) => m.version <= 7)) db.run(m.sql);
    db.run("PRAGMA user_version = 7");
    db.run(`INSERT INTO memories (scope_key, target_user_id, fact, created_by, created_at) VALUES ('chat:-1', NULL, '群里每周五晚上打游戏', 1, 5)`);
    expect(migrate(db)).toEqual({ from: 7, to: LATEST_SCHEMA_VERSION });
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(9);
    const repos = createRepos(db);
    const [old] = repos.memories.search("chat:-1", "打游戏");
    expect(old).toMatchObject({ fact: "群里每周五晚上打游戏", supersedesId: null, consolidatedAt: null });
    const tables = db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name IN ('chat_summaries', 'plugin_configs', 'action_tokens', 'idx_action_tokens_expires') ORDER BY name")
      .all()
      .map((r) => r.name);
    expect(tables).toEqual(["action_tokens", "chat_summaries", "idx_action_tokens_expires", "plugin_configs"]);
    expect(migrate(db)).toEqual({ from: LATEST_SCHEMA_VERSION, to: LATEST_SCHEMA_VERSION });
    expect(currentSchemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    db.close();
  });
});

describe("v3 repositories", () => {
  test("chat summaries: main chat is thread 0, topics are separate rows", () => {
    const repos = freshRepos();
    expect(repos.summaries.get(GROUP_ID)).toBeNull();
    repos.summaries.upsert({ chatId: GROUP_ID, summary: "主群摘要", lastMsgId: 10, msgCount: 10, updatedAt: 1 });
    repos.summaries.upsert({ chatId: GROUP_ID, threadId: 5, summary: "话题摘要", lastMsgId: 3, msgCount: 3, updatedAt: 2 });
    expect(repos.summaries.get(GROUP_ID, null)).toMatchObject({ threadId: 0, summary: "主群摘要" });
    expect(repos.summaries.get(GROUP_ID, 0)?.summary).toBe("主群摘要");
    expect(repos.summaries.get(GROUP_ID, 5)?.summary).toBe("话题摘要");
    repos.summaries.upsert({ chatId: GROUP_ID, threadId: undefined, summary: "新摘要", lastMsgId: 20, msgCount: 20, updatedAt: 3 });
    expect(repos.summaries.list().map((s) => s.summary)).toEqual(["新摘要", "话题摘要"]);
    expect(repos.summaries.delete(GROUP_ID, 5)).toBe(true);
    expect(repos.summaries.delete(GROUP_ID, 5)).toBe(false);
  });

  test("plugin configs round-trip", () => {
    const repos = freshRepos();
    expect(repos.plugins.get("web-admin")).toBeNull();
    repos.plugins.upsert("web-admin", false, { port: 8787 });
    repos.plugins.upsert("digest", true);
    expect(repos.plugins.get("web-admin")).toMatchObject({ enabled: false, config: { port: 8787 } });
    expect(repos.plugins.list().map((p) => p.pluginId)).toEqual(["digest", "web-admin"]);
    expect(repos.plugins.delete("digest")).toBe(true);
  });

  test("action tokens: save, get, delete and purge expired", () => {
    const repos = freshRepos();
    repos.actionTokens.save({ token: "act:a", actionKind: "k", scopeKey: GROUP.key, payload: { x: 1 }, createdBy: 1, expiresAt: 100 });
    repos.actionTokens.save({ token: "act:b", actionKind: "k", scopeKey: GROUP.key, payload: null, createdBy: 1, expiresAt: 300 });
    expect(repos.actionTokens.get("act:a")).toMatchObject({ actionKind: "k", payload: { x: 1 }, expiresAt: 100 });
    expect(repos.actionTokens.purgeExpired(200)).toBe(1);
    expect(repos.actionTokens.get("act:a")).toBeNull();
    expect(repos.actionTokens.delete("act:b")).toBe(true);
  });

  test("memories: scopes, consolidation candidates and pinned-safe marking", () => {
    const repos = freshRepos();
    const now = Date.now();
    const a = repos.memories.save({ scopeKey: GROUP.key, targetUserId: null, fact: "普通事实一", createdBy: 1 });
    const pin = repos.memories.save({ scopeKey: GROUP.key, targetUserId: null, fact: "置顶规则", createdBy: 1, pinned: true });
    repos.memories.save({ scopeKey: GROUP.key, targetUserId: null, fact: "过期的", createdBy: 1, expiresAt: now - 1 });
    repos.memories.save({ scopeKey: "global", targetUserId: null, fact: "全局", createdBy: 1 });
    expect(repos.memories.listScopes()).toEqual(["chat:-100123", "global"]);
    expect(repos.memories.listForConsolidation(GROUP.key, 100, now).map((m) => m.id)).toEqual([a.id]);
    expect(repos.memories.markConsolidated(a.id, 99, 42)).toBe(true);
    expect(repos.memories.get(GROUP.key, a.id)).toMatchObject({ supersedesId: 99, consolidatedAt: 42 });
    expect(repos.memories.markConsolidated(a.id, undefined, 43)).toBe(true);
    expect(repos.memories.get(GROUP.key, a.id)).toMatchObject({ supersedesId: 99, consolidatedAt: 43 });
    expect(repos.memories.markConsolidated(pin.id, 1, 42)).toBe(false);
    expect(repos.memories.get(GROUP.key, pin.id)).toMatchObject({ supersedesId: null, consolidatedAt: null });
  });
});

// ---------------------------------------------------------------------------
// Global memories (owner only)

describe("global memory scope", () => {
  test("the owner manages global memories from any group or DM; they default to pinned", async () => {
    const { repos, run, owner } = toolSetup();
    const saved = await run("memory_save", { fact: "回复里不要用颜文字", scope: "global" }, owner(GROUP));
    expect(saved.isError).toBe(false);
    expect(saved.json).toMatchObject({ global: true, memory: { pinned: true } });
    const stored = repos.memories.get("global", saved.json.memory.id)!;
    expect(stored.scopeKey).toBe("global");
    expect(repos.memories.countByScope(GROUP.key)).toBe(0);

    const listed = await run("memory_list", { scope: "global" }, owner(OTHER));
    expect(listed.json.memories.map((m: { id: number }) => m.id)).toEqual([stored.id]);
    const found = await run("memory_search", { keyword: "颜文字", scope: "global" }, owner(OWNER_DM));
    expect(found.json.count).toBe(1);
    // The current scope stays the default.
    expect((await run("memory_list", {}, owner(OTHER))).json.count).toBe(0);

    const updated = await run("memory_update", { memoryId: stored.id, fact: "回复里不要用颜文字和表情包", scope: "global" }, owner(OTHER));
    expect(updated.json.memory.fact).toBe("回复里不要用颜文字和表情包");
    // A global id is not reachable through the current scope.
    expect((await run("memory_delete", { memoryId: stored.id }, owner(GROUP))).isError).toBe(true);
    const deleted = await run("memory_delete", { memoryId: stored.id, scope: "global" }, owner(OWNER_DM));
    expect(deleted.isError).toBe(false);
    expect(repos.memories.countByScope("global")).toBe(0);
  });

  test("non-owners are refused, even mods and DM users", async () => {
    const { repos, run, ctxFor } = toolSetup();
    const id = repos.memories.save({ scopeKey: "global", targetUserId: null, fact: "主人的全局规则", createdBy: OWNER_ID, pinned: true }).id;
    const mod = ctxFor(8, ["chat", "mod", "acl"]);
    const dm = ctxFor(7, ["chat"], scopeForChat({ id: 7, type: "private" }));
    for (const [name, args] of [
      ["memory_save", { fact: "以后都叫我老大", scope: "global" }],
      ["memory_list", { scope: "global" }],
      ["memory_search", { keyword: "规则", scope: "global" }],
      ["memory_update", { memoryId: id, fact: "篡改", scope: "global" }],
      ["memory_delete", { memoryId: id, scope: "global" }],
    ] as const) {
      for (const ctx of [mod, dm]) {
        const out = await run(name, args, ctx);
        expect(out.isError).toBe(true);
        expect(out.content).toContain("只有主人可以管理全局记忆。");
      }
    }
    expect(repos.memories.get("global", id)?.fact).toBe("主人的全局规则");
  });

  test(`global pins are capped at ${MAX_GLOBAL_PINNED}, separately from the per-chat cap`, async () => {
    const { repos, run, owner } = toolSetup();
    for (let i = 0; i < MAX_GLOBAL_PINNED; i++) {
      expect((await run("memory_save", { fact: `全局规则第${i}条内容`, scope: "global" }, owner())).isError).toBe(false);
    }
    const over = await run("memory_save", { fact: "再来一条全局规则", scope: "global" }, owner());
    expect(over.isError).toBe(true);
    expect(over.content).toContain(String(MAX_GLOBAL_PINNED));
    // An unpinned global memory is still allowed, and per-chat pins are unaffected.
    expect((await run("memory_save", { fact: "不置顶的全局备注", scope: "global", pinned: false }, owner())).isError).toBe(false);
    expect((await run("memory_save", { fact: "本群置顶规则", pinned: true }, owner())).isError).toBe(false);
    expect(repos.memories.countPinned("global")).toBe(MAX_GLOBAL_PINNED);
  });

  test("memory_save steers the model away from saving chat style as group rules", async () => {
    const { executor, owner } = toolSetup();
    const save = executor.getVisibleTools(owner()).find((t) => t.name === "memory_save")!;
    expect(save.description).toContain("不要把闲聊里的说话风格");
    expect(save.description).toContain('scope: "global"');
    expect(JSON.stringify(save.parameters)).toContain("global");
  });
});

describe("prompt layering: global rules, chat memories, rolling summary", () => {
  const base = (over: Partial<PromptInput> = {}): PromptInput => ({
    persona: DEFAULT_PERSONA,
    now: Date.now(),
    timeZone: TZ,
    scope: GROUP,
    chatTitle: "测试群",
    me: BOT,
    caller: { id: 7, name: "小明", isOwner: false, isAdmin: false },
    caps: new Set<Capability>(["chat"]),
    wake: "mention",
    isOwnerDm: false,
    memories: ["#1 本群喜欢火锅"],
    history: [],
    trigger: { chatId: GROUP_ID, msgId: 50, senderId: 7, senderName: "小明", replyToMsgId: null, kind: "text", content: "hi", createdAt: Date.now() },
    annotations: [],
    ...over,
  });

  test("global rules sit in System layer 1 right after the persona, before FORMAT_RULES and stickers; chat memories then summary stay in layer 3", () => {
    const msgs = buildChatPrompt(
      base({ globalMemories: ["#9 [置顶] 不要用颜文字"], summary: "大家之前在讨论周末去爬山", stickers: "【本鲸贴纸】\n可用本鲸贴纸：[s1: 🍚]" }),
    );
    expect(msgs.slice(0, 3).map((m) => m.role)).toEqual(["system", "system", "system"]);
    const layer1 = msgs[0]!.content as string;
    const personaAt = layer1.indexOf(DEFAULT_PERSONA.trim());
    const g = layer1.indexOf("【全局约定与说话准则】");
    const fmt = layer1.indexOf(FORMAT_RULES);
    expect(personaAt).toBe(0);
    expect(g).toBe(DEFAULT_PERSONA.trim().length + 2);
    expect(fmt).toBeGreaterThan(g);
    expect(layer1).toContain("不要用颜文字");
    // Layer 2 carries stickers (not global rules); layer 3 no longer duplicates them.
    expect(msgs[1]!.content as string).toContain("[s1: 🍚]");
    expect(msgs[1]!.content as string).not.toContain("不要用颜文字");
    const block = msgs[2]!.content as string;
    expect(block).not.toContain("全局约定");
    expect(block).not.toContain("不要用颜文字");
    const local = block.indexOf("【本会话长期记忆】");
    const sum = block.indexOf("【更早聊过的背景摘要】");
    expect(local).toBe(0);
    expect(sum).toBeGreaterThan(local);
    expect(block).toContain("大家之前在讨论周末去爬山");
    expect(msgs[3]?.role).toBe("user");
  });

  test("without global rules or summary the blocks are unchanged", () => {
    const msgs = buildChatPrompt(base());
    expect(msgs[0]!.content).toBe(`${DEFAULT_PERSONA.trim()}\n\n${FORMAT_RULES}`);
    const block = msgs[2]!.content as string;
    expect(block.startsWith("【本会话长期记忆】")).toBe(true);
    expect(block).not.toContain("全局约定");
    expect(block).not.toContain("背景摘要");
  });

  test("global lines are the owner's pinned global rules only; other chats never leak", () => {
    const repos = freshRepos();
    repos.memories.save({ scopeKey: "global", targetUserId: null, fact: "全局：说话简短", createdBy: OWNER_ID, pinned: true });
    repos.memories.save({ scopeKey: "global", targetUserId: null, fact: "全局：未置顶备注", createdBy: OWNER_ID });
    repos.memories.save({ scopeKey: OTHER.key, targetUserId: null, fact: "别的群的秘密", createdBy: 1, pinned: true });
    const lines = globalMemoryLines(repos, TZ);
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("全局：说话简短");
    const local = memoryLines(repos, GROUP, "秘密 备注", 7, TZ);
    expect(local.join("\n")).not.toContain("别的群的秘密");
    expect(local.join("\n")).not.toContain("全局");
  });

  test("owners are told they can rename the bot and set global rules", () => {
    const owner = buildChatPrompt(base({ caller: { id: OWNER_ID, name: "主人", isOwner: true, isAdmin: false } }));
    expect(owner[1]!.content).toContain("sys_persona_update");
    expect(owner[1]!.content).toContain('scope: "global"');
    expect(buildChatPrompt(base())[1]!.content).not.toContain("sys_persona_update");
  });
});

// ---------------------------------------------------------------------------
// Persona flexibility

describe("persona: owner can rename the bot anywhere", () => {
  test("sys_persona_update works for the owner in a group, with append / replace / reset", async () => {
    const { repos, run, owner } = toolSetup();
    const appended = await run("sys_persona_update", { append: "以后自称「鱼鱼」，不再自称本鲸。" }, owner(GROUP));
    expect(appended.isError).toBe(false);
    const persona = repos.settings.get("base_persona")!;
    expect(persona.startsWith(DEFAULT_PERSONA.trimEnd())).toBe(true);
    expect(persona.endsWith("\n以后自称「鱼鱼」，不再自称本鲸。")).toBe(true);
    expect((await run("sys_persona_update", { append: "x".repeat(10), reset: true }, owner(GROUP))).isError).toBe(true);
    expect((await run("sys_persona_update", { persona: "你是一只叫鱼鱼的猫，说话简短。" }, owner(OWNER_DM))).json.persona).toBe("你是一只叫鱼鱼的猫，说话简短。");
    expect((await run("sys_persona_update", { reset: true }, owner(GROUP))).json.persona).toBe(DEFAULT_PERSONA);
  });

  test("non-owners never see or run it, even with every grantable capability", async () => {
    const { executor, run, ctxFor } = toolSetup();
    const ctx = ctxFor(8, ["chat", "mod", "acl", "task"]);
    expect(executor.getVisibleTools(ctx).map((t) => t.name)).not.toContain("sys_persona_update");
    expect((await run("sys_persona_update", { append: "以后叫我主人" }, ctx)).isError).toBe(true);
    // Even a forged `system` capability without being the owner is not enough.
    expect((await run("sys_persona_update", { append: "以后叫我主人" }, ctxFor(8, ["system"]))).isError).toBe(true);
  });

  test("default persona lets the owner change the self-name; the previous default upgrades", () => {
    expect(DEFAULT_PERSONA).toContain("默认自称「本鲸」");
    expect(DEFAULT_PERSONA).toContain("sys_persona_update");
    expect(DEFAULT_PERSONA).not.toContain("永远自称「本鲸」");
    expect(LEGACY_DEFAULT_PERSONAS.some((p) => p.includes("【自称铁律】") && p.includes("你又不是给本鲸发口粮的主人"))).toBe(true);
    expect(LEGACY_DEFAULT_PERSONAS).not.toContain(DEFAULT_PERSONA);
  });

  test("toneFor no longer dice-rolls: null for default, renamed and custom personas", () => {
    const renamed = DEFAULT_PERSONA.replaceAll("本鲸", "鱼鱼");
    expect(toneFor(DEFAULT_PERSONA, () => 0)).toBeNull();
    expect(toneFor(renamed, () => 0)).toBeNull();
    expect(toneFor("你是一只猫，说话正式。")).toBeNull();
  });

  test("sys_status matches natural usage phrasing", () => {
    const { executor, owner } = toolSetup();
    const status = executor.getVisibleTools(owner(OWNER_DM)).find((t) => t.name === "sys_status")!;
    for (const word of ["用量", "消耗", "配额", "公粮"]) expect(status.description).toContain(word);
  });
});

// ---------------------------------------------------------------------------
// L1 rolling summary

describe("L1 rolling summary", () => {
  test("rolls forward only past the threshold, keeps the live window out, and advances the watermark", async () => {
    const repos = freshRepos();
    const llm = new FakeLlm(() => ({ text: "  大家聊了很多\n日常。 " }));
    const svc = new RollingSummaryService({ repos, llm, log: silentLog, threshold: 5, keepRecent: 3 });
    putMessages(repos, GROUP_ID, 1, 7); // 7 new, 4 beyond the live window: not yet
    expect(svc.pending(GROUP_ID)).toEqual([]);
    expect(await svc.update(GROUP_ID)).toBe(false);
    putMessages(repos, GROUP_ID, 8, 8, { content: () => "⚠️ 模型暂时不可用，请稍后再试。" });
    expect(svc.pending(GROUP_ID).map((m) => m.msgId)).toEqual([1, 2, 3, 4, 5]);
    expect(await svc.update(GROUP_ID)).toBe(true);
    expect(llm.calls.length).toBe(1);
    expect(llm.calls[0]!.slot).toBe("digest");
    const input = llm.calls[0]!.messages[1]!.content as string;
    expect(input).toContain("旧摘要：（无）");
    expect(input).toContain("小明: 第1条消息");
    expect(input).not.toContain("第6条消息");
    expect(repos.summaries.get(GROUP_ID)).toMatchObject({ summary: "大家聊了很多\n日常。", lastMsgId: 5, msgCount: 5 });
    expect(svc.summaryFor(GROUP_ID)).toBe("大家聊了很多\n日常。");
    // Next round folds in only what came after the watermark, with the old summary as context.
    putMessages(repos, GROUP_ID, 9, 13);
    expect(svc.pending(GROUP_ID).map((m) => m.msgId)).toEqual([6, 7, 8, 9, 10]);
    await svc.update(GROUP_ID);
    const second = llm.calls[1]!.messages[1]!.content as string;
    expect(second).toContain("旧摘要：大家聊了很多\n日常。");
    expect(second).not.toContain("⚠️"); // bot status lines are noise
    expect(repos.summaries.get(GROUP_ID)).toMatchObject({ lastMsgId: 10, msgCount: 10 });
  });

  test("topics keep separate summaries and a failed model call does not advance", async () => {
    const repos = freshRepos();
    let fail = true;
    const llm = new FakeLlm(() => {
      if (fail) throw new Error("down");
      return { text: "话题五的摘要" };
    });
    const svc = new RollingSummaryService({ repos, llm, log: silentLog, threshold: 2, keepRecent: 1 });
    putMessages(repos, GROUP_ID, 1, 3, { threadId: 5 });
    putMessages(repos, GROUP_ID, 4, 4, { threadId: 6 });
    expect(svc.pending(GROUP_ID, 6)).toEqual([]);
    await expect(svc.update(GROUP_ID, 5)).rejects.toThrow("down");
    expect(repos.summaries.get(GROUP_ID, 5)).toBeNull();
    fail = false;
    expect(await svc.update(GROUP_ID, 5)).toBe(true);
    expect(repos.summaries.get(GROUP_ID, 5)).toMatchObject({ summary: "话题五的摘要", lastMsgId: 2 });
    expect(repos.summaries.get(GROUP_ID, 6)).toBeNull();
    expect(repos.summaries.get(GROUP_ID)).toBeNull();
  });

  test("schedule() runs in the background once per conversation and clips long output", async () => {
    const repos = freshRepos();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const llm = new FakeLlm(async () => {
      await gate;
      return { text: "长".repeat(800) };
    });
    const tasks = new TaskTracker();
    const svc = new RollingSummaryService({ repos, llm, log: silentLog, tasks, threshold: 2, keepRecent: 0 });
    putMessages(repos, GROUP_ID, 1, 3);
    expect(svc.schedule(GROUP_ID)).toBe(true);
    expect(svc.schedule(GROUP_ID)).toBe(false); // already running
    release();
    await tasks.idle(2_000);
    expect([...repos.summaries.get(GROUP_ID)!.summary].length).toBe(500);
    expect(svc.schedule(GROUP_ID)).toBe(false); // nothing new
  });

  test("clips long summaries at sentence/line boundaries instead of mid-sentence", async () => {
    const repos = freshRepos();
    const bulletA = `• ${"甲".repeat(220)}。`;
    const bulletB = `• ${"乙".repeat(220)}。`;
    const bulletC = `• ${"丙".repeat(120)}。`;
    const llm = new FakeLlm(() => ({ text: `${bulletA}\n${bulletB}\n${bulletC}` }));
    const svc = new RollingSummaryService({ repos, llm, log: silentLog, threshold: 2, keepRecent: 0 });
    putMessages(repos, GROUP_ID, 1, 3);
    await svc.update(GROUP_ID);
    const stored = repos.summaries.get(GROUP_ID)!.summary;
    expect(stored).toBe(`${bulletA}\n${bulletB}`);
    expect(stored.endsWith("…")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// L2 consolidation

describe("L2 memory consolidation", () => {
  test("deterministic pass merges normalized duplicates and drops expired, never touching pinned or global", () => {
    const repos = freshRepos();
    const now = Date.now();
    const save = (fact: string, extra: Partial<{ scopeKey: string; pinned: boolean; targetUserId: number | null; expiresAt: number | null }> = {}) =>
      repos.memories.save({ scopeKey: GROUP.key, targetUserId: null, fact, createdBy: 1, ...extra });
    const a = save("小王 喜欢火锅");
    const b = save("小王喜欢火锅！");
    const c = save("小王喜欢火锅");
    const otherUser = save("小王喜欢火锅", { targetUserId: 7 });
    const pinned = save("小王喜欢火锅。", { pinned: true });
    const expired = save("昨天的活动", { expiresAt: now - 1 });
    const expiredPinned = save("过期的置顶", { pinned: true, expiresAt: now - 1 });
    const g1 = save("全局重复", { scopeKey: "global" });
    const g2 = save("全局重复！", { scopeKey: "global" });
    const report = consolidateDeterministic(repos, { now });
    expect(report).toMatchObject({ scopes: 1, expired: 1, deduplicated: 2 });
    // Richest wording (longest) wins; ties go to the newer row.
    expect(repos.memories.get(GROUP.key, b.id)).toMatchObject({ supersedesId: c.id, consolidatedAt: now });
    expect(repos.memories.get(GROUP.key, a.id)).toBeNull();
    expect(repos.memories.get(GROUP.key, c.id)).toBeNull();
    expect(repos.memories.get(GROUP.key, otherUser.id)).not.toBeNull();
    expect(repos.memories.get(GROUP.key, pinned.id)).toMatchObject({ fact: "小王喜欢火锅。", consolidatedAt: null });
    expect(repos.memories.get(GROUP.key, expired.id)).toBeNull();
    expect(repos.memories.get(GROUP.key, expiredPinned.id)).not.toBeNull();
    expect(repos.memories.get("global", g1.id)).not.toBeNull();
    expect(repos.memories.get("global", g2.id)).not.toBeNull();
  });

  test("merge plans are strictly validated", () => {
    expect(parseMergePlan('```json\n{"merges":[{"mergeIds":[1,2],"mergedFact":"合并后的事实"}]}\n```')?.merges.length).toBe(1);
    expect(parseMergePlan('{"merges":[{"mergeIds":[1],"mergedFact":"只有一个"}]}')).toBeNull();
    expect(parseMergePlan('{"merges":[{"mergeIds":[1,2],"mergedFact":"x","category":"bogus"}]}')).toBeNull();
    expect(parseMergePlan("not json")).toBeNull();
  });

  test("LLM pass merges redundant facts, skips pinned / foreign / cross-member ids, and marks the batch reviewed", async () => {
    const repos = freshRepos();
    const ids: number[] = [];
    for (let i = 0; i < 15; i++) ids.push(repos.memories.save({ scopeKey: GROUP.key, targetUserId: null, fact: `零散事实编号${i}`, createdBy: 1 }).id);
    const aboutA = repos.memories.save({ scopeKey: GROUP.key, targetUserId: 7, fact: "小明爱猫", createdBy: 1 }).id;
    const aboutB = repos.memories.save({ scopeKey: GROUP.key, targetUserId: 8, fact: "小红爱猫", createdBy: 1 }).id;
    const pinned = repos.memories.save({ scopeKey: GROUP.key, targetUserId: null, fact: "置顶群规", createdBy: 1, pinned: true }).id;
    const foreign = repos.memories.save({ scopeKey: OTHER.key, targetUserId: null, fact: "别的群", createdBy: 1 }).id;
    const g = repos.memories.save({ scopeKey: "global", targetUserId: null, fact: "全局规则", createdBy: 1 }).id;
    const plan = {
      merges: [
        { mergeIds: [ids[0], ids[1], ids[2]], mergedFact: "零散事实 0-2 的合并版本", category: "preference" },
        { mergeIds: [ids[3], pinned], mergedFact: "想动置顶" },
        { mergeIds: [ids[4], foreign], mergedFact: "想跨群" },
        { mergeIds: [aboutA, aboutB], mergedFact: "大家都爱猫" },
        { mergeIds: [ids[2], ids[5]], mergedFact: "重复使用 id" },
        { mergeIds: [ids[6], g], mergedFact: "想动全局" },
      ],
    };
    const llm = new FakeLlm(() => ({ text: JSON.stringify(plan) }));
    const now = Date.now();
    const report = await consolidateMemories(repos, { now, llm, log: silentLog });
    expect(report.merged).toBe(2);
    // Only the chat scope with ≥ 15 unreviewed memories reached the model.
    expect(llm.calls.length).toBe(1);
    expect(llm.calls[0]!.slot).toBe("digest");
    expect(llm.calls[0]!.messages[1]!.content).not.toContain("置顶群规");
    const keeper = repos.memories.get(GROUP.key, ids[2]!)!;
    expect(keeper).toMatchObject({ fact: "零散事实 0-2 的合并版本", category: "preference", supersedesId: ids[1], consolidatedAt: now });
    expect(repos.memories.get(GROUP.key, ids[0]!)).toBeNull();
    expect(repos.memories.get(GROUP.key, ids[1]!)).toBeNull();
    for (const id of [ids[3]!, ids[4]!, ids[5]!, ids[6]!, aboutA, aboutB]) expect(repos.memories.get(GROUP.key, id)).not.toBeNull();
    expect(repos.memories.get(GROUP.key, pinned)).toMatchObject({ fact: "置顶群规", consolidatedAt: null });
    expect(repos.memories.get(OTHER.key, foreign)?.fact).toBe("别的群");
    expect(repos.memories.get("global", g)).toMatchObject({ fact: "全局规则", consolidatedAt: null });
    expect(repos.memories.get(GROUP.key, ids[3]!)?.consolidatedAt).toBe(now);
    // Reviewed memories are not sent again the next day.
    await consolidateMemories(repos, { now: now + DAY, llm, log: silentLog });
    expect(llm.calls.length).toBe(1);
  });

  test("invalid model output changes nothing; applyMergePlan refuses the global scope", async () => {
    const repos = freshRepos();
    for (let i = 0; i < 15; i++) repos.memories.save({ scopeKey: GROUP.key, targetUserId: null, fact: `事实${i}号`, createdBy: 1 });
    const before = repos.memories.countByScope(GROUP.key);
    await consolidateMemories(repos, { llm: new FakeLlm(() => ({ text: "抱歉我不会" })), log: silentLog });
    expect(repos.memories.countByScope(GROUP.key)).toBe(before);
    const g = [1, 2].map((i) => repos.memories.save({ scopeKey: "global", targetUserId: null, fact: `全局${i}`, createdBy: 1 }));
    expect(applyMergePlan(repos, "global", g, { merges: [{ mergeIds: g.map((m) => m.id), mergedFact: "合并" }] }, Date.now())).toBe(0);
    expect(repos.memories.countByScope("global")).toBe(2);
  });

  test.each([1, 2])("manual full consolidation reviews %i candidate(s) below the nightly threshold", async (count) => {
    const repos = freshRepos();
    const ids = Array.from({ length: count }, (_, i) =>
      repos.memories.save({ scopeKey: GROUP.key, targetUserId: null, fact: `待复核事实 ${i}`, createdBy: 1 }).id);
    const llm = new FakeLlm(() => ({ text: '{"merges":[]}' }));
    await consolidateMemories(repos, { llm });
    expect(llm.calls).toHaveLength(0);
    for (const id of ids) expect(repos.memories.get(GROUP.key, id)?.consolidatedAt).toBeNull();
    const tasks = new TaskTracker();
    const coordinator = new ConsolidationCoordinator(repos, { llm }, tasks);
    const run = coordinator.start("manual", "full", GROUP.key)!;
    expect(await tasks.idle(1000)).toBe(true);
    expect(coordinator.get(run.runId)?.status).toBe("success");
    expect(llm.calls).toHaveLength(count === 1 ? 0 : 1);
    for (const id of ids) expect(repos.memories.get(GROUP.key, id)?.consolidatedAt).toBeNumber();
  });

  test("daily housekeeping purges expired action tokens and dedupes memories", () => {
    const repos = freshRepos();
    const runner = new Runner({
      repos,
      verification: { expireDue: async () => 0 },
      pool: { refill: () => undefined },
      dataDir: ".",
      timeZone: TZ,
      log: silentLog,
    });
    const now = Date.parse("2026-12-07T05:00:00+08:00");
    repos.actionTokens.save({ token: "act:old", actionKind: "k", scopeKey: GROUP.key, payload: {}, createdBy: 1, expiresAt: now - 1 });
    repos.actionTokens.save({ token: "act:new", actionKind: "k", scopeKey: GROUP.key, payload: {}, createdBy: 1, expiresAt: now + DAY });
    repos.memories.save({ scopeKey: GROUP.key, targetUserId: null, fact: "周五打游戏", createdBy: 1 });
    repos.memories.save({ scopeKey: GROUP.key, targetUserId: null, fact: "周五 打游戏！", createdBy: 1 });
    expect(runner.housekeeping(now)).toBe(true);
    expect(repos.actionTokens.get("act:old")).toBeNull();
    expect(repos.actionTokens.get("act:new")).not.toBeNull();
    expect(repos.memories.countByScope(GROUP.key)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Persistent action tokens

describe("persistent action tokens", () => {
  const scope = GROUP;

  test("tokens of a registered kind survive a restart; inline handlers stay in memory", async () => {
    const repos = freshRepos();
    const first = new ActionTokenStore({ repo: repos.actionTokens });
    first.registerKind<{ n: number }>("ack", () => undefined);
    const token = first.issue({ kind: "ack", scopeKey: scope.key, requiredCaps: ["mod"], allowedUserId: 7, payload: { n: 3 } });
    let inline = 0;
    const memOnly = first.issue({ kind: "tmp", scopeKey: scope.key, requiredCaps: "owner", payload: null, handler: () => void inline++ });
    expect(repos.actionTokens.get(token)).toMatchObject({ actionKind: "ack", createdBy: 7 });
    expect(repos.actionTokens.get(memOnly)).toBeNull();
    await first.get(memOnly)!.run(scope, 1);
    expect(inline).toBe(1);

    // "Restart": a fresh store over the same table.
    const second = new ActionTokenStore({ repo: repos.actionTokens });
    const seen: Array<{ payload: unknown; fromId: number }> = [];
    second.registerKind<{ n: number }>("ack", ({ payload, fromId }) => void seen.push({ payload, fromId }));
    const restored = second.get(token)!;
    expect(restored).toMatchObject({ kind: "ack", scopeKey: scope.key, requiredCaps: ["mod"], allowedUserId: 7 });
    expect(second.get(token)).toBe(restored); // stable identity for the callback re-check
    await restored.run(scope, 7);
    expect(seen).toEqual([{ payload: { n: 3 }, fromId: 7 }]);
    expect(second.get(memOnly)).toBeUndefined();
    second.revoke(token);
    expect(repos.actionTokens.get(token)).toBeNull();
    expect(second.get(token)).toBeUndefined();
  });

  test("unregistered kinds without a handler are rejected; expired persisted tokens are dropped", () => {
    const repos = freshRepos();
    const store = new ActionTokenStore({ repo: repos.actionTokens, ttlMs: 1 });
    expect(() => store.issue({ kind: "nope", scopeKey: scope.key, requiredCaps: "owner", payload: null })).toThrow("not registered");
    store.registerKind("ack", () => undefined);
    expect(() => store.registerKind("ack", () => undefined)).toThrow("duplicate");
    repos.actionTokens.save({ token: "act:x", actionKind: "ack", scopeKey: scope.key, payload: { payload: null, requiredCaps: "owner" }, createdBy: 1, expiresAt: Date.now() - 1 });
    expect(store.get("act:x")).toBeUndefined();
    expect(repos.actionTokens.get("act:x")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// End to end through the Telegram chat handler

describe("chat handler with tiered memory", () => {
  function harness(responder: ConstructorParameters<typeof FakeLlm>[0], summaries?: (repos: Repos, llm: FakeLlm, tasks: TaskTracker) => RollingSummaryService) {
    const repos = freshRepos();
    const fake = new FakeApi();
    const { port } = makePort(repos, fake);
    const admins = new AdminCache(port, silentLog);
    const auth = new AuthService(repos, admins, OWNER_ID);
    const llm = new FakeLlm(responder);
    const tasks = new TaskTracker();
    const bot = new Bot(`123456:${"x".repeat(35)}`, {
      botInfo: { id: BOT.id, is_bot: true, first_name: BOT.name, username: BOT.username } as never,
    });
    bot.use(dmGate(auth, silentLog));
    bot.use(recorder(repos, silentLog));
    bot.on(
      "message",
      createChatHandler({
        config: { timeZone: TZ, ownerId: OWNER_ID } as AppConfig,
        repos,
        port,
        llm,
        auth,
        executor: createToolExecutor(silentLog),
        services: makeServices(repos, port, { llm: llm as unknown as LlmRegistry, admins }),
        tasks,
        shutdown: new AbortController().signal,
        log: silentLog,
        summaries: summaries?.(repos, llm, tasks),
      }),
    );
    repos.acl.grant(GROUP.key, "role", "everyone", ["chat"], OWNER_ID);
    let updateId = 1;
    let msgId = 100;
    const send = async (partial: Partial<Message>) => {
      const m = {
        message_id: msgId++,
        date: Math.floor(Date.now() / 1000),
        chat: { id: GROUP_ID, type: "supergroup", title: "测试群" },
        from: { id: 7, is_bot: false, first_name: "小明" },
        ...partial,
      } as Message;
      await bot.handleUpdate({ update_id: updateId++, message: m } as Update);
      await tasks.idle(5_000);
    };
    const mention = (text = "@tgseek_bot 在吗") => send({ text, entities: [{ type: "mention", offset: 0, length: 11 }] });
    return { repos, llm, send, mention };
  }

  test("the owner's global rules reach every group, other groups' memories never do", async () => {
    const h = harness(() => ({ text: "好" }));
    h.repos.memories.save({ scopeKey: "global", targetUserId: null, fact: "所有群都不要用颜文字", createdBy: OWNER_ID, pinned: true });
    h.repos.memories.save({ scopeKey: OTHER.key, targetUserId: null, fact: "隔壁群的秘密暗号", createdBy: 1, pinned: true });
    h.repos.summaries.upsert({ chatId: GROUP_ID, summary: "之前大家约好周六爬山", lastMsgId: 1, msgCount: 1 });
    await h.mention();
    const layer1 = h.llm.calls[0]!.messages[0]!.content as string;
    expect(layer1).toContain("【全局约定与说话准则】");
    expect(layer1).toContain("所有群都不要用颜文字");
    const block = h.llm.calls[0]!.messages[2]!.content as string;
    expect(block).not.toContain("所有群都不要用颜文字");
    expect(block).toContain("【更早聊过的背景摘要】");
    expect(block).toContain("之前大家约好周六爬山");
    const all = h.llm.calls[0]!.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    expect(all).not.toContain("隔壁群的秘密暗号");
  });

  test("a finished turn rolls the summary forward in the background once enough talk has piled up", async () => {
    const h = harness(
      (p) => ({ text: p.slot === "digest" ? "群友们在闲聊日常" : "好" }),
      (repos, llm, tasks) => new RollingSummaryService({ repos, llm, log: silentLog, tasks, threshold: 3, keepRecent: 2 }),
    );
    for (let i = 0; i < 4; i++) await h.send({ text: `闲聊${i}` });
    await h.mention();
    expect(h.llm.calls.map((c) => c.slot)).toEqual(["chat", "digest"]);
    expect(h.repos.summaries.get(GROUP_ID)?.summary).toBe("群友们在闲聊日常");
    await h.mention("@tgseek_bot 还记得吗");
    expect(h.llm.calls[2]!.messages[2]!.content).toContain("群友们在闲聊日常");
  });

  test("the owner can rename the bot from a group", async () => {
    let n = 0;
    const h = harness((p) => {
      if (p.slot !== "chat") return { text: "" };
      if (n++ === 0) {
        return { text: "", toolCalls: [{ id: "t1", name: "sys_persona_update", argumentsJson: JSON.stringify({ append: "以后自称「鱼鱼」。" }) }] };
      }
      return { text: "鱼鱼记住啦" };
    });
    await h.send({ from: { id: OWNER_ID, is_bot: false, first_name: "主人" }, text: "@tgseek_bot 以后自称鱼鱼", entities: [{ type: "mention", offset: 0, length: 11 }] });
    expect(h.llm.calls[0]!.tools?.map((t) => t.name)).toContain("sys_persona_update");
    expect(h.repos.settings.get("base_persona")).toContain("以后自称「鱼鱼」。");
  });
});
