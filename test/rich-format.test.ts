import { expect, test } from "bun:test";
import { Bot } from "grammy";
import type { Update } from "grammy/types";
import { TelegramActionPort, type TelegramApi } from "../src/bot/action-port";
import { htmlToPlain, isParseEntitiesError, richHtml, richPlain, sanitizeHtml, splitHtml } from "../src/bot/format";
import { registerCallbackHandlers } from "../src/bot/handlers/callback";
import type { VerificationService } from "../src/bot/verification";
import { formatOutboundChunks } from "../src/channels/format";
import type { Repos } from "../src/db/repo";
import { ActionTokenStore, compileTelegramMarkdown, displayWidth, DraftStreamer, parseMarkdown, renderMarkdown } from "../src/format";
import type { Logger } from "../src/logger";
import type { Capability } from "../src/scope";

const log = { error() {}, debug() {}, warn() {} } as unknown as Logger;
const rows = (count: number, name = "repo") =>
  ["| Repo | Delta |", "| --- | ---: |", ...Array.from({ length: count }, (_, i) => "| " + name + i + " | 0 |")].join("\n");

test("wraps Telegram HTML as rich messages, keeping line breaks and code blocks", () => {
  expect(richHtml("<b>a</b>\nb\r\n\nc")).toEqual({ html: "<b>a</b><br>b<br><br>c" });
  expect(richHtml('x\n<pre><code class="language-ts">a\nb</code></pre>\ny')).toEqual({
    html: 'x<br><pre><code class="language-ts">a\nb</code></pre><br>y',
  });
  expect(richPlain("<b>raw</b>\nline\n\n  \n\nnext")).toEqual({
    blocks: [{ type: "paragraph", text: "<b>raw</b>\nline" }, { type: "paragraph", text: "next" }],
  });
  expect(richPlain("   ")).toEqual({ blocks: [{ type: "paragraph", text: "…" }] });
  expect(isParseEntitiesError({ error_code: 400, description: "Bad Request: can't parse rich message" })).toBe(true);
  expect(isParseEntitiesError({ error_code: 400, description: "Bad Request: can't parse entities" })).toBe(true);
  expect(isParseEntitiesError({ error_code: 400, description: "Bad Request: chat not found" })).toBe(false);
});

test("parses the GFM subset and keeps identifiers and raw HTML", () => {
  const source = [
    "###### Title", "**bold and *italic*** _italic_ ~~gone~~ ||secret|| snake_case_identifier",
    "\x60<safe>\x60 [link](https://example.com/a(b)) <b>*raw*</b>",
    "---", "- item", "2. second", "> quote", "**> expandable", "> continuation",
    ":::details Title", "More", ":::", "~~~ts", "a < b", "~~~",
  ].join("\n");
  const ast = parseMarkdown(source);
  expect(ast.blocks.map((block) => block.kind)).toEqual([
    "heading", "paragraph", "rule", "list", "list", "quote", "quote", "quote", "fence",
  ]);
  expect(renderMarkdown(ast)).toBe(source);
  expect(compileTelegramMarkdown(source).html).toBe([
    "<b>Title</b>",
    "<b>bold and <i>italic</i></b> <i>italic</i> <s>gone</s> <tg-spoiler>secret</tg-spoiler> snake_case_identifier",
    '<code>&lt;safe&gt;</code> <a href="https://example.com/a(b)">link</a> <b>*raw*</b>',
    "────────", "• item", "2. second", "<blockquote>quote</blockquote>",
    "<blockquote expandable>expandable\ncontinuation</blockquote>",
    "<blockquote expandable><b>Title</b>\nMore</blockquote>",
    '<pre><code class="language-ts">a &lt; b</code></pre>',
  ].join("\n"));
  const html = '<pre><code class="language-ts"># keep\n- **keep**\n&lt;&amp;</code></pre>';
  expect(sanitizeHtml(html)).toBe(html);
  expect(sanitizeHtml("\\*literal\\* [x](javascript:alert(1))")).toBe("*literal* x");
  expect(sanitizeHtml("~~~\n<b>\n# title\n</b>\n~~~")).toBe("<pre><code>&lt;b&gt;\n# title\n&lt;/b&gt;</code></pre>");
});

