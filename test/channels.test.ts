import { describe, expect, test } from "bun:test";
import { ActionPort, ChannelUnsupportedError, formatOutboundChunks, renderHtmlToMarkdown } from "../src/channels";
import { ChannelRegistry, ChannelUnavailableError } from "../src/channels/registry";
import { ChannelFormatError, type InboundEvent } from "../src/channels/types";
import { ReminderService } from "../src/features/reminders";
import { PrivacyGuard } from "../src/privacy";
import { BOT, FakeChannel, freshRepos, GROUP_ID, GROUP_SCOPE, groupScope, inbound, INSTANCE, makePort, OWNER_DM, OWNER_ID, PLATFORM, silentLog } from "./helpers";

describe("renderHtmlToMarkdown", () => {
  test("inline styles, links and spoilers", () => {
    expect(renderHtmlToMarkdown("<b>粗</b> <i>斜</i> <s>删</s> <u>下划</u> <tg-spoiler>剧透</tg-spoiler>")).toBe("**粗** _斜_ ~~删~~ 下划 ||剧透||");
    expect(renderHtmlToMarkdown('<span class="tg-spoiler">x</span>')).toBe("||x||");
    expect(renderHtmlToMarkdown('看 <a href="https://example.com/a_(b)">这里</a>')).toBe("看 [这里](https://example.com/a_%28b%29)");
    expect(renderHtmlToMarkdown('<a href="https://x.dev">https://x.dev</a>')).toBe("https://x.dev");
    expect(renderHtmlToMarkdown("<b> 空格 </b>")).toBe("**空格**");
    expect(renderHtmlToMarkdown("<b>粗<i>斜</i></b>")).toBe("**粗_斜_**");
  });

  test("code, pre with language and blockquote", () => {
    expect(renderHtmlToMarkdown("用 <code>a &lt; b</code>")).toBe("用 `a < b`");
    expect(renderHtmlToMarkdown("<code>a`b</code>")).toBe("`` a`b ``");
    expect(renderHtmlToMarkdown('<pre><code class="language-ts">const a = 1 &amp;&amp; 2;\n</code></pre>')).toBe("```ts\nconst a = 1 && 2;\n```");
    expect(renderHtmlToMarkdown("前<pre>raw <b>not bold</b></pre>后")).toBe("前\n```\nraw <b>not bold</b>\n```\n后");
    expect(renderHtmlToMarkdown("<blockquote>第一行\n第二行</blockquote>引用完")).toBe("> 第一行\n> 第二行\n引用完");
  });

  test("entities are decoded exactly once and unknown tags stay text", () => {
    expect(renderHtmlToMarkdown("&amp;lt; &lt;tag&gt; &quot;q&quot; &#39;")).toBe("&lt; <tag> \"q\" '");
    expect(renderHtmlToMarkdown("<script>alert(1)</script>")).toBe("<script>alert(1)</script>");
    expect(renderHtmlToMarkdown("<b>未闭合")).toBe("**未闭合**");
    expect(renderHtmlToMarkdown("")).toBe("");
  });
});

