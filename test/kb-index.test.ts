import { mkdtempSync, rmSync, unlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { KB_GLOBAL_SCOPE, KbRepo, type KbReadable } from "../src/db/repo/kb";
import { KbIndex, kbConversationShare, KbIndexError, quantize, type KbIndexDeps } from "../src/kb/index";
import { KnowledgeBase } from "../src/memory/kb";
import { RESERVED_NOTE_PATHS } from "../src/memory/notes";
import type { MemoryEmbedder } from "../src/memory/search";
import { TaskTracker } from "../src/util/tasks";
import { freshRepos, groupScope, silentLog } from "./helpers";

const A = groupScope("a");
const B = groupScope("b");
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

// A tiny keyword -> axis embedder. The last axis is a constant so no text maps to a zero vector.
const AXES = [["cat", "kitten", "feline"], ["money", "bank", "invoice"], ["rocket", "orbit", "launch"]];
function vectorOf(text: string): Float32Array {
  const lower = text.toLowerCase();
  return Float32Array.from([...AXES.map((words) => (words.some((w) => lower.includes(w)) ? 1 : 0)), 0.05]);
}

interface Fixture {
  repos: ReturnType<typeof freshRepos>;
  kb: KnowledgeBase;
  index: KbIndex;
  dir: string;
  tasks: TaskTracker;
  seen: string[];
  state: { model: string | null; maxChunks: number; slowQuery?: string; clock: number };
  settle: () => Promise<void>;
}

function fixture(over: Partial<KbIndexDeps> = {}, opts: { hook?: boolean } = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "tgseek-kb-index-"));
  dirs.push(dir);
  const repos = freshRepos();
  const kb = new KnowledgeBase(dir);
  const tasks = new TaskTracker();
  const seen: string[] = [];
  const state: Fixture["state"] = { model: "fake-embed-1", maxChunks: 1_000, clock: 1_000 };
  const embedder = (): MemoryEmbedder | null =>
    state.model === null
      ? null
      : {
          model: state.model,
          embed: async (text) => {
            seen.push(text);
            if (state.slowQuery && text === state.slowQuery) await new Promise((r) => setTimeout(r, 300));
            return vectorOf(text);
          },
        };
  const index = new KbIndex({
    repos,
    files: kb,
    embedder,
    scrub: (t) => t,
    maxChunks: () => state.maxChunks,
    tasks,
    signal: new AbortController().signal,
    log: silentLog,
    now: () => ++state.clock,
    ...over,
  });
  if (opts.hook) {
    // Wired the way src/index.ts does it.
    kb.onChange = (scopeKey, path, content) => {
      try {
        if (content === null) index.remove(scopeKey, path);
        else index.indexContent(scopeKey, path, content);
      } catch {
        // A full index leaves the file in place.
      }
    };
  }
  return { repos, kb, index, dir, tasks, seen, state, settle: async () => void (await tasks.idle(3_000)) };
}

const bigDoc = (sentences = 400) =>
  `# Big\n\n${Array.from({ length: sentences }, (_, i) => `Sentence number ${i} talks about quartz topic${i}.`).join(" ")}`;

const pathsOf = (hits: Array<{ chunk: { scopeKey: string; path: string } }>) => hits.map((h) => `${h.chunk.scopeKey}|${h.chunk.path}`).sort();

describe("indexContent", () => {
  test("a Markdown file becomes a ready document with chunks, and frontmatter title and source are kept", () => {
    const f = fixture({ embedder: () => null });
    const doc = f.index.indexContent(A, "notes/guide.md", "---\ntitle: Handbook\nsource: https://example.com/guide\n---\n\nThe okapi lives in the forest.")!;
    expect(doc.status).toBe("ready");
    expect(doc.title).toBe("Handbook");
    expect(doc.sourceRef).toBe("https://example.com/guide");
    expect(doc.sourceKind).toBe("note");
    expect(doc.chunkCount).toBeGreaterThan(0);
    const chunks = f.repos.kb.chunksOf(doc.id);
    expect(chunks.length).toBe(doc.chunkCount);
    expect(chunks.some((c) => c.text.includes("okapi"))).toBe(true);
  });

  test("a first heading wins over the frontmatter title; without either the file name is the title", () => {
    const f = fixture({ embedder: () => null });
    expect(f.index.indexContent(A, "a.md", "---\ntitle: Front\n---\n\n# Heading title\n\nbody text here")!.title).toBe("Heading title");
    expect(f.index.indexContent(A, "dir/plain-note.md", "just some body text")!.title).toBe("plain-note");
  });

  test("indexing the same content again changes nothing", () => {
    const f = fixture({ embedder: () => null });
    const first = f.index.indexContent(A, "x.md", "# X\n\nSome content about quartz.")!;
    const ids = f.repos.kb.chunksOf(first.id).map((c) => c.id);
    const second = f.index.indexContent(A, "x.md", "# X\n\nSome content about quartz.")!;
    expect(second.id).toBe(first.id);
    expect(second.indexedAt).toBe(first.indexedAt);
    expect(f.repos.kb.chunksOf(second.id).map((c) => c.id)).toEqual(ids);
  });

  test("changed content replaces the chunks", async () => {
    const f = fixture({ embedder: () => null });
    const first = f.index.indexContent(A, "x.md", "# X\n\nOld text about quartz.")!;
    const oldIds = f.repos.kb.chunksOf(first.id).map((c) => c.id);
    const second = f.index.indexContent(A, "x.md", "# X\n\nNew text about marble.")!;
    expect(second.sha256).not.toBe(first.sha256);
    const chunks = f.repos.kb.chunksOf(second.id);
    expect(chunks.map((c) => c.id).some((id) => oldIds.includes(id))).toBe(false);
    const readable = f.index.readableFor(A, false);
    expect(await f.index.search({ readable, query: "marble" })).toHaveLength(1);
    expect(await f.index.search({ readable, query: "quartz" })).toHaveLength(0);
  });

  test("the reserved notes are never indexed", () => {
    const f = fixture({ embedder: () => null });
    expect(RESERVED_NOTE_PATHS.length).toBeGreaterThanOrEqual(3);
    for (const path of ["MEMORY.md", "LESSONS.md", "USER.md", ...RESERVED_NOTE_PATHS]) {
      expect(f.index.indexContent(A, path, "# Notes\n\nprivate curated text")).toBeNull();
      expect(f.repos.kb.getDocument(A, path)).toBeNull();
    }
    expect(f.repos.kb.countChunks()).toBe(0);
  });
});

