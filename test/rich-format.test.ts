import { describe, expect, test } from "bun:test";
import { formatOutboundChunks } from "../src/channels/format";
import { ChannelFormatError, type OutboundMessage } from "../src/channels/types";
import { compileMarkdown, DraftStreamer, displayWidth, parseMarkdown, renderMarkdown } from "../src/format";
import { htmlToPlain, sanitizeHtml, splitHtml } from "../src/format/html";
import { PrivacyGuard } from "../src/privacy";
import { FakeChannel, freshRepos, GROUP_ID, GROUP_SCOPE, makePort, silentLog } from "./helpers";

const rows = (count: number, name = "repo") =>
  ["| Repo | Delta |", "| --- | ---: |", ...Array.from({ length: count }, (_, i) => `| ${name}${i} | 0 |`)].join("\n");

describe("Markdown compiler", () => {
  test("parses the GFM subset and keeps identifiers and raw HTML", () => {
    const source = [
      "###### Title",
      "**bold and *italic*** _italic_ ~~gone~~ ||secret|| snake_case_identifier",
      "\x60<safe>\x60 [link](https://example.com/a(b)) <b>*raw*</b>",
      "---",
      "- item",
      "2. second",
      "> quote",
      "**> expandable",
      "> continuation",
      ":::details Title",
      "More",
      ":::",
      "~~~ts",
      "a < b",
      "~~~",
    ].join("\n");
    const ast = parseMarkdown(source);
    expect(ast.blocks.map((block) => block.kind)).toEqual(["heading", "paragraph", "rule", "list", "list", "quote", "quote", "quote", "fence"]);
    expect(renderMarkdown(ast)).toBe(source);
    expect(compileMarkdown(source).html).toBe(
      [
        "<b>Title</b>",
        "<b>bold and <i>italic</i></b> <i>italic</i> <s>gone</s> <tg-spoiler>secret</tg-spoiler> snake_case_identifier",
        '<code>&lt;safe&gt;</code> <a href="https://example.com/a(b)">link</a> <b>*raw*</b>',
        "────────",
        "• item",
        "2. second",
        "<blockquote>quote</blockquote>",
        "<blockquote expandable>expandable\ncontinuation</blockquote>",
        "<blockquote expandable><b>Title</b>\nMore</blockquote>",
        '<pre><code class="language-ts">a &lt; b</code></pre>',
      ].join("\n"),
    );
    const html = '<pre><code class="language-ts"># keep\n- **keep**\n&lt;&amp;</code></pre>';
    expect(sanitizeHtml(html)).toBe(html);
    expect(sanitizeHtml("\\*literal\\* [x](javascript:alert(1))")).toBe("*literal* x");
    expect(sanitizeHtml("~~~\n<b>\n# title\n</b>\n~~~")).toBe("<pre><code>&lt;b&gt;\n# title\n&lt;/b&gt;</code></pre>");
  });

  test("aligns CJK, fullwidth characters, accents and escaped table cells", () => {
    // A combining acute accent takes no column of its own.
    const acute = String.fromCodePoint(0x301);
    const accented = `e${acute}`;
    expect(displayWidth(`中Ａ${accented}`)).toBe(5);
    expect(displayWidth(`${acute}👩‍💻𠀀`)).toBe(4);
    const source = ["| 庫 | Value |", "| --- | --- |", `| 中文 | ${accented} |`, "| Ａ | a\\|b & |"].join("\n");
    expect(compileMarkdown(source).html).toBe(["<pre>庫   | Value", "-----+------", `中文 | ${accented}`, "Ａ   | a|b &amp;</pre>"].join("\n"));
  });

  test("wide and collapsed tables preserve every zero-delta row and keep totals visible", () => {
    const wide = "長".repeat(24);
    const cards = compileMarkdown(rows(20, wide));
    expect(cards.suggestedMarkdownAttachment).toBeUndefined();
    expect(cards.html).toContain(`• <b>${wide}19</b>  0`);
    expect(cards.html.match(/•/g)).toHaveLength(20);
    const original = `${rows(20)}\n| 總計 | 0 |`;
    const result = compileMarkdown(original);
    expect(result.html).toStartWith("• <b>總計</b>  0\n<blockquote expandable>");
    expect(result.html).toContain("repo19</b>  0</blockquote>");
    expect(result.suggestedMarkdownAttachment).toBe(original);
    const supplied = compileMarkdown(rows(2), { summaryRow: ["Total", "0"], collapseAfterRows: 1 });
    expect(supplied.html).toStartWith("• <b>Total</b>  0\n");
    expect(supplied.suggestedMarkdownAttachment).toEndWith("| Total | 0 |");
  });

  test("a wide table of three or more columns puts each value on its own line under its column's name", () => {
    const long = "one two three four five six seven eight nine ten eleven twelve";
    const source = ["| Kind | Count | Items |", "| --- | --- | --- |", `| Duplicates | 7 | ${long} |`, "| Expired | 9 | |"].join("\n");
    expect(compileMarkdown(source).html).toBe([
      "• <b>Duplicates</b>", "Count: 7", `Items: ${long}`, "",
      "• <b>Expired</b>", "Count: 9",
    ].join("\n"));
    // A label in a wide script takes the fullwidth colon; formatting inside a cell is kept.
    const cjk = ["| 类别 | 条数 | 条目 |", "| --- | --- | --- |", `| 重复 | **7** | ${"视频文案、".repeat(12)} |`].join("\n");
    expect(compileMarkdown(cjk).html).toBe(["• <b>重复</b>", "条数：<b>7</b>", `条目：${"视频文案、".repeat(12)}`].join("\n"));
    // Short cells stay one line per row, and a narrow table stays a grid.
    const short = ["| Name | A | B |", "| --- | --- | --- |", `| ${"x".repeat(50)} | 1 | 2 |`].join("\n");
    expect(compileMarkdown(short).html).toBe(`<b>Name | A | B</b>\n• <b>${"x".repeat(50)}</b>  1 | 2`);
  });

  test("a table written without its delimiter row is still a table", () => {
    const long = "one two three four five six seven eight nine ten eleven twelve";
    const loose = ["Intro.", "", "Kind | Count | Items", `Duplicates | 7 | ${long}`, "Expired | 9 | old", "", "After a | b."].join("\n");
    expect(compileMarkdown(loose).html).toBe([
      "Intro.", "",
      "• <b>Duplicates</b>", "Count: 7", `Items: ${long}`, "",
      "• <b>Expired</b>", "Count: 9", "Items: old", "",
      "After a | b.",
    ].join("\n"));
    expect(compileMarkdown("| k | v |\n| 1 | 2 |\n| 3 | 4 |").html).toBe("<pre>k | v\n--+--\n1 | 2\n3 | 4</pre>");
    // Not tables: one row only, two bare cells, uneven rows, an empty header cell, a list, code.
    for (const prose of [
      "a | b | c\nx | y | z",
      "a | b\nc | d\ne | f",
      "a | b | c\nx | y\nq | r | s",
      "a |  | c\nx | y | z\nq | r | s",
      "- a | b | c\n- x | y | z\n- q | r | s",
    ]) expect(compileMarkdown(prose).html).not.toContain("<b>");
    expect(compileMarkdown("```\na | b | c\nx | y | z\nq | r | s\n```").html).toBe("<pre><code>a | b | c\nx | y | z\nq | r | s</code></pre>");
  });

  test("validates time and emoji entity attributes and keeps valid entities atomic across chunks", () => {
    const time = '<tg-time unix="1234567890" format="r">today</tg-time>';
    const emoji = '<tg-emoji emoji-id="5368324170671202286">👍</tg-emoji>';
    expect(sanitizeHtml(`<tg-time unix='1234567890' format=r foo=x>today</tg-time>${emoji}`)).toBe(time + emoji);
    expect(sanitizeHtml("<tg-time unix=-123>past</tg-time>")).toBe('<tg-time unix="-123">past</tg-time>');
    expect(sanitizeHtml('<tg-time unix="1e9">x</tg-time><tg-time unix="12" format="z">y</tg-time><tg-emoji emoji-id="abc">z</tg-emoji>')).toBe("xyz");
    const source = `<b>${"x".repeat(50)}${emoji}${time}${"x".repeat(50)}</b>`;
    const chunks = splitHtml(sanitizeHtml(source), 80);
    expect(chunks.every((chunk) => chunk.length <= 80 && chunk === sanitizeHtml(chunk))).toBe(true);
    expect(chunks.filter((chunk) => chunk.includes(emoji))).toHaveLength(1);
    expect(chunks.filter((chunk) => chunk.includes(time))).toHaveLength(1);
    expect(htmlToPlain(chunks.join(""))).toBe(htmlToPlain(source));
    // A channel without rich HTML gets the fallback text of each entity.
    expect(formatOutboundChunks(`${time} ${emoji}`, "markdown", 200)).toEqual(["today 👍"]);
    expect(formatOutboundChunks(`${time} ${emoji}`, "plain", 200)).toEqual(["today 👍"]);
  });
});

