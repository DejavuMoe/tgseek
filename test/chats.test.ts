import { describe, expect, test } from "bun:test";
import { hiddenMarker, PrivacyGuard } from "../src/privacy";
import { CAPABILITIES, type Capability, scopeKeyOf } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import { buildExport } from "../src/tools/chats";
import { parseChatRef } from "../src/tools/resolve";
import type { ToolContext } from "../src/tools/types";
import { BOT, FakeChannel, freshRepos, GROUP_ID, GROUP_SCOPE, groupScope, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, PLATFORM, silentLog, toolCtx } from "./helpers";

const CHANNEL_ID = "-100888";
const OTHER_GROUP = "-100777";
const OTHER_SCOPE = groupScope(OTHER_GROUP);
const H = 3_600_000;

const chatOf = (chatId: string, chatType: "group" | "channel" | "private", title: string, username?: string | null) => ({
  instanceId: INSTANCE,
  platform: PLATFORM,
  chatId,
  chatType,
  title,
  ...(username === undefined ? {} : { username }),
});

describe("chat identity in chat_configs", () => {
  test("ensureChat keeps or clears the handle; rememberChat never claims membership", () => {
    const repos = freshRepos();
    repos.settings.ensureChat(chatOf(CHANNEL_ID, "channel", "博客", "DejavuBlog"));
    const scope = scopeKeyOf(INSTANCE, "channel", CHANNEL_ID);
    expect(repos.settings.findByUsername("@dejavublog")?.chatId).toBe(CHANNEL_ID);
    repos.settings.ensureChat(chatOf(CHANNEL_ID, "channel", "博客")); // undefined: keep
    expect(repos.settings.getChat(scope)?.username).toBe("DejavuBlog");
    repos.settings.ensureChat(chatOf(CHANNEL_ID, "channel", "博客", null)); // went private
    expect(repos.settings.getChat(scope)?.username).toBeNull();

    // Known only from a forward: not a member, and a forward never demotes a real member.
    repos.settings.rememberChat({ ...chatOf(OTHER_GROUP, "group", "别的群"), username: "othergroup" });
    expect(repos.settings.getChat(OTHER_SCOPE)).toMatchObject({ isMember: false, username: "othergroup" });
    repos.settings.rememberChat({ ...chatOf(CHANNEL_ID, "channel", ""), username: "blog2" });
    expect(repos.settings.getChat(scope)).toMatchObject({ isMember: true, title: "博客", username: "blog2" });
    repos.settings.setMembership(scope, false);
    repos.settings.ensureChat(chatOf(CHANNEL_ID, "channel", "博客"));
    expect(repos.settings.getChat(scope)?.isMember).toBe(true);
  });

  test("title lookup: exact first, then substring, members ahead", () => {
    const repos = freshRepos();
    repos.settings.ensureChat(chatOf("-1", "group", "Rust 中文群"));
    repos.settings.ensureChat(chatOf("-2", "group", "Rust"));
    repos.settings.rememberChat({ ...chatOf("-3", "channel", "Rust 周报"), username: null });
    expect(repos.settings.findByTitle("rust").map((c) => c.chatId)).toEqual(["-2"]);
    expect(repos.settings.findByTitle("中文").map((c) => c.chatId)).toEqual(["-1"]);
    expect(repos.settings.findByTitle("Rust ").map((c) => c.chatId)).toEqual(["-2"]);
    expect(repos.settings.findByTitle("周").map((c) => c.chatId)).toEqual(["-3"]);
    expect(repos.settings.findByTitle("100%")).toEqual([]);
  });

  test("the same chat id on two channel instances stays two conversations", () => {
    const repos = freshRepos();
    repos.settings.ensureChat(chatOf("42", "group", "一号"));
    repos.settings.ensureChat({ ...chatOf("42", "group", "二号"), instanceId: "second" });
    expect(repos.settings.findChat(INSTANCE, "42")?.title).toBe("一号");
    expect(repos.settings.findChat("second", "42")?.title).toBe("二号");
    expect(repos.settings.findByTitle("二号", 5, INSTANCE)).toEqual([]);
    expect(repos.settings.listChats().map((c) => c.scopeKey).sort()).toEqual([groupScope("42"), groupScope("42", "second")].sort());
  });
});