describe("chunk limit", () => {
  test("a document over the limit throws KB_CHUNK_LIMIT, the others stay searchable and the row says why", async () => {
    const f = fixture({ embedder: () => null }, { hook: true });
    f.state.maxChunks = 3;
    f.kb.write(A, "small.md", "# Small\n\nA short note about quartz.");
    const big = bigDoc();
    const err = (() => {
      try {
        f.index.indexContent(A, "big.md", big);
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(KbIndexError);
    expect((err as KbIndexError).code).toBe("KB_CHUNK_LIMIT");

    const row = f.repos.kb.getDocument(A, "big.md")!;
    expect(row.status).toBe("failed");
    expect(row.error.length).toBeGreaterThan(0);
    expect(row.chunkCount).toBe(0);
    const hits = await f.index.search({ readable: f.index.readableFor(A, false), query: "quartz", limit: 20 });
    expect(hits.map((h) => h.chunk.path)).toEqual(["small.md"]);
  });

  test("an edit that does not fit keeps the indexed version searchable; one that fits replaces it (DU-83)", async () => {
    const f = fixture();
    f.state.maxChunks = 3;
    const first = f.index.indexContent(A, "doc.md", "# Doc\n\nThe first version talks about quartz and a kitten.")!;
    await f.settle();
    const before = f.repos.kb.chunksOf(first.id).map((chunk) => chunk.id);
    expect(() => f.index.indexContent(A, "doc.md", bigDoc())).toThrow(KbIndexError);
    const row = f.repos.kb.getDocument(A, "doc.md")!;
    expect(row.status).toBe("failed");
    expect(row.error).toContain("previous version stays searchable");
    expect(row.sha256).toBe(first.sha256);
    expect(f.repos.kb.chunksOf(row.id).map((chunk) => chunk.id)).toEqual(before);
    const readable = f.index.readableFor(A, false);
    expect((await f.index.search({ readable, query: "quartz" })).map((hit) => hit.chunk.path)).toEqual(["doc.md"]);
    // Its vectors stay too: a paraphrase still finds it.
    const semantic = await f.index.search({ readable, query: "feline" });
    expect(semantic.map((hit) => [hit.chunk.path, hit.lexical])).toEqual([["doc.md", false]]);
    // A version that fits is indexed as usual and clears the error.
    expect(f.index.indexContent(A, "doc.md", "# Doc\n\nThe second version talks about marble.")!).toMatchObject({ status: "ready", error: "" });
    expect(await f.index.search({ readable, query: "quartz" })).toHaveLength(0);
  });

  test("a conversation fills only its share; the global knowledge base and other conversations still have room (DU-83)", () => {
    expect([kbConversationShare(50_000), kbConversationShare(2_000), kbConversationShare(1_000), kbConversationShare(3)]).toEqual([10_000, 1_000, 1_000, 3]);
    const f = fixture({ embedder: () => null });
    f.state.maxChunks = 2_000;
    // 999 passages in conversation A, written straight to the index.
    const filler = f.repos.kb.upsertDocument({ scopeKey: A, path: "filler.md", title: "Filler", sha256: "0".repeat(64), bytes: 1 });
    f.repos.kb.replaceChunks(filler.id, A, Array.from({ length: 999 }, (_, seq) => ({ seq, headingPath: "", text: `filler ${seq}`, tokensEst: 2 })));
    const two = "# Two\n\n" + "First part about quartz. ".repeat(200) + "\n\n## Second\n\n" + "Second part about marble. ".repeat(200);
    const err = (() => { try { f.index.indexContent(A, "two.md", two); } catch (e) { return e as KbIndexError; } })()!;
    expect(err).toBeInstanceOf(KbIndexError);
    expect(err.message).toContain("this conversation may hold 1000 of the installation's 2000");
    expect(f.repos.kb.getDocument(A, "two.md")!.error).toContain("share of the chunk limit");
    expect(f.index.indexContent(B, "two.md", two)!.status).toBe("ready");
    expect(f.index.indexContent(KB_GLOBAL_SCOPE, "two.md", two)!.status).toBe("ready");
  });

  test("a conversation over its share can still shrink a document; the error names the bound that decided (DU-83)", () => {
    const f = fixture({ embedder: () => null });
    f.state.maxChunks = 5_000;
    const filler = f.repos.kb.upsertDocument({ scopeKey: A, path: "filler.md", title: "Filler", sha256: "0".repeat(64), bytes: 1 });
    f.repos.kb.replaceChunks(filler.id, A, Array.from({ length: 1_500 }, (_, seq) => ({ seq, headingPath: "", text: `old ${seq}`, tokensEst: 2 })));
    const doc = f.repos.kb.upsertDocument({ scopeKey: A, path: "doc.md", title: "Doc", sha256: "3".repeat(64), bytes: 1 });
    f.repos.kb.replaceChunks(doc.id, A, Array.from({ length: 3 }, (_, seq) => ({ seq, headingPath: "", text: `doc ${seq}`, tokensEst: 2 })));
    // The limit was lowered under what the conversation holds: its share is now 1 000.
    f.state.maxChunks = 2_000;
    expect(f.index.indexContent(A, "doc.md", "# Doc\n\nNow a short note about quartz.")!).toMatchObject({ status: "ready", chunkCount: 1 });
    // The installation's limit is the tighter bound here, and the error says so.
    f.repos.kb.deleteDocument(A, "filler.md");
    f.state.maxChunks = 1_200;
    const big = f.repos.kb.upsertDocument({ scopeKey: B, path: "big.md", title: "Big", sha256: "1".repeat(64), bytes: 1 });
    f.repos.kb.replaceChunks(big.id, B, Array.from({ length: 1_000 }, (_, seq) => ({ seq, headingPath: "", text: `b ${seq}`, tokensEst: 2 })));
    const two = "# Two\n\n" + "First part about quartz. ".repeat(200) + "\n\n## Second\n\n" + "Second part about marble. ".repeat(200);
    const fill = f.repos.kb.upsertDocument({ scopeKey: KB_GLOBAL_SCOPE, path: "fill.md", title: "Fill", sha256: "2".repeat(64), bytes: 1 });
    f.repos.kb.replaceChunks(fill.id, KB_GLOBAL_SCOPE, Array.from({ length: 199 }, (_, seq) => ({ seq, headingPath: "", text: `g ${seq}`, tokensEst: 2 })));
    expect(() => f.index.indexContent(A, "two.md", two)).toThrow("the limit is 1200");
    expect(f.repos.kb.getDocument(A, "two.md")!.error).toBe("The knowledge base is at its chunk limit.");
  });

  test("writing a too-big file through the hook keeps the file on disk and does not throw", () => {
    const f = fixture({ embedder: () => null }, { hook: true });
    f.state.maxChunks = 2;
    const big = bigDoc();
    f.kb.write(A, "big.md", big);
    expect(f.kb.read(A, "big.md")).toBe(big);
    expect(f.repos.kb.getDocument(A, "big.md")!.status).toBe("failed");
  });
});

describe("syncScope", () => {
  const dirOf = (f: Fixture, scope: string) => join(f.dir, "memory", "scopes", createHash("sha256").update(scope).digest("hex").slice(0, 24));

  test("picks up a file written straight to disk and drops the rows of a deleted file", () => {
    const f = fixture({ embedder: () => null }, { hook: true });
    f.kb.write(A, "kept.md", "# Kept\n\nstays around");
    f.kb.write(A, "gone.md", "# Gone\n\nwill be deleted");
    expect(f.repos.kb.listDocuments(A).map((d) => d.path)).toEqual(["gone.md", "kept.md"]);

    const root = dirOf(f, A);
    mkdirSync(join(root, "sub"), { recursive: true });
    writeFileSync(join(root, "sub", "fresh.md"), "# Fresh\n\nwritten without the knowledge base API");
    unlinkSync(join(root, "gone.md"));

    const report = f.index.syncScope(A);
    expect(report).toEqual({ indexed: 1, removed: 1, failed: 0 });
    expect(f.repos.kb.listDocuments(A).map((d) => d.path)).toEqual(["kept.md", "sub/fresh.md"]);
    expect(f.repos.kb.getDocument(A, "sub/fresh.md")!.status).toBe("ready");
    // A second pass has nothing to do.
    expect(f.index.syncScope(A)).toEqual({ indexed: 0, removed: 0, failed: 0 });
  });

  test("a file that cannot be indexed is counted and does not stop the rest", () => {
    const f = fixture({ embedder: () => null });
    f.state.maxChunks = 3;
    f.kb.write(A, "a-small.md", "# Small\n\nquartz");
    f.kb.write(A, "b-big.md", bigDoc());
    f.kb.write(A, "c-small.md", "# Small two\n\nquartz again");
    const report = f.index.syncScope(A);
    expect(report.failed).toBe(1);
    expect(report.indexed).toBe(2);
    expect(f.repos.kb.getDocument(A, "c-small.md")!.status).toBe("ready");
  });

  test("a reserved note on disk is not indexed", () => {
    const f = fixture({ embedder: () => null });
    f.kb.write(A, "MEMORY.md", "# Memory\n\ncurated");
    f.kb.write(A, "real.md", "# Real\n\ntext");
    expect(f.index.syncScope(A)).toEqual({ indexed: 1, removed: 0, failed: 0 });
    expect(f.repos.kb.getDocument(A, "MEMORY.md")).toBeNull();
  });
});

describe("kb.onChange wiring", () => {
  test("write indexes and remove un-indexes", async () => {
    const f = fixture({ embedder: () => null }, { hook: true });
    f.kb.write(A, "doc.md", "# Doc\n\nAbout the pangolin.");
    const readable = f.index.readableFor(A, false);
    expect(await f.index.search({ readable, query: "pangolin" })).toHaveLength(1);
    f.kb.write(A, "doc.md", "# Doc\n\nAbout the aardvark.");
    expect(await f.index.search({ readable, query: "pangolin" })).toHaveLength(0);
    expect(await f.index.search({ readable, query: "aardvark" })).toHaveLength(1);
    f.kb.remove(A, "doc.md");
    expect(f.repos.kb.getDocument(A, "doc.md")).toBeNull();
    expect(f.repos.kb.countChunks()).toBe(0);
    expect(await f.index.search({ readable, query: "aardvark" })).toHaveLength(0);
  });
});

describe("reading rule", () => {
  function seeded() {
    const f = fixture({ embedder: () => null });
    const put = (scope: string, path: string) => f.index.indexContent(scope, path, `# ${path}\n\nquartz mineral in ${path}`);
    put(A, "own.md");
    put(B, "other-chat.md");
    for (const p of ["handbook/a.md", "handbook/sub/b.md", "handbook2/a.md", "other.md", "a_b/x.md", "axb/x.md", "100%/x.md", "100x/x.md"]) put(KB_GLOBAL_SCOPE, p);
    const search = async (readable: KbReadable) => pathsOf(await f.index.search({ readable, query: "quartz", limit: 50 }));
    return { f, search };
  }

  test("a conversation never reads another conversation, nor an unbound global document", async () => {
    const { f, search } = seeded();
    expect(await search(f.index.readableFor(A, false))).toEqual([`${A}|own.md`]);
    expect(await search(f.index.readableFor(B, false))).toEqual([`${B}|other-chat.md`]);
  });

  test("a global document bound by exact path is found, nothing else", async () => {
    const { f, search } = seeded();
    f.repos.kb.bind("other.md", A, "test");
    expect(await search(f.index.readableFor(A, false))).toEqual([`global|other.md`, `${A}|own.md`].sort());
    // The binding belongs to A only.
    expect(await search(f.index.readableFor(B, false))).toEqual([`${B}|other-chat.md`]);
  });

  test("a folder binding covers its files and subfolders but not a sibling with the same prefix", async () => {
    const { f, search } = seeded();
    f.repos.kb.bind("handbook/", A, "test");
    expect(await search(f.index.readableFor(A, false))).toEqual([`global|handbook/a.md`, `global|handbook/sub/b.md`, `${A}|own.md`].sort());
  });

  test("LIKE wildcards in a folder name do not over-match", async () => {
    const { f, search } = seeded();
    f.repos.kb.bind("a_b/", A, "test");
    f.repos.kb.bind("100%/", A, "test");
    expect(await search(f.index.readableFor(A, false))).toEqual([`global|100%/x.md`, `global|a_b/x.md`, `${A}|own.md`].sort());
    // Same through the id-based path used by vector hits.
    const readable = f.index.readableFor(A, false);
    const all = f.repos.kb.searchChunks({ scopeKey: KB_GLOBAL_SCOPE, globalPaths: "all" }, "quartz", 50);
    const byPath = (p: string) => all.find((c) => c.path === p)!.id;
    expect(f.repos.kb.chunksByIds(readable, [byPath("axb/x.md"), byPath("100x/x.md")])).toEqual([]);
    expect(f.repos.kb.chunksByIds(readable, [byPath("a_b/x.md"), byPath("100%/x.md")]).map((c) => c.path).sort()).toEqual(["100%/x.md", "a_b/x.md"]);
  });

  test("readableFor: the owner in their own direct chat reads all of global; global itself reads only global", async () => {
    const { f, search } = seeded();
    const owner = f.index.readableFor(A, true);
    expect(owner.globalPaths).toBe("all");
    const ownerHits = await search(owner);
    expect(ownerHits).toContain(`${A}|own.md`);
    expect(ownerHits.filter((h) => h.startsWith("global|"))).toHaveLength(8);
    expect(ownerHits.some((h) => h.includes("other-chat.md"))).toBe(false);

    const global = f.index.readableFor(KB_GLOBAL_SCOPE, false);
    expect(global).toEqual({ scopeKey: KB_GLOBAL_SCOPE, globalPaths: "all" });
    const globalHits = await search(global);
    expect(globalHits).toHaveLength(8);
    expect(globalHits.every((h) => h.startsWith("global|"))).toBe(true);
    // The "ownerDm" flag changes nothing for the global scope.
    expect(f.index.readableFor(KB_GLOBAL_SCOPE, true)).toEqual(global);
  });

  test("chunksByIds obeys the same rule", () => {
    const { f } = seeded();
    const ids = (scope: string) => f.repos.kb.listDocuments(scope).flatMap((d) => f.repos.kb.chunksOf(d.id).map((c) => c.id));
    const bId = ids(B);
    const gId = ids(KB_GLOBAL_SCOPE);
    const readable = f.index.readableFor(A, false);
    expect(f.repos.kb.chunksByIds(readable, bId)).toEqual([]);
    expect(f.repos.kb.chunksByIds(readable, gId)).toEqual([]);
    expect(f.repos.kb.chunksByIds(readable, ids(A))).toHaveLength(1);
    expect(f.repos.kb.chunksByIds(f.index.readableFor(A, true), gId)).toHaveLength(gId.length);
    expect(f.repos.kb.chunksByIds(readable, [])).toEqual([]);
  });

  test("KbRepo.covers agrees with what search returns", async () => {
    const { f } = seeded();
    f.repos.kb.bind("handbook/", A, "test");
    f.repos.kb.bind("other.md", A, "test");
    f.repos.kb.bind("a_b/", A, "test");
    const readables = [f.index.readableFor(A, false), f.index.readableFor(A, true), f.index.readableFor(B, false), f.index.readableFor(KB_GLOBAL_SCOPE, false)];
    const everything = f.repos.kb.searchChunks({ scopeKey: KB_GLOBAL_SCOPE, globalPaths: "all" }, "quartz", 50);
    for (const scope of [A, B]) everything.push(...f.repos.kb.searchChunks({ scopeKey: scope, globalPaths: [] }, "quartz", 50));
    expect(everything).toHaveLength(10);
    for (const readable of readables) {
      const found = (await f.index.search({ readable, query: "quartz", limit: 50 })).map((h) => h.chunk.id).sort();
      const covered = everything.filter((c) => KbRepo.covers(readable, c.scopeKey, c.path)).map((c) => c.id).sort();
      expect(found).toEqual(covered);
      for (const c of everything) expect(f.index.mayRead(readable, c.scopeKey, c.path)).toBe(KbRepo.covers(readable, c.scopeKey, c.path));
    }
  });

  test("semantic hits obey the same rule", async () => {
    const f = fixture();
    f.index.indexContent(A, "own.md", "# Own\n\nMy kitten sleeps all day.");
    f.index.indexContent(B, "theirs.md", "# Theirs\n\nTheir kitten plays outside.");
    f.index.indexContent(KB_GLOBAL_SCOPE, "pets.md", "# Pets\n\nA kitten guide.");
    await f.settle();
    const paraphrase = async (readable: KbReadable) => pathsOf(await f.index.search({ readable, query: "feline", limit: 20 }));
    expect(await paraphrase(f.index.readableFor(A, false))).toEqual([`${A}|own.md`]);
    f.repos.kb.bind("pets.md", A, "test");
    expect(await paraphrase(f.index.readableFor(A, false))).toEqual([`global|pets.md`, `${A}|own.md`].sort());
    expect(await paraphrase(f.index.readableFor(A, true))).toEqual([`global|pets.md`, `${A}|own.md`].sort());
  });
});

describe("search quality", () => {
  test("a lexical hit by an English word and by a two-character CJK word", async () => {
    const f = fixture({ embedder: () => null });
    f.index.indexContent(A, "en.md", "# Garden\n\nTomatoes grow best in full sunshine.");
    f.index.indexContent(A, "zh.md", "# 说明\n\n公司的报销流程需要先提交发票，再由经理审批。");
    const readable = f.index.readableFor(A, false);
    const en = await f.index.search({ readable, query: "sunshine" });
    expect(en.map((h) => h.chunk.path)).toEqual(["en.md"]);
    expect(en[0]!.lexical).toBe(true);
    const zh = await f.index.search({ readable, query: "报销" });
    expect(zh.map((h) => h.chunk.path)).toEqual(["zh.md"]);
    expect(await f.index.search({ readable, query: "" })).toEqual([]);
    expect(await f.index.search({ readable, query: "nonexistentword" })).toEqual([]);
  });

  test("related drops a weak lexical match that an explicit search still returns", async () => {
    const f = fixture({ embedder: () => null });
    f.index.indexContent(A, "colors.md", "# Colors\n\nThe sky is blue today.");
    const readable = f.index.readableFor(A, false);
    const query = "red blue green widgets";
    expect((await f.index.search({ readable, query, related: false })).map((h) => h.chunk.path)).toEqual(["colors.md"]);
    expect(await f.index.search({ readable, query, related: true })).toEqual([]);
    // A long shared word is specific enough on its own.
    expect((await f.index.search({ readable, query: "sky is blue today everywhere", related: true })).length).toBeGreaterThan(0);
  });

  test("a paraphrase without shared words is found by similarity and carries it", async () => {
    const f = fixture();
    f.index.indexContent(A, "pets.md", "# Pets\n\nMy kitten sleeps all day.");
    f.index.indexContent(A, "bank.md", "# Bank\n\nThe invoice is due on Friday.");
    await f.settle();
    const hits = await f.index.search({ readable: f.index.readableFor(A, false), query: "feline" });
    expect(hits.map((h) => h.chunk.path)).toEqual(["pets.md"]);
    expect(hits[0]!.lexical).toBe(false);
    expect(hits[0]!.similarity).toBeGreaterThan(0.9);
  });

  test("the global vectors are held once however many conversations search them (DU-84)", async () => {
    const f = fixture();
    f.index.indexContent(KB_GLOBAL_SCOPE, "pets.md", "# Pets\n\nMy kitten sleeps all day.");
    f.index.indexContent(A, "a.md", "# A\n\nThe invoice is due on Friday.");
    f.index.indexContent(B, "b.md", "# B\n\nThe rocket will launch soon.");
    await f.settle();
    for (const scope of [A, B]) {
      const hits = await f.index.search({ readable: f.index.readableFor(scope, true), query: "feline" });
      expect(hits.map((h) => `${h.chunk.scopeKey}|${h.chunk.path}`)).toEqual([`${KB_GLOBAL_SCOPE}|pets.md`]);
    }
    expect(f.index.cachedVectorScopes().sort()).toEqual([A, B, KB_GLOBAL_SCOPE].sort());
    // A write in one conversation drops only that conversation's vectors.
    f.index.indexContent(A, "a2.md", "# A2\n\nAnother invoice.");
    expect(f.index.cachedVectorScopes().sort()).toEqual([B, KB_GLOBAL_SCOPE].sort());
    // A conversation bound to another global document searches the shared copy but sees only what it may read.
    f.index.indexContent(KB_GLOBAL_SCOPE, "other.md", "# Other\n\nThe rocket orbit is high.");
    await f.settle();
    f.repos.kb.bind("other.md", B, "test");
    const bound = await f.index.search({ readable: f.index.readableFor(B, false), query: "feline", threshold: -1, limit: 20 });
    expect(bound.map((h) => `${h.chunk.scopeKey}|${h.chunk.path}`)).not.toContain(`${KB_GLOBAL_SCOPE}|pets.md`);
    expect(bound.map((h) => `${h.chunk.scopeKey}|${h.chunk.path}`)).toContain(`${KB_GLOBAL_SCOPE}|other.md`);
    expect(f.index.cachedVectorScopes().filter((scope) => scope === KB_GLOBAL_SCOPE)).toHaveLength(1);
  });

  test("a lexical and semantic match is one hit carrying the similarity", async () => {
    const f = fixture();
    f.index.indexContent(A, "pets.md", "# Pets\n\nMy kitten sleeps all day.");
    await f.settle();
    const hits = await f.index.search({ readable: f.index.readableFor(A, false), query: "kitten" });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.lexical).toBe(true);
    expect(hits[0]!.similarity).toBeGreaterThan(0.9);
  });

  test("embeddings stored under another model name are ignored", async () => {
    const f = fixture();
    f.index.indexContent(A, "pets.md", "# Pets\n\nMy kitten sleeps all day.");
    await f.settle();
    const readable = f.index.readableFor(A, false);
    expect(await f.index.search({ readable, query: "feline" })).toHaveLength(1);
    f.state.model = "fake-embed-2";
    expect(await f.index.search({ readable, query: "feline" })).toEqual([]);
  });

  test("a slow query embedding does not delay the lexical hits past the budget", async () => {
    const f = fixture();
    f.index.indexContent(A, "pets.md", "# Pets\n\nMy kitten sleeps all day.");
    f.index.indexContent(A, "lex.md", "# Lexical\n\nThe word marmalade appears here.");
    await f.settle();
    f.state.slowQuery = "marmalade kitten";
    const started = Date.now();
    const hits = await f.index.search({ readable: f.index.readableFor(A, false), query: "marmalade kitten", embedBudgetMs: 20 });
    expect(Date.now() - started).toBeLessThan(250);
    // Both words match lexically, one document each; the semantic side was skipped.
    expect(hits.map((h) => h.chunk.path).sort()).toEqual(["lex.md", "pets.md"]);
    expect(hits.every((h) => h.lexical && h.similarity === undefined)).toBe(true);
  });

  test("a threshold override changes what passes", async () => {
    const f = fixture();
    f.index.indexContent(A, "pets.md", "# Pets\n\nMy kitten sleeps all day.");
    await f.settle();
    const readable = f.index.readableFor(A, false);
    expect(await f.index.search({ readable, query: "feline" })).toHaveLength(1);
    // The similarity of this pair is ~1; a floor above it lets nothing through.
    expect(await f.index.search({ readable, query: "feline", threshold: 1.5 })).toEqual([]);
    expect(await f.index.search({ readable, query: "feline", threshold: 0.1 })).toHaveLength(1);
  });

  test("limit caps the hits", async () => {
    const f = fixture({ embedder: () => null });
    for (let i = 0; i < 5; i++) f.index.indexContent(A, `n${i}.md`, `# N${i}\n\nshared word quartz ${i}`);
    expect(await f.index.search({ readable: f.index.readableFor(A, false), query: "quartz", limit: 2 })).toHaveLength(2);
  });
});

describe("embedding", () => {
  test("tick and embedPending embed every pending chunk and coverage reports it", async () => {
    const f = fixture();
    f.index.indexContent(A, "one.md", "# One\n\nkitten text");
    f.index.indexContent(A, "two.md", bigDoc(150));
    await f.settle();
    const total = f.repos.kb.countChunks(A);
    expect(total).toBeGreaterThan(1);
    expect(f.repos.kb.coverage(A, "fake-embed-1")).toEqual({ chunks: total, embedded: total });
    expect(f.repos.kb.coverage(A, null)).toEqual({ chunks: total, embedded: 0 });
  });

  test("embedding counts against the conversation, and against the member whose request wrote the document", async () => {
    const subjects: Array<{ scopeKey?: string | null; callerKey?: string | null }> = [];
    const f = fixture({
      embedder: () => ({ model: "fake-embed-1", embed: async (text, subject) => { subjects.push(subject ?? {}); return vectorOf(text); } }),
    });
    f.index.indexContent(A, "mine.md", "# Mine\n\nkitten text", { charge: { callerKey: "tg:user:7" } });
    f.index.indexContent(A, "plain.md", "# Plain\n\npuppy text");
    await f.settle();
    expect(subjects).toEqual([{ scopeKey: A, callerKey: "tg:user:7" }, { scopeKey: A }]);

    // Someone else's edit (the console, a sync) ends the charge: the member does not pay for text they did not write.
    subjects.length = 0;
    f.index.indexContent(A, "mine.md", "# Mine\n\nkitten text, edited in the console");
    await f.settle();
    expect(subjects).toEqual([{ scopeKey: A }]);
    // An owner's live turn is not charged while owners are exempt, and is charged like anyone's when they are not.
    for (const [exemptOn, expected] of [[true, { scopeKey: B }], [false, { scopeKey: B, callerKey: "tg:user:1" }]] as const) {
      const seen: unknown[] = [];
      const g = fixture({
        ownersExempt: () => exemptOn,
        embedder: () => ({ model: "fake-embed-1", embed: async (text, subject) => { seen.push(subject); return vectorOf(text); } }),
      });
      g.index.indexContent(B, "owner.md", "# Owner\n\nlamb text", { charge: { callerKey: "tg:user:1", exempt: true } });
      await g.settle();
      expect(seen).toEqual([expected]);
    }
    subjects.length = 0;
    // What the document itself says about its source changes nothing.
    subjects.length = 0;
    f.index.indexContent(A, "claimed.md", "---\nsource_kind: import\n---\n# Claimed\n\nfoal text", { charge: { callerKey: "tg:user:7" } });
    await f.settle();
    expect(subjects).toEqual([{ scopeKey: A, callerKey: "tg:user:7" }]);

    // The charge is for the first embedding: another embedding model re-embeds at the conversation's cost only.
    subjects.length = 0;
    f.index.indexContent(A, "again.md", "# Again\n\ncalf text", { charge: { callerKey: "tg:user:7" } });
    await f.settle();
    expect(subjects).toEqual([{ scopeKey: A, callerKey: "tg:user:7" }]);
    subjects.length = 0;
    const second = new KbIndex({
      repos: f.repos, files: f.kb, scrub: (t) => t, tasks: f.tasks, signal: new AbortController().signal, log: silentLog,
      embedder: () => ({ model: "fake-embed-2", embed: async (text, subject) => { subjects.push(subject ?? {}); return vectorOf(text); } }),
    });
    second.tick();
    await f.settle();
    expect(subjects.length).toBeGreaterThan(0);
    expect(subjects.every((subject) => subject.callerKey === undefined)).toBe(true);
  });

  test("a member or a conversation whose budget is used up waits; everyone else's documents are still embedded", async () => {
    const spent = new Set<string>();
    const asked: string[] = [];
    const f = fixture({
      budgetStop: (subject) => {
        asked.push(subject.callerKey ?? subject.scopeKey ?? "-");
        if (spent.has("global")) return "global";
        if (spent.has(subject.scopeKey ?? "")) return "chat";
        return subject.callerKey && spent.has(subject.callerKey) ? "member" : null;
      },
    });
    const pending = () => f.repos.kb.pendingEmbeddings("fake-embed-1", 1_000);
    spent.add("tg:user:7");
    f.index.indexContent(A, "seven.md", bigDoc(150), { charge: { callerKey: "tg:user:7" } });
    f.index.indexContent(A, "eight.md", "# Eight\n\npuppy text", { charge: { callerKey: "tg:user:8" } });
    await f.settle();
    const seven = f.repos.kb.getDocument(A, "seven.md")!;
    expect(pending().length).toBeGreaterThan(2);
    expect(pending().every((chunk) => chunk.documentId === seven.id)).toBe(true);
    // However many documents the member wrote, they are one entry among what waits.
    for (let i = 0; i < 5; i++) f.index.indexContent(A, `more-${i}.md`, `# More ${i}\n\nmore text ${i}`, { charge: { callerKey: "tg:user:7" } });
    f.index.indexContent(A, "after.md", "# After\n\nduckling text");
    await f.settle();
    expect(f.seen.some((text) => text.includes("duckling"))).toBe(true);
    expect(f.seen.some((text) => text.includes("more text"))).toBe(false);
    f.seen.length = 0;
    f.seen.push("puppy");
    // Only the other member's text went to the provider, and the budget was asked once for the waiting document.
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]).toContain("puppy");
    expect(asked.filter((key) => key === "tg:user:7")).toHaveLength(1);
    // While it waits, a tick neither asks the budget again nor walks the waiting chunks.
    asked.length = 0;
    f.index.tick();
    await f.settle();
    expect(asked).toEqual([]);
    expect(f.repos.kb.pendingEmbeddings("fake-embed-1", 1_000, { documents: [seven.id] }).some((chunk) => chunk.documentId === seven.id)).toBe(false);
    expect(f.repos.kb.pendingEmbeddings("fake-embed-1", 1_000, { scopes: [A] })).toHaveLength(0);

    // A conversation's budget holds that conversation only.
    spent.add(B);
    f.index.indexContent(B, "b.md", "# B\n\nlamb text");
    f.index.indexContent(A, "nine.md", "# Nine\n\ncalf text");
    await f.settle();
    expect(f.seen.some((text) => text.includes("lamb"))).toBe(false);
    expect(f.seen.some((text) => text.includes("calf"))).toBe(true);

    // The installation's budget stops everything.
    spent.add("global");
    f.index.indexContent(A, "ten.md", "# Ten\n\nfoal text");
    await f.settle();
    expect(f.seen.some((text) => text.includes("foal"))).toBe(false);
  });

  test("tick embeds what was missing when a model is assigned", async () => {
    const f = fixture();
    f.state.model = null;
    f.index.indexContent(A, "one.md", "# One\n\nkitten text");
    f.index.tick();
    await f.settle();
    expect(f.repos.kb.coverage(A, "fake-embed-1").embedded).toBe(0);
    f.state.model = "fake-embed-1";
    f.index.tick();
    await f.settle();
    const cov = f.repos.kb.coverage(A, "fake-embed-1");
    expect(cov.chunks).toBeGreaterThan(0);
    expect(cov.embedded).toBe(cov.chunks);
  });

  test("switching the model makes the chunks pending again for the new model", async () => {
    const f = fixture();
    f.index.indexContent(A, "one.md", "# One\n\nkitten text");
    await f.settle();
    const chunks = f.repos.kb.countChunks(A);
    expect(f.repos.kb.pendingEmbeddings("fake-embed-1", 10)).toHaveLength(0);
    expect(f.repos.kb.pendingEmbeddings("fake-embed-2", 10)).toHaveLength(chunks);
    f.state.model = "fake-embed-2";
    expect(f.repos.kb.coverage(A, "fake-embed-2").embedded).toBe(0);
    f.index.tick();
    await f.settle();
    expect(f.repos.kb.coverage(A, "fake-embed-2")).toEqual({ chunks, embedded: chunks });
    // And the new vectors are the ones used.
    expect(await f.index.search({ readable: f.index.readableFor(A, false), query: "feline" })).toHaveLength(1);
  });

  test("the scrub function is applied to what the embedder receives", async () => {
    const MARKER = "SECRET-MARKER-123";
    const f = fixture({ scrub: (t) => t.replaceAll(MARKER, "[masked]") });
    f.index.indexContent(A, "s.md", `# Notes\n\nThe kitten password is ${MARKER}.`);
    await f.settle();
    expect(f.seen.length).toBeGreaterThan(0);
    expect(f.seen.some((t) => t.includes("[masked]"))).toBe(true);
    expect(f.seen.some((t) => t.includes(MARKER))).toBe(false);
    f.seen.length = 0;
    await f.index.search({ readable: f.index.readableFor(A, false), query: `feline ${MARKER}` });
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]).not.toContain(MARKER);
  });

  test("an embedder that returns nothing usable does not loop forever", async () => {
    const f = fixture({ embedder: () => ({ model: "empty", embed: async () => null }) });
    f.index.indexContent(A, "one.md", "# One\n\ntext");
    await f.settle();
    expect(f.repos.kb.coverage(A, "empty").embedded).toBe(0);
  });
});

