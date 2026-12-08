import { describe, expect, test } from "bun:test";
import {
  escapeHtml,
  extractWhaleStickers,
  htmlToPlain,
  isParseEntitiesError,
  markdownToHtml,
  prepareHtmlChunks,
  sanitizeHtml,
  splitHtml,
  splitPlain,
} from "../src/bot/format";

/** Verifies tags are properly nested and closed, mirroring Telegram's parser. */
function assertBalanced(html: string): void {
  const stack: string[] = [];
  for (const m of html.matchAll(/<(\/?)([a-z-]+)[^>]*>/g)) {
    if (m[1]) expect(stack.pop()).toBe(m[2]);
    else stack.push(m[2] as string);
  }
  expect(stack).toEqual([]);
}

describe("sanitizeHtml", () => {
  test("keeps whitelisted tags and escapes everything else", () => {
    expect(sanitizeHtml("<b>hi</b> <script>alert(1)</script>")).toBe("<b>hi</b> &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(sanitizeHtml("a < b && c > d")).toBe("a &lt; b &amp;&amp; c &gt; d");
    expect(sanitizeHtml("&lt;ok&gt; &amp; &#128512; &nbsp;")).toBe("&lt;ok&gt; &amp; &#128512; &amp;nbsp;");
  });

  test("normalizes aliases and structural tags", () => {
    expect(sanitizeHtml("<strong>x</strong><em>y</em><del>z</del>")).toBe("<b>x</b><i>y</i><s>z</s>");
    expect(sanitizeHtml("line1<br>line2<br/>line3")).toBe("line1\nline2\nline3");
    expect(sanitizeHtml("<ul><li>a</li><li>b</li></ul>")).toBe("• a\n• b");
    expect(sanitizeHtml("<h2>Title</h2>body")).toBe("<b>Title</b>body");
    expect(sanitizeHtml('<span class="tg-spoiler">s</span><span style="x">t</span>')).toBe(
      '<span class="tg-spoiler">s</span>t',
    );
  });

  test("repairs crossing and unclosed tags", () => {
    const out = sanitizeHtml("<b>bold <i>both</b> italic</i> <u>open");
    assertBalanced(out);
    expect(out).toBe("<b>bold <i>both</i></b><i> italic</i> <u>open</u>");
  });

  test("validates link targets and code languages", () => {
    expect(sanitizeHtml('<a href="javascript:alert(1)">x</a>')).toBe("x");
    expect(sanitizeHtml('<a href="https://t.me/c/1/2?a=1&b=2">go</a>')).toBe('<a href="https://t.me/c/1/2?a=1&amp;b=2">go</a>');
    expect(sanitizeHtml('<pre><code class="language-ts">let a = 1;</code></pre>')).toBe(
      '<pre><code class="language-ts">let a = 1;</code></pre>',
    );
    expect(sanitizeHtml('<code class="evil onclick">x</code>')).toBe("<code>x</code>");
  });

  test("treats tags inside code as text and flattens nested blockquotes", () => {
    expect(sanitizeHtml("<code><b>x</b></code>")).toBe("<code>&lt;b&gt;x&lt;/b&gt;</code>");
    const quote = sanitizeHtml("<blockquote>a<blockquote>b</blockquote>c</blockquote>");
    assertBalanced(quote);
    expect(quote).toBe("<blockquote>ab</blockquote>c");
    expect(sanitizeHtml("<blockquote expandable>long</blockquote>")).toBe("<blockquote expandable>long</blockquote>");
  });

  test("caps nesting depth", () => {
    const out = sanitizeHtml(`${"<b>".repeat(30)}x${"</b>".repeat(30)}`);
    assertBalanced(out);
    expect((out.match(/<b>/g) ?? []).length).toBeLessThanOrEqual(8);
  });
});

describe("markdownToHtml", () => {
  test("converts common markdown the model may emit", () => {
    expect(markdownToHtml("**粗体** 和 `a<b`")).toBe("<b>粗体</b> 和 <code>a&lt;b</code>");
    expect(markdownToHtml("## 标题\n正文")).toBe("<b>标题</b>\n正文");
    expect(markdownToHtml("[链接](https://example.com)")).toBe('<a href="https://example.com">链接</a>');
    expect(markdownToHtml("```py\nprint('<x>')\n```")).toBe(
      "<pre><code class=\"language-py\">print('&lt;x&gt;')</code></pre>",
    );
  });

  test("leaves existing code blocks alone", () => {
    expect(markdownToHtml("<code>**not bold**</code>")).toBe("<code>**not bold**</code>");
  });
});

describe("splitHtml", () => {
  test("returns short messages untouched", () => {
    expect(splitHtml("<b>hi</b>")).toEqual(["<b>hi</b>"]);
  });

  test("splits on paragraphs and keeps every chunk balanced", () => {
    const para = (i: number) => `<b>第${i}段</b> ${"内容".repeat(300)}`;
    const html = Array.from({ length: 12 }, (_, i) => para(i)).join("\n\n");
    const chunks = splitHtml(html, 4000);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(4000);
      assertBalanced(c);
    }
    // Paragraph boundaries are preferred: every chunk starts with a section header.
    for (const c of chunks) expect(c.startsWith("<b>第")).toBe(true);
    expect(htmlToPlain(chunks.join("\n\n")).replace(/\s+/g, "")).toBe(htmlToPlain(html).replace(/\s+/g, ""));
  });

  test("closes and reopens tags spanning a cut", () => {
    const html = `<blockquote expandable>${"很长的引用内容 ".repeat(800)}</blockquote>`;
    const chunks = splitHtml(sanitizeHtml(html), 4000);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(4000);
      expect(c.startsWith("<blockquote expandable>")).toBe(true);
      expect(c.endsWith("</blockquote>")).toBe(true);
      assertBalanced(c);
    }
  });

  test("hard-splits unbroken text without cutting entities", () => {
    const html = `<code>${"&amp;".repeat(2000)}</code>`;
    const chunks = splitHtml(html, 1000);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(1000);
      assertBalanced(c);
      expect(c.replace(/<\/?code>/g, "").replace(/&amp;/g, "")).toBe("");
    }
  });
});

