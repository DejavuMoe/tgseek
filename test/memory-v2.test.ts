import { describe, expect, test } from "bun:test";
import { Bot } from "grammy";
import type { Message, Update } from "grammy/types";
import {
  buildChatPrompt,
  compactTime,
  createChatHandler,
  formatHistoryLine,
  gapMarker,
  memoryLines,
  type PromptInput,
} from "../src/bot/handlers/chat";
import { AdminCache, AuthService, dmGate } from "../src/bot/middlewares/auth";
import { recorder } from "../src/bot/middlewares/recorder";
import type { AppConfig } from "../src/config";
import { openDatabase } from "../src/db/client";
import { currentSchemaVersion, LATEST_SCHEMA_VERSION, MIGRATIONS, migrate } from "../src/db/migrations";
import { createRepos } from "../src/db/repo";
import { cjkBigramsOf, normalizeFact } from "../src/db/repo/memories";
import type { StoredMessage } from "../src/db/repo/messages";
import type { LlmRegistry } from "../src/llm/registry";
import { scopeForChat, type Capability, type Scope } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import { MAX_PINNED_PER_SCOPE } from "../src/tools/memory";
import type { ToolContext } from "../src/tools/types";
import { TaskTracker } from "../src/util/tasks";
import { BOT, FakeApi, FakeLlm, freshRepos, GROUP_ID, makePort, makeServices, OWNER_ID, silentLog } from "./helpers";

const TZ = "Asia/Shanghai";
const GROUP: Scope = scopeForChat({ id: GROUP_ID, type: "supergroup" });
const DAY = 86_400_000;
const HOUR = 3_600_000;

// ---------------------------------------------------------------------------
// Schema

