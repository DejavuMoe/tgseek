import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import type { ModelSlotName } from "../src/db/repo/providers";
import { KB_IMPORT_MAX_BYTES, importPathFor } from "../src/kb/convert";
import { KbImportError, KbImporter, type KbImportDeps } from "../src/kb/import";
import { KbIndex } from "../src/kb/index";
import { BudgetExhaustedError } from "../src/llm/budget";
import { KnowledgeBase } from "../src/memory/kb";
import { TaskTracker } from "../src/util/tasks";
import { FakeLlm, freshRepos, groupScope, silentLog } from "./helpers";

const SCOPE = groupScope("import");
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const enc = (text: string) => new TextEncoder().encode(text);
const pdfBytes = () => enc("%PDF-1.7\nbinary-ish");

type Fetched = { url: string; contentType: string; body: string; truncated: boolean };

interface Opts {
  maxChunks?: number;
  slot?: ModelSlotName | null;
  llm?: FakeLlm;
  fetch?: (url: string) => Promise<Fetched>;
  carriesSecret?: (text: string) => boolean;
}

function setup(opts: Opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tgseek-kb-import-"));
  dirs.push(dir);
  const repos = freshRepos();
  const kb = new KnowledgeBase(dir);
  const index = new KbIndex({
    repos,
    files: kb,
    embedder: () => null,
    scrub: (t) => t,
    maxChunks: () => opts.maxChunks ?? 10_000,
    tasks: new TaskTracker(),
    signal: new AbortController().signal,
    log: silentLog,
  });
  // The write hook, as src/index.ts wires it.
  kb.onChange = (scopeKey, path, content) => {
    try {
      if (content === null) index.remove(scopeKey, path);
      else index.indexContent(scopeKey, path, content);
    } catch {
      // A full index leaves the file in place.
    }
  };
  const llm = opts.llm ?? new FakeLlm(() => ({ text: "# Transcribed\n\nThe narwhal report." }));
  const fetches: string[] = [];
  const deps: KbImportDeps = {
    repos,
    files: kb,
    index,
    web: {
      fetchDocument: async (url: string) => {
        fetches.push(url);
        if (!opts.fetch) throw new Error("no fetch scripted");
        return opts.fetch(url);
      },
    } as KbImportDeps["web"],
    llm,
    documentSlot: () => (opts.slot === undefined ? "chat" : opts.slot),
    carriesSecret: opts.carriesSecret ?? (() => false),
    now: () => Date.parse("2026-03-04T10:00:00Z"),
  };
  const importer = new KbImporter(deps);
  const search = async (query: string) => (await index.search({ readable: index.readableFor(SCOPE, false), query, limit: 10 })).map((h) => h.chunk.path);
  return { repos, kb, index, importer, llm, fetches, search };
}

async function fail(p: Promise<unknown>): Promise<KbImportError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(KbImportError);
    return e as KbImportError;
  }
  throw new Error("expected the import to fail");
}

const upload = (over: Partial<Parameters<KbImporter["importFile"]>[0]> = {}) => ({
  scopeKey: SCOPE,
  bytes: enc("# Guide\n\nThe okapi lives in the forest."),
  filename: "Guide.md",
  mime: "text/markdown",
  createdBy: "admin:ice",
  ...over,
});

const bigMarkdown = () => `# Big\n\n${Array.from({ length: 400 }, (_, i) => `Sentence number ${i} talks about quartz topic${i}.`).join(" ")}`;