describe("chat references", () => {
  test("scope keys, platform ids, handles and titles", () => {
    expect(parseChatRef("-1001234567890")).toEqual({ kind: "id", chatId: "-1001234567890" });
    expect(parseChatRef(" @dejavuBlog ")).toEqual({ kind: "username", username: "dejavuBlog" });
    expect(parseChatRef(GROUP_SCOPE)).toEqual({ kind: "scope", scopeKey: GROUP_SCOPE });
    expect(parseChatRef("摸鱼群")).toEqual({ kind: "title", title: "摸鱼群" });
    expect(parseChatRef("dejavuBlog")).toEqual({ kind: "title", title: "dejavuBlog" });
    // The global scope is never a chat.
    expect(parseChatRef("global")).toEqual({ kind: "title", title: "global" });
  });
});

// ---------------------------------------------------------------------------
// Tools

function toolWorld(privacy?: PrivacyGuard) {
  const repos = freshRepos();
  const fake = new FakeChannel();
  fake.admins = [{ id: BOT.id, status: "admin" }];
  const { port, channels } = makePort(repos, fake, privacy);
  repos.settings.ensureChat(chatOf(GROUP_ID, "group", "测试群", "testgroup"));
  repos.settings.ensureChat(chatOf(OTHER_GROUP, "group", "别的群"));
  repos.settings.ensureChat(chatOf(OWNER_ID, "private", "主人"));
  const executor = createToolExecutor(silentLog);
  const services = makeServices(repos, port, { channels, tools: executor, ...(privacy ? { privacy } : {}) });
  const ctxFor = (callerId: string, caps: readonly Capability[], scopeKey: string = GROUP_SCOPE): ToolContext =>
    toolCtx(services, { callerId, caps, scopeKey, chatTitle: "测试群" });
  const call = async (name: string, ctx: ToolContext, args: Record<string, unknown>) => {
    const out = await executor.execute({ id: "c", name, argumentsJson: JSON.stringify(args) }, ctx);
    return { ...out, data: (out.isError ? {} : JSON.parse(out.content)) as Record<string, any> };
  };
  const now = Date.now();
  let n = 100;
  const say = (scopeKey: string, senderId: string, name: string, content: string, agoMs: number) =>
    repos.messages.upsert({ scopeKey, messageId: String(n++), senderId, senderName: name, replyToId: null, kind: "text", content, createdAt: now - agoMs });
  repos.acl.upsertUser({ platform: PLATFORM, userId: "7", username: "xiaoming", displayName: "小明", isBot: false, lastSeenScope: GROUP_SCOPE });
  repos.acl.upsertUser({ platform: PLATFORM, userId: "8", username: "laowang", displayName: "老王", isBot: false, lastSeenScope: GROUP_SCOPE });
  return { repos, fake, executor, services, ctxFor, call, say, now };
}

