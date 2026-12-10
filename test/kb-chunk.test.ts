import { describe, expect, test } from "bun:test";
import { chunkMarkdown, parseDocument } from "../src/kb/chunk";
import { estimateTokens } from "../src/llm/tokens";

/** One token per CJK character, one per four other characters (the project's own rule, without calibration). */
const est = (t: string) => {
  const cjk = t.match(/[㐀-鿿＀-￯]/g)?.length ?? 0;
  return Math.ceil(cjk + (t.length - cjk) / 4);
};
/** One token per four characters. */
const est4 = (t: string) => Math.ceil(t.length / 4);

const sentences = (n: number, word: string) =>
  Array.from({ length: n }, (_, i) => `${word} sentence number ${i} is here.`).join(" ");

describe("parseDocument", () => {
  test("reads plain frontmatter, ignores other lines, strips it from the body", () => {
    const doc = parseDocument('---\ntitle: "My Doc"\ntags: a, b\n  - nested\n# not a pair\n---\n\nBody text\r\n');
    expect(doc.frontmatter).toEqual({ title: "My Doc", tags: "a, b" });
    expect(doc.body.trim()).toBe("Body text");
    expect(doc.title).toBe("My Doc");
  });

  test("title: first level-1 heading wins over frontmatter, else frontmatter, else empty", () => {
    expect(parseDocument("---\ntitle: FM\n---\n## Sub\n\n# **Real** Title #\n").title).toBe("Real Title");
    expect(parseDocument("---\ntitle: FM\n---\ntext").title).toBe("FM");
    expect(parseDocument("just text").title).toBe("");
    // A "#" line inside a fence is not a heading.
    expect(parseDocument("```\n# nope\n```\n").title).toBe("");
  });

  test("an unterminated frontmatter block is plain text", () => {
    const doc = parseDocument("---\ntitle: x\nno end");
    expect(doc.frontmatter).toEqual({});
    expect(doc.body).toContain("title: x");
  });
});

describe("chunkMarkdown structure", () => {
  const opts = { minTokens: 1, maxTokens: 200, estimate: est4 };

  test("heading paths at three levels and back up", () => {
    const md = "# A\n\na text\n\n## B\n\nb text\n\n### C\n\nc text\n\n## D\n\nd text\n\n# E\n\ne text";
    const chunks = chunkMarkdown(md, opts);
    expect(chunks.map((c) => c.headingPath)).toEqual(["A", "A › B", "A › B › C", "A › D", "E"]);
    expect(chunks[2]!.text).toContain("c text");
  });

  test("text before the first heading has an empty path", () => {
    const chunks = chunkMarkdown("intro line\n\n# H\n\nbody", opts);
    expect(chunks[0]!.headingPath).toBe("");
    expect(chunks[0]!.text).toBe("intro line");
    expect(chunks[1]!.headingPath).toBe("H");
  });

  test("a # inside a code fence is not a heading", () => {
    const chunks = chunkMarkdown("# Real\n\n```sh\n# comment\necho hi\n```\n\n~~~\n## also not\n~~~", opts);
    expect(chunks.every((c) => c.headingPath === "Real")).toBe(true);
    expect(chunks.map((c) => c.text).join("\n")).toContain("# comment");
  });

  test("a longer closing fence closes; a shorter one does not", () => {
    const md = "# T\n\n````md\n```\ninner\n```\n````\n\nafter";
    const chunks = chunkMarkdown(md, { ...opts, minTokens: 100, maxTokens: 400 });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.text).toContain("````\n\nafter");
  });

  test("heading text drops closing hashes and emphasis", () => {
    const chunks = chunkMarkdown("## **Bold** and `code` ##\n\ntext", opts);
    expect(chunks[0]!.headingPath).toBe("Bold and code");
  });

  test("empty and whitespace-only input give no chunks", () => {
    expect(chunkMarkdown("")).toEqual([]);
    expect(chunkMarkdown("  \n\n\t\n")).toEqual([]);
    expect(chunkMarkdown("---\ntitle: x\n---\n")).toEqual([]);
  });

  test("seq is consecutive, tokensEst matches the estimator, output is deterministic", () => {
    const md = `# A\n\n${sentences(40, "Alpha")}\n\n# B\n\n${sentences(40, "Beta")}`;
    const o = { minTokens: 20, maxTokens: 60, estimate: est4 };
    const a = chunkMarkdown(md, o);
    expect(a.length).toBeGreaterThan(3);
    expect(a.map((c) => c.seq)).toEqual(a.map((_, i) => i));
    for (const c of a) {
      expect(c.tokensEst).toBe(est4(c.text));
      expect(c.text).toBe(c.text.trim());
      expect(c.text).not.toBe("");
    }
    expect(chunkMarkdown(md, o)).toEqual(a);
  });

  test("the default estimator is the project's", () => {
    const md = `# Title\n\n${sentences(300, "Gamma")}`;
    const chunks = chunkMarkdown(md);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.tokensEst).toBe(estimateTokens(c.text));
      expect(c.tokensEst).toBeLessThanOrEqual(800);
    }
    // Tiny documents are one chunk.
    expect(chunkMarkdown("# T\n\nshort")).toHaveLength(1);
  });
});