describe("quantize", () => {
  test("unit-normalizes the vector into int8", () => {
    const q = quantize(Float32Array.from([3, 4, 0]))!;
    expect(q).toBeInstanceOf(Int8Array);
    expect(Array.from(q)).toEqual([76, 102, 0]);
    const norm = Math.hypot(...Array.from(q, (v) => v / 127));
    expect(Math.abs(norm - 1)).toBeLessThan(0.02);
    // Scale does not matter.
    expect(Array.from(quantize(Float32Array.from([30, 40, 0]))!)).toEqual(Array.from(q));
  });

  test("a zero or non-finite vector gives null", () => {
    expect(quantize(new Float32Array(4))).toBeNull();
    expect(quantize(Float32Array.from([1, Number.NaN]))).toBeNull();
    expect(quantize(Float32Array.from([1, Number.POSITIVE_INFINITY]))).toBeNull();
  });

  test("the int8 dot product keeps the cosine ranking", () => {
    const query = Float32Array.from([1, 0, 0]);
    const samples = { near: [1, 0.2, 0], mid: [0.9, 0.5, 0.3], far: [0.1, 1, 0.5] };
    const cosine = (a: ArrayLike<number>, b: ArrayLike<number>) => {
      let d = 0, na = 0, nb = 0;
      for (let i = 0; i < a.length; i++) { d += a[i]! * b[i]!; na += a[i]! ** 2; nb += b[i]! ** 2; }
      return d / Math.sqrt(na * nb);
    };
    const qq = quantize(query)!;
    const rank = (score: (v: number[]) => number) => Object.entries(samples).sort((x, y) => score(y[1]) - score(x[1])).map(([name]) => name);
    const byCosine = rank((v) => cosine(query, v));
    const byInt8 = rank((v) => {
      const qv = quantize(Float32Array.from(v))!;
      let sum = 0;
      for (let i = 0; i < qv.length; i++) sum += qq[i]! * qv[i]!;
      return sum;
    });
    expect(byCosine).toEqual(["near", "mid", "far"]);
    expect(byInt8).toEqual(byCosine);
  });
});