describe("importFile", () => {
  test("a Markdown upload is stored under imports/, carries its source, is indexed and records provenance", async () => {
    const t = setup();
    const result = await t.importer.importFile(upload());
    expect(result.path).toBe(importPathFor("Guide.md", enc("")));
    expect(result.path).toBe("imports/guide.md");
    expect(result.kind).toBe("markdown");
    expect(result.replaced).toBe(false);

    const stored = t.kb.read(SCOPE, result.path);
    expect(stored.startsWith("---\n")).toBe(true);
    expect(stored).toMatch(/^source: Guide\.md$/m);
    expect(stored).toMatch(/^source_kind: upload$/m);
    expect(stored).toContain("The okapi lives in the forest.");

    const doc = t.repos.kb.getDocument(SCOPE, result.path)!;
    expect(doc.status).toBe("ready");
    expect(doc.sourceKind).toBe("upload");
    expect(doc.sourceRef).toBe("Guide.md");
    expect(doc.createdBy).toBe("admin:ice");
    expect(result.document.id).toBe(doc.id);
    expect(await t.search("okapi")).toEqual([result.path]);
  });

  test("an explicit path is honoured and importing there again reports replaced", async () => {
    const t = setup();
    const first = await t.importer.importFile(upload({ path: "handbook/intro.md" }));
    expect(first.path).toBe("handbook/intro.md");
    expect(first.replaced).toBe(false);
    expect(t.kb.list(SCOPE).map((n) => n.path)).toEqual(["handbook/intro.md"]);
    const second = await t.importer.importFile(upload({ path: "handbook/intro.md", bytes: enc("# Guide\n\nNow about the aardvark.") }));
    expect(second.replaced).toBe(true);
    expect(second.document.id).toBe(first.document.id);
    expect(await t.search("aardvark")).toEqual(["handbook/intro.md"]);
    expect(await t.search("okapi")).toEqual([]);
  });

  test("refusals carry their code and status", async () => {
    const t = setup();
    const empty = await fail(t.importer.importFile(upload({ bytes: new Uint8Array(0) })));
    expect([empty.code, empty.status]).toEqual(["KB_EMPTY", 400]);

    const huge = new Uint8Array(KB_IMPORT_MAX_BYTES + 1).fill(97);
    const tooLarge = await fail(t.importer.importFile(upload({ bytes: huge })));
    expect([tooLarge.code, tooLarge.status]).toEqual(["KB_TOO_LARGE", 413]);

    const unsupported = await fail(t.importer.importFile(upload({ bytes: enc("MZ\u0090"), filename: "tool.exe", mime: "application/octet-stream" })));
    expect([unsupported.code, unsupported.status]).toEqual(["KB_UNSUPPORTED", 415]);

    const reserved = await fail(t.importer.importFile(upload({ path: "MEMORY.md" })));
    expect(reserved.code).toBe("KB_PATH");
    expect(reserved.status).toBe(400);

    expect(t.kb.list(SCOPE)).toEqual([]);
    expect(t.repos.kb.listDocuments(SCOPE)).toEqual([]);
  });

  test("text that carries a secret is refused and nothing is written", async () => {
    const t = setup({ carriesSecret: (text) => text.includes("sk-live-TOPSECRET") });
    const err = await fail(t.importer.importFile(upload({ bytes: enc("# Keys\n\nThe token is sk-live-TOPSECRET.") })));
    expect([err.code, err.status]).toEqual(["KB_SECRET", 422]);
    expect(err.message).not.toContain("sk-live-TOPSECRET");
    expect(t.kb.list(SCOPE)).toEqual([]);
    expect(t.repos.kb.listDocuments(SCOPE)).toEqual([]);
    expect(t.repos.kb.countChunks()).toBe(0);
  });

  test("a secret in the file name is refused too", async () => {
    const t = setup({ carriesSecret: (text) => text.includes("TOPSECRET") });
    const err = await fail(t.importer.importFile(upload({ filename: "TOPSECRET.md" })));
    expect(err.code).toBe("KB_SECRET");
    expect(t.kb.list(SCOPE)).toEqual([]);
  });

  test("converted text over 1 MiB is refused and nothing is stored", async () => {
    const t = setup();
    const text = enc(`# Long\n\n${"lorem ipsum dolor sit amet ".repeat(50_000)}`);
    expect(text.byteLength).toBeGreaterThan(1024 * 1024);
    expect(text.byteLength).toBeLessThan(KB_IMPORT_MAX_BYTES);
    const err = await fail(t.importer.importFile(upload({ bytes: text })));
    expect([err.code, err.status]).toEqual(["KB_TOO_LARGE", 413]);
    expect(t.kb.list(SCOPE)).toEqual([]);
    expect(t.repos.kb.listDocuments(SCOPE)).toEqual([]);
  });

  test("HTML, CSV and JSON uploads convert to searchable Markdown", async () => {
    const t = setup();
    const html = await t.importer.importFile(
      upload({ filename: "pricing.html", mime: "text/html", bytes: enc("<html><head><title>Pricing</title></head><body><h1>Pricing</h1><p>The platypus plan costs ten dollars.</p></body></html>") }),
    );
    expect(html.kind).toBe("html");
    const csv = await t.importer.importFile(upload({ filename: "animals.csv", mime: "text/csv", bytes: enc("name,animal\nalice,axolotl\nbob,capybara\n") }));
    expect(csv.kind).toBe("csv");
    const json = await t.importer.importFile(upload({ filename: "zoo.json", mime: "application/json", bytes: enc('{"creature":"wombat","count":3}') }));
    expect(json.kind).toBe("json");

    expect(await t.search("platypus")).toEqual([html.path]);
    expect(await t.search("axolotl")).toEqual([csv.path]);
    expect(await t.search("wombat")).toEqual([json.path]);
    // The converted files are Markdown, not the raw markup.
    expect(t.kb.read(SCOPE, html.path)).not.toContain("<h1>");
    for (const r of [html, csv, json]) expect(t.repos.kb.getDocument(SCOPE, r.path)!.sourceKind).toBe("upload");
  });
});

