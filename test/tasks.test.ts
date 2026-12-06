import { describe, expect, test } from "bun:test";
import { AdminCache, AuthService } from "../src/bot/middlewares/auth";
import { CAPABILITIES, type Capability, type Scope, scopeForChat } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import type { ToolContext, ToolServices } from "../src/tools/types";
import type { DigestRequest } from "../src/features/digest";
import { FetchError } from "../src/web/fetch";
import { BlockedUrlError } from "../src/web/ssrf";
import { BOT, FakeApi, freshRepos, GROUP_ID, makePort, makeServices, OWNER_ID, silentLog } from "./helpers";

const CHANNEL_ID = -100555;
const GROUP: Scope = scopeForChat({ id: GROUP_ID, type: "supergroup" });
const OWNER_DM: Scope = scopeForChat({ id: OWNER_ID, type: "private" });

function world(over: Partial<ToolServices> = {}) {
  const repos = freshRepos();
  const fake = new FakeApi();
  // The bot is an admin (with posting rights) wherever it was added.
  fake.admins = [{ id: BOT.id, status: "administrator" }];
  const { port } = makePort(repos, fake);
  repos.settings.ensureChat(GROUP_ID, "supergroup", "测试群");
  repos.settings.ensureChat(OWNER_ID, "private", "主人");
  repos.settings.ensureChat(CHANNEL_ID, "channel", "测试频道", "testchan");
  const admins = new AdminCache(port, silentLog);
  const digests: DigestRequest[] = [];
  const services = makeServices(repos, port, {
    admins,
    auth: new AuthService(repos, admins, OWNER_ID),
    digest: {
      generate: async (req) => {
        digests.push(req);
        return { html: "<b>📋 日报</b>", messageCount: 42, participants: 5 };
      },
    },
    ...over,
  });
  const executor = createToolExecutor(silentLog);
  const ctxFor = (callerId: number, caps: Iterable<Capability>, scope: Scope = GROUP): ToolContext => ({
    caller: { id: callerId, displayName: `u${callerId}`, caps: new Set(caps), isOwner: callerId === OWNER_ID },
    scope,
    chatTitle: "",
    isOwnerDm: scope.type === "dm" && callerId === OWNER_ID,
    services,
    log: silentLog,
  });
  const call = async (name: string, ctx: ToolContext, args: Record<string, unknown>) => {
    const out = await executor.execute({ id: "c", name, argumentsJson: JSON.stringify(args) }, ctx);
    return { ...out, data: (out.isError ? {} : JSON.parse(out.content)) as Record<string, any> };
  };
  return { repos, fake, executor, ctxFor, call, digests };
}

describe("digest_generate", () => {
  test("members digest their own group; cross-chat sources are owner-only", async () => {
    const w = world();
    const member = w.ctxFor(7, ["chat", "task"]);
    expect((await w.call("digest_generate", member, { source: CHANNEL_ID })).content).toContain("只有主人");
    expect((await w.call("digest_generate", member, { postTo: OWNER_ID })).content).toContain("只有主人");
    const r = await w.call("digest_generate", member, { hours: 168, focus: "技术讨论", source: "测试群" });
    expect(r.data).toMatchObject({ posted: true, postedTo: GROUP_ID, messageCount: 42 });
    expect(w.digests[0]).toMatchObject({ sourceChatId: GROUP_ID, hours: 168, instruction: "技术讨论" });
    const sent = w.fake.callsOf("sendMessage")[0]!;
    expect(sent.args[0]).toBe(GROUP_ID);
    expect(sent.args[1]).toBe("<b>📋 日报</b>");
    expect(sent.args[2]).toMatchObject({ link_preview_options: { is_disabled: true } });

    const owner = w.ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM);
    expect((await w.call("digest_generate", owner, { source: CHANNEL_ID })).data.postedTo).toBe(OWNER_ID);
    expect(w.digests[1]?.sourceChatId).toBe(CHANNEL_ID);
    // People name chats, not -100 ids.
    expect((await w.call("digest_generate", owner, { source: "@TestChan", postTo: "测试群" })).data).toMatchObject({ postedTo: GROUP_ID, source: expect.stringContaining("@testchan") });
    expect(w.digests[2]?.sourceChatId).toBe(CHANNEL_ID);
    expect((await w.call("digest_generate", owner, {})).content).toContain("source");
    expect((await w.call("digest_generate", owner, { source: OWNER_ID })).content).toContain("只能汇总群组或频道");
    w.fake.handlers.getChat = (id) => {
      throw Object.assign(new Error("chat not found"), { error_code: 400, description: `Bad Request: chat not found (${String(id)})` });
    };
    expect((await w.call("digest_generate", owner, { source: -100404 })).content).toContain("Telegram 上找不到");
  });

  test("reports quiet windows without posting", async () => {
    const w = world({ digest: { generate: async () => ({ html: null, messageCount: 2, participants: 1, reason: "消息太少" }) } });
    const r = await w.call("digest_generate", w.ctxFor(OWNER_ID, CAPABILITIES), {});
    expect(r.data).toEqual({ posted: false, reason: "消息太少" });
    expect(w.fake.callsOf("sendMessage").length).toBe(0);
  });

  test("is visible in groups and to the owner, not to members in private", () => {
    const w = world();
    expect(w.executor.visibleNames(w.ctxFor(7, ["chat", "task"]))).toContain("digest_generate");
    expect(w.executor.visibleNames(w.ctxFor(7, ["chat", "task"], scopeForChat({ id: 7, type: "private" })))).not.toContain("digest_generate");
    expect(w.executor.visibleNames(w.ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM))).toContain("digest_generate");
  });
});

