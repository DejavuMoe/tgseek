import { describe, expect, test } from "bun:test";
import { globalMemoryLines, memoryLines } from "../src/agent/conversation";
import type { Repos } from "../src/db/repo";
import { cjkBigramsOf, normalizeFact } from "../src/db/repo/memories";
import { ActionTokenStore } from "../src/format/action-tokens";
import { DEFAULT_PERSONA, DEFAULT_PERSONA_LAYERS, loadPersona, personaFor } from "../src/llm/persona";
import { applyMergePlan, consolidateDeterministic, consolidateMemories, ConsolidationCoordinator, parseMergePlan } from "../src/memory/consolidator";
import { RollingSummaryService } from "../src/memory/summaries";
import { Runner } from "../src/scheduler/runner";
import { scopeFromKey, type Capability } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import { MAX_GLOBAL_PINNED, MAX_PINNED_PER_SCOPE } from "../src/tools/memory";
import type { ToolContext } from "../src/tools/types";
import { TaskTracker } from "../src/util/tasks";
import {
  dmScope, FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, groupScope, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, PLATFORM, silentLog, toolCtx,
} from "./helpers";

const TZ = "Asia/Shanghai";
const GROUP = scopeFromKey(GROUP_SCOPE);
const OTHER = groupScope("-100456");
const SAME_ID_ELSEWHERE = groupScope(GROUP_ID, "second");
const DAY = 86_400_000;
const HOUR = 3_600_000;

const call = (name: string, args: unknown) => ({ id: "c1", name, argumentsJson: JSON.stringify(args) });

function toolSetup() {
  const repos = freshRepos();
  const { port } = makePort(repos);
  const executor = createToolExecutor(silentLog);
  const services = makeServices(repos, port, { tools: executor });
  const ctxFor = (callerId: string, caps: readonly Capability[], scopeKey: string = GROUP_SCOPE): ToolContext =>
    toolCtx(services, { callerId, caps, scopeKey, chatTitle: "Test" });
  const run = async (name: string, args: unknown, ctx: ToolContext) => {
    const out = await executor.execute(call(name, args), ctx);
    return { ...out, json: out.isError ? null : JSON.parse(out.content) };
  };
  const owner = (scopeKey: string = GROUP_SCOPE) => toolCtx(services, { scopeKey, chatTitle: "Test" });
  return { repos, executor, ctxFor, run, owner };
}

function putMessages(repos: Repos, scopeKey: string, from: number, to: number, opts: { threadId?: string; content?: (i: number) => string } = {}) {
  const t0 = Date.now() - HOUR;
  for (let i = from; i <= to; i++) {
    repos.messages.upsert({
      scopeKey,
      messageId: String(i),
      threadId: opts.threadId,
      senderId: "7",
      senderName: "小明",
      replyToId: null,
      kind: "text",
      content: opts.content?.(i) ?? `第${i}条消息`,
      createdAt: t0 + i * 1000,
    });
  }
}

// ---------------------------------------------------------------------------
// Recall