describe("folded sections", () => {
  test(":::details renders Markdown inside an expandable blockquote", () => {
    const html = sanitizeHtml(":::details 更多\n**粗体** 和 [链接](https://a.example)\n:::");
    expect(html).toContain("<blockquote expandable>");
    expect(html).toContain("<b>粗体</b>");
    expect(html).toContain('<a href="https://a.example">链接</a>');
    expect(html).not.toContain("**");
  });
});

describe("whale sticker tags", () => {
  test("strips the documented forms and returns ids in order", () => {
    expect(extractWhaleStickers('好嘞~ <whale-sticker id="s1"/>')).toEqual({ text: "好嘞~", ids: ["s1"] });
    expect(extractWhaleStickers("<whale-sticker id='S2'>本鲸饿了")).toEqual({ text: "本鲸饿了", ids: ["s2"] });
    expect(extractWhaleStickers('a<WHALE-STICKER id=s3 />b\n\n\n<whale-sticker id="s4" />')).toEqual({
      text: "ab",
      ids: ["s3", "s4"],
    });
  });

  test("malformed, escaped and closing variants never leak", () => {
    const out = extractWhaleStickers(
      '嗯 &lt;whale-sticker id=&quot;s5&quot;/&gt;\n<whale-sticker id="s6"></whale-sticker>\n<whale-sticker id="oops"/>\n尾巴 <whale-sticker id="s7"',
    );
    expect(out.ids).toEqual(["s5", "s6", "s7"]);
    expect(out.text).not.toContain("whale-sticker");
    expect(out.text).toBe("嗯\n\n尾巴");
  });

  test("text without tags is untouched", () => {
    const text = "  <b>保持原样</b>  \n\n\n";
    expect(extractWhaleStickers(text)).toEqual({ text, ids: [] });
  });

  test("shorthand <s125/>, <s125> and escaped variants are stripped and their ids extracted", () => {
    expect(extractWhaleStickers("好的 <s125/>")).toEqual({ text: "好的", ids: ["s125"] });
    expect(extractWhaleStickers("好的\n<s125>")).toEqual({ text: "好的", ids: ["s125"] });
    expect(extractWhaleStickers("好的 &lt;s125/&gt;")).toEqual({ text: "好的", ids: ["s125"] });
    expect(extractWhaleStickers("a < S7 / > b <s8 >")).toEqual({ text: "a  b", ids: ["s7", "s8"] });
    expect(prepareHtmlChunks("收到 <s125/>")).toEqual(["收到"]);
  });

  test("ordinary tags that merely start with s are never treated as stickers", () => {
    for (const text of ["<s>strike</s>", "<span>x</span>", "<sup>2</sup>", "<s1x>", "a <s> b", "<strong>b</strong>"]) {
      expect(extractWhaleStickers(text)).toEqual({ text, ids: [] });
    }
    expect(prepareHtmlChunks("<s>划掉</s> <s3/>")).toEqual(["<s>划掉</s>"]);
  });

  test("sticker-looking text inside Markdown code is kept", () => {
    const text = "写法是 `<s12/>`，或者：\n```html\n<s13/>\n```";
    expect(extractWhaleStickers(text)).toEqual({ text, ids: [] });
  });

  test("tilde fences, double-backtick spans and href attributes are protected", () => {
    const tilde = "~~~html\n<s14/>\n~~~";
    expect(extractWhaleStickers(tilde)).toEqual({ text: tilde, ids: [] });
    const double = "写法是 ``<s15/> 和 `x` ``，别动";
    expect(extractWhaleStickers(double)).toEqual({ text: double, ids: [] });
    const href = '<a href="https://example.com/<s16/>">链接</a>';
    expect(extractWhaleStickers(href)).toEqual({ text: href, ids: [] });
  });

  test("a real sticker is stripped elsewhere while code whitespace is preserved", () => {
    const code = "```txt\nline  \n\n\n\nend\n```";
    const out = extractWhaleStickers(`好的 <s20/>\n\n${code}\n\n行内 \`a  \n\` 不算 <s21/>`);
    expect(out.ids).toEqual(["s20", "s21"]);
    expect(out.text).toContain(code);
    expect(out.text.startsWith("好的\n\n```txt")).toBe(true);
    const tilde = "~~~\nkeep  \n\n\n\nme\n~~~";
    expect(extractWhaleStickers(`<s22/>\n${tilde}`)).toEqual({ text: tilde, ids: ["s22"] });
  });

  test("sticker tag matching is linear on pathological whitespace", () => {
    const evil = `<${" ".repeat(50_000)}x ${"&lt;".repeat(5_000)}`;
    const started = performance.now();
    expect(extractWhaleStickers(evil)).toEqual({ text: evil, ids: [] });
    expect(extractWhaleStickers(`<s1${" ".repeat(50_000)}x`).ids).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("the send pipeline strips tags even when callers forget", () => {
    expect(prepareHtmlChunks('<b>hi</b> <whale-sticker id="s1"/>')).toEqual(["<b>hi</b>"]);
  });
});

describe("plain fallback", () => {
  test("htmlToPlain strips tags and unescapes entities", () => {
    expect(htmlToPlain('<b>a</b> &lt;b&gt; &amp; <a href="x">link</a> &#128512;')).toBe("a <b> & link 😀");
  });

  test("escapeHtml round-trips through htmlToPlain", () => {
    const s = "<tag> & \"quote\"";
    expect(htmlToPlain(escapeHtml(s))).toBe(s);
  });

  test("splitPlain respects the limit", () => {
    const chunks = splitPlain("word ".repeat(3000), 4000);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(4000);
    expect(chunks.join(" ").split(" ").length).toBe(3000);
  });

  test("detects Telegram entity parse errors", () => {
    expect(isParseEntitiesError({ error_code: 400, description: "Bad Request: can't parse entities: Unexpected end tag" })).toBe(true);
    expect(isParseEntitiesError({ error_code: 400, description: "Bad Request: chat not found" })).toBe(false);
    expect(isParseEntitiesError(new Error("x"))).toBe(false);
  });
});

describe("Markdown output pipeline", () => {
  test("fenced code and a table survive together with Chinese text", () => {
    const md = [
      "先看代码：",
      "",
      "```ts",
      "const a = 1 < 2 && b > 3;",
      "```",
      "",
      "| 名称 | 数量 |",
      "| --- | --- |",
      "| 苹果 | 3 |",
      "| 香蕉 | 12 |",
      "",
      "**搞定**，详见 [文档](https://example.com)。",
    ].join("\n");
    const chunks = prepareHtmlChunks(md);
    expect(chunks.length).toBe(1);
    const html = chunks[0] as string;
    assertBalanced(html);
    expect(html).toContain('<pre><code class="language-ts">');
    expect(html).toContain("1 &lt; 2 &amp;&amp; b &gt; 3");
    expect(html).toContain("<b>搞定</b>");
    expect(html).toContain('<a href="https://example.com">文档</a>');
    // The table is kept as readable text, not dropped or left as raw pipes with markup.
    for (const cell of ["名称", "数量", "苹果", "香蕉", "12"]) expect(html).toContain(cell);
    expect(html).not.toContain("| --- |");
  });

  test("long Markdown output splits into balanced chunks", () => {
    const md = Array.from({ length: 60 }, (_, i) => `**第${i}段** ` + "中文内容".repeat(30)).join("\n\n");
    const chunks = prepareHtmlChunks(md, 1000);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(1000);
      assertBalanced(c);
    }
  });
});