describe("tables and code", () => {
  test("a table and a code block under the limit stay whole", () => {
    const table = "| a | b |\n|---|---|\n" + Array.from({ length: 12 }, (_, i) => `| ${i} | row ${i} |`).join("\n");
    const code = "```ts\n" + Array.from({ length: 10 }, (_, i) => `const v${i} = ${i};`).join("\n") + "\n```";
    // table and code are each above maxTokens (30) but below 2 * maxTokens.
    const o = { minTokens: 5, maxTokens: 30, estimate: est4 };
    expect(est4(table)).toBeGreaterThan(30);
    expect(est4(table)).toBeLessThanOrEqual(60);
    expect(est4(code)).toBeGreaterThan(30);
    expect(est4(code)).toBeLessThanOrEqual(60);
    const chunks = chunkMarkdown(`# Doc\n\nIntro.\n\n${table}\n\n${code}`, o);
    expect(chunks.filter((c) => c.text.includes(table))).toHaveLength(1);
    expect(chunks.filter((c) => c.text.includes(code))).toHaveLength(1);
    // Neither is merged with overlap from a neighbour.
    expect(chunks.find((c) => c.text.includes(table))!.text).toBe(table);
  });

  test("an oversized table repeats its header and delimiter in every piece", () => {
    const header = "| id | name |\n|----|------|";
    const rows = Array.from({ length: 30 }, (_, i) => `| ${i} | name${i} |`);
    const md = `# T\n\n${header}\n${rows.join("\n")}`;
    const chunks = chunkMarkdown(md, { minTokens: 1, maxTokens: 20, estimate: est4 });
    const tables = chunks.filter((c) => c.text.includes("| id | name |"));
    expect(tables.length).toBeGreaterThan(2);
    for (const c of tables) {
      expect(c.text.includes(header)).toBe(true);
      expect(c.tokensEst).toBeLessThanOrEqual(20);
    }
    // Every row appears exactly once.
    const all = tables.map((c) => c.text).join("\n");
    for (const r of rows) expect(all.split(r + "\n").length + (all.endsWith(r) ? 0 : -1)).toBeGreaterThanOrEqual(1);
    expect(rows.every((r) => all.includes(r))).toBe(true);
  });

  test("an oversized code block is re-fenced with its info string", () => {
    const lines = Array.from({ length: 40 }, (_, i) => `const value${i} = ${i};`);
    const md = `# T\n\n\`\`\`ts title="x"\n${lines.join("\n")}\n\`\`\``;
    const chunks = chunkMarkdown(md, { minTokens: 1, maxTokens: 20, estimate: est4 });
    const codeChunks = chunks.filter((c) => c.text.includes("const value"));
    expect(codeChunks.length).toBeGreaterThan(2);
    for (const c of codeChunks) {
      expect(c.text.includes('```ts title="x"\n')).toBe(true);
      expect(c.text.endsWith("\n```")).toBe(true);
      expect(c.tokensEst).toBeLessThanOrEqual(20);
    }
    expect(lines.every((l) => codeChunks.some((c) => c.text.includes(l)))).toBe(true);
  });
});