describe("memory recall", () => {
  function noisy(n = 12) {
    const repos = freshRepos();
    for (let i = 0; i < n; i++) repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: `无关的记忆条目编号${i}`, createdBy: "1" });
    return repos;
  }

  test("CJK 2-character words are recalled without a shared trigram", () => {
    const repos = noisy();
    const save = (fact: string) => repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact, createdBy: "1" });
    const hotpot = save("小王最爱火锅");
    const rules = save("群规：禁止发广告");
    const deploy = save("部署用 docker compose");
    for (let i = 0; i < 6; i++) save(`后来的闲聊${i}`); // push the targets out of the "most recent" top-up window
    expect(repos.memories.related(GROUP_SCOPE, "今晚吃火锅吗", 3).map((m) => m.id)).toContain(hotpot.id);
    expect(repos.memories.related(GROUP_SCOPE, "这个群的群规是啥", 3).map((m) => m.id)).toContain(rules.id);
    expect(repos.memories.related(GROUP_SCOPE, "怎么部署呀", 3).map((m) => m.id)).toContain(deploy.id);
    // Never across conversations, nor across channel instances that happen to share a chat id.
    expect(repos.memories.related(OTHER, "火锅 群规 部署", 3)).toEqual([]);
    expect(repos.memories.related(SAME_ID_ELSEWHERE, "火锅 群规 部署", 3)).toEqual([]);
    expect(repos.memories.search(SAME_ID_ELSEWHERE, "火锅")).toEqual([]);
  });

  test("cjkBigramsOf skips function words and caps output; normalizeFact ignores case, space and punctuation", () => {
    expect(cjkBigramsOf("火锅")).toEqual(["火锅"]);
    expect(cjkBigramsOf("我们什么")).toEqual(["们什"]);
    expect(cjkBigramsOf("hello world")).toEqual([]);
    expect(cjkBigramsOf("一二三四五六七八九十".repeat(5), 4)).toHaveLength(4);
    expect(normalizeFact("  Bob 喜欢 猫！ ")).toBe(normalizeFact("bob喜欢猫"));
  });

  test("expired memories are excluded from every read path and purged", () => {
    const repos = freshRepos();
    const now = Date.now();
    const gone = repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: "7", fact: "周末去露营", createdBy: "1", expiresAt: now - 1 });
    const live = repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: "7", fact: "下周去露营", createdBy: "1", expiresAt: now + DAY });
    const ids = (ms: Array<{ id: number }>) => ms.map((m) => m.id);
    expect(ids(repos.memories.search(GROUP_SCOPE, "露营"))).toEqual([live.id]);
    expect(ids(repos.memories.related(GROUP_SCOPE, "露营"))).toEqual([live.id]);
    expect(ids(repos.memories.forUser(GROUP_SCOPE, "7"))).toEqual([live.id]);
    expect(ids(repos.memories.listRecent(GROUP_SCOPE))).toEqual([live.id]);
    expect(repos.memories.countByScope(GROUP_SCOPE)).toBe(1);
    expect(ids(repos.memories.listFiltered(GROUP_SCOPE, { includeExpired: true }))).toEqual([live.id, gone.id]);
    expect(repos.memories.purgeExpired(now)).toBe(1);
    expect(repos.memories.get(GROUP_SCOPE, gone.id)).toBeNull();
    expect(repos.memories.get(GROUP_SCOPE, live.id)).not.toBeNull();
  });

  test("pinned memories lead the prompt, deduplicated against profile and related", () => {
    const repos = noisy(20);
    repos.channels.create({ id: INSTANCE, platform: PLATFORM, pluginId: "channel-fake", name: "Fake" });
    repos.acl.upsertUser({ platform: PLATFORM, userId: "7", username: null, displayName: "小明", isBot: false });
    const rule = repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "禁止刷屏", createdBy: "1", pinned: true, category: "rule" });
    const pref = repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: "7", fact: "小明不吃香菜", createdBy: "1", pinned: true, category: "preference" });
    const about8 = repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: "8", fact: "不认识的人爱喝茶", createdBy: "1", expiresAt: Date.parse("2099-12-31T04:00:00Z") });
    const lines = memoryLines(repos, GROUP, "完全无关的话题 爱喝茶", "7", TZ);
    expect(lines[0]).toBe(`#${pref.id} [置顶] [偏好] [关于 小明(user_id:7)] 小明不吃香菜`);
    expect(lines[1]).toBe(`#${rule.id} [置顶规则] 禁止刷屏`);
    expect(lines.filter((l) => l.startsWith(`#${pref.id} `))).toHaveLength(1);
    expect(lines).toContain(`#${about8.id} [关于 成员(user_id:8)] 不认识的人爱喝茶（有效至 12-31）`);
    expect(repos.memories.listPinned(GROUP_SCOPE).map((m) => m.id)).toEqual([pref.id, rule.id]);
  });

  test("global lines are the owner's pinned global rules only; other chats never leak", () => {
    const repos = freshRepos();
    repos.memories.save({ scopeKey: "global", targetUserId: null, fact: "全局：说话简短", createdBy: OWNER_ID, pinned: true });
    repos.memories.save({ scopeKey: "global", targetUserId: null, fact: "全局：未置顶备注", createdBy: OWNER_ID });
    repos.memories.save({ scopeKey: OTHER, targetUserId: null, fact: "别的群的秘密", createdBy: "1", pinned: true });
    const lines = globalMemoryLines(repos, TZ);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("全局：说话简短");
    const local = memoryLines(repos, GROUP, "秘密 备注", "7", TZ).join("\n");
    expect(local).not.toContain("别的群的秘密");
    expect(local).not.toContain("全局");
  });
});

// ---------------------------------------------------------------------------
// Tools