describe("PDF", () => {
  test("with a model slot the transcription is stored", async () => {
    const t = setup({ slot: "chat" });
    const result = await t.importer.importFile(upload({ filename: "Report.pdf", mime: "application/pdf", bytes: pdfBytes() }));
    expect(result.kind).toBe("pdf");
    expect(result.path).toBe("imports/report.md");
    expect(t.llm.calls).toHaveLength(1);
    expect(t.llm.calls[0]!.slot).toBe("chat");
    expect(t.kb.read(SCOPE, result.path)).toContain("The narwhal report.");
    expect(await t.search("narwhal")).toEqual([result.path]);
    expect(t.repos.kb.getDocument(SCOPE, result.path)!.sourceRef).toBe("Report.pdf");
    // The conversion is model work of the conversation; without a member it is charged to no one.
    expect(t.llm.calls[0]).toMatchObject({ scopeKey: SCOPE, purpose: "kb-import" });
    expect(t.llm.calls[0]!.callerKey).toBeUndefined();
  });

  test("a member's import counts against that member's daily budget", async () => {
    const t = setup({ slot: "chat" });
    await t.importer.importFile(upload({ filename: "Report.pdf", mime: "application/pdf", bytes: pdfBytes(), budget: { callerKey: "tg:user:7", exempt: false } }));
    expect(t.llm.calls[0]).toMatchObject({ scopeKey: SCOPE, callerKey: "tg:user:7", budgetExempt: false });
  });

  test("a used-up budget is reported as that, not as a failed conversion", async () => {
    const t = setup({ slot: "chat", llm: new FakeLlm(() => { throw new BudgetExhaustedError({ kind: "member" } as ConstructorParameters<typeof BudgetExhaustedError>[0]); }) });
    const err = await fail(t.importer.importFile(upload({ filename: "Report.pdf", mime: "application/pdf", bytes: pdfBytes() })));
    expect(err).toMatchObject({ code: "PDF_BUDGET", status: 429 });
    expect(err.message).toContain("budget is used up");
  });

  test("without a model slot the import fails with PDF_NO_MODEL (409)", async () => {
    const t = setup({ slot: null });
    const err = await fail(t.importer.importFile(upload({ filename: "Report.pdf", mime: "application/pdf", bytes: pdfBytes() })));
    expect([err.code, err.status]).toEqual(["PDF_NO_MODEL", 409]);
    expect(t.llm.calls).toHaveLength(0);
    expect(t.kb.list(SCOPE)).toEqual([]);
  });

  test("a cut-off model answer fails and stores nothing", async () => {
    const t = setup({ llm: new FakeLlm(() => ({ text: "# Half a docu", finishReason: "length" })) });
    const err = await fail(t.importer.importFile(upload({ filename: "Report.pdf", mime: "application/pdf", bytes: pdfBytes() })));
    expect(err.code).toBe("PDF_TRUNCATED");
    expect(err.status).toBe(422);
    expect(t.kb.list(SCOPE)).toEqual([]);
    expect(t.repos.kb.listDocuments(SCOPE)).toEqual([]);
  });
});