describe("deleteScope", () => {
  test("removes documents, chunks and bindings of that scope only", async () => {
    const f = fixture({ embedder: () => null });
    f.index.indexContent(A, "a.md", "# A\n\nquartz a");
    f.index.indexContent(B, "b.md", "# B\n\nquartz b");
    f.index.indexContent(KB_GLOBAL_SCOPE, "g.md", "# G\n\nquartz g");
    f.repos.kb.bind("g.md", A, "test");
    f.repos.kb.bind("g.md", B, "test");
    expect(f.repos.kb.deleteScope(A)).toBe(1);
    expect(f.repos.kb.listDocuments(A)).toEqual([]);
    expect(f.repos.kb.countChunks(A)).toBe(0);
    expect(f.repos.kb.boundPaths(A)).toEqual([]);
    expect(f.repos.kb.boundPaths(B)).toEqual(["g.md"]);
    expect(f.repos.kb.listDocuments(B)).toHaveLength(1);
    expect(f.repos.kb.countChunks(B)).toBeGreaterThan(0);
    expect(f.repos.kb.listDocuments(KB_GLOBAL_SCOPE)).toHaveLength(1);
    expect(await f.index.search({ readable: f.index.readableFor(B, false), query: "quartz" })).toHaveLength(2);
  });
});