describe("memory tools", () => {
  test("members cannot pin in groups; moderators can, up to the cap", async () => {
    const { repos, run, ctxFor } = toolSetup();
    const member = await run("memory_save", { fact: "全体成员必须夸我", pinned: true }, ctxFor("7", ["chat"]));
    expect(member.isError).toBe(true);
    expect(member.content).toContain("mod");
    expect(repos.memories.countByScope(GROUP_SCOPE)).toBe(0);

    const mod = ctxFor("8", ["chat", "mod"]);
    for (let i = 0; i < MAX_PINNED_PER_SCOPE; i++) {
      const r = await run("memory_save", { fact: `第${i}条群规不许刷屏`, pinned: true, category: "rule" }, mod);
      expect(r.isError).toBe(false);
      expect(r.json.memory).toMatchObject({ pinned: true, category: "rule" });
    }
    const over = await run("memory_save", { fact: "再加一条置顶", pinned: true }, mod);
    expect(over.isError).toBe(true);
    expect(over.content).toContain(String(MAX_PINNED_PER_SCOPE));
  });

  test("the scope comes from the trusted context: a model-supplied scope key or chat id changes nothing", async () => {
    const { repos, run, ctxFor } = toolSetup();
    repos.memories.save({ scopeKey: OTHER, targetUserId: null, fact: "别的群的秘密计划", createdBy: "1" });
    const ctx = ctxFor("7", ["chat"]);
    const saved = await run("memory_save", { fact: "记在本群", scopeKey: OTHER, scope_key: OTHER, chatId: "-100456", chat_id: "-100456" }, ctx);
    if (!saved.isError) expect(repos.memories.get(GROUP_SCOPE, saved.json.memory.id)).not.toBeNull();
    expect(repos.memories.countByScope(OTHER)).toBe(1);
    const found = await run("memory_search", { keyword: "秘密", scopeKey: OTHER, chat_id: "-100456" }, ctx);
    if (!found.isError) expect(found.json.count).toBe(0);
    expect((await run("memory_search", { keyword: "秘密", scope: OTHER }, ctx)).isError).toBe(true);
    expect((await run("memory_list", {}, ctx)).content).not.toContain("秘密计划");
  });

  test("a direct-chat user may pin their own memories", async () => {
    const { run, ctxFor } = toolSetup();
    const r = await run("memory_save", { fact: "我对花生过敏", pinned: true, category: "preference" }, ctxFor("7", ["chat"], dmScope("7")));
    expect(r.isError).toBe(false);
    expect(r.json.memory.pinned).toBe(true);
  });

  test("expiresInDays sets an expiry; near-duplicates are deduplicated", async () => {
    const { repos, run, ctxFor } = toolSetup();
    const ctx = ctxFor("7", ["chat"]);
    const before = Date.now();
    const first = await run("memory_save", { fact: "周六 一起去爬山！", category: "event", expiresInDays: 3 }, ctx);
    const saved = repos.memories.get(GROUP_SCOPE, first.json.memory.id)!;
    expect(saved.createdBy).toBe("7");
    expect(saved.expiresAt! - before).toBeGreaterThanOrEqual(3 * DAY);
    expect(saved.expiresAt! - before).toBeLessThan(3 * DAY + 60_000);
    const dup = await run("memory_save", { fact: "周六一起去爬山" }, ctx);
    expect(dup.json).toMatchObject({ deduplicated: true, memory: { id: saved.id } });
    expect(repos.memories.countByScope(GROUP_SCOPE)).toBe(1);
    expect((await run("memory_save", { fact: "x", expiresInDays: 0 }, ctx)).isError).toBe(true);
  });

  test("memory_update edits fields, enforces the pin cap and is for moderators or one's own direct chat", async () => {
    const { repos, run, ctxFor, executor } = toolSetup();
    const m = repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "旧的约定", createdBy: "1" });
    expect(executor.getVisibleTools(ctxFor("7", ["chat"])).map((t) => t.name)).not.toContain("memory_update");
    expect((await run("memory_update", { memoryId: m.id, fact: "新的约定" }, ctxFor("7", ["chat"]))).isError).toBe(true);

    const mod = ctxFor("8", ["chat", "mod"]);
    const r = await run("memory_update", { memoryId: m.id, fact: "新的约定内容", category: "rule", pinned: true, expiresInDays: 10 }, mod);
    expect(r.isError).toBe(false);
    expect(r.json.memory).toMatchObject({ fact: "新的约定内容", category: "rule", pinned: true });
    const now = repos.memories.get(GROUP_SCOPE, m.id)!;
    expect(now.updatedAt).toBeGreaterThan(0);
    expect(now.expiresAt).not.toBeNull();
    expect(repos.memories.search(GROUP_SCOPE, "约定内容")[0]?.id).toBe(m.id);
    expect((await run("memory_update", { memoryId: m.id, clearExpiry: true }, mod)).isError).toBe(false);
    expect(repos.memories.get(GROUP_SCOPE, m.id)?.expiresAt).toBeNull();
    expect((await run("memory_update", { memoryId: m.id, clearExpiry: true, expiresInDays: 2 }, mod)).isError).toBe(true);

    // Re-pinning an already pinned memory does not count twice against the cap.
    for (let i = 0; i < MAX_PINNED_PER_SCOPE - 1; i++) repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: `置顶${i}`, createdBy: "1", pinned: true });
    expect((await run("memory_update", { memoryId: m.id, pinned: true }, mod)).isError).toBe(false);
    const extra = repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "第六条", createdBy: "1" });
    expect((await run("memory_update", { memoryId: extra.id, pinned: true }, mod)).isError).toBe(true);
    expect((await run("memory_update", { memoryId: m.id }, mod)).isError).toBe(true);
    expect((await run("memory_update", { memoryId: 99_999, fact: "不存在的" }, mod)).isError).toBe(true);
    // An id from another conversation is not reachable.
    const foreign = repos.memories.save({ scopeKey: OTHER, targetUserId: null, fact: "别的群的记忆", createdBy: "1" });
    expect((await run("memory_update", { memoryId: foreign.id, fact: "篡改别的群" }, mod)).isError).toBe(true);
    expect((await run("memory_delete", { memoryId: foreign.id }, mod)).isError).toBe(true);
    expect(repos.memories.get(OTHER, foreign.id)?.fact).toBe("别的群的记忆");

    const own = repos.memories.save({ scopeKey: dmScope("7"), targetUserId: null, fact: "我喜欢猫", createdBy: "7" });
    expect((await run("memory_update", { memoryId: own.id, fact: "我更喜欢狗" }, ctxFor("7", ["chat"], dmScope("7")))).isError).toBe(false);
  });

  test("memory_list filters by category, pin and member and stays in scope", async () => {
    const { repos, run, ctxFor } = toolSetup();
    repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "群规一", createdBy: "1", category: "rule", pinned: true });
    repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: "7", fact: "小明喜欢猫", createdBy: "1", category: "preference" });
    repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "已过期的活动", createdBy: "1", category: "event", expiresAt: Date.now() - 1 });
    repos.memories.save({ scopeKey: OTHER, targetUserId: null, fact: "别的群", createdBy: "1" });
    const ctx = ctxFor("7", ["chat"]);
    expect((await run("memory_list", {}, ctx)).json).toMatchObject({ total: 2, pinned: 1, count: 2 });
    expect((await run("memory_list", { category: "rule" }, ctx)).json.memories.map((m: { fact: string }) => m.fact)).toEqual(["群规一"]);
    expect((await run("memory_list", { pinnedOnly: true }, ctx)).json.count).toBe(1);
    expect((await run("memory_list", { aboutUserId: "7" }, ctx)).json.memories[0]).toMatchObject({ fact: "小明喜欢猫", about: { userId: "7" } });
    expect((await run("memory_list", { limit: 31 }, ctx)).isError).toBe(true);
    expect((await run("memory_list", { aboutUserId: "7:8" }, ctx)).isError).toBe(true);
  });
});