describe("chat_lookup (owner cross-chat)", () => {
  test("only an owner sees it, in any chat, never inside jobs", () => {
    const w = toolWorld();
    expect(w.executor.visibleNames(w.ctxFor(OWNER_ID, CAPABILITIES))).toContain("chat_lookup");
    expect(w.executor.visibleNames(w.ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM))).toContain("chat_lookup");
    expect(w.executor.visibleNames(w.ctxFor("7", ["chat", "mod", "task", "acl"]))).not.toContain("chat_lookup");
    expect(w.executor.visibleNames({ ...w.ctxFor(OWNER_ID, CAPABILITIES), job: { id: "j", title: "t" } })).not.toContain("chat_lookup");
  });

  test("a non-owner calling it anyway is refused in code", async () => {
    const w = toolWorld();
    w.say(OWNER_DM, OWNER_ID, "主人", "私聊里的秘密", 60_000);
    // Even a caller holding every grantable capability, and a forged `system`, is not an owner.
    const forged = w.ctxFor("7", CAPABILITIES);
    for (const args of [{ action: "list" }, { action: "owner_dm" }, { action: "resolve", query: "别的群" }]) {
      const r = await w.call("chat_lookup", forged, args);
      expect(r.isError).toBe(true);
      expect(r.content).not.toContain("私聊里的秘密");
      expect(r.content).not.toContain("别的群");
    }
  });

  test("owner_dm: \"I just DMed it to you\" yields the forwarded channel's chat id", async () => {
    const w = toolWorld();
    w.say(OWNER_DM, OWNER_ID, "主人", "随便说说", 3 * 60_000);
    w.say(OWNER_DM, BOT.id, BOT.name, "收到", 2 * 60_000);
    w.say(OWNER_DM, OWNER_ID, "主人", "[转发自频道: Dejavu Blog | chat_id=-100888 | @dejavuBlog]\n新文章", 60_000);
    const r = await w.call("chat_lookup", w.ctxFor(OWNER_ID, CAPABILITIES), { action: "owner_dm", count: 5 });
    expect(r.data.count).toBe(2); // the bot's own replies are left out
    expect(r.data.messages.find((m: { forwardedFrom?: unknown }) => m.forwardedFrom)).toMatchObject({
      forwardedFrom: { type: "channel", title: "Dejavu Blog", chatId: CHANNEL_ID, username: "@dejavuBlog" },
    });
    expect(r.data.note).toContain("Do not repeat");
    const inDm = await w.call("chat_lookup", w.ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM), { action: "owner_dm" });
    expect(inDm.data.note).toBeUndefined();
  });

  test("list and resolve", async () => {
    const w = toolWorld();
    const list = await w.call("chat_lookup", w.ctxFor(OWNER_ID, CAPABILITIES), { action: "list" });
    expect(list.data.chats.map((c: { chatId: string }) => c.chatId).sort()).toEqual([OTHER_GROUP, GROUP_ID].sort()); // no private chats in a group
    const all = await w.call("chat_lookup", w.ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM), { action: "list" });
    expect(all.data.count).toBe(3);
    w.fake.publicChats.set("dejavublog", { chatId: CHANNEL_ID, chatType: "channel", title: "Dejavu Blog", username: "dejavuBlog" });
    const r = await w.call("chat_lookup", w.ctxFor(OWNER_ID, CAPABILITIES), { action: "resolve", query: "@dejavuBlog" });
    expect(r.data.chat).toMatchObject({
      chatId: CHANNEL_ID,
      scopeKey: scopeKeyOf(INSTANCE, "channel", CHANNEL_ID),
      type: "channel",
      username: "@dejavuBlog",
      botIsMember: true,
    });
    // Resolved once, then served from chat_configs.
    await w.call("chat_lookup", w.ctxFor(OWNER_ID, CAPABILITIES), { action: "resolve", query: "@dejavuBlog" });
    expect(w.fake.callsOf("lookupChat")).toHaveLength(1);
    expect((await w.call("chat_lookup", w.ctxFor(OWNER_ID, CAPABILITIES), { action: "resolve", query: "群" })).content).toContain("match");
    expect((await w.call("chat_lookup", w.ctxFor(OWNER_ID, CAPABILITIES), { action: "resolve", query: "@nobody_here" })).content).toContain("not found");
  });

  test("resolve by scope key, and a personal account is not a chat", async () => {
    const w = toolWorld();
    const byScope = await w.call("chat_lookup", w.ctxFor(OWNER_ID, CAPABILITIES), { action: "resolve", query: OTHER_SCOPE });
    expect(byScope.data.chat).toMatchObject({ chatId: OTHER_GROUP, title: "别的群" });
    w.fake.publicChats.set("someone", { chatId: "55", chatType: "private", title: "某人", username: "someone" });
    const person = await w.call("chat_lookup", w.ctxFor(OWNER_ID, CAPABILITIES), { action: "resolve", query: "@someone" });
    expect(person.isError).toBe(true);
    expect(person.content).toContain("personal account");
  });
});