test("aligns CJK, fullwidth characters, accents and escaped table cells", () => {
  expect(displayWidth("中Ａe\u0301")).toBe(5);
  expect(displayWidth("\u0301👩‍💻𠀀")).toBe(4);
  const source = "| 庫 | Value |\n| --- | --- |\n| 中文 | e\u0301 |\n| Ａ | a\\|b & |";
  expect(compileTelegramMarkdown(source).html).toBe("<pre>庫   | Value\n-----+------\n中文 | e\u0301\nＡ   | a|b &amp;</pre>");
});

test("wide and collapsed tables preserve every zero-delta row and keep totals visible", () => {
  const wide = "長".repeat(24);
  const cards = compileTelegramMarkdown(rows(20, wide));
  expect(cards.suggestedMarkdownAttachment).toBeUndefined();
  expect(cards.html).toContain("• <b>" + wide + "19</b>  0");
  expect(cards.html.match(/•/g)).toHaveLength(20);
  const original = rows(20) + "\n| 總計 | 0 |";
  const result = compileTelegramMarkdown(original);
  expect(result.html).toStartWith("• <b>總計</b>  0\n<blockquote expandable>");
  expect(result.html).toContain("repo19</b>  0</blockquote>");
  expect(result.suggestedMarkdownAttachment).toBe(original);
  const supplied = compileTelegramMarkdown(rows(2), { summaryRow: ["Total", "0"], collapseAfterRows: 1 });
  expect(supplied.html).toStartWith("• <b>Total</b>  0\n");
  expect(supplied.suggestedMarkdownAttachment).toEndWith("| Total | 0 |");
});

test("validates Telegram entity attributes and keeps valid entities atomic across chunks", () => {
  const time = '<tg-time unix="1234567890" format="r">today</tg-time>';
  const emoji = '<tg-emoji emoji-id="5368324170671202286">👍</tg-emoji>';
  expect(sanitizeHtml("<tg-time unix='1234567890' format=r foo=x>today</tg-time>" + emoji)).toBe(time + emoji);
  expect(sanitizeHtml("<tg-time unix=-123>past</tg-time>")).toBe('<tg-time unix="-123">past</tg-time>');
  expect(sanitizeHtml('<tg-time unix="1e9">x</tg-time><tg-time unix="12" format="z">y</tg-time><tg-emoji emoji-id="abc">z</tg-emoji>')).toBe("xyz");
  const source = "<b>" + "x".repeat(50) + emoji + time + "x".repeat(50) + "</b>";
  const chunks = splitHtml(sanitizeHtml(source), 80);
  expect(chunks.every((chunk) => chunk.length <= 80 && chunk === sanitizeHtml(chunk))).toBe(true);
  expect(chunks.filter((chunk) => chunk.includes(emoji))).toHaveLength(1);
  expect(chunks.filter((chunk) => chunk.includes(time))).toHaveLength(1);
  expect(htmlToPlain(chunks.join(""))).toBe(htmlToPlain(source));
  expect(formatOutboundChunks(time + " " + emoji, "markdown", 200)).toEqual(["today 👍"]);
  expect(formatOutboundChunks(time + " " + emoji, "plain", 200)).toEqual(["today 👍"]);
});

function makePort(api: Partial<TelegramApi>): TelegramActionPort {
  return new TelegramActionPort(api as TelegramApi, {} as Repos, log, () => ({ id: 1, name: "bot", username: "bot" }), {
    forChat: (_id, text) => text.replaceAll("secret-value", "[hidden]"),
  });
}

test("scrubs photo captions and sends overflow in the topic while preserving long links", async () => {
  let caption = "";
  const messages: string[] = [];
  const port = makePort({
    sendPhoto: async (_id, _photo, opts) => {
      expect(opts?.message_thread_id).toBe(4);
      caption = opts?.caption ?? "";
      return { message_id: 11 } as Awaited<ReturnType<NonNullable<TelegramApi["sendPhoto"]>>>;
    },
    sendRichMessage: async (_id, rich, opts) => {
      expect(opts?.message_thread_id).toBe(4);
      messages.push(rich.html ?? "");
      return { message_id: 12 } as Awaited<ReturnType<TelegramApi["sendRichMessage"]>>;
    },
  });
  const link = '<a href="https://example.com/' + "a".repeat(1200) + '">secret-value</a>';
  expect(await port.sendPhoto(123, "file-id", { caption: link + "b".repeat(1100), threadId: 4, record: false })).toEqual([11, 12]);
  expect(caption).toContain(link.replace("secret-value", "[hidden]"));
  expect(htmlToPlain(caption).length).toBeLessThanOrEqual(1024);
  expect(htmlToPlain(caption + messages.join(""))).toBe("[hidden]" + "b".repeat(1100));
});