describe("importUrl", () => {
  const page = (over: Partial<Fetched> = {}): Fetched => ({
    url: "https://docs.example.com/final/page",
    contentType: "text/html; charset=utf-8",
    body: "<html><head><title>Walrus Facts</title></head><body><h1>Walrus Facts</h1><p>The walrus has tusks.</p></body></html>",
    truncated: false,
    ...over,
  });
  const input = (url = "https://short.example/x") => ({ scopeKey: SCOPE, url, createdBy: "user:7", byOwner: false });

  test("an HTML page becomes Markdown whose source is the final URL after redirects", async () => {
    const t = setup({ fetch: async () => page() });
    const result = await t.importer.importUrl(input("https://short.example/x"));
    expect(t.fetches).toEqual(["https://short.example/x"]);
    expect(result.kind).toBe("html");
    expect(result.path.startsWith("imports/")).toBe(true);
    expect(result.path.endsWith(".md")).toBe(true);
    const doc = t.repos.kb.getDocument(SCOPE, result.path)!;
    expect(doc.sourceKind).toBe("url");
    expect(doc.sourceRef).toBe("https://docs.example.com/final/page");
    expect(doc.createdBy).toBe("user:7");
    expect(t.kb.read(SCOPE, result.path)).toContain("The walrus has tusks.");
    expect(await t.search("walrus")).toEqual([result.path]);
  });

  test("a link to a PDF or DOCX is refused, by content type or by extension", async () => {
    const cases: Array<Partial<Fetched>> = [
      { url: "https://x.example/download", contentType: "application/pdf", body: "%PDF-1.7" },
      { url: "https://x.example/files/report.pdf", contentType: "application/octet-stream", body: "%PDF-1.7" },
      { url: "https://x.example/files/report.docx", contentType: "application/octet-stream", body: "PK" },
      { url: "https://x.example/d", contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", body: "PK" },
    ];
    for (const over of cases) {
      const t = setup({ fetch: async () => page(over) });
      const err = await fail(t.importer.importUrl(input()));
      expect(err.code).toBe("KB_UNSUPPORTED");
      expect(err.status).toBe(415);
      expect(t.kb.list(SCOPE)).toEqual([]);
    }
  });

  test("a truncated fetch is KB_TOO_LARGE", async () => {
    const t = setup({ fetch: async () => page({ truncated: true }) });
    const err = await fail(t.importer.importUrl(input()));
    expect([err.code, err.status]).toEqual(["KB_TOO_LARGE", 413]);
    expect(t.kb.list(SCOPE)).toEqual([]);
  });

  test("a fetch error is KB_FETCH_FAILED (502) and keeps the cause", async () => {
    const cause = new Error("connection refused");
    const t = setup({ fetch: async () => { throw cause; } });
    const err = await fail(t.importer.importUrl(input()));
    expect([err.code, err.status]).toEqual(["KB_FETCH_FAILED", 502]);
    expect(err.message).toContain("connection refused");
    expect(err.cause).toBe(cause);
  });

  test("a page that carries a secret is refused and nothing is written", async () => {
    const t = setup({ fetch: async () => page({ body: "<html><body><p>token TOPSECRET here</p></body></html>" }), carriesSecret: (x) => x.includes("TOPSECRET") });
    const err = await fail(t.importer.importUrl(input()));
    expect(err.code).toBe("KB_SECRET");
    expect(t.kb.list(SCOPE)).toEqual([]);
  });
});

describe("chunk limit while importing", () => {
  test("a new file is removed again when the index is full (409)", async () => {
    const t = setup({ maxChunks: 3 });
    const err = await fail(t.importer.importFile(upload({ bytes: enc(bigMarkdown()), path: "imports/big.md" })));
    expect([err.code, err.status]).toEqual(["KB_CHUNK_LIMIT", 409]);
    expect(t.kb.list(SCOPE)).toEqual([]);
    expect(t.repos.kb.getDocument(SCOPE, "imports/big.md")).toBeNull();
    expect(t.repos.kb.countChunks()).toBe(0);
  });

  test("a replaced file stays when the new version does not fit", async () => {
    const t = setup({ maxChunks: 3 });
    const first = await t.importer.importFile(upload({ path: "imports/doc.md" }));
    expect(first.replaced).toBe(false);
    const err = await fail(t.importer.importFile(upload({ bytes: enc(bigMarkdown()), path: "imports/doc.md" })));
    expect([err.code, err.status]).toEqual(["KB_CHUNK_LIMIT", 409]);
    expect(t.kb.list(SCOPE).map((n) => n.path)).toEqual(["imports/doc.md"]);
  });
});