describe("chat history tools", () => {
  test("query by time, sender and keyword; it reaches far beyond the context window", async () => {
    const w = toolWorld();
    for (let i = 0; i < 60; i++) w.say(GROUP_SCOPE, i % 2 ? "7" : "8", i % 2 ? "小明" : "老王", `第 ${i} 条 ${i === 3 ? "火锅" : "闲聊"}`, (60 - i) * H);
    w.say(GROUP_SCOPE, OWNER_ID, "主人", "主人发言：火锅走起", 30 * 60_000);
    const mod = w.ctxFor("7", ["chat", "mod"]);
    const kw = await w.call("chat_history_query", mod, { keyword: "火锅" });
    expect(kw.data.totalMatches).toBe(2);
    // Tool results are for the model: the owner and the bot are named in English.
    expect(kw.data.messages.map((m: { from: string }) => m.from)).toEqual(["小明", "owner"]);
    const bySender = await w.call("chat_history_query", mod, { sender: "@xiaoming", hours: 10, order: "oldest" });
    expect(bySender.data.sender).toBe("小明");
    expect(bySender.data.messages.every((m: { from: string }) => m.from === "小明")).toBe(true);
    expect(bySender.data.totalMatches).toBe(5);
    const owner = await w.call("chat_history_query", mod, { sender: "主人" });
    expect(owner.data.messages).toHaveLength(1);
    expect(owner.data.oldestStored).not.toBeNull();
    const bot = await w.call("chat_history_query", mod, { sender: "机器人" });
    expect(bot.data).toMatchObject({ sender: "bot", totalMatches: 0 });
    expect((await w.call("chat_history_query", mod, { since: "2026-13-40" })).content).toContain("YYYY-MM-DD");
    expect((await w.call("chat_history_query", mod, { since: "2026-12-02", until: "2026-12-01" })).content).toContain("earlier than");
    expect((await w.call("chat_history_query", mod, { sender: "查无此人" })).content).toContain("does not know");
    // A conversation passed as the person: the owner is pointed at `chat`; anyone else only learns it is no person.
    const misplaced = await w.call("chat_history_query", w.ctxFor(OWNER_ID, CAPABILITIES), { sender: "别的群" });
    expect(misplaced.content).toContain("is a conversation, not a person");
    expect(misplaced.content).toContain(OTHER_GROUP);
    expect((await w.call("chat_history_query", w.ctxFor(OWNER_ID, CAPABILITIES), { sender: OTHER_GROUP })).content).toContain("is a conversation, not a person");
    const hidden = await w.call("chat_history_query", mod, { sender: "别的群" });
    expect(hidden.content).toContain("does not know");
    expect(hidden.content).not.toContain(OTHER_GROUP);
  });

  test("results stay inside the tool-output budget", async () => {
    const w = toolWorld();
    for (let i = 0; i < 100; i++) w.say(GROUP_SCOPE, "7", "小明", "长".repeat(400), (100 - i) * 60_000);
    const r = await w.call("chat_history_query", w.ctxFor("7", ["chat", "mod"]), { limit: 100 });
    expect(r.content.length).toBeLessThan(6000);
    expect(r.data.omittedForLength).toBeGreaterThan(0);
    expect(r.data.messages.at(-1).msgId).toBe("199"); // the newest are kept
  });

  test("non-owners: own chat only, no platform lookups; members without mod do not see the tools", async () => {
    const w = toolWorld();
    w.say(OTHER_SCOPE, "8", "老王", "别的群的秘密", H);
    const mod = w.ctxFor("7", ["chat", "mod"]);
    for (const chat of ["别的群", OTHER_GROUP, OTHER_SCOPE]) {
      const r = await w.call("chat_history_query", mod, { chat });
      expect(r.isError).toBe(true);
      expect(r.content).toContain("only search this group");
      expect(r.content).not.toContain("别的群的秘密");
      const exported = await w.call("chat_history_export", mod, { chat });
      expect(exported.isError).toBe(true);
    }
    expect(w.fake.documents).toHaveLength(0);
    expect((await w.call("chat_history_query", mod, { chat: "@testgroup" })).isError).toBe(false);
    expect((await w.call("chat_history_query", mod, { chat: "@unknown_handle" })).isError).toBe(true);
    expect(w.fake.callsOf("lookupChat")).toHaveLength(0);
    const names = w.executor.visibleNames(w.ctxFor("7", ["chat", "task"]));
    expect(names).not.toContain("chat_history_query");
    expect(names).not.toContain("chat_history_export");
    expect((await w.call("chat_history_query", w.ctxFor("7", ["chat", "task"]), {})).isError).toBe(true);
  });

  test("a model-supplied scope cannot move a query to another conversation", async () => {
    const w = toolWorld();
    w.say(OTHER_SCOPE, "8", "老王", "别的群的秘密", H);
    w.say(GROUP_SCOPE, "7", "小明", "本群的话", H);
    const r = await w.call("chat_history_query", w.ctxFor("7", ["chat", "mod"]), { scopeKey: OTHER_SCOPE, scope_key: OTHER_SCOPE, chat_id: OTHER_GROUP });
    expect(r.content).not.toContain("别的群的秘密");
    expect(r.isError).toBe(false);
    expect(r.data.messages.map((m: { text: string }) => m.text)).toEqual(["本群的话"]);
  });

  test("export labels [主人] / [机器人] / members and goes to the current chat", async () => {
    const w = toolWorld();
    w.say(GROUP_SCOPE, "7", "小明昵称旧", "第一行\n第二行", 3 * H);
    w.say(GROUP_SCOPE, OWNER_ID, "主人", "收到", 2 * H);
    w.say(GROUP_SCOPE, BOT.id, BOT.name, "我在", 1 * H);
    w.say(GROUP_SCOPE, "8", "老王", "太早了", 30 * H); // outside the default 24 h
    const r = await w.call("chat_history_export", w.ctxFor("7", ["chat", "mod"]), { format: "md" });
    expect(r.data).toMatchObject({ sent: true, to: "current conversation", messages: 3 });
    const doc = w.fake.documents[0]!;
    expect(doc.chatId).toBe(GROUP_ID);
    expect(doc.filename).toMatch(/^chat-测试群-\d{8}-\d{4}\.md$/);
    expect(doc.content).toContain("**[小明]**"); // current display name from known_users
    expect(doc.content).toContain("**[主人]**");
    expect(doc.content).toContain("**[机器人]**");
    expect(doc.content).toContain("第一行\n  第二行");
    expect(doc.content).not.toContain("太早了");
    expect(doc.caption).toContain("3 条");
    expect(w.repos.messages.recent(GROUP_SCOPE, 50).at(-1)).toMatchObject({ senderId: BOT.id, kind: "media" });
  });

  test("an empty range sends nothing", async () => {
    const w = toolWorld();
    w.say(GROUP_SCOPE, "8", "老王", "太早了", 30 * H);
    const r = await w.call("chat_history_export", w.ctxFor("7", ["chat", "mod"]), {});
    expect(r.data).toMatchObject({ sent: false });
    expect(r.data.oldestStored).not.toBeNull();
    expect(w.fake.documents).toHaveLength(0);
  });

  test("an owner exporting another chat from a group gets the file privately", async () => {
    const w = toolWorld();
    w.say(OTHER_SCOPE, "8", "老王", "别的群的秘密", H);
    const r = await w.call("chat_history_export", w.ctxFor(OWNER_ID, CAPABILITIES), { chat: "别的群", format: "json", hours: 48 });
    expect(r.data.to).toBe("owner's direct chat");
    const doc = w.fake.documents[0]!;
    expect(doc.chatId).toBe(OWNER_ID);
    const parsed = JSON.parse(doc.content);
    expect(parsed).toMatchObject({ chat: { chatId: OTHER_GROUP, title: "别的群" }, count: 1, truncated: false });
    expect(parsed.messages[0]).toMatchObject({ sender: "老王", senderId: "8", content: "别的群的秘密" });
    // Nothing about the other chat lands in the group the request came from.
    expect(w.fake.sent.filter((m) => m.chatId === GROUP_ID)).toHaveLength(0);
    expect(w.fake.documents.filter((d) => d.chatId === GROUP_ID)).toHaveLength(0);
    const q = await w.call("chat_history_query", w.ctxFor(OWNER_ID, CAPABILITIES), { chat: OTHER_GROUP });
    expect(q.data.note).toContain("Do not repeat");
  });

  test("exports pass the privacy gate like every other outgoing text", async () => {
    const guard = new PrivacyGuard({ isOwnerDm: (scopeKey) => scopeKey === OWNER_DM, log: silentLog, detectPublicIp: false });
    guard.add("203.0.113.45");
    const w = toolWorld(guard);
    w.say(GROUP_SCOPE, "7", "小明", "服务器在 203.0.113.45 吧", H);
    await w.call("chat_history_export", w.ctxFor("7", ["chat", "mod"]), { format: "txt" });
    expect(w.fake.documents[0]!.content).toContain(hiddenMarker());
    expect(w.fake.documents[0]!.content).not.toContain("203.0.113.45");
  });

  test("txt export format", () => {
    const repos = freshRepos();
    const chat = repos.settings.ensureChat(chatOf(GROUP_ID, "group", "测/试:群"));
    const doc = buildExport(
      "txt",
      chat,
      [{ scopeKey: GROUP_SCOPE, messageId: "5", senderId: "7", senderName: "小明", replyToId: "4", kind: "text", content: "a\nb", createdAt: Date.parse("2026-12-07T02:00:00Z") }],
      () => "小明",
      { range: "r", timeZone: "Asia/Shanghai", truncated: false, now: Date.parse("2026-12-07T04:05:00Z") },
    );
    expect(doc.filename).toBe("chat-测_试_群-20261207-1205.txt");
    expect(doc.content).toContain("[2026-12-07 10:00] [小明] #5 ↩#4: a\n    b");
  });
});