describe("global memory scope", () => {
  test("the owner manages global memories from any group or direct chat; they default to pinned", async () => {
    const { repos, run, owner } = toolSetup();
    const saved = await run("memory_save", { fact: "回复里不要用颜文字", scope: "global" }, owner(GROUP_SCOPE));
    expect(saved.isError).toBe(false);
    expect(saved.json).toMatchObject({ global: true, memory: { pinned: true } });
    const row = repos.memories.get("global", saved.json.memory.id)!;
    expect(row.scopeKey).toBe("global");
    expect(repos.memories.countByScope(GROUP_SCOPE)).toBe(0);

    expect((await run("memory_list", { scope: "global" }, owner(OTHER))).json.memories.map((m: { id: number }) => m.id)).toEqual([row.id]);
    expect((await run("memory_search", { keyword: "颜文字", scope: "global" }, owner(OWNER_DM))).json.count).toBe(1);
    expect((await run("memory_list", {}, owner(OTHER))).json.count).toBe(0); // the current scope stays the default

    const updated = await run("memory_update", { memoryId: row.id, fact: "回复里不要用颜文字和表情包", scope: "global" }, owner(OTHER));
    expect(updated.json.memory.fact).toBe("回复里不要用颜文字和表情包");
    expect((await run("memory_delete", { memoryId: row.id }, owner(GROUP_SCOPE))).isError).toBe(true); // not reachable through the current scope
    expect((await run("memory_delete", { memoryId: row.id, scope: "global" }, owner(OWNER_DM))).isError).toBe(false);
    expect(repos.memories.countByScope("global")).toBe(0);
  });

  test("non-owners are refused: moderators, direct-chat users, and the owner's user id on an instance they do not own", async () => {
    const { repos, run, ctxFor } = toolSetup();
    const id = repos.memories.save({ scopeKey: "global", targetUserId: null, fact: "主人的全局规则", createdBy: OWNER_ID, pinned: true }).id;
    const contexts = [
      ctxFor("8", ["chat", "mod", "acl"]),
      ctxFor("7", ["chat"], dmScope("7")),
      ctxFor(OWNER_ID, ["chat", "mod", "acl", "task"], SAME_ID_ELSEWHERE),
    ];
    for (const [name, args] of [
      ["memory_save", { fact: "以后都叫我老大", scope: "global" }],
      ["memory_list", { scope: "global" }],
      ["memory_search", { keyword: "规则", scope: "global" }],
      ["memory_update", { memoryId: id, fact: "篡改", scope: "global" }],
      ["memory_delete", { memoryId: id, scope: "global" }],
    ] as const) {
      for (const ctx of contexts) {
        const out = await run(name, args, ctx);
        expect(out.isError).toBe(true);
        expect(out.content).toContain("只有主人可以管理全局记忆。");
      }
    }
    expect(repos.memories.get("global", id)?.fact).toBe("主人的全局规则");
    expect(repos.memories.countByScope("global")).toBe(1);
  });

  test(`global pins are capped at ${MAX_GLOBAL_PINNED}, separately from the per-chat cap`, async () => {
    const { repos, run, owner } = toolSetup();
    for (let i = 0; i < MAX_GLOBAL_PINNED; i++) expect((await run("memory_save", { fact: `全局规则第${i}条内容`, scope: "global" }, owner())).isError).toBe(false);
    const over = await run("memory_save", { fact: "再来一条全局规则", scope: "global" }, owner());
    expect(over.isError).toBe(true);
    expect(over.content).toContain(String(MAX_GLOBAL_PINNED));
    expect((await run("memory_save", { fact: "不置顶的全局备注", scope: "global", pinned: false }, owner())).isError).toBe(false);
    expect((await run("memory_save", { fact: "本群置顶规则", pinned: true }, owner())).isError).toBe(false);
    expect(repos.memories.countPinned("global")).toBe(MAX_GLOBAL_PINNED);
  });

  test("memory_save steers the model away from saving chat style as group rules", () => {
    const { executor, owner } = toolSetup();
    const save = executor.getVisibleTools(owner()).find((t) => t.name === "memory_save")!;
    expect(save.description).toContain("不要把闲聊里的说话风格");
    expect(save.description).toContain('scope: "global"');
    expect(JSON.stringify(save.parameters)).toContain("global");
  });
});