describe("v6 migration (smart memory + threads)", () => {
  test("a v4 database upgrades in place and keeps its rows and FTS index", () => {
    const db = openDatabase(":memory:");
    for (const m of MIGRATIONS.filter((m) => m.version <= 4)) db.run(m.sql);
    db.run("PRAGMA user_version = 4");
    db.run(
      `INSERT INTO memories (scope_key, target_user_id, fact, created_by, created_at) VALUES ('chat:-1', NULL, '老群友都爱吃火锅和烧烤', 1, 5)`,
    );
    db.run(
      `INSERT INTO messages (chat_id, msg_id, sender_id, sender_name, reply_to_msg_id, kind, content, created_at)
       VALUES (-1, 1, 7, 'x', NULL, 'text', 'old', 1)`,
    );
    expect(migrate(db)).toEqual({ from: 4, to: LATEST_SCHEMA_VERSION });
    expect(currentSchemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    const repos = createRepos(db);
    const [old] = repos.memories.listRecent("chat:-1");
    expect(old).toMatchObject({ fact: "老群友都爱吃火锅和烧烤", category: "fact", pinned: false, expiresAt: null, updatedAt: 0 });
    expect(repos.memories.search("chat:-1", "吃火锅")[0]?.id).toBe(old!.id);
    expect(repos.messages.get(-1, 1)).toMatchObject({ content: "old", threadId: null });
    const idx = db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all()
      .map((r) => r.name);
    expect(idx).toContain("idx_memories_scope_pinned");
    expect(idx).toContain("idx_messages_chat_thread_time");
    // Idempotent on restart.
    expect(migrate(db)).toEqual({ from: LATEST_SCHEMA_VERSION, to: LATEST_SCHEMA_VERSION });
  });

  test("update() keeps the FTS index in sync", () => {
    const repos = freshRepos();
    const m = repos.memories.save({ scopeKey: GROUP.key, targetUserId: null, fact: "周五晚上一起打游戏", createdBy: 1 });
    const u = repos.memories.update(GROUP.key, m.id, { fact: "周六下午一起爬山", category: "event", updatedAt: 42 });
    expect(u).toMatchObject({ fact: "周六下午一起爬山", category: "event", updatedAt: 42 });
    expect(repos.memories.search(GROUP.key, "打游戏")).toEqual([]);
    expect(repos.memories.search(GROUP.key, "一起爬山")[0]?.id).toBe(m.id);
    expect(repos.memories.update("chat:-1", m.id, { fact: "跨群篡改" })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Recall

describe("memory recall v2", () => {
  function noisy(n = 12) {
    const repos = freshRepos();
    for (let i = 0; i < n; i++) {
      repos.memories.save({ scopeKey: GROUP.key, targetUserId: null, fact: `无关的记忆条目编号${i}`, createdBy: 1 });
    }
    return repos;
  }

  test("CJK 2-character words are recalled without a shared trigram", () => {
    const repos = noisy();
    const hotpot = repos.memories.save({ scopeKey: GROUP.key, targetUserId: null, fact: "小王最爱火锅", createdBy: 1 });
    const rules = repos.memories.save({ scopeKey: GROUP.key, targetUserId: null, fact: "群规：禁止发广告", createdBy: 1 });
    const deploy = repos.memories.save({ scopeKey: GROUP.key, targetUserId: null, fact: "部署用 docker compose", createdBy: 1 });
    // Push the targets out of the "most recent" top-up window.
    for (let i = 0; i < 6; i++) repos.memories.save({ scopeKey: GROUP.key, targetUserId: null, fact: `后来的闲聊${i}`, createdBy: 1 });
    expect(repos.memories.related(GROUP.key, "今晚吃火锅吗", 3).map((m) => m.id)).toContain(hotpot.id);
    expect(repos.memories.related(GROUP.key, "这个群的群规是啥", 3).map((m) => m.id)).toContain(rules.id);
    expect(repos.memories.related(GROUP.key, "怎么部署呀", 3).map((m) => m.id)).toContain(deploy.id);
    // Bigrams never cross scopes.
    expect(repos.memories.related("chat:-1", "火锅 群规 部署", 3)).toEqual([]);
  });

  test("cjkBigramsOf skips function words and caps output; normalizeFact ignores case/space/punct", () => {
    expect(cjkBigramsOf("火锅")).toEqual(["火锅"]);
    expect(cjkBigramsOf("我们什么")).toEqual(["们什"]);
    expect(cjkBigramsOf("hello world")).toEqual([]);
    expect(cjkBigramsOf("一二三四五六七八九十".repeat(5), 4).length).toBe(4);
    expect(normalizeFact("  Bob 喜欢 猫！ ")).toBe(normalizeFact("bob喜欢猫"));
  });

  test("expired memories are excluded from every read path and purged", () => {
    const repos = freshRepos();
    const now = Date.now();
    const gone = repos.memories.save({ scopeKey: GROUP.key, targetUserId: 7, fact: "周末去露营", createdBy: 1, expiresAt: now - 1 });
    const live = repos.memories.save({ scopeKey: GROUP.key, targetUserId: 7, fact: "下周去露营", createdBy: 1, expiresAt: now + DAY });
    const ids = (ms: Array<{ id: number }>) => ms.map((m) => m.id);
    expect(ids(repos.memories.search(GROUP.key, "露营"))).toEqual([live.id]);
    expect(ids(repos.memories.related(GROUP.key, "露营"))).toEqual([live.id]);
    expect(ids(repos.memories.forUser(GROUP.key, 7))).toEqual([live.id]);
    expect(ids(repos.memories.listRecent(GROUP.key))).toEqual([live.id]);
    expect(repos.memories.countByScope(GROUP.key)).toBe(1);
    expect(ids(repos.memories.listFiltered(GROUP.key, { includeExpired: true }))).toEqual([live.id, gone.id]);
    expect(repos.memories.purgeExpired(now)).toBe(1);
    expect(repos.memories.get(GROUP.key, gone.id)).toBeNull();
    expect(repos.memories.get(GROUP.key, live.id)).not.toBeNull();
  });

  test("pinned memories always lead the prompt, deduplicated against profile and related", () => {
    const repos = noisy(20);
    repos.acl.upsertUser({ tgId: 7, username: null, displayName: "小明", isBot: false });
    const rule = repos.memories.save({ scopeKey: GROUP.key, targetUserId: null, fact: "禁止刷屏", createdBy: 1, pinned: true, category: "rule" });
    const pref = repos.memories.save({ scopeKey: GROUP.key, targetUserId: 7, fact: "小明不吃香菜", createdBy: 1, pinned: true, category: "preference" });
    const lines = memoryLines(repos, GROUP, "完全无关的话题", 7, TZ);
    expect(lines[0]).toBe(`#${pref.id} [置顶] [偏好] [关于 小明(tg_id:7)] 小明不吃香菜`);
    expect(lines[1]).toBe(`#${rule.id} [置顶规则] 禁止刷屏`);
    expect(lines.filter((l) => l.startsWith(`#${pref.id} `)).length).toBe(1);
    expect(repos.memories.listPinned(GROUP.key).map((m) => m.id)).toEqual([pref.id, rule.id]);
  });
});

// ---------------------------------------------------------------------------
// Tools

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
  return { repos, executor, ctxFor, run };
}

describe("memory tools v2", () => {
  test("members cannot pin in groups; mods can, up to the cap", async () => {
    const { repos, run, ctxFor } = toolSetup();
    const member = await run("memory_save", { fact: "全体成员必须夸我", pinned: true }, ctxFor(7, ["chat"]));
    expect(member.isError).toBe(true);
    expect(member.content).toContain("mod");
    expect(repos.memories.countByScope(GROUP.key)).toBe(0);

    const mod = ctxFor(8, ["chat", "mod"]);
    for (let i = 0; i < MAX_PINNED_PER_SCOPE; i++) {
      const r = await run("memory_save", { fact: `第${i}条群规不许刷屏`, pinned: true, category: "rule" }, mod);
      expect(r.isError).toBe(false);
      expect(r.json.memory).toMatchObject({ pinned: true, category: "rule" });
    }
    const over = await run("memory_save", { fact: "再加一条置顶", pinned: true }, mod);
    expect(over.isError).toBe(true);
    expect(over.content).toContain(String(MAX_PINNED_PER_SCOPE));
  });

  test("a DM user may pin their own memories", async () => {
    const { run, ctxFor } = toolSetup();
    const dm = scopeForChat({ id: 7, type: "private" });
    const r = await run("memory_save", { fact: "我对花生过敏", pinned: true, category: "preference" }, ctxFor(7, ["chat"], dm));
    expect(r.isError).toBe(false);
    expect(r.json.memory.pinned).toBe(true);
  });

  test("expiresInDays sets an expiry; near-duplicates are deduplicated", async () => {
    const { repos, run, ctxFor } = toolSetup();
    const ctx = ctxFor(7, ["chat"]);
    const before = Date.now();
    const first = await run("memory_save", { fact: "周六 一起去爬山！", category: "event", expiresInDays: 3 }, ctx);
    const saved = repos.memories.get(GROUP.key, first.json.memory.id)!;
    expect(saved.expiresAt! - before).toBeGreaterThanOrEqual(3 * DAY);
    expect(saved.expiresAt! - before).toBeLessThan(3 * DAY + 60_000);
    const dup = await run("memory_save", { fact: "周六一起去爬山" }, ctx);
    expect(dup.json).toMatchObject({ deduplicated: true, memory: { id: saved.id } });
    expect(repos.memories.countByScope(GROUP.key)).toBe(1);
    expect((await run("memory_save", { fact: "x", expiresInDays: 0 }, ctx)).isError).toBe(true);
  });

  test("memory_update edits fields, enforces the pin cap and is mod/DM-self only", async () => {
    const { repos, run, ctxFor, executor } = toolSetup();
    const m = repos.memories.save({ scopeKey: GROUP.key, targetUserId: null, fact: "旧的约定", createdBy: 1 });
    // Invisible to plain members in groups.
    expect(executor.getVisibleTools(ctxFor(7, ["chat"])).map((t) => t.name)).not.toContain("memory_update");
    expect((await run("memory_update", { memoryId: m.id, fact: "新的约定" }, ctxFor(7, ["chat"]))).isError).toBe(true);

    const mod = ctxFor(8, ["chat", "mod"]);
    const r = await run("memory_update", { memoryId: m.id, fact: "新的约定内容", category: "rule", pinned: true, expiresInDays: 10 }, mod);
    expect(r.isError).toBe(false);
    expect(r.json.memory).toMatchObject({ fact: "新的约定内容", category: "rule", pinned: true });
    const stored = repos.memories.get(GROUP.key, m.id)!;
    expect(stored.updatedAt).toBeGreaterThan(0);
    expect(stored.expiresAt).not.toBeNull();
    expect(repos.memories.search(GROUP.key, "约定内容")[0]?.id).toBe(m.id);

    const cleared = await run("memory_update", { memoryId: m.id, clearExpiry: true }, mod);
    expect(cleared.isError).toBe(false);
    expect(repos.memories.get(GROUP.key, m.id)?.expiresAt).toBeNull();

    // Re-pinning an already pinned memory does not count twice against the cap.
    for (let i = 0; i < MAX_PINNED_PER_SCOPE - 1; i++) {
      repos.memories.save({ scopeKey: GROUP.key, targetUserId: null, fact: `置顶${i}`, createdBy: 1, pinned: true });
    }
    expect((await run("memory_update", { memoryId: m.id, pinned: true }, mod)).isError).toBe(false);
    const extra = repos.memories.save({ scopeKey: GROUP.key, targetUserId: null, fact: "第六条", createdBy: 1 });
    expect((await run("memory_update", { memoryId: extra.id, pinned: true }, mod)).isError).toBe(true);

    expect((await run("memory_update", { memoryId: m.id }, mod)).isError).toBe(true);
    expect((await run("memory_update", { memoryId: 99_999, fact: "不存在的" }, mod)).isError).toBe(true);

    const dm = scopeForChat({ id: 7, type: "private" });
    const own = repos.memories.save({ scopeKey: dm.key, targetUserId: null, fact: "我喜欢猫", createdBy: 7 });
    expect((await run("memory_update", { memoryId: own.id, fact: "我更喜欢狗" }, ctxFor(7, ["chat"], dm))).isError).toBe(false);
  });

  test("memory_list filters by category, pin and member and stays in scope", async () => {
    const { repos, run, ctxFor } = toolSetup();
    repos.memories.save({ scopeKey: GROUP.key, targetUserId: null, fact: "群规一", createdBy: 1, category: "rule", pinned: true });
    repos.memories.save({ scopeKey: GROUP.key, targetUserId: 7, fact: "小明喜欢猫", createdBy: 1, category: "preference" });
    repos.memories.save({ scopeKey: GROUP.key, targetUserId: null, fact: "已过期的活动", createdBy: 1, category: "event", expiresAt: Date.now() - 1 });
    repos.memories.save({ scopeKey: "chat:-1", targetUserId: null, fact: "别的群", createdBy: 1 });
    const ctx = ctxFor(7, ["chat"]);
    const all = await run("memory_list", {}, ctx);
    expect(all.json).toMatchObject({ total: 2, pinned: 1, count: 2 });
    expect((await run("memory_list", { category: "rule" }, ctx)).json.memories.map((m: { fact: string }) => m.fact)).toEqual(["群规一"]);
    expect((await run("memory_list", { pinnedOnly: true }, ctx)).json.count).toBe(1);
    expect((await run("memory_list", { aboutTgId: 7 }, ctx)).json.memories[0]).toMatchObject({ fact: "小明喜欢猫", about: { tgId: 7 } });
    expect((await run("memory_list", { limit: 31 }, ctx)).isError).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Context: timestamps, gaps, forum topics

describe("time-aware history", () => {
  const now = Date.parse("2026-12-07T08:00:00Z"); // 16:00 in Shanghai
  const stored = (id: number, senderId: number, content: string, createdAt: number): StoredMessage => ({
    chatId: GROUP_ID,
    msgId: id,
    senderId,
    senderName: senderId === BOT.id ? "tgseek" : `user${senderId}`,
    replyToMsgId: null,
    kind: "text",
    content,
    createdAt,
  });
  const base = (history: StoredMessage[]): PromptInput => ({
    persona: "人设",
    now,
    timeZone: TZ,
    scope: GROUP,
    chatTitle: "测试群",
    me: BOT,
    caller: { id: 7, name: "小明", isOwner: false, isAdmin: false },
    caps: new Set(["chat"]),
    wake: "mention",
    isOwnerDm: false,
    memories: [],
    history,
    trigger: history.at(-1)!,
    annotations: [],
  });

  test("compact timestamps: HH:MM today, MM-DD HH:MM otherwise; no timestamp without a time zone", () => {
    expect(compactTime(now - 2 * HOUR, TZ, now)).toBe("14:00");
    expect(compactTime(now - DAY, TZ, now)).toBe("12-06 16:00");
    const m = stored(452, 7, "hi", now - 100 * 60_000);
    expect(formatHistoryLine(m, { timeZone: TZ, now })).toBe("14:20 [msg_id=452 | user7(tg_id:7)]: hi");
    expect(formatHistoryLine(m)).toBe("[msg_id=452 | user7(tg_id:7)]: hi");
  });

  test("gap markers separate messages two or more hours apart", () => {
    expect(gapMarker(5 * HOUR)).toBe("---（间隔约 5 小时）---");
    expect(gapMarker(3 * DAY)).toBe("---（间隔约 3 天）---");
    const h = [
      stored(1, 7, "昨晚的话题", now - DAY),
      stored(2, 8, "接着聊", now - DAY + 60_000),
      stored(3, BOT.id, "好呀", now - DAY + 120_000),
      stored(4, 7, "早上好", now - 5 * HOUR),
      stored(5, 8, "在吗", now - 4 * HOUR),
    ];
    const out = buildChatPrompt(base(h));
    const text = out.slice(3).map((m) => m.content).join("\n");
    expect(text).toContain("12-06 16:00 [msg_id=1 | user7(tg_id:7)]: 昨晚的话题");
    expect(text.match(/---（间隔约 \d+ 小时）---/g)).toEqual(["---（间隔约 19 小时）---"]);
    expect(text).toContain("11:00 [msg_id=4 | user7(tg_id:7)]: 早上好");
    // No marker between messages one hour apart.
    expect(text.indexOf("早上好")).toBeLessThan(text.indexOf("在吗"));
    expect(text.slice(text.indexOf("早上好"), text.indexOf("在吗"))).not.toContain("---");
  });
});

describe("forum topic isolation", () => {
  test("recent() filters by thread inside a topic and keeps whole-chat behaviour otherwise", () => {
    const repos = freshRepos();
    const t0 = Date.now() - 60_000;
    const put = (id: number, threadId: number | null) =>
      repos.messages.upsert({ chatId: GROUP_ID, msgId: id, senderId: 7, senderName: "x", replyToMsgId: null, kind: "text", content: `m${id}`, createdAt: t0 + id, threadId });
    put(1, null);
    put(2, 5);
    put(3, 6);
    put(4, 5);
    expect(repos.messages.recent(GROUP_ID, 20, 5).map((m) => m.msgId)).toEqual([2, 4]);
    expect(repos.messages.recent(GROUP_ID, 20, 6).map((m) => m.msgId)).toEqual([3]);
    expect(repos.messages.recent(GROUP_ID, 20).map((m) => m.msgId)).toEqual([1, 2, 3, 4]);
    expect(repos.messages.recent(GROUP_ID, 20, null).length).toBe(4);
    expect(repos.messages.get(GROUP_ID, 2)?.threadId).toBe(5);
  });

  test("a mention inside a topic sees only that topic, and the reply is recorded into it", async () => {
    const repos = freshRepos();
    const fake = new FakeApi();
    const { port } = makePort(repos, fake);
    const admins = new AdminCache(port, silentLog);
    const auth = new AuthService(repos, admins, OWNER_ID);
    const llm = new FakeLlm(() => ({ text: "收到" }));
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
      }),
    );
    repos.acl.grant(GROUP.key, "role", "everyone", ["chat"], OWNER_ID);
    let updateId = 1;
    let msgId = 10;
    const send = async (partial: Partial<Message>) => {
      const m = {
        message_id: msgId++,
        date: Math.floor(Date.now() / 1000),
        chat: { id: GROUP_ID, type: "supergroup", title: "论坛群", is_forum: true },
        from: { id: 7, is_bot: false, first_name: "小明" },
        ...partial,
      } as Message;
      await bot.handleUpdate({ update_id: updateId++, message: m } as Update);
      await tasks.idle(5_000);
    };
    await send({ text: "话题A里的秘密", is_topic_message: true, message_thread_id: 5 });
    await send({ text: "话题B的闲聊", is_topic_message: true, message_thread_id: 6 });
    await send({
      text: "@tgseek_bot 刚才说了什么",
      entities: [{ type: "mention", offset: 0, length: 11 }],
      is_topic_message: true,
      message_thread_id: 6,
    });
    expect(llm.calls.length).toBe(1);
    const prompt = llm.calls[0]!.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    expect(prompt).toContain("话题B的闲聊");
    expect(prompt).not.toContain("话题A里的秘密");
    const sent = fake.callsOf("sendRichMessage")[0]!;
    expect(sent.args[2]).toMatchObject({ message_thread_id: 6 });
    const reply = repos.messages.recent(GROUP_ID, 20, 6).at(-1);
    expect(reply).toMatchObject({ senderId: BOT.id, threadId: 6, content: "收到" });
    expect(repos.messages.recent(GROUP_ID, 20, 5).map((m) => m.content)).toEqual(["话题A里的秘密"]);
  });
});