test("scrubs and sanitizes each album caption", async () => {
  const port = makePort({
    sendMediaGroup: async (_id, media) => {
      expect(media.map((item) => item.caption)).toEqual(["<b>[hidden]</b>", "&lt;script&gt;"]);
      return [{ message_id: 1 }, { message_id: 2 }] as Awaited<ReturnType<NonNullable<TelegramApi["sendMediaGroup"]>>>;
    },
  });
  expect(await port.sendMediaGroup(9, [
    { type: "photo", media: "one", caption: "<b>secret-value</b>" },
    { type: "photo", media: "two", caption: "<script>" },
  ], { record: false })).toEqual([1, 2]);
});

test("sends a full in-memory Markdown attachment when requested", async () => {
  const port = makePort({
    sendRichMessage: async (_id, rich) => {
      expect(rich.html).toContain("<blockquote expandable>");
      expect(rich.html).not.toContain("secret-value");
      return { message_id: 21 } as Awaited<ReturnType<TelegramApi["sendRichMessage"]>>;
    },
  });
  port.sendDocumentBuffer = async (_id, name, body, _caption, opts) => {
    expect(name).toBe("report.md");
    expect(body).toBe(rows(21, "[hidden]"));
    expect(opts?.threadId).toBe(2);
    return 22;
  };
  expect(await port.sendRichMarkdown(123, rows(21, "secret-value"), {
    markdownAttachment: "report.md", threadId: 2, record: false,
  })).toEqual([21, 22]);
});

test("throttles drafts, sanitizes partial HTML and persists the final output once", async () => {
  const values: string[] = [];
  const port = makePort({
    sendRichMessageDraft: async (_chat, id, rich, opts, signal) => {
      expect(id).toBeGreaterThan(0);
      expect(opts).toMatchObject({ message_thread_id: 8, can_stop: true, keep_on_stop: true });
      expect(signal?.aborted).toBe(false);
      values.push(rich.html ?? "");
      return true;
    },
    sendRichMessage: async (_chat, rich) => {
      values.push(rich.html ?? "");
      return { message_id: 7 } as Awaited<ReturnType<TelegramApi["sendRichMessage"]>>;
    },
  });
  const opts = { threadId: 8, record: false, canStop: true, keepOnStop: true };
  const draft = new DraftStreamer(port, 3, opts);
  await draft.update("<b>secret-value</b><tg-ti");
  await draft.update("within interval");
  expect(values).toEqual(["<b>[hidden]</b>"]);
  expect(await draft.finish("finished")).toEqual([7]);
  expect(await draft.finish("ignored")).toEqual([7]);
  expect(values.at(-1)).toBe("finished");
  const unthrottled = new DraftStreamer(port, 3, { ...opts, intervalMs: 0 });
  await unthrottled.update("same");
  await unthrottled.update("same");
  expect(values.filter((value) => value === "same")).toHaveLength(1);
  unthrottled.abort();
  expect(unthrottled.signal.aborted).toBe(true);
  await unthrottled.update("after abort");
  expect(await unthrottled.finish("after abort")).toEqual([]);
  expect(values).not.toContain("after abort");
});

test.each([undefined, { error_code: 404, description: "Not Found" }, {
  error_code: 400, description: "Bad Request: sendRichMessageDraft is not supported in group chats",
}])("degrades to typing when draft previews are unavailable (%j)", async (error) => {
  let attempts = 0;
  let typing = 0;
  const port = makePort({
    sendRichMessageDraft: error ? async () => { attempts++; throw error; } : undefined,
    sendChatAction: async () => { typing++; return true; },
  });
  const draft = new DraftStreamer(port, 4, { intervalMs: 0 });
  await draft.update("first");
  await draft.update("second");
  expect(attempts).toBe(error ? 1 : 0);
  expect(typing).toBe(1);
  draft.abort();
});

