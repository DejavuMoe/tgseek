/**
 * The partial renderer (roadmap CV-1): each frame of a streamed answer must
 * render like the finished text will, without stray markers or broken tags.
 */
import { describe, expect, test } from "bun:test";
import { formatOutboundChunks } from "../src/channels/format";
import { completeMarkdown } from "../src/format/partial";

const html = (partial: string) => formatOutboundChunks(completeMarkdown(partial), "html", 4096).join("");

describe("partial Markdown", () => {
  test("finished text is left alone", () => {
    for (const text of ["plain words", "**bold** and `code`", "a\n\n```js\nlet a = 1;\n```\n\nb", "- one\n- two", "[link](https://example.com) done", "2 * 3 * 4 = 24"]) {
      expect(completeMarkdown(text)).toBe(text);
    }
    expect(completeMarkdown("")).toBe("");
  });

  test("an open code fence is closed", () => {
    expect(completeMarkdown("look:\n```ts\nconst a = 1;")).toBe("look:\n```ts\nconst a = 1;\n```");
    expect(html("look:\n```ts\nconst **a** = 1;")).toContain("<pre>");
    expect(html("look:\n```ts\nconst **a** = 1;")).toContain("const **a** = 1;");
    // The closing fence is half way in.
    expect(completeMarkdown("```\ncode\n``")).toBe("```\ncode\n```");
    // A second fence after a closed one.
    expect(completeMarkdown("```\na\n```\ntext\n~~~py\nb")).toBe("```\na\n```\ntext\n~~~py\nb\n~~~");
  });

  test("open emphasis is closed, innermost first", () => {
    expect(completeMarkdown("this is **very impor")).toBe("this is **very impor**");
    expect(completeMarkdown("this is **very *nested")).toBe("this is **very *nested***");
    expect(completeMarkdown("a ~~gone")).toBe("a ~~gone~~");
    expect(completeMarkdown("a ||secret ")).toBe("a ||secret||");
    expect(html("this is **very impor")).toBe("this is <b>very impor</b>");
    expect(html("x _emph")).toBe("x <i>emph</i>");
  });

  test("a marker that is only half written is held back", () => {
    expect(completeMarkdown("this is **bold*")).toBe("this is **bold**");
    expect(completeMarkdown("so **")).toBe("so ");
    expect(completeMarkdown("so *")).toBe("so ");
    expect(completeMarkdown("gone ~")).toBe("gone ");
    expect(completeMarkdown("first\n\n``")).toBe("first\n");
    expect(html("so **")).toBe("so");
  });

  test("an open code span is closed and keeps what looks like markup", () => {
    expect(completeMarkdown("run `rm -rf *")).toBe("run `rm -rf *`");
    expect(completeMarkdown("**note**: use `a_b")).toBe("**note**: use `a_b`");
    expect(completeMarkdown("**use `a*b")).toBe("**use `a*b`**");
    expect(html("run `ls **")).toBe("run <code>ls **</code>");
  });

  test("a half-written link or tag waits for the rest", () => {
    expect(completeMarkdown("see [the docs](https://exa")).toBe("see the docs");
    expect(completeMarkdown("see [the docs]")).toBe("see the docs");
    expect(completeMarkdown("see [the docs](https://example.com)")).toBe("see [the docs](https://example.com)");
    expect(completeMarkdown("at <tg-time unix=\"17")).toBe("at ");
    expect(completeMarkdown("a < b and c")).toBe("a < b and c");
    expect(completeMarkdown("ends with a backslash \\")).toBe("ends with a backslash ");
  });

  test("only the last paragraph is touched", () => {
    expect(completeMarkdown("an *odd star here\n\nnext **para")).toBe("an *odd star here\n\nnext **para**");
    expect(completeMarkdown("# Title\n\n- item **one")).toBe("# Title\n\n- item **one**");
  });

  test("every prefix of a rich answer renders to balanced HTML without stray markers", () => {
    const answer = [
      "# Result",
      "",
      "The **quick** fix is `npm i`, see [the guide](https://example.com/guide) and ~~ignore~~ this.",
      "",
      "```bash",
      "echo \"**not bold**\"",
      "```",
      "",
      ":::details More",
      "- *one*",
      "- ||two||",
      ":::",
      "",
      "| a | b |",
      "| --- | --- |",
      "| 1 | 2 |",
    ].join("\n");
    for (let end = 1; end <= answer.length; end++) {
      const frame = html(answer.slice(0, end));
      const opened = [...frame.matchAll(/<([a-z][a-z0-9-]*)\b[^>]*>/g)].map((m) => m[1]!).filter((tag) => tag !== "br");
      const closed = [...frame.matchAll(/<\/([a-z][a-z0-9-]*)>/g)].map((m) => m[1]!);
      expect([end, opened.sort().join()]).toEqual([end, closed.sort().join()]);
      // No dangling emphasis or code markers outside the code block.
      const outsideCode = frame.replace(/<pre>[\s\S]*?<\/pre>/g, "").replace(/<code>[\s\S]*?<\/code>/g, "");
      expect([end, /\*\*|~~|\|\||\x60/.test(outsideCode)]).toEqual([end, false]);
    }
    expect(completeMarkdown(answer)).toBe(answer);
  });
});