describe("formatOutboundChunks", () => {
  test("html channels get the sanitized subset", () => {
    expect(formatOutboundChunks("你好 **朋友**", "html", 4000)).toEqual(["你好 <b>朋友</b>"]);
    expect(formatOutboundChunks("<script>x</script><b>ok</b>", "html", 4000).join("")).not.toContain("<script>");
    // Compiled HTML is not run through the Markdown converter a second time.
    expect(formatOutboundChunks("2 ** 3 ** 4", "html", 4000, { markdown: false })).toEqual(["2 ** 3 ** 4"]);
  });

  test("markdown channels get converted text with fences valid across chunks", () => {
    expect(formatOutboundChunks("<b>粗</b> **也粗**", "markdown", 2000)).toEqual(["**粗** **也粗**"]);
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

  test("plain channels get tag-free text split to the limit; a link keeps its address", () => {
    expect(formatOutboundChunks('<b>粗</b> &amp; <a href="https://x.dev">链接</a>', "plain", 100)).toEqual(["粗 & 链接 (https://x.dev)"]);
    const long = Array.from({ length: 50 }, (_, i) => `第${i}段文字内容`).join("\n\n");
    const chunks = formatOutboundChunks(long, "plain", 64);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(64);
  });

  test("empty input yields no chunks and tiny limits are rejected", () => {
    for (const f of ["html", "markdown", "plain"] as const) expect(formatOutboundChunks("  ", f, 100)).toEqual([]);
    expect(() => formatOutboundChunks("x", "plain", 5)).toThrow("maxLength too small");
  });
});

describe("ChannelRegistry", () => {
  class Flaky extends FakeChannel {
    failStart = false;
    failStop = false;
    override async start(sink: Parameters<FakeChannel["start"]>[0]) {
      if (this.failStart) throw new Error(`${this.instanceId} connect refused`);
      await super.start(sink);
    }
    override async stop() {
      await super.stop();
      if (this.failStop) throw new Error("stop failed");
    }
  }
  const message = (instanceId: string, text: string): InboundEvent => ({ type: "message", message: inbound({ text, instanceId }) });

  test("an empty registry is a normal state", async () => {
    const reg = new ChannelRegistry();
    expect(reg.size).toBe(0);
    expect(reg.health()).toEqual({ ok: false, running: 0, total: 0, channels: [] });
    expect(await reg.startAll(() => undefined)).toEqual({ ok: [], failed: [] });
    expect(await reg.stopAll()).toEqual({ ok: [], failed: [] });
    expect(reg.findPort("main")).toBeUndefined();
    expect(() => reg.port("main")).toThrow(ChannelUnavailableError);
  });

  test("register, lookup and duplicate protection: one adapter per instance id", () => {
    const reg = new ChannelRegistry();
    const first = new FakeChannel("tg-a", "telegram");
    // Two instances of one platform are two channels.
    reg.register(first).register(new FakeChannel("tg-b", "telegram")).register(new FakeChannel("disc", "discord"));
    expect(reg.get("tg-a")).toBe(first);
    expect(reg.port("tg-a")).toBe(first.port);
    expect(reg.findPort("tg-a")).toBe(first.port);
    expect(reg.list().map((a) => `${a.instanceId}:${a.platform}`)).toEqual(["tg-a:telegram", "tg-b:telegram", "disc:discord"]);
    expect(reg.has("matrix")).toBe(false);
    expect(reg.get("matrix")).toBeUndefined();
    expect(() => reg.register(new FakeChannel("tg-a", "telegram"))).toThrow("channel already registered");
    expect(() => reg.register(new FakeChannel("Bad Id"))).toThrow("invalid channel instance id");
    expect(() => reg.register(new FakeChannel("global"))).toThrow("invalid channel instance id");
    const mismatched = new FakeChannel("feishu");
    Object.defineProperty(mismatched, "instanceId", { value: "other" });
    expect(() => reg.register(mismatched)).toThrow("exposes a port for feishu");
    expect(reg.unregister("tg-b")).toBe(true);
    expect(reg.unregister("tg-b")).toBe(false);
    expect(reg.size).toBe(2);
  });

  test("one failing channel never blocks the others; health reflects it", async () => {
    const reg = new ChannelRegistry();
    const a = new Flaky("alpha");
    const b = new Flaky("beta");
    const c = new Flaky("gamma");
    b.failStart = true;
    reg.register(a).register(b).register(c);
    expect(reg.health()).toMatchObject({ ok: false, running: 0, total: 3 });

    const received: string[] = [];
    const report = await reg.startAll(async (event) => {
      if (event.type !== "message") return;
      if (event.message.text === "boom") throw new Error("handler exploded");
      received.push(`${event.message.instanceId}:${event.message.text}`);
    });
    expect(report.ok.sort()).toEqual(["alpha", "gamma"]);
    expect(report.failed).toEqual([{ instanceId: "beta", error: "beta connect refused" }]);
    expect(reg.health()).toMatchObject({ ok: false, running: 2, total: 3 });
    expect(reg.health("beta")).toEqual({ instanceId: "beta", platform: "fake", running: false, lastError: "beta connect refused" });
    expect(reg.health("matrix")).toBeUndefined();

    await a.emit(message("alpha", "hello"));
    await a.emit(message("alpha", "boom")); // isolated: no throw escapes
    await c.emit(message("gamma", "你好"));
    expect(received).toEqual(["alpha:hello", "gamma:你好"]);
    expect(reg.health("alpha")).toMatchObject({ running: true, lastError: "handler exploded" });
    expect(reg.health("alpha")?.lastInboundAt).toBeGreaterThan(0);
    expect(reg.health("gamma")?.lastError).toBeUndefined();

    // The failed one can be started again on its own once it works.
    b.failStart = false;
    await reg.start("beta");
    expect(reg.health()).toMatchObject({ ok: true, running: 3 });
    await b.emit(message("beta", "late"));
    expect(received.at(-1)).toBe("beta:late");
  });

  test("channels can be added and removed while running", async () => {
    const reg = new ChannelRegistry();
    const early = new Flaky("early");
    // Before startAll, start() only checks the instance exists.
    reg.register(early);
    await reg.start("early");
    expect(early.isRunning()).toBe(false);
    await expect(reg.start("missing")).rejects.toThrow(ChannelUnavailableError);

    const seen: string[] = [];
    await reg.startAll((event) => { if (event.type === "message") seen.push(event.message.text); });
    const late = new Flaky("late");
    await reg.add(late);
    expect(late.isRunning()).toBe(true);
    await late.emit(message("late", "from the new channel"));
    expect(seen).toEqual(["from the new channel"]);

    const broken = new Flaky("broken");
    broken.failStart = true;
    await expect(reg.add(broken)).rejects.toThrow("broken connect refused");
    expect(reg.health("broken")).toMatchObject({ running: false, lastError: "broken connect refused" });

    late.failStop = true;
    expect(await reg.remove("late")).toBe(true); // a failing stop is logged, never thrown
    expect(late.isRunning()).toBe(false);
    expect(reg.has("late")).toBe(false);
    expect(reg.findPort("late")).toBeUndefined();
    expect(await reg.remove("late")).toBe(false);
  });

  test("stopAll stops everything and reports failures without throwing", async () => {
    const reg = new ChannelRegistry();
    const a = new Flaky("alpha");
    const b = new Flaky("beta");
    b.failStop = true;
    reg.register(a).register(b);
    await reg.startAll(() => undefined);
    expect(reg.health().ok).toBe(true);
    const report = await reg.stopAll();
    expect(report.ok).toEqual(["alpha"]);
    expect(report.failed).toEqual([{ instanceId: "beta", error: "stop failed" }]);
    expect(a.isRunning() || b.isRunning()).toBe(false);
    expect(reg.health()).toMatchObject({ ok: false, running: 0 });
    // An adapter whose isRunning throws counts as stopped.
    a.isRunning = () => { throw new Error("gone"); };
    expect(reg.health("alpha")?.running).toBe(false);
  });
});

describe("ActionPort", () => {
  test("addresses a conversation by scope key and records what it sent", async () => {
    const repos = freshRepos();
    const { port, fake } = makePort(repos);
    expect(port.isAvailable(GROUP_SCOPE)).toBe(true);
    expect(port.identity("main")).toEqual(BOT);
    const ids = await port.sendHtml(GROUP_SCOPE, "<b>你好</b> <script>x</script>", { replyTo: "7", threadId: "3", silent: true });
    expect(ids).toEqual(["500"]);
    expect(fake.calls[0]).toEqual({
      method: "send",
      args: [GROUP_ID, { format: "html", text: expect.stringContaining("<b>你好</b>") }, { replyTo: "7", threadId: "3", silent: true, buttons: undefined }],
    });
    expect(fake.sent[0]!.text).not.toContain("<script>");
    const [stored] = repos.messages.recent(GROUP_SCOPE, 10);
    expect(stored).toMatchObject({ scopeKey: GROUP_SCOPE, messageId: "500", threadId: "3", senderId: BOT.id, senderName: BOT.name, replyToId: "7", kind: "text" });
    expect(stored!.content).toStartWith("你好");
    // `record: false` keeps placeholders and notices out of the history.
    await port.sendHtml(GROUP_SCOPE, "notice", { record: false });
    await port.sendPlain(OWNER_DM, "1 < 2 & <b>literal</b>");
    expect(fake.sent[2]).toMatchObject({ chatId: OWNER_ID, format: "plain", text: "1 < 2 & <b>literal</b>" });
    expect(repos.messages.recent(GROUP_SCOPE, 10)).toHaveLength(1);
    expect(repos.messages.recent(OWNER_DM, 10)).toHaveLength(1);
  });

  test("long text is split at the channel's limit; reply target and buttons go on the first chunk only", async () => {
    const repos = freshRepos();
    const { port, fake } = makePort(repos);
    fake.capabilities = { ...fake.capabilities, maxMessageLength: 200 };
    const buttons = [[{ text: "确认", data: "act:1" }]];
    const ids = await port.sendHtml(GROUP_SCOPE, Array.from({ length: 40 }, (_, i) => `第 ${i} 段：一些内容。`).join("\n\n"), { replyTo: "9", buttons });
    expect(ids.length).toBeGreaterThan(1);
    for (const m of fake.sent) expect(m.text.length).toBeLessThanOrEqual(200);
    expect(fake.sent[0]!.opts).toMatchObject({ replyTo: "9", buttons });
    for (const m of fake.sent.slice(1)) expect(m.opts).toMatchObject({ replyTo: undefined, buttons: undefined });
    expect(repos.messages.recent(GROUP_SCOPE, 50)).toHaveLength(ids.length);
  });

  test("each channel gets its own dialect; rejected markup is re-sent as plain text", async () => {
    const repos = freshRepos();
    const { port, fake } = makePort(repos);
    fake.capabilities = { ...fake.capabilities, richFormat: "markdown" };
    await port.sendHtml(GROUP_SCOPE, "<b>粗</b> 和 <code>码</code>");
    expect(fake.sent[0]).toMatchObject({ format: "markdown", text: "**粗** 和 `码`" });
    fake.capabilities = { ...fake.capabilities, richFormat: "plain" };
    await port.sendHtml(GROUP_SCOPE, "<b>粗</b> &amp; 细");
    expect(fake.sent[1]).toMatchObject({ format: "plain", text: "粗 & 细" });

    fake.capabilities = { ...fake.capabilities, richFormat: "html" };
    let attempts = 0;
    fake.handlers.send = (_chat: string, message: { format: string }) => {
      attempts++;
      if (message.format === "html") throw new ChannelFormatError("can't parse entities");
      return "900";
    };
    expect(await port.sendHtml(GROUP_SCOPE, "<b>粗</b> &amp; 细")).toEqual(["900"]);
    expect(attempts).toBe(2);
    expect(fake.sent.at(-1)).toMatchObject({ format: "plain", text: "粗 & 细" });
    // Any other failure is the caller's to handle.
    fake.handlers.send = () => { throw new Error("chat not found"); };
    await expect(port.sendHtml(GROUP_SCOPE, "x")).rejects.toThrow("chat not found");
    await expect(port.sendPlain(GROUP_SCOPE, "x")).rejects.toThrow("chat not found");
  });

  test("replaceHtml edits the placeholder, sends the overflow and falls back to new messages", async () => {
    const repos = freshRepos();
    const { port, fake } = makePort(repos);
    expect(await port.replaceHtml(GROUP_SCOPE, "77", "最终<b>回复</b>", { replyTo: "5" })).toEqual(["77"]);
    expect(fake.callsOf("edit")[0]!.args.slice(0, 3)).toEqual([GROUP_ID, "77", { format: "html", text: "最终<b>回复</b>" }]);
    expect(fake.callsOf("send")).toHaveLength(0);
    expect(repos.messages.recent(GROUP_SCOPE, 5)[0]).toMatchObject({ messageId: "77", replyToId: "5", content: "最终回复" });
    expect(await port.replaceHtml(GROUP_SCOPE, "77", "   ")).toEqual([]);

    fake.capabilities = { ...fake.capabilities, maxMessageLength: 120 };
    const long = Array.from({ length: 20 }, (_, i) => `第 ${i} 段：一些内容。`).join("\n\n");
    const ids = await port.replaceHtml(GROUP_SCOPE, "78", long);
    expect(ids[0]).toBe("78");
    expect(ids.length).toBe(1 + fake.callsOf("send").length);
    expect(ids.length).toBeGreaterThan(1);

    fake.calls.length = 0;
    fake.handlers.edit = () => { throw new Error("message to edit not found"); };
    expect(await port.replaceHtml(GROUP_SCOPE, "79", "回复")).toEqual([String(fake.nextMessageId - 1)]);
    expect(fake.sent.map((m) => m.text)).toEqual(["回复"]);
    // The reply stands on its own: the placeholder with its preview is removed.
    expect(fake.callsOf("deleteMessage").map((c) => c.args)).toEqual([[GROUP_ID, "79"]]);
    // A markup rejection on edit retries as plain text before giving up on the placeholder.
    fake.calls.length = 0;
    fake.handlers.edit = (_c: string, _id: string, message: { format: string }) => {
      if (message.format === "html") throw new ChannelFormatError("bad markup");
    };
    expect(await port.replaceHtml(GROUP_SCOPE, "80", "<b>粗</b>")).toEqual(["80"]);
    expect(fake.callsOf("edit").map((c) => (c.args[2] as { format: string }).format)).toEqual(["html", "plain"]);
    await port.editHtml(GROUP_SCOPE, "80", "<i>改</i>", { buttons: [] });
    expect(fake.callsOf("edit").at(-1)!.args).toEqual([GROUP_ID, "80", { format: "plain", text: "改" }, { buttons: [] }]);
  });

  test("deleting reports per message and never throws", async () => {
    const repos = freshRepos();
    const { port, fake } = makePort(repos);
    fake.handlers.deleteMessage = (_chat: string, id: string) => {
      if (id === "3") throw new Error("message can't be deleted");
      return id !== "2";
    };
    expect(await port.deleteMessages(GROUP_SCOPE, ["1", "2", "3", "1", "4"])).toEqual({
      submitted: ["1", "4"], failed: ["2", "3"], errors: ["message can't be deleted"],
    });
    expect(await port.deleteMessage(GROUP_SCOPE, "3")).toBe(false);
    expect(await port.deleteMessage(GROUP_SCOPE, "1")).toBe(true);
    expect(await port.deleteMessages(groupScope("-1", "elsewhere"), ["1"])).toEqual({
      submitted: [], failed: ["1"], errors: ["channel instance is not connected: elsewhere"],
    });
  });

  test("files are built in memory and pass the privacy scrub like every other text", async () => {
    const repos = freshRepos();
    const privacy = new PrivacyGuard({ isOwnerDm: () => false, log: silentLog, detectPublicIp: false });
    privacy.add("hunter2-super-secret");
    const { port, fake } = makePort(repos, new FakeChannel(), privacy);
    const id = await port.sendDocumentBuffer(GROUP_SCOPE, "export.txt", "行一\ntoken=hunter2-super-secret\n", "含 hunter2-super-secret 的说明", { threadId: "4" });
    expect(fake.documents).toHaveLength(1);
    expect(fake.documents[0]).toMatchObject({ chatId: GROUP_ID, filename: "export.txt" });
    expect(fake.documents[0]!.content).toStartWith("行一\n");
    expect(JSON.stringify(fake.documents)).not.toContain("hunter2-super-secret");
    expect(repos.messages.recent(GROUP_SCOPE, 5, "4")[0]).toMatchObject({ messageId: id, kind: "media" });
    await port.sendHtml(GROUP_SCOPE, "key: hunter2-super-secret");
    await port.sendPlain(GROUP_SCOPE, "key: hunter2-super-secret");
    await port.editHtml(GROUP_SCOPE, "1", "key: hunter2-super-secret");
    await port.sendDraft(GROUP_SCOPE, 1, "key: hunter2-super-secret");
    expect(JSON.stringify(fake.calls)).not.toContain("hunter2-super-secret");
    expect(JSON.stringify(repos.messages.recent(GROUP_SCOPE, 10))).not.toContain("hunter2-super-secret");
  });

  test("a registered channel that is not running is not available, so a due reminder waits for it (BUG-10)", async () => {
    const repos = freshRepos();
    const { port, fake, channels } = makePort(repos);
    // Registered, but its connection is not up (a reverse WebSocket nobody connected to yet, a reconnect).
    fake.running = false;
    expect(channels.has(INSTANCE)).toBe(true);
    expect(channels.isRunning(INSTANCE)).toBe(false);
    expect(port.isAvailable(GROUP_SCOPE)).toBe(false);
    fake.running = true;
    expect(channels.isRunning(INSTANCE)).toBe(true);
    expect(port.isAvailable(GROUP_SCOPE)).toBe(true);
    // An adapter whose check throws counts as not running; an unknown instance as well.
    const broken = new FakeChannel("broken");
    broken.isRunning = () => { throw new Error("boom"); };
    channels.register(broken);
    expect(channels.isRunning("broken")).toBe(false);
    expect(port.isAvailable("broken:chat:-1")).toBe(false);
    expect(channels.isRunning("nowhere")).toBe(false);
    expect(port.isAvailable("nowhere:chat:-1")).toBe(false);

    // The reminder is not claimed and lost while the channel is down: it stays pending and is sent once when it is up.
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Group" });
    repos.settings.updateChatConfig(GROUP_SCOPE, { selfRemind: true });
    const clock = { now: 1_800_000_000_000 };
    const reminders = new ReminderService({ repos, port, log: silentLog, now: () => clock.now });
    const note = repos.reminders.create({ scopeKey: GROUP_SCOPE, userId: "7", userName: "Ann", text: "stretch", dueAt: clock.now + 60_000, replyToId: null }, clock.now);
    const statusOf = () => repos.db.query<{ status: string }, [number]>("SELECT status FROM reminders WHERE id = ?").get(note.id)?.status;
    clock.now += 60_000;
    fake.running = false;
    expect(await reminders.tick()).toBe(0);
    expect(statusOf()).toBe("pending");
    expect(fake.sent).toEqual([]);
    fake.running = true;
    expect(await reminders.tick()).toBe(1);
    expect(statusOf()).toBe("sent");
    expect(await reminders.tick()).toBe(0);
    expect(fake.sent).toHaveLength(1);
  });

  test("a conversation whose channel is not connected fails every send, softly where best-effort", async () => {
    const repos = freshRepos();
    const port = new ActionPort(new ChannelRegistry(), repos, silentLog);
    expect(port.isAvailable(GROUP_SCOPE)).toBe(false);
    expect(port.identity("main")).toBeUndefined();
    expect(port.directory("main")).toBeUndefined();
    await expect(port.sendHtml(GROUP_SCOPE, "x")).rejects.toThrow(ChannelUnavailableError);
    await expect(port.sendPlain(GROUP_SCOPE, "x")).rejects.toThrow(ChannelUnavailableError);
    await expect(port.sendDocumentBuffer(GROUP_SCOPE, "a.txt", "x")).rejects.toThrow(ChannelUnavailableError);
    expect(() => port.moderation(GROUP_SCOPE)).toThrow(ChannelUnavailableError);
    expect(() => port.capabilities(GROUP_SCOPE)).toThrow(ChannelUnavailableError);
    expect(() => port.capabilities("global")).toThrow("not a conversation scope");
    expect(await port.deleteMessage(GROUP_SCOPE, "1")).toBe(false);
    expect(port.messageLink(GROUP_SCOPE, { chatType: "group", title: "g", username: "g" }, "1")).toBeNull();
    await port.sendTyping(GROUP_SCOPE);
    await port.answerAction("main", "a1", "ok");
    expect(repos.messages.recent(GROUP_SCOPE, 5)).toEqual([]);
  });

  test("optional abilities a channel lacks are refused by name or skipped", async () => {
    const repos = freshRepos();
    const fake = new FakeChannel();
    const bare = fake.port as unknown as Record<string, unknown>;
    for (const key of ["edit", "deleteMessage", "sendDocument", "sendTyping", "sendDraft", "answerAction", "messageLink", "moderation", "directory"]) delete bare[key];
    const { port } = makePort(repos, fake);
    expect(() => port.moderation(GROUP_SCOPE)).toThrow(ChannelUnsupportedError);
    await expect(port.editHtml(GROUP_SCOPE, "1", "x")).rejects.toThrow("cannot edit messages");
    await expect(port.sendDocumentBuffer(GROUP_SCOPE, "a.txt", "x")).rejects.toThrow("cannot send files");
    expect(await port.sendDraft(GROUP_SCOPE, 1, "x")).toBe(false);
    expect(await port.deleteMessage(GROUP_SCOPE, "1")).toBe(false);
    expect((await port.deleteMessages(GROUP_SCOPE, ["1"])).errors).toEqual(["channel fake cannot delete messages"]);
    expect(port.directory("main")).toBeUndefined();
    expect(port.messageLink(GROUP_SCOPE, { chatType: "group", title: "g", username: "g" }, "1")).toBeNull();
    // Without edit, a placeholder is replaced by sending the reply as a new message.
    expect(await port.replaceHtml(GROUP_SCOPE, "1", "回复")).toEqual(["500"]);
    await port.sendTyping(GROUP_SCOPE);
    await port.answerAction("main", "a1");
  });

  test("moderation and links use the platform chat id of the scope", async () => {
    const repos = freshRepos();
    const { port, fake } = makePort(repos);
    const { chatId, moderation } = port.moderation(GROUP_SCOPE);
    expect(chatId).toBe(GROUP_ID);
    await moderation.mute(chatId, "7", 123);
    expect(fake.callsOf("mute")[0]!.args).toEqual([GROUP_ID, "7", 123]);
    expect(port.messageLink(GROUP_SCOPE, { chatType: "group", title: "g", username: "grp" }, "42")).toBe("https://chat.example/grp/42");
    expect(port.messageLink(GROUP_SCOPE, { chatType: "group", title: "g", username: null }, "42")).toBeNull();
    expect(port.capabilities(GROUP_SCOPE).supportsModeration).toBe(true);
  });
});