test("retries invalid draft markup with plain blocks and surfaces unrelated errors", async () => {
  const sent: unknown[] = [];
  const port = makePort({
    sendRichMessageDraft: async (_chat, _id, preview) => {
      sent.push(preview);
      if (preview.html !== undefined) throw { error_code: 400, description: "Bad Request: can't parse rich message" };
      return true;
    },
  });
  expect(await port.sendDraft(3, 3, "<b>x</b>")).toBe(true);
  expect(sent).toEqual([{ html: "<b>x</b>" }, { blocks: [{ type: "paragraph", text: "x" }] }]);
  await expect(makePort({
    sendRichMessageDraft: async () => { throw new Error("network error"); },
  }).sendDraft(3, 3, "x")).rejects.toThrow("network error");
});

test("action data is compact, bounded, expiring and revocable", () => {
  const store = new ActionTokenStore({ maxTokens: 1 });
  const spec = { kind: "run", scopeKey: "dm:1", requiredCaps: "owner" as const, payload: 1, handler() {} };
  const first = store.issue(spec);
  expect(first).toMatch(/^act:[A-Za-z0-9_-]+$/);
  expect(Buffer.byteLength(first)).toBeLessThanOrEqual(64);
  const second = store.issue(spec);
  expect(store.get(first)).toBeUndefined();
  expect(store.get(second)?.payload).toBe(1);
  store.revoke(second);
  expect(store.get(second)).toBeUndefined();
  const short = new ActionTokenStore({ ttlMs: 1 });
  const id = short.issue(spec);
  const now = Date.now;
  try {
    Date.now = () => now() + 1;
    expect(short.get(id)).toBeUndefined();
  } finally {
    Date.now = now;
  }
});

test("callbacks revalidate scopes, actors, owner and live grants and preserve vf routing", async () => {
  const bot = new Bot("1:fake", { botInfo: {
    id: 1, is_bot: true, first_name: "Bot", username: "example_bot", can_join_groups: true,
    can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false,
    has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false,
  } } as ConstructorParameters<typeof Bot>[1]);
  const alerts: boolean[] = [];
  const port = makePort({
    answerCallbackQuery: async (_id, opts) => { alerts.push(opts?.show_alert === true); return true; },
  });
  const actions = new ActionTokenStore();
  let mod = true;
  let checks = 0;
  let vf = 0;
  registerCallbackHandlers(bot, {
    actions, port, log,
    verification: { handleAnswer: async () => { vf++; } } as unknown as VerificationService,
    auth: { ownerId: 42, capabilitiesFor: async () => { checks++; return new Set<Capability>(mod ? ["mod"] : []); } },
  });
  const received: string[] = [];
  const data = actions.issue({
    kind: "export", scopeKey: "chat:-100", requiredCaps: ["mod"], allowedUserId: 3, payload: "report",
    handler: ({ payload, scope, fromId }) => { received.push(payload + " " + scope.key + " " + fromId); },
  });
  const ownerData = actions.issue({
    kind: "run", scopeKey: "chat:-100", requiredCaps: "owner", payload: 0, handler: () => { received.push("owner"); },
  });
  const failingData = actions.issue({
    kind: "fail", scopeKey: "chat:-100", requiredCaps: "owner", payload: null,
    handler: () => { throw new Error("failure"); },
  });
  let count = 0;
  const click = (value: string, fromId = 3, chatId: number | null = -100) => bot.handleUpdate({
    update_id: ++count,
    callback_query: {
      id: String(count), data: value, from: { id: fromId, first_name: "Caller", is_bot: false }, chat_instance: "chat",
      ...(chatId === null ? { inline_message_id: "inline" } : {
        message: { message_id: 12, date: 1, chat: { id: chatId, type: "supergroup", title: "Test" } },
      }),
    },
  } as Update);
  await click(data, 4);
  await click(data, 3, -101);
  await click(data, 3, null);
  await click(data);
  mod = false;
  await click(data);
  await click(ownerData, 3);
  await click(ownerData, 42);
  await click(failingData, 42);
  actions.revoke(data);
  await click(data);
  await click("vf:example");
  expect(alerts).toEqual([true, true, true, false, true, true, false, true, true]);
  expect(received).toEqual(["report chat:-100 3", "owner"]);
  expect(checks).toBe(2);
  expect(vf).toBe(1);
});