describe("sentence splitting", () => {
  test("a long English paragraph splits at sentence ends within maxTokens", () => {
    const chunks = chunkMarkdown(`# E\n\n${sentences(40, "Alpha")}`, { minTokens: 20, maxTokens: 40, estimate: est4, overlap: 0 });
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) {
      expect(c.tokensEst).toBeLessThanOrEqual(40);
      expect(c.text.endsWith(".")).toBe(true);
    }
    // Without overlap, nothing is lost or repeated.
    expect(chunks.map((c) => c.text).join(" ").replace(/^# E\s*/, "")).toBe(sentences(40, "Alpha"));
  });

  test("a long Chinese paragraph without spaces splits at 。", () => {
    const zh = Array.from({ length: 60 }, (_, i) => `这是第${i}句话的内容。`).join("");
    const chunks = chunkMarkdown(`# 中文\n\n${zh}`, { minTokens: 20, maxTokens: 40, estimate: est });
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) {
      expect(c.tokensEst).toBeLessThanOrEqual(40);
      expect(c.text.endsWith("。")).toBe(true);
    }
    expect(chunks[0]!.headingPath).toBe("中文");
  });

  test("closing quotes stay with their sentence; decimals, URLs and initials do not split", () => {
    const text =
      "他说：“走吧。”然后离开了！ Pi is 3.14 and see https://example.com/a.b/c for more. Dr. Smith and J. Doe met e.g. at noon. Done?";
    const chunks = chunkMarkdown(text, { minTokens: 1, maxTokens: 10, estimate: est, overlap: 0 });
    const texts = chunks.map((c) => c.text);
    expect(texts.some((t) => t.endsWith("走吧。”"))).toBe(true);
    for (const t of texts) {
      expect(t.startsWith("”")).toBe(false);
      expect(/\b3\.$/.test(t)).toBe(false);
      expect(/\bDr\.$/.test(t)).toBe(false);
      expect(/\bJ\.$/.test(t)).toBe(false);
      expect(/e\.g\.$/.test(t)).toBe(false);
    }
    expect(texts.some((t) => t.includes("3.14"))).toBe(true);
    expect(texts.some((t) => t.includes("https://example.com/a.b/c"))).toBe(true);
  });

  test("punctuation-free text falls back to whitespace, then to characters", () => {
    const words = Array.from({ length: 50 }, (_, i) => `word${i}`).join(" ");
    const wc = chunkMarkdown(words, { minTokens: 1, maxTokens: 10, estimate: est4, overlap: 0 });
    expect(wc.length).toBeGreaterThan(3);
    for (const c of wc) {
      expect(c.tokensEst).toBeLessThanOrEqual(10);
      expect(/^word\d+/.test(c.text)).toBe(true);
    }
    const zh = "没有任何标点的一长串中文".repeat(20);
    const zc = chunkMarkdown(zh, { minTokens: 1, maxTokens: 15, estimate: est, overlap: 0 });
    expect(zc.every((c) => c.tokensEst <= 15)).toBe(true);
    expect(zc.map((c) => c.text).join("")).toBe(zh);
  });

  test("an emoji (surrogate pair) is never cut in half", () => {
    const md = "😀".repeat(300);
    const chunks = chunkMarkdown(md, { minTokens: 1, maxTokens: 10, estimate: est4, overlap: 0 });
    expect(chunks.length).toBeGreaterThan(5);
    for (const c of chunks) expect([...c.text].every((ch) => ch === "😀")).toBe(true);
    expect(chunks.map((c) => c.text).join("")).toBe(md);
  });
});

describe("overlap and merging", () => {
  test("consecutive chunks of one section overlap; sections never do", () => {
    const md = `# A\n\n${sentences(40, "Alpha")}\n\n# B\n\n${sentences(40, "Beta")}`;
    const chunks = chunkMarkdown(md, { minTokens: 20, maxTokens: 60, estimate: est4, overlap: 0.2 });
    const a = chunks.filter((c) => c.headingPath === "A");
    const b = chunks.filter((c) => c.headingPath === "B");
    expect(a.length).toBeGreaterThan(2);
    expect(b.length).toBeGreaterThan(2);
    for (const group of [a, b]) {
      for (let i = 1; i < group.length; i++) {
        const prev = group[i - 1]!.text;
        const firstSentence = /^[^.]*\./.exec(group[i]!.text)![0];
        expect(prev.includes(firstSentence)).toBe(true);
        expect(group[i]!.tokensEst).toBeLessThanOrEqual(60);
      }
    }
    // No Alpha text leaks into section B.
    expect(b.some((c) => c.text.includes("Alpha"))).toBe(false);
    expect(b[0]!.text.startsWith("# B")).toBe(true);
  });

  test("overlap is about the configured share and zero disables it", () => {
    const md = sentences(60, "Delta");
    const withOv = chunkMarkdown(md, { minTokens: 20, maxTokens: 60, estimate: est4, overlap: 0.15 });
    const without = chunkMarkdown(md, { minTokens: 20, maxTokens: 60, estimate: est4, overlap: 0 });
    expect(withOv.length).toBeGreaterThanOrEqual(without.length);
    const second = withOv[1]!.text;
    const shared = withOv[0]!.text.split(". ").filter((s) => second.includes(s));
    expect(shared.length).toBeGreaterThanOrEqual(1);
    expect(without[1]!.text.startsWith(without[0]!.text.split(". ").pop()!)).toBe(false);
  });

  test("tiny sections are merged under the first path; big ones stay apart", () => {
    const md = `# A\n\nshort a\n\n## B\n\nshort b\n\n## C\n\nshort c\n\n# D\n\n${sentences(80, "Big")}`;
    const chunks = chunkMarkdown(md);
    expect(chunks[0]!.headingPath).toBe("A");
    expect(chunks[0]!.text).toContain("## B");
    expect(chunks[0]!.text).toContain("short c");
    expect(chunks[0]!.text).not.toContain("# D");
    expect(chunks[1]!.headingPath).toBe("D");
  });

  test("a heading is not left alone at the end of a chunk", () => {
    const md = `# Top\n\n${sentences(8, "Eps")}\n\n## Sub\n\n${sentences(8, "Zeta")}`;
    const chunks = chunkMarkdown(md, { minTokens: 10, maxTokens: 50, estimate: est4 });
    for (const c of chunks) expect(/(^|\n)#+ [^\n]*$/.test(c.text) && c.text.includes("\n")).toBe(false);
  });
});