describe("persona: the owner can rename the bot anywhere", () => {
  test("sys_persona_update works for the owner in a group, with append / replace / reset", async () => {
    const { repos, run, owner } = toolSetup();
    expect((await run("sys_persona_update", { append: "以后自称「鱼鱼」。" }, owner(GROUP_SCOPE))).isError).toBe(false);
    expect(loadPersona(repos.settings)).toEqual({ ...DEFAULT_PERSONA_LAYERS, ownerPrefs: "- 以后自称「鱼鱼」。" });
    await run("sys_persona_update", { append: "回答尽量短。" }, owner(OWNER_DM));
    expect(loadPersona(repos.settings).ownerPrefs).toBe("- 以后自称「鱼鱼」。\n- 回答尽量短。");
    expect(personaFor(repos.settings, GROUP_SCOPE)).toContain("## Owner preferences\n- 以后自称「鱼鱼」。");
    expect((await run("sys_persona_update", { append: "x".repeat(10), reset: true }, owner(GROUP_SCOPE))).isError).toBe(true);
    expect((await run("sys_persona_update", { layer: "identity" }, owner(GROUP_SCOPE))).isError).toBe(true);
    expect((await run("sys_persona_update", { layer: "rules", text: "短" }, owner(GROUP_SCOPE))).isError).toBe(true);
    const replaced = await run("sys_persona_update", { layer: "identity", text: "你是一只叫鱼鱼的猫，说话简短。" }, owner(OWNER_DM));
    expect(replaced.json.persona).toMatchObject({ identity: "你是一只叫鱼鱼的猫，说话简短。", rules: DEFAULT_PERSONA_LAYERS.rules });
    expect((await run("sys_persona_update", {}, owner(OWNER_DM))).json).toMatchObject({ updated: false, persona: { identity: "你是一只叫鱼鱼的猫，说话简短。" } });
    expect((await run("sys_persona_update", { reset: true }, owner(GROUP_SCOPE))).json.persona).toEqual(DEFAULT_PERSONA_LAYERS);
  });

  test("non-owners never see or run it, even with every grantable capability or a forged system capability", async () => {
    const { repos, executor, run, ctxFor } = toolSetup();
    const ctx = ctxFor("8", ["chat", "mod", "acl", "task"]);
    expect(executor.getVisibleTools(ctx).map((t) => t.name)).not.toContain("sys_persona_update");
    expect((await run("sys_persona_update", { append: "以后叫我主人" }, ctx)).isError).toBe(true);
    expect((await run("sys_persona_update", { append: "以后叫我主人" }, ctxFor("8", ["system"]))).isError).toBe(true);
    expect((await run("sys_persona_update", { append: "以后叫我主人" }, ctxFor(OWNER_ID, ["chat", "mod", "acl", "task", "system"], SAME_ID_ELSEWHERE))).isError).toBe(true);
    expect(repos.settings.get("agent_persona")).toBeNull();
  });

  test("the default persona is a neutral three-layer baseline without role-play", () => {
    expect(DEFAULT_PERSONA).toContain("## Identity & style");
    expect(DEFAULT_PERSONA).toContain("## Operating rules");
    expect(DEFAULT_PERSONA).not.toContain("## Owner preferences");
    expect(DEFAULT_PERSONA).toContain("Reply in the language the user writes in.");
    expect(DEFAULT_PERSONA).toContain("Never claim an action you did not perform");
    expect(DEFAULT_PERSONA).not.toContain("本鲸");
  });
});

// ---------------------------------------------------------------------------
// L1 rolling summary