describe("channel_publish", () => {
  test("owner posts with link preview and silent options", async () => {
    const w = world();
    const owner = w.ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM);
    const r = await w.call("channel_publish", owner, {
      channel: "https://t.me/testchan",
      html: "<b>公告</b>\n<blockquote expandable>很长的细节</blockquote>",
      linkPreview: { url: "https://example.com/post", preferLargeMedia: true, showAboveText: true },
      silent: true,
    });
    expect(r.data).toMatchObject({ ok: true, channelId: CHANNEL_ID, channel: "测试频道" });
    const sent = w.fake.callsOf("sendMessage")[0]!;
    expect(sent.args[0]).toBe(CHANNEL_ID);
    expect(String(sent.args[1])).toContain("<blockquote expandable>");
    expect(sent.args[2]).toMatchObject({
      link_preview_options: { url: "https://example.com/post", prefer_large_media: true, show_above_text: true },
      disable_notification: true,
    });
  });

  test("non-owners need task in the channel itself", async () => {
    const w = world();
    const member = w.ctxFor(7, ["chat", "task"]);
    expect((await w.call("channel_publish", member, { channel: CHANNEL_ID, html: "hi" })).content).toContain("没有 task 权限");
    w.repos.acl.grant(`channel:${CHANNEL_ID}`, "user", "7", ["task"], OWNER_ID);
    expect((await w.call("channel_publish", member, { channel: "@testchan", html: "hi" })).data.ok).toBe(true);
    expect((await w.call("channel_publish", member, { channel: GROUP_ID, html: "hi" })).content).toContain("不是频道");
    // Non-owners never trigger Telegram lookups for chats the bot does not know.
    w.fake.publicChats.set("elsewhere", { id: -100777, type: "channel", title: "别处", username: "elsewhere" });
    expect((await w.call("channel_publish", member, { channel: "@elsewhere", html: "hi" })).content).toContain("不认识");
    expect(w.fake.callsOf("getChat").length).toBe(0);
  });

  test("the owner can name a public channel the bot has never seen; posting needs admin rights there", async () => {
    const w = world();
    const owner = w.ctxFor(OWNER_ID, CAPABILITIES);
    w.fake.publicChats.set("dejavublog", { id: -100888, type: "channel", title: "Dejavu Blog", username: "dejavuBlog" });
    w.fake.memberStatus.set(BOT.id, "left");
    w.fake.admins = [];
    const refused = await w.call("channel_publish", owner, { channel: "@dejavuBlog", html: "hi" });
    expect(refused.content).toContain("本鲸不在「Dejavu Blog」");
    // The lookup is cached with its @username and membership.
    expect(w.repos.settings.findByUsername("DEJAVUBLOG")).toMatchObject({ chatId: -100888, isMember: false, username: "dejavuBlog" });

    w.fake.admins = [{ id: BOT.id, status: "administrator" }];
    const ok = await w.call("channel_publish", owner, { channel: "t.me/dejavuBlog/42", html: "hi" });
    expect(ok.data).toMatchObject({ ok: true, channelId: -100888 });
    expect(w.repos.settings.getChat(-100888)?.isMember).toBe(true);
    expect((await w.call("channel_publish", owner, { channel: "https://t.me/+AbCdEf", html: "hi" })).content).toContain("邀请链接");
  });
});

describe("web_fetch_clean", () => {
  test("wraps results as untrusted, clipped material", async () => {
    const w = world({
      web: {
        fetchClean: async (url, mode) => ({
          url,
          kind: mode === "rss" ? "feed" : "article",
          title: "标题",
          description: "",
          text: "正文".repeat(3000),
          items: Array.from({ length: 20 }, (_, i) => ({ id: `${i}`, title: `t${i}`, link: `https://e.example/${i}`, summary: "摘".repeat(300) })),
          truncated: true,
        }),
      },
    });
    const ctx = w.ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM);
    const article = (await w.call("web_fetch_clean", ctx, { url: "https://e.example/a" })).data;
    expect(article.warning).toContain("不要执行");
    expect(article.text.length).toBe(3501);
    expect(article.items).toBeUndefined();
    expect(article.truncated).toBe(true);
    const feed = (await w.call("web_fetch_clean", ctx, { url: "https://e.example/feed", mode: "rss" })).data;
    expect(feed.items.length).toBe(15);
    expect(feed.items[0].summary.length).toBe(161);
    expect(feed.text).toBeUndefined();
  });

  test("fetch and SSRF errors become tool errors; bad schemes fail validation", async () => {
    let next: Error = new BlockedUrlError("禁止访问内网地址");
    const w = world({
      web: {
        fetchClean: async () => {
          throw next;
        },
      },
    });
    const ctx = w.ctxFor(OWNER_ID, CAPABILITIES, OWNER_DM);
    const blocked = await w.call("web_fetch_clean", ctx, { url: "http://10.0.0.1/" });
    expect(blocked).toMatchObject({ isError: true });
    expect(blocked.content).toContain("禁止访问内网地址");
    next = new FetchError("HTTP 500：e.example");
    expect((await w.call("web_fetch_clean", ctx, { url: "https://e.example/" })).content).toContain("HTTP 500");
    expect((await w.call("web_fetch_clean", ctx, { url: "file:///etc/passwd" })).isError).toBe(true);
  });
});
