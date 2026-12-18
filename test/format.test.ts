import { describe, expect, test } from "bun:test";
import { escapeHtml, htmlToPlain, htmlToPlainWithLinks, markdownToHtml, mention, prepareHtmlChunks, sanitizeHtml, splitHtml, splitPlain } from "../src/format/html";

/** Verifies tags are properly nested and closed, the way a strict HTML parser expects. */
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

describe("plain fallback", () => {
  test("htmlToPlain strips tags and unescapes entities", () => {
    expect(htmlToPlain('<b>a</b> &lt;b&gt; &amp; <a href="x">link</a> &#128512;')).toBe("a <b> & link 😀");
  });

  test("plain text for a platform without rich text keeps the address of a web link", () => {
    expect(htmlToPlainWithLinks('See <a href="https://bun.sh/blog?a=1&amp;b=2">the <b>notes</b></a>.')).toBe("See the notes (https://bun.sh/blog?a=1&b=2).");
    // A link that already shows its address is written once.
    expect(htmlToPlainWithLinks('<a href="https://bun.sh/">https://bun.sh</a> and <a href="https://bun.sh/docs">bun.sh/docs</a>')).toBe("https://bun.sh/ and https://bun.sh/docs");
    expect(htmlToPlainWithLinks('<a href="https://a.example/x">read https://a.example/x here</a>')).toBe("read https://a.example/x here");
    // A text that shows a longer address is not this one: the real destination is written out.
    expect(htmlToPlainWithLinks('<a href="https://a.example/x">https://a.example/x.evil.example/login</a>')).toBe("https://a.example/x.evil.example/login (https://a.example/x)");
    // A mention or another non-web link keeps its text only; text without links is untouched.
    expect(htmlToPlainWithLinks(`${mention("42", "Ann")} <a href="mailto:a@b.example">mail</a> &lt;b&gt;`)).toBe("Ann mail <b>");
    expect(htmlToPlainWithLinks("1. <a href=\"https://a.example/\">One</a>\n2. <a href=\"https://b.example/\">Two</a>")).toBe("1. One (https://a.example/)\n2. Two (https://b.example/)");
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

test("plain chunks keep emoji intact even at a one-unit limit", () => {
  expect(splitPlain("abc😀z", 4)).toEqual(["abc", "😀z"]);
  expect(splitPlain("中".repeat(3999) + "😀文", 4000)).toEqual(["中".repeat(3999), "😀文"]);
  expect(splitPlain("😀z", 1)).toEqual(["😀", "z"]);
});