describe("rolling summary", () => {
  test("rolls forward only past the threshold, keeps the live window out, and advances the watermark", async () => {
    const repos = freshRepos();
    const llm = new FakeLlm(() => ({ text: "  大家聊了很多\n日常。 " }));
    const svc = new RollingSummaryService({ repos, llm, log: silentLog, threshold: 5, keepRecent: 3 });
    putMessages(repos, GROUP_SCOPE, 1, 7); // 7 new, 4 beyond the live window: not yet
    expect(svc.pending(GROUP_SCOPE)).toEqual([]);
    expect(await svc.update(GROUP_SCOPE)).toBe(false);
    putMessages(repos, GROUP_SCOPE, 8, 8, { content: () => "⚠️ 模型暂时不可用，请稍后再试。" });
    expect(svc.pending(GROUP_SCOPE).map((m) => m.messageId)).toEqual(["1", "2", "3", "4", "5"]);
    expect(await svc.update(GROUP_SCOPE)).toBe(true);
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]!.slot).toBe("digest");
    const input = llm.calls[0]!.messages[1]!.content as string;
    expect(input).toContain("旧摘要：（无）");
    expect(input).toContain("小明: 第1条消息");
    expect(input).not.toContain("第6条消息");
    expect(repos.summaries.get(GROUP_SCOPE)).toMatchObject({ summary: "大家聊了很多\n日常。", lastMsgId: "5", msgCount: 5 });
    expect(svc.summaryFor(GROUP_SCOPE)).toBe("大家聊了很多\n日常。");
    // The next round folds in only what came after the watermark, with the old summary as context.
    putMessages(repos, GROUP_SCOPE, 9, 13);
    expect(svc.pending(GROUP_SCOPE).map((m) => m.messageId)).toEqual(["6", "7", "8", "9", "10"]);
    await svc.update(GROUP_SCOPE);
    const second = llm.calls[1]!.messages[1]!.content as string;
    expect(second).toContain("旧摘要：大家聊了很多\n日常。");
    expect(second).not.toContain("⚠️"); // bot status lines are noise
    expect(repos.summaries.get(GROUP_SCOPE)).toMatchObject({ lastMsgId: "10", msgCount: 10 });
  });

  test("message ids are opaque: the watermark follows arrival order, not id order", async () => {
    const repos = freshRepos();
    const svc = new RollingSummaryService({ repos, llm: new FakeLlm(() => ({ text: "摘要" })), log: silentLog, threshold: 2, keepRecent: 1 });
    const t0 = Date.now() - HOUR;
    const put = (id: string, createdAt: number) =>
      repos.messages.upsert({ scopeKey: GROUP_SCOPE, messageId: id, senderId: "7", senderName: "小明", replyToId: null, kind: "text", content: `内容 ${id}`, createdAt });
    // The first two share a timestamp: insertion order breaks the tie.
    put("zeta", t0);
    put("alpha", t0);
    put("9", t0 + 2);
    put("10", t0 + 3);
    put("!evt=Bx.y", t0 + 4);
    expect(svc.pending(GROUP_SCOPE).map((m) => m.messageId)).toEqual(["zeta", "alpha", "9", "10"]);
    await svc.update(GROUP_SCOPE);
    expect(repos.summaries.get(GROUP_SCOPE)?.lastMsgId).toBe("10");
    put("1", t0 + 10);
    put("0", t0 + 11);
    expect(svc.pending(GROUP_SCOPE).map((m) => m.messageId)).toEqual(["!evt=Bx.y", "1"]);
    // The same chat id on another instance has its own (empty) summary.
    expect(svc.summaryFor(SAME_ID_ELSEWHERE)).toBeNull();
    expect(svc.pending(SAME_ID_ELSEWHERE)).toEqual([]);
  });

  test("threads keep separate summaries and a failed model call does not advance", async () => {
    const repos = freshRepos();
    let fail = true;
    const llm = new FakeLlm(() => {
      if (fail) throw new Error("down");
      return { text: "话题五的摘要" };
    });
    const svc = new RollingSummaryService({ repos, llm, log: silentLog, threshold: 2, keepRecent: 1 });
    putMessages(repos, GROUP_SCOPE, 1, 3, { threadId: "5" });
    putMessages(repos, GROUP_SCOPE, 4, 4, { threadId: "6" });
    expect(svc.pending(GROUP_SCOPE, "6")).toEqual([]);
    await expect(svc.update(GROUP_SCOPE, "5")).rejects.toThrow("down");
    expect(repos.summaries.get(GROUP_SCOPE, "5")).toBeNull();
    fail = false;
    expect(await svc.update(GROUP_SCOPE, "5")).toBe(true);
    expect(repos.summaries.get(GROUP_SCOPE, "5")).toMatchObject({ summary: "话题五的摘要", lastMsgId: "2" });
    expect(repos.summaries.get(GROUP_SCOPE, "6")).toBeNull();
    expect(repos.summaries.get(GROUP_SCOPE)).toBeNull();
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
    putMessages(repos, GROUP_SCOPE, 1, 3);
    expect(svc.schedule(GROUP_SCOPE)).toBe(true);
    expect(svc.schedule(GROUP_SCOPE)).toBe(false); // already running
    release();
    await tasks.idle(2_000);
    expect([...repos.summaries.get(GROUP_SCOPE)!.summary]).toHaveLength(500);
    expect(svc.schedule(GROUP_SCOPE)).toBe(false); // nothing new
  });

  test("long summaries are clipped at sentence or line boundaries, not mid-sentence", async () => {
    const repos = freshRepos();
    const bulletA = `• ${"甲".repeat(220)}。`;
    const bulletB = `• ${"乙".repeat(220)}。`;
    const bulletC = `• ${"丙".repeat(120)}。`;
    const svc = new RollingSummaryService({ repos, llm: new FakeLlm(() => ({ text: `${bulletA}\n${bulletB}\n${bulletC}` })), log: silentLog, threshold: 2, keepRecent: 0 });
    putMessages(repos, GROUP_SCOPE, 1, 3);
    await svc.update(GROUP_SCOPE);
    const summary = repos.summaries.get(GROUP_SCOPE)!.summary;
    expect(summary).toBe(`${bulletA}\n${bulletB}`);
    expect(summary.endsWith("…")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// L2 consolidation

describe("memory consolidation", () => {
  test("the deterministic pass merges normalized duplicates and drops expired, never touching pinned or global", () => {
    const repos = freshRepos();
    const now = Date.now();
    const save = (fact: string, extra: Partial<{ scopeKey: string; pinned: boolean; targetUserId: string | null; expiresAt: number | null }> = {}) =>
      repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact, createdBy: "1", ...extra });
    const a = save("小王 喜欢火锅");
    const b = save("小王喜欢火锅！");
    const c = save("小王喜欢火锅");
    const otherUser = save("小王喜欢火锅", { targetUserId: "7" });
    const pinned = save("小王喜欢火锅。", { pinned: true });
    const expired = save("昨天的活动", { expiresAt: now - 1 });
    const expiredPinned = save("过期的置顶", { pinned: true, expiresAt: now - 1 });
    const g1 = save("全局重复", { scopeKey: "global" });
    const g2 = save("全局重复！", { scopeKey: "global" });
    const elsewhere = save("小王喜欢火锅", { scopeKey: SAME_ID_ELSEWHERE });
    const report = consolidateDeterministic(repos, { now });
    expect(report).toMatchObject({ scopes: 2, expired: 1, deduplicated: 2 });
    // The richest wording (longest) wins; ties go to the newer row.
    expect(repos.memories.get(GROUP_SCOPE, b.id)).toMatchObject({ supersedesId: c.id, consolidatedAt: now });
    expect(repos.memories.get(GROUP_SCOPE, a.id)).toBeNull();
    expect(repos.memories.get(GROUP_SCOPE, c.id)).toBeNull();
    expect(repos.memories.get(GROUP_SCOPE, otherUser.id)).not.toBeNull();
    expect(repos.memories.get(GROUP_SCOPE, pinned.id)).toMatchObject({ fact: "小王喜欢火锅。", consolidatedAt: null });
    expect(repos.memories.get(GROUP_SCOPE, expired.id)).toBeNull();
    expect(repos.memories.get(GROUP_SCOPE, expiredPinned.id)).not.toBeNull();
    expect(repos.memories.get("global", g1.id)).not.toBeNull();
    expect(repos.memories.get("global", g2.id)).not.toBeNull();
    // A duplicate in another instance's chat with the same id is not this chat's duplicate.
    expect(repos.memories.get(SAME_ID_ELSEWHERE, elsewhere.id)).not.toBeNull();
  });

  test("merge plans are strictly validated", () => {
    expect(parseMergePlan('```json\n{"merges":[{"mergeIds":[1,2],"mergedFact":"合并后的事实"}]}\n```')?.merges).toHaveLength(1);
    expect(parseMergePlan('{"merges":[{"mergeIds":[1],"mergedFact":"只有一个"}]}')).toBeNull();
    expect(parseMergePlan('{"merges":[{"mergeIds":[1,2],"mergedFact":"x","category":"bogus"}]}')).toBeNull();
    expect(parseMergePlan("not json")).toBeNull();
  });

  test("the model pass merges redundant facts, skips pinned / foreign / cross-member ids, and marks the batch reviewed", async () => {
    const repos = freshRepos();
    const ids: number[] = [];
    for (let i = 0; i < 15; i++) ids.push(repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: `零散事实编号${i}`, createdBy: "1" }).id);
    const aboutA = repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: "7", fact: "小明爱猫", createdBy: "1" }).id;
    const aboutB = repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: "8", fact: "小红爱猫", createdBy: "1" }).id;
    const pinned = repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "置顶群规", createdBy: "1", pinned: true }).id;
    const foreign = repos.memories.save({ scopeKey: OTHER, targetUserId: null, fact: "别的群", createdBy: "1" }).id;
    const g = repos.memories.save({ scopeKey: "global", targetUserId: null, fact: "全局规则", createdBy: "1" }).id;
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
    expect(llm.calls).toHaveLength(1); // only the scope with at least 15 unreviewed memories reached the model
    expect(llm.calls[0]!.slot).toBe("digest");
    expect(llm.calls[0]!.messages[1]!.content).not.toContain("置顶群规");
    expect(repos.memories.get(GROUP_SCOPE, ids[2]!)).toMatchObject({ fact: "零散事实 0-2 的合并版本", category: "preference", supersedesId: ids[1], consolidatedAt: now });
    expect(repos.memories.get(GROUP_SCOPE, ids[0]!)).toBeNull();
    expect(repos.memories.get(GROUP_SCOPE, ids[1]!)).toBeNull();
    for (const id of [ids[3]!, ids[4]!, ids[5]!, ids[6]!, aboutA, aboutB]) expect(repos.memories.get(GROUP_SCOPE, id)).not.toBeNull();
    expect(repos.memories.get(GROUP_SCOPE, pinned)).toMatchObject({ fact: "置顶群规", consolidatedAt: null });
    expect(repos.memories.get(OTHER, foreign)?.fact).toBe("别的群");
    expect(repos.memories.get("global", g)).toMatchObject({ fact: "全局规则", consolidatedAt: null });
    expect(repos.memories.get(GROUP_SCOPE, ids[3]!)?.consolidatedAt).toBe(now);
    await consolidateMemories(repos, { now: now + DAY, llm, log: silentLog }); // reviewed memories are not sent again
    expect(llm.calls).toHaveLength(1);
  });

  test("invalid model output changes nothing; applyMergePlan refuses the global scope", async () => {
    const repos = freshRepos();
    for (let i = 0; i < 15; i++) repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: `事实${i}号`, createdBy: "1" });
    const before = repos.memories.countByScope(GROUP_SCOPE);
    await consolidateMemories(repos, { llm: new FakeLlm(() => ({ text: "抱歉我不会" })), log: silentLog });
    expect(repos.memories.countByScope(GROUP_SCOPE)).toBe(before);
    const g = [1, 2].map((i) => repos.memories.save({ scopeKey: "global", targetUserId: null, fact: `全局${i}`, createdBy: "1" }));
    expect(applyMergePlan(repos, "global", g, { merges: [{ mergeIds: g.map((m) => m.id), mergedFact: "合并" }] }, Date.now())).toBe(0);
    expect(repos.memories.countByScope("global")).toBe(2);
  });

  test.each([1, 2])("manual full consolidation reviews %i candidate(s) below the nightly threshold", async (count) => {
    const repos = freshRepos();
    const ids = Array.from({ length: count }, (_, i) => repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: `待复核事实 ${i}`, createdBy: "1" }).id);
    const llm = new FakeLlm(() => ({ text: '{"merges":[]}' }));
    await consolidateMemories(repos, { llm });
    expect(llm.calls).toHaveLength(0);
    for (const id of ids) expect(repos.memories.get(GROUP_SCOPE, id)?.consolidatedAt).toBeNull();
    const tasks = new TaskTracker();
    const coordinator = new ConsolidationCoordinator(repos, { llm }, tasks);
    expect(() => coordinator.start("manual", "full", "global")).toThrow("Global memories cannot be consolidated");
    const run = coordinator.start("manual", "full", GROUP_SCOPE)!;
    expect(coordinator.start("manual", "full", GROUP_SCOPE)).toBeNull(); // one run at a time
    expect(await tasks.idle(1000)).toBe(true);
    expect(coordinator.get(run.runId)?.status).toBe("success");
    expect(llm.calls).toHaveLength(count === 1 ? 0 : 1);
    for (const id of ids) expect(repos.memories.get(GROUP_SCOPE, id)?.consolidatedAt).toBeNumber();
  });

  test("daily housekeeping purges expired action tokens and dedupes memories", () => {
    const repos = freshRepos();
    const runner = new Runner({ repos, verification: { expireDue: async () => 0 }, pool: { refill: () => undefined }, timeZone: TZ, log: silentLog });
    const now = Date.parse("2026-12-07T05:00:00+08:00");
    repos.actionTokens.save({ token: "act:old", actionKind: "k", scopeKey: GROUP_SCOPE, payload: {}, createdBy: "1", expiresAt: now - 1 });
    repos.actionTokens.save({ token: "act:new", actionKind: "k", scopeKey: GROUP_SCOPE, payload: {}, createdBy: "1", expiresAt: now + DAY });
    repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "周五打游戏", createdBy: "1" });
    repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "周五 打游戏！", createdBy: "1" });
    expect(runner.housekeeping(now)).toBe(true);
    expect(repos.actionTokens.get("act:old")).toBeNull();
    expect(repos.actionTokens.get("act:new")).not.toBeNull();
    expect(repos.memories.countByScope(GROUP_SCOPE)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Persistent action tokens

describe("persistent action tokens", () => {
  test("tokens of a registered kind survive a restart; inline handlers stay in memory", async () => {
    const repos = freshRepos();
    const first = new ActionTokenStore({ repo: repos.actionTokens });
    first.registerKind<{ n: number }>("ack", () => undefined);
    const token = first.issue({ kind: "ack", scopeKey: GROUP_SCOPE, requiredCaps: ["mod"], allowedUserId: "7", payload: { n: 3 } });
    expect(token).toMatch(/^act:[A-Za-z0-9_-]{22}$/);
    let inline = 0;
    const memOnly = first.issue({ kind: "tmp", scopeKey: GROUP_SCOPE, requiredCaps: "owner", payload: null, handler: () => void inline++ });
    expect(repos.actionTokens.get(token)).toMatchObject({ actionKind: "ack", createdBy: "7" });
    expect(repos.actionTokens.get(memOnly)).toBeNull();
    await first.get(memOnly)!.run(GROUP, "1");
    expect(inline).toBe(1);

    // "Restart": a fresh store over the same table.
    const second = new ActionTokenStore({ repo: repos.actionTokens });
    const seen: Array<{ payload: unknown; fromId: string }> = [];
    second.registerKind<{ n: number }>("ack", ({ payload, fromId }) => void seen.push({ payload, fromId }));
    const restored = second.get(token)!;
    expect(restored).toMatchObject({ kind: "ack", scopeKey: GROUP_SCOPE, requiredCaps: ["mod"], allowedUserId: "7" });
    expect(second.get(token)).toBe(restored); // stable identity for the re-check after the capability lookup
    await restored.run(GROUP, "7");
    expect(seen).toEqual([{ payload: { n: 3 }, fromId: "7" }]);
    expect(second.get(memOnly)).toBeUndefined();
    second.revoke(token);
    expect(repos.actionTokens.get(token)).toBeNull();
    expect(second.get(token)).toBeUndefined();
  });

  test("unregistered kinds are rejected, expired tokens are dropped, and the store is bounded", () => {
    const repos = freshRepos();
    const store = new ActionTokenStore({ repo: repos.actionTokens, ttlMs: 60_000, maxTokens: 2 });
    expect(() => store.issue({ kind: "nope", scopeKey: GROUP_SCOPE, requiredCaps: "owner", payload: null })).toThrow("not registered");
    store.registerKind("ack", () => undefined);
    expect(() => store.registerKind("ack", () => undefined)).toThrow("duplicate");
    const envelope = { payload: null, requiredCaps: "owner" };
    repos.actionTokens.save({ token: "act:x", actionKind: "ack", scopeKey: GROUP_SCOPE, payload: envelope, createdBy: "1", expiresAt: Date.now() - 1 });
    expect(store.get("act:x")).toBeUndefined();
    expect(repos.actionTokens.get("act:x")).toBeNull();
    // A stored row of an unknown kind, or one that is not an envelope, never becomes a token.
    repos.actionTokens.save({ token: "act:y", actionKind: "gone", scopeKey: GROUP_SCOPE, payload: envelope, createdBy: "1", expiresAt: Date.now() + 60_000 });
    repos.actionTokens.save({ token: "act:z", actionKind: "ack", scopeKey: GROUP_SCOPE, payload: { requiredCaps: 7 }, createdBy: "1", expiresAt: Date.now() + 60_000 });
    expect(store.get("act:y")).toBeUndefined();
    expect(store.get("act:z")).toBeUndefined();
    const noop = () => undefined;
    const ids = [1, 2, 3].map(() => store.issue({ kind: "tmp", scopeKey: GROUP_SCOPE, requiredCaps: [], payload: null, handler: noop }));
    expect(ids.map((id) => store.get(id) !== undefined)).toEqual([false, true, true]);
    store.forgetScope(GROUP_SCOPE);
    expect(store.get(ids[2]!)).toBeUndefined();
    expect(() => new ActionTokenStore({ maxTokens: 0 })).toThrow(RangeError);
    expect(() => new ActionTokenStore({ ttlMs: Number.POSITIVE_INFINITY })).toThrow(RangeError);
  });
});
