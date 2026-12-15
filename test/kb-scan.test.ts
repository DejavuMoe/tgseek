import { describe, expect, test } from "bun:test";
import { chunkMarkdown, parseDocument } from "../src/kb/chunk";
import { convertToMarkdown } from "../src/kb/convert";
import { stripClosingHashes, trailingLetters, trailingSpace, trimLineEnds } from "../src/kb/scan";

describe("linear scans of the knowledge base (DU-80)", () => {
  test("the helpers say what the patterns they replace said", () => {
    expect(trailingSpace("a \t\n ")).toBe(4);
    expect(trailingSpace("a")).toBe(0);
    expect(trailingSpace("   ")).toBe(3);
    expect(trimLineEnds("a  \nb\t \n c  ")).toBe("a\nb\n c  ");
    expect(trimLineEnds("no break  ")).toBe("no break  ");
    expect(trailingLetters("see Mr")).toBe("Mr");
    expect(trailingLetters("ends 1.")).toBe("");
    expect(stripClosingHashes("Title ##  ")).toBe("Title");
    expect(stripClosingHashes("C#")).toBe("C#");
    expect(stripClosingHashes("Plain  ")).toBe("Plain");
    expect(stripClosingHashes("###")).toBe("###");
  });

  test("headings and frontmatter still read the same", () => {
    const text = "---\ntitle:   \"Handbook\"   \nowner: ops\n---\n# Setup ##\n\nInstall it first.\n\n##   Usage   \n\nRun it, e.g. daily. Ask Dr. Chen.\n";
    expect(parseDocument(text).frontmatter).toMatchObject({ title: "Handbook", owner: "ops" });
    expect([...new Set(chunkMarkdown(text, { minTokens: 1, maxTokens: 8 }).map((c) => c.headingPath))]).toEqual(["Setup", "Setup › Usage"]);
    expect(chunkMarkdown("| a | b |\n|---|:-:|\n| 1 | 2 |\n\nx | y\n--- | ---\n1 | 2\n").map((c) => c.text).join("\n")).toContain("| 1 | 2 |");
  });

  // Each of these took seconds to minutes with the patterns: the time grew with the square of the length.
  const fast = (run: () => unknown) => {
    const started = performance.now();
    run();
    expect(performance.now() - started).toBeLessThan(2_000);
  };

  test("a long run of spaces or letters does not stall the chunker", () => {
    fast(() => chunkMarkdown("# " + " ".repeat(200_000) + "x\n\ntext\n"));
    fast(() => chunkMarkdown("---\ntitle: " + " ".repeat(200_000) + "x\n---\nbody\n"));
    fast(() => chunkMarkdown("a | b\n" + " ".repeat(200_000) + "- | x\n"));
    fast(() => chunkMarkdown("a | b\n---" + " ".repeat(200_000) + "| x\n"));
    fast(() => chunkMarkdown("a".repeat(200_000) + "1. next sentence here. And one more.\n"));
    // A line separator is not matched by `.`, so the title must not be written with it.
    fast(() => chunkMarkdown("# " + " ".repeat(200_000) + "\u2028x\n\ntext\n"));
    fast(() => convertToMarkdown({ bytes: new TextEncoder().encode("# " + " ".repeat(200_000) + "\u2028x\n\ntext\n"), kind: "markdown" }));
    fast(() => chunkMarkdown("# " + "[".repeat(100_000) + "\n\ntext\n"));
    fast(() => convertToMarkdown({ bytes: new TextEncoder().encode("a,b\n\"" + " ".repeat(200_000) + "x\",2\n"), kind: "csv" }));
    expect(convertToMarkdown({ bytes: new TextEncoder().encode("a,b\n\"one  \n  two\",2\n"), kind: "csv" }).markdown).toContain("one<br>two");
    expect(chunkMarkdown("# See [the guide](https://x.example/a) now\n\ntext\n", { minTokens: 1 })[0]?.headingPath).toBe("See the guide now");
  });

  test("a page of closing marks or of spaces does not stall the HTML converter", () => {
    const html = "<html><body><p>" + "<b>x</b>".repeat(80_000) + "</p><p>" + " ".repeat(200_000) + "<i>y</i> z</p></body></html>";
    const started = performance.now();
    const out = convertToMarkdown({ bytes: new TextEncoder().encode(html), kind: "html" });
    expect(performance.now() - started).toBeLessThan(4_000);
    expect(out.markdown).toContain("**x**");
  });
});
