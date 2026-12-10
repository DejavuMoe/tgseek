import { describe, expect, test } from "bun:test";
import type { KbChunkRow } from "../src/db/repo/kb";
import { KbCitations } from "../src/kb/citations";
import { chunkLabel, sourceUrlOf } from "../src/kb/index";

let nextId = 1;
function chunk(over: Partial<KbChunkRow> = {}): KbChunkRow {
  const id = over.id ?? nextId++;
  return {
    id,
    documentId: 1,
    scopeKey: "global",
    seq: 0,
    headingPath: "",
    text: "text",
    tokensEst: 1,
    path: `doc-${id}.md`,
    title: `Doc ${id}`,
    sourceKind: "note",
    sourceRef: "",
    ...over,
  };
}

describe("KbCitations marks", () => {
  test("the same chunk always gets the same mark, new chunks are numbered in order of first mark", () => {
    const c = new KbCitations();
    const a = chunk({ id: 100 });
    const b = chunk({ id: 200 });
    const d = chunk({ id: 300 });
    expect(c.mark(b)).toBe("K1");
    expect(c.mark(a)).toBe("K2");
    expect(c.mark(b)).toBe("K1");
    expect(c.mark(a)).toBe("K2");
    expect(c.mark({ ...b })).toBe("K1");
    expect(c.mark(d)).toBe("K3");
  });

  test("size counts distinct chunks", () => {
    const c = new KbCitations();
    expect(c.size).toBe(0);
    const a = chunk();
    c.mark(a);
    c.mark(a);
    expect(c.size).toBe(1);
    c.mark(chunk());
    expect(c.size).toBe(2);
  });
});

describe("KbCitations footer", () => {
  test("lists only the marks the reply cites, in order of first use, once each", () => {
    const c = new KbCitations();
    const [a, b, d] = [chunk({ title: "Alpha" }), chunk({ title: "Beta" }), chunk({ title: "Gamma" })];
    c.mark(a);
    c.mark(b);
    c.mark(d);
    expect(c.footer("The answer is in [K3] and also [K1]. Again [K3].")).toBe("[K3] Gamma\n[K1] Alpha");
    expect(c.footer("Only [K2]")).toBe("[K2] Beta");
    // The same reply gives the same footer.
    expect(c.footer("Only [K2]")).toBe(c.footer("Only [K2]"));
  });

  test("names the document and the section, and links the source when it is a URL", () => {
    const c = new KbCitations();
    c.mark(chunk({ title: "Handbook", headingPath: "Handbook › Setup › Install", sourceRef: "https://docs.example.com/handbook?v=1", sourceKind: "url" }));
    c.mark(chunk({ title: "Upload", headingPath: "", sourceRef: "report.pdf", sourceKind: "upload" }));
    c.mark(chunk({ title: "Http", sourceRef: "http://insecure.example/x", sourceKind: "url" }));
    const footer = c.footer("[K1] [K2] [K3]")!.split("\n");
    expect(sourceUrlOf({ sourceRef: "https://docs.example.com/handbook?v=1" })).toBe("https://docs.example.com/handbook?v=1");
    expect(footer[0]).toBe("[K1] [Handbook › Setup › Install](https://docs.example.com/handbook?v=1)");
    // A file name and a plain-http address are never shown as a link.
    expect(footer[1]).toBe("[K2] Upload");
    expect(footer[2]).toBe("[K3] Http");
  });

  test("the label drops a first heading that repeats the title", () => {
    const row = chunk({ title: "Guide", headingPath: "Guide › Part", path: "guide.md" });
    expect(chunkLabel(row)).toBe("Guide › Part");
    expect(new KbCitations().mark(row)).toBe("K1");
  });

  test("a label cannot open a link or a tag", () => {
    const c = new KbCitations();
    c.mark(chunk({ title: "Evil](https://evil.example) <b>bold</b> [x]" }));
    const line = c.footer("[K1]")!;
    expect(line).not.toContain("](");
    expect(line.slice("[K1] ".length)).not.toMatch(/[<>\[\]]/);
    // Exactly one bracket pair beyond the mark: nothing in the label can form a link.
    expect(line.match(/\[/g)).toHaveLength(1);
  });

  test("no footer when the reply cites nothing, or only an unknown mark", () => {
    const c = new KbCitations();
    expect(c.footer("anything [K1]")).toBeNull();
    c.mark(chunk());
    expect(c.footer("No citations here.")).toBeNull();
    expect(c.footer("Unknown [K9]")).toBeNull();
    expect(c.footer("Zero [K0]")).toBeNull();
    expect(c.footer("Not a mark: K1 or [k1] or (K1)")).toBeNull();
    expect(c.footer("")).toBeNull();
  });

  test("an unknown mark next to a known one is ignored", () => {
    const c = new KbCitations();
    c.mark(chunk({ title: "Known" }));
    expect(c.footer("See [K9] and [K1]")).toBe("[K1] Known");
  });

  test("at most six sources are listed", () => {
    const c = new KbCitations();
    for (let i = 1; i <= 8; i++) c.mark(chunk({ title: `Doc${i}` }));
    const footer = c.footer("[K1] [K2] [K3] [K4] [K5] [K6] [K7] [K8]")!.split("\n");
    expect(footer).toHaveLength(6);
    expect(footer[5]).toBe("[K6] Doc6");
  });
});
