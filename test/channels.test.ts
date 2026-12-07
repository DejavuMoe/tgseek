import { describe, expect, test } from "bun:test";
import {
  ChannelRegistry,
  formatOutboundChunks,
  renderTelegramHtmlToMarkdown,
  TELEGRAM_CAPABILITIES,
  TelegramChannelPort,
  type ChannelAdapter,
  type ChannelCapabilities,
  type ChannelPort,
  type InboundMessage,
} from "../src/channels";
import {
  chatIdOfScope,
  isValidScopeKey,
  parsePlatformScope,
  platformScopeKey,
  scopeForChat,
  scopeFromKey,
  scopeTypeOf,
} from "../src/scope";
import { BOT, FakeApi, freshRepos, GROUP_ID, makePort } from "./helpers";

// ---------------------------------------------------------------------------
// Scope keys

describe("multi-platform scope keys", () => {
  test("telegram keeps the exact legacy keys", () => {
    expect(platformScopeKey("telegram", "chat", "-100123")).toBe("chat:-100123");
    expect(platformScopeKey("telegram", "channel", "-100456")).toBe("channel:-100456");
    expect(platformScopeKey("telegram", "dm", "123")).toBe("dm:123");
    expect(platformScopeKey("telegram", "chat", String(GROUP_ID))).toBe(scopeForChat({ id: GROUP_ID, type: "supergroup" }).key);
    expect(() => platformScopeKey("telegram", "chat", "abc")).toThrow();
    expect(() => platformScopeKey("telegram", "dm", "-5")).toThrow();
  });

  test("other platforms are prefixed and validated", () => {
    expect(platformScopeKey("discord", "chat", "12345678901234567890")).toBe("discord:chat:12345678901234567890");
    expect(platformScopeKey("slack", "dm", "U01ABC23")).toBe("slack:dm:U01ABC23");
    expect(platformScopeKey("feishu", "chat", "oc_abc123")).toBe("feishu:chat:oc_abc123");
    expect(platformScopeKey("wecom", "channel", "wr-1.x")).toBe("wecom:channel:wr-1.x");
    for (const bad of ["", "a:b", "x y", "a\nb", "../x", "<script>", "x".repeat(129)]) {
      expect(() => platformScopeKey("discord", "chat", bad)).toThrow();
    }
    for (const badPlatform of ["", "Discord", "chat", "dm", "global", "a", "dis:cord", "1abc"]) {
      expect(() => platformScopeKey(badPlatform, "chat", "1")).toThrow();
    }
    expect(() => platformScopeKey("discord", "global" as never, "1")).toThrow();
  });

  test("parsePlatformScope round-trips both forms", () => {
    expect(parsePlatformScope("global")).toEqual({ platform: "telegram", type: "global", rawChatId: null });
    expect(parsePlatformScope("chat:-100123")).toEqual({ platform: "telegram", type: "chat", rawChatId: "-100123" });
    expect(parsePlatformScope("dm:42")).toEqual({ platform: "telegram", type: "dm", rawChatId: "42" });
    expect(parsePlatformScope("discord:chat:12345678901234567890")).toEqual({
      platform: "discord",
      type: "chat",
      rawChatId: "12345678901234567890",
    });
    expect(parsePlatformScope("slack:dm:U01ABC23")).toEqual({ platform: "slack", type: "dm", rawChatId: "U01ABC23" });
    for (const k of ["", "chat:", "chat:abc", "telegram:chat:-1", "discord:global:1", "discord:chat:", "discord:chat:a:b", "global:chat:1"]) {
      expect(() => parsePlatformScope(k)).toThrow();
    }
  });

  test("isValidScopeKey accepts legacy and prefixed keys only", () => {
    for (const ok of ["global", "chat:-100123", "channel:-1", "dm:7", "discord:chat:12345678901234567890", "slack:dm:U01ABC23", "feishu:chat:oc_abc123", "matrix:chat:room_1"]) {
      expect(isValidScopeKey(ok)).toBe(true);
    }
    for (const bad of ["", "GLOBAL", "chat", "chat:", "dm:-7", "chat:1.5", "discord", "discord:chat", "discord:chat:", "discord:dm:a b", "discord:dm:a:b", "telegram:chat:-1", "chat:chat:1", " chat:-1"]) {
      expect(isValidScopeKey(bad)).toBe(false);
    }
  });

  test("legacy helpers are unchanged for telegram keys and safe for prefixed keys", () => {
    expect(scopeTypeOf("chat:-1")).toBe("chat");
    expect(scopeTypeOf("global")).toBe("global");
    expect(scopeFromKey("dm:7")).toEqual({ key: "dm:7", type: "dm", chatId: 7 });
    expect(scopeTypeOf("slack:dm:U01ABC23")).toBe("dm");
    expect(chatIdOfScope("slack:dm:U01ABC23")).toBeNull();
    expect(() => scopeTypeOf("bogus:key")).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Formatting

describe("renderTelegramHtmlToMarkdown", () => {
  test("inline styles, links and spoilers", () => {
    expect(renderTelegramHtmlToMarkdown("<b>粗</b> <i>斜</i> <s>删</s> <u>下划</u> <tg-spoiler>剧透</tg-spoiler>")).toBe(
      "**粗** _斜_ ~~删~~ 下划 ||剧透||",
    );
    expect(renderTelegramHtmlToMarkdown('<span class="tg-spoiler">x</span>')).toBe("||x||");
    expect(renderTelegramHtmlToMarkdown('看 <a href="https://example.com/a_(b)">这里</a>')).toBe("看 [这里](https://example.com/a_%28b%29)");
    expect(renderTelegramHtmlToMarkdown('<a href="https://x.dev">https://x.dev</a>')).toBe("https://x.dev");
    expect(renderTelegramHtmlToMarkdown("<b> 空格 </b>")).toBe("**空格**");
    expect(renderTelegramHtmlToMarkdown("<b>粗<i>斜</i></b>")).toBe("**粗_斜_**");
  });

  test("code, pre with language and blockquote", () => {
    expect(renderTelegramHtmlToMarkdown("用 <code>a &lt; b</code>")).toBe("用 `a < b`");
    expect(renderTelegramHtmlToMarkdown("<code>a`b</code>")).toBe("`` a`b ``");
    expect(renderTelegramHtmlToMarkdown('<pre><code class="language-ts">const a = 1 &amp;&amp; 2;\n</code></pre>')).toBe(
      "```ts\nconst a = 1 && 2;\n```",
    );
    expect(renderTelegramHtmlToMarkdown("前<pre>raw <b>not bold</b></pre>后")).toBe("前\n```\nraw <b>not bold</b>\n```\n后");
    expect(renderTelegramHtmlToMarkdown("<blockquote>第一行\n第二行</blockquote>引用完")).toBe("> 第一行\n> 第二行\n引用完");
  });

  test("entities are decoded exactly once and unknown tags stay text", () => {
    expect(renderTelegramHtmlToMarkdown("&amp;lt; &lt;tag&gt; &quot;q&quot; &#39;")).toBe("&lt; <tag> \"q\" '");
    expect(renderTelegramHtmlToMarkdown("<script>alert(1)</script>")).toBe("<script>alert(1)</script>");
    expect(renderTelegramHtmlToMarkdown("<b>未闭合")).toBe("**未闭合**");
    expect(renderTelegramHtmlToMarkdown("")).toBe("");
  });
});

describe("formatOutboundChunks", () => {
  test("telegram-html uses the existing pipeline", () => {
    expect(formatOutboundChunks("你好 **朋友**", "telegram-html", 4000)).toEqual(["你好 <b>朋友</b>"]);
    expect(formatOutboundChunks('hi <whale-sticker id="s1"/>', "telegram-html", 4000)).toEqual(["hi"]);
  });

  test("markdown converts, strips sticker tags and keeps fences valid across chunks", () => {
    expect(formatOutboundChunks("<b>粗</b> **也粗** <whale-sticker id=\"s1\"/>", "markdown", 2000)).toEqual(["**粗** **也粗**"]);
    const code = Array.from({ length: 60 }, (_, i) => `line_${i} = ${i}`).join("\n");
    const chunks = formatOutboundChunks(`<pre><code class="language-py">${code}</code></pre>`, "markdown", 300);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(300);
      expect((c.match(/^```/gm) ?? []).length % 2).toBe(0);
      expect(c.startsWith("```py")).toBe(true);
    }
    expect(chunks.join("\n")).toContain("line_59 = 59");
  });

  test("plain strips all markup and splits to the limit", () => {
    expect(formatOutboundChunks("<b>粗</b> &amp; <a href=\"https://x.dev\">链接</a>", "plain", 100)).toEqual(["粗 & 链接"]);
    const long = Array.from({ length: 50 }, (_, i) => `第${i}段文字内容`).join("\n\n");
    const chunks = formatOutboundChunks(long, "plain", 64);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(64);
  });

  test("empty input yields no chunks and tiny limits are rejected", () => {
    for (const f of ["telegram-html", "markdown", "plain"] as const) expect(formatOutboundChunks("  ", f, 100)).toEqual([]);
    expect(() => formatOutboundChunks("x", "plain", 5)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Telegram channel port

describe("TelegramChannelPort", () => {
  test("delegates to TelegramActionPort with string ids", async () => {
    const repos = freshRepos();
    const fake = new FakeApi();
    const { port } = makePort(repos, fake);
    const ch: ChannelPort = new TelegramChannelPort(port);
    expect(ch.platform).toBe("telegram");
    expect(ch.capabilities).toEqual(TELEGRAM_CAPABILITIES);
    expect(ch.identity).toEqual({ platform: "telegram", id: String(BOT.id), name: BOT.name, username: BOT.username });

    const ids = await ch.sendRichText(String(GROUP_ID), "你好 **朋友**", { replyTo: "10", threadId: "6", silent: true, disableLinkPreview: true });
    expect(ids).toEqual(["500"]);
    const sent = fake.callsOf("sendRichMessage")[0]!;
    expect(sent.args[0]).toBe(GROUP_ID);
    expect(sent.args[1]).toEqual({ html: "你好 <b>朋友</b>" });
    expect(sent.args[2]).toMatchObject({
      reply_parameters: { message_id: 10 },
      message_thread_id: 6,
      disable_notification: true,
    });
    expect(sent.args[2]).not.toHaveProperty("parse_mode");
    expect(sent.args[2]).not.toHaveProperty("link_preview_options");
    expect(repos.messages.get(GROUP_ID, 500)).toMatchObject({ senderId: BOT.id, threadId: 6, content: "你好 朋友" });

    await ch.sendPlainText(String(GROUP_ID), "<b>不解析</b>", { record: false });
    expect(fake.callsOf("sendRichMessage")[1]!.args[1]).toEqual({ blocks: [{ type: "paragraph", text: "<b>不解析</b>" }] });
    expect(repos.messages.get(GROUP_ID, 501)).toBeNull();

    await ch.editRichText!(String(GROUP_ID), "500", "<i>改</i>");
    expect(fake.callsOf("editMessageText")[0]!.args.slice(0, 3)).toEqual([GROUP_ID, 500, { html: "<i>改</i>" }]);
    expect(await ch.deleteMessage!(String(GROUP_ID), "500")).toBe(true);
    const docId = await ch.sendDocument!(String(GROUP_ID), "a.txt", "内容", "说明", { threadId: "6" });
    expect(docId).toBe("502");
    expect(fake.documents[0]).toMatchObject({ chatId: GROUP_ID, filename: "a.txt", content: "内容", caption: "说明" });
    await ch.sendTyping!(String(GROUP_ID), "6");
    expect(fake.callsOf("sendChatAction")[0]!.args).toEqual([GROUP_ID, "typing", { message_thread_id: 6 }]);
  });

  test("rejects non-numeric telegram ids before calling the API", async () => {
    const fake = new FakeApi();
    const { port } = makePort(freshRepos(), fake);
    const ch = new TelegramChannelPort(port);
    await expect(ch.sendRichText("abc", "x")).rejects.toThrow();
    await expect(ch.sendRichText("1", "x", { replyTo: "1.5" })).rejects.toThrow();
    expect(fake.calls.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Registry

const MARKDOWN_CAPS: ChannelCapabilities = {
  richFormat: "markdown",
  maxMessageLength: 2000,
  supportsThreads: true,
  supportsEdit: true,
  supportsDelete: true,
  supportsFiles: false,
  supportsTyping: true,
  supportsStickers: false,
  supportsModeration: false,
};

class FakeAdapter implements ChannelAdapter {
  running = false;
  handler: ((m: InboundMessage) => void | Promise<void>) | null = null;
  sent: Array<{ chatId: string; text: string }> = [];
  readonly port: ChannelPort;

  constructor(
    readonly platform: string,
    private readonly failStart = false,
    private readonly failStop = false,
  ) {
    const self = this;
    this.port = {
      platform,
      capabilities: MARKDOWN_CAPS,
      identity: { platform, id: "bot", name: "bot" },
      async sendRichText(chatId, html) {
        const chunks = formatOutboundChunks(html, MARKDOWN_CAPS.richFormat, MARKDOWN_CAPS.maxMessageLength);
        for (const text of chunks) self.sent.push({ chatId, text });
        return chunks.map((_, i) => String(i));
      },
      async sendPlainText(chatId, text) {
        self.sent.push({ chatId, text });
        return ["0"];
      },
    };
  }

  isRunning() {
    return this.running;
  }

  async start(onMessage: (m: InboundMessage) => void | Promise<void>) {
    if (this.failStart) throw new Error(`${this.platform} connect refused`);
    this.handler = onMessage;
    this.running = true;
  }

  async stop() {
    this.running = false;
    if (this.failStop) throw new Error("stop failed");
  }

  emit(text: string) {
    return this.handler?.({
      platform: this.platform,
      chatId: "c1",
      chatType: "chat",
      chatTitle: "t",
      messageId: "m1",
      senderId: "u1",
      senderName: "U",
      isBot: false,
      text,
      timestampMs: Date.now(),
    });
  }
}

describe("ChannelRegistry", () => {
  test("register, lookup and duplicate protection", () => {
    const reg = new ChannelRegistry();
    const discord = new FakeAdapter("discord");
    reg.register(discord).register(new FakeAdapter("slack"));
    expect(reg.get("discord")).toBe(discord);
    expect(reg.port("discord")).toBe(discord.port);
    expect(reg.list().map((a) => a.platform)).toEqual(["discord", "slack"]);
    expect(reg.has("matrix")).toBe(false);
    expect(reg.get("matrix")).toBeUndefined();
    expect(() => reg.port("matrix")).toThrow();
    expect(() => reg.register(new FakeAdapter("discord"))).toThrow();
    const mismatched = Object.assign(new FakeAdapter("feishu"), {});
    Object.defineProperty(mismatched, "platform", { value: "matrix" });
    expect(() => reg.register(mismatched)).toThrow();
    expect(reg.unregister("slack")).toBe(true);
    expect(reg.list().length).toBe(1);
  });

  test("one failing channel never blocks the others; health reflects it", async () => {
    const reg = new ChannelRegistry();
    const discord = new FakeAdapter("discord");
    const slack = new FakeAdapter("slack", true);
    const tg = new FakeAdapter("feishu");
    reg.register(discord).register(slack).register(tg);
    expect(reg.health()).toMatchObject({ ok: false, running: 0, total: 3 });

    const received: InboundMessage[] = [];
    const report = await reg.startAll(async (m) => {
      if (m.text === "boom") throw new Error("handler exploded");
      received.push(m);
    });
    expect(report.ok.sort()).toEqual(["discord", "feishu"]);
    expect(report.failed).toEqual([{ platform: "slack", error: "slack connect refused" }]);
    const h = reg.health();
    expect(h).toMatchObject({ ok: false, running: 2, total: 3 });
    expect(reg.health("slack")).toMatchObject({ running: false, lastError: "slack connect refused" });
    expect(reg.health("matrix")).toBeUndefined();

    await discord.emit("hello");
    await discord.emit("boom"); // isolated: no throw escapes
    await tg.emit("你好");
    expect(received.map((m) => `${m.platform}:${m.text}`)).toEqual(["discord:hello", "feishu:你好"]);
    expect(reg.health("discord")).toMatchObject({ running: true, lastError: "handler exploded" });
    expect(reg.health("discord")?.lastInboundAt).toBeGreaterThan(0);

    await reg.port("discord").sendRichText("c1", "<b>hi</b>");
    expect(discord.sent).toEqual([{ chatId: "c1", text: "**hi**" }]);
  });

  test("stopAll stops everything and reports failures without throwing", async () => {
    const reg = new ChannelRegistry();
    const a = new FakeAdapter("discord");
    const b = new FakeAdapter("slack", false, true);
    reg.register(a).register(b);
    await reg.startAll(() => {});
    expect(reg.health().ok).toBe(true);
    const report = await reg.stopAll();
    expect(report.ok).toEqual(["discord"]);
    expect(report.failed).toEqual([{ platform: "slack", error: "stop failed" }]);
    expect(a.isRunning()).toBe(false);
    expect(b.isRunning()).toBe(false);
    expect(reg.health()).toMatchObject({ ok: false, running: 0 });
    expect(new ChannelRegistry().health()).toEqual({ ok: false, running: 0, total: 0, channels: [] });
  });
});