// ---------------------------------------------------------------------------
// Streaming previews

function draftWorld(handlers: FakeChannel["handlers"] = {}) {
  const repos = freshRepos();
  const fake = new FakeChannel();
  Object.assign(fake.handlers, handlers);
  const privacy = new PrivacyGuard({ isOwnerDm: () => false, log: silentLog, detectPublicIp: false });
  privacy.add("secret-value-1234");
  const { port } = makePort(repos, fake, privacy);
  const drafts = () => fake.callsOf("sendDraft").map((c) => c.args[2] as OutboundMessage);
  return { repos, fake, port, drafts };
}

describe("DraftStreamer", () => {
  test("throttles previews, scrubs and repairs partial HTML and sends the final output once", async () => {
    const w = draftWorld({ sendDraft: () => true });
    const opts = { threadId: "8", record: false };
    const draft = new DraftStreamer(w.port, GROUP_SCOPE, opts);
    expect(draft.draftId).toBeGreaterThan(0);
    await draft.update("<b>secret-value-1234</b><tg-ti");
    await draft.update("within interval");
    expect(w.drafts()).toHaveLength(1);
    expect(w.drafts()[0]!.text).not.toContain("secret-value-1234");
    expect(w.drafts()[0]!.text).not.toContain("<tg-ti");
    expect(w.drafts()[0]!.text).toMatch(/^<b>.+<\/b>$/);
    expect(w.fake.callsOf("sendDraft")[0]!.args.slice(0, 2)).toEqual([GROUP_ID, draft.draftId]);

    const ids = await draft.finish("finished");
    expect(ids).toHaveLength(1);
    expect(await draft.finish("ignored")).toEqual(ids);
    expect(w.fake.sent.map((m) => m.text)).toEqual(["finished"]);
    expect(w.fake.sent[0]!.opts).toMatchObject({ threadId: "8" });
    expect(w.repos.messages.countByScope(GROUP_SCOPE)).toBe(0); // record: false
    // Nothing is previewed after the final message.
    await draft.update("late frame");
    expect(w.drafts()).toHaveLength(1);
  });

  test("identical frames are sent once; an aborted turn sends nothing more", async () => {
    const w = draftWorld({ sendDraft: () => true });
    const draft = new DraftStreamer(w.port, GROUP_SCOPE, { intervalMs: 0 });
    await draft.update("same");
    await draft.update("same");
    expect(w.drafts().filter((d) => d.text === "same")).toHaveLength(1);
    draft.abort();
    expect(draft.signal.aborted).toBe(true);
    await draft.update("after abort");
    expect(await draft.finish("after abort")).toEqual([]);
    expect(w.drafts().map((d) => d.text)).not.toContain("after abort");
    expect(w.fake.sent).toHaveLength(0);
  });

  test("a channel without previews degrades to a typing indicator", async () => {
    // The fake reports "no preview shown" (false); a port without `sendDraft` behaves the same.
    for (const strip of [false, true]) {
      const w = draftWorld();
      if (strip) (w.fake.port as { sendDraft?: unknown }).sendDraft = undefined;
      const draft = new DraftStreamer(w.port, GROUP_SCOPE, { intervalMs: 0 });
      await draft.update("first");
      await draft.update("second");
      expect(w.fake.callsOf("sendDraft")).toHaveLength(strip ? 0 : 1);
      expect(w.fake.callsOf("sendTyping")).toHaveLength(1);
      expect(await draft.finish("done")).toHaveLength(1);
      draft.abort();
    }
  });

  test("markup the platform rejects is retried as plain text; other errors surface", async () => {
    const seen: OutboundMessage[] = [];
    const w = draftWorld({
      sendDraft: (_chat: string, _id: number, message: OutboundMessage) => {
        seen.push(message);
        if (message.format !== "plain") throw new ChannelFormatError("cannot parse");
        return true;
      },
    });
    expect(await w.port.sendDraft(GROUP_SCOPE, 3, "<b>x</b>")).toBe(true);
    expect(seen.map((m) => [m.format, m.text])).toEqual([
      ["html", "<b>x</b>"],
      ["plain", "x"],
    ]);
    const broken = draftWorld({
      sendDraft: () => {
        throw new Error("network error");
      },
    });
    await expect(broken.port.sendDraft(GROUP_SCOPE, 3, "x")).rejects.toThrow("network error");
    // A failure after the turn was cancelled is swallowed by the streamer.
    const draft = new DraftStreamer(broken.port, GROUP_SCOPE, { intervalMs: 0 });
    await expect(draft.update("x")).rejects.toThrow("network error");
    const cancelled = draftWorld({
      sendDraft: () => {
        throw new Error("aborted");
      },
    });
    const quiet = new DraftStreamer(cancelled.port, GROUP_SCOPE, { intervalMs: 0 });
    const pending = quiet.update("x");
    quiet.abort();
    await pending;
  });
});
