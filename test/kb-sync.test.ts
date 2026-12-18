/**
 * Knowledge-base sources (v0.6.4): a plugin's importer only
 * fetches; the core decides where documents go, whether one changed, when one
 * that is gone is removed, and refuses a document that carries a stored
 * secret. Runs here go through the real `KbImporter`, `KnowledgeBase` and
 * `KbIndex` over a temporary directory; the importer is a scripted fake.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import type { Repos } from "../src/db/repo";
import { KbImporter } from "../src/kb/import";
import { KbIndex } from "../src/kb/index";
import {
  KB_SOURCE_ROOT,
  KB_SYNC_DEFAULT_INTERVAL_MIN,
  KB_SYNC_MAX_DOCS,
  KB_SYNC_MAX_INTERVAL_MIN,
  KB_SYNC_MAX_SOURCES,
  KB_SYNC_MIN_INTERVAL_MIN,
  KbSyncError,
  KbSyncService,
  sourceDocPath,
  type KbImporterRegistration,
  type KbSourceInput,
} from "../src/kb/sync";
import { containsRegisteredSecret, registerSecret } from "../src/logger";
import { KnowledgeBase } from "../src/memory/kb";
import { GLOBAL_SCOPE_KEY, profileScopeKey } from "../src/scope";
import type { PluginKbDocument, PluginKbFetchResult } from "../src/sdk/types";
import { TaskTracker } from "../src/util/tasks";
import { FakeLlm, freshRepos, groupScope, INSTANCE, silentLog } from "./helpers";

const SCOPE = groupScope("-100777");
const OTHER_SCOPE = groupScope("-100778");
const PLUGIN = "docs-sync";
const IMPORTER = "pages";
const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 11, 2, 0, 0);

const dirs: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length) closers.pop()!();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

type Fetch = KbImporterRegistration["fetch"];

interface WorldOptions {
  /** Replace the real import path (used where only the bookkeeping matters). */
  importer?: ConstructorParameters<typeof KbSyncService>[0]["importer"];
  signal?: AbortSignal;
}

function world(opts: WorldOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tgseek-kb-sync-"));
  dirs.push(dir);
  const repos = freshRepos();
  closers.push(() => repos.db.close());
  const kb = new KnowledgeBase(dir);
  const index = new KbIndex({
    repos,
    files: kb,
    embedder: () => null,
    scrub: (t) => t,
    maxChunks: () => 100_000,
    tasks: new TaskTracker(),
    signal: new AbortController().signal,
    log: silentLog,
  });
  kb.onChange = (scopeKey, path, content) => {
    try {
      if (content === null) index.remove(scopeKey, path);
      else index.indexContent(scopeKey, path, content);
    } catch {
      // A full index leaves the file in place.
    }
  };
  const importer = new KbImporter({
    repos,
    files: kb,
    index,
    web: { fetchDocument: async () => { throw new Error("network disabled in tests"); } } as unknown as ConstructorParameters<typeof KbImporter>[0]["web"],
    llm: new FakeLlm(() => ({ text: "" })),
    documentSlot: () => null,
    // As src/index.ts wires it.
    carriesSecret: containsRegisteredSecret,
    now: () => T0,
  });
  const clock = { t: T0 };
  const tasks = new TaskTracker();
  const sync = new KbSyncService({
    repos, importer: opts.importer ?? importer, files: kb, tasks, log: silentLog, now: () => clock.t,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  /** The scripted importer: each run calls `script.fetch`. */
  const script: { fetch: Fetch; calls: Array<{ config: unknown; previous: Map<string, string> }> } = {
    fetch: async () => ({ documents: [], complete: false }),
    calls: [],
  };
  const disposeImporter = sync.registerImporter({
    pluginId: PLUGIN,
    id: IMPORTER,
    name: "Pages",
    description: "Pages of a documentation site.",
    sourceSchema: z.object({ site: z.string().url(), depth: z.number().int().min(1).max(5).default(2) }),
    fetch: (config, run) => {
      script.calls.push({ config, previous: new Map(run.previous) });
      return script.fetch(config, run);
    },
  });
  const input = (over: Partial<KbSourceInput> = {}): KbSourceInput => ({
    pluginId: PLUGIN, importerId: IMPORTER, name: "Handbook", scopeKey: SCOPE, folder: "handbook",
    config: { site: "https://docs.example.com" }, createdBy: "system:web-admin", ...over,
  });
  return { dir, repos, kb, index, importer, sync, tasks, clock, script, input, disposeImporter };
}

const deliver = (documents: PluginKbDocument[], extra: Partial<PluginKbFetchResult> = {}): Fetch =>
  async () => ({ documents, complete: false, ...extra });

async function codeOf(work: Promise<unknown> | (() => unknown)): Promise<string | undefined> {
  try {
    await (typeof work === "function" ? work() : work);
  } catch (err) {
    if (err instanceof KbSyncError) return err.code;
    throw err;
  }
  return undefined;
}

const exists = (repos: Repos, scopeKey: string, path: string) => repos.kb.getDocument(scopeKey, path) !== null;

describe("sourceDocPath", () => {
  test("keeps a document inside its source folder and always ends in .md", () => {
    expect(sourceDocPath("handbook", "guide/install.md")).toBe(`${KB_SOURCE_ROOT}/handbook/guide/install.md`);
    expect(sourceDocPath("handbook", "Guide\\Page One.HTML")).toBe(`${KB_SOURCE_ROOT}/handbook/Guide/Page-One.md`);
    expect(sourceDocPath("handbook", "./a/./b.txt")).toBe(`${KB_SOURCE_ROOT}/handbook/a/b.md`);
  });

  test("refuses paths that leave the folder, name nothing or nest too deep", () => {
    expect(sourceDocPath("handbook", "../secrets.md")).toBeNull();
    expect(sourceDocPath("handbook", "a/../../b.md")).toBeNull();
    expect(sourceDocPath("handbook", "")).toBeNull();
    expect(sourceDocPath("handbook", "///")).toBeNull();
    expect(sourceDocPath("handbook", "a/b/c/d/e/f/g.md")).toBeNull();
    expect(sourceDocPath("handbook", "x".repeat(401))).toBeNull();
    expect(sourceDocPath("handbook", "...")).toBeNull();
  });
});

describe("creating a source", () => {
  test("applies the default interval and stores the operator's settings", () => {
    const w = world();
    const source = w.sync.create(w.input());
    expect(source.intervalMinutes).toBe(KB_SYNC_DEFAULT_INTERVAL_MIN);
    expect(KB_SYNC_DEFAULT_INTERVAL_MIN).toBe(360);
    expect(source.enabled).toBe(true);
    expect(source.available).toBe(true);
    expect(source.lastStatus).toBe("never");
    expect(source.config).toEqual({ site: "https://docs.example.com" });
    expect(source.documents).toBe(0);
    // Never pulled: due at once.
    expect(source.nextRunAt).toBe(T0);
  });

  test("the interval must lie between 15 minutes and 7 days, in whole minutes", async () => {
    const w = world();
    expect(KB_SYNC_MIN_INTERVAL_MIN).toBe(15);
    expect(KB_SYNC_MAX_INTERVAL_MIN).toBe(7 * 24 * 60);
    expect(await codeOf(() => w.sync.create(w.input({ folder: "a", intervalMinutes: 14 })))).toBe("KB_SOURCE_INTERVAL");
    expect(await codeOf(() => w.sync.create(w.input({ folder: "b", intervalMinutes: KB_SYNC_MAX_INTERVAL_MIN + 1 })))).toBe("KB_SOURCE_INTERVAL");
    expect(await codeOf(() => w.sync.create(w.input({ folder: "c", intervalMinutes: 20.5 })))).toBe("KB_SOURCE_INTERVAL");
    expect(w.sync.create(w.input({ folder: "d", intervalMinutes: 15 })).intervalMinutes).toBe(15);
    expect(w.sync.create(w.input({ folder: "e", intervalMinutes: KB_SYNC_MAX_INTERVAL_MIN })).intervalMinutes).toBe(KB_SYNC_MAX_INTERVAL_MIN);
    // A refused source leaves nothing behind.
    expect(w.sync.list().map((s) => s.folder)).toEqual(["d", "e"]);
    // The same bounds hold for an update.
    const id = w.sync.list()[0]!.id;
    expect(await codeOf(() => w.sync.update(id, { intervalMinutes: 5 }))).toBe("KB_SOURCE_INTERVAL");
    expect(w.sync.update(id, { intervalMinutes: 60 }).intervalMinutes).toBe(60);
  });

  test("at most 50 sources can be set up", async () => {
    const w = world();
    expect(KB_SYNC_MAX_SOURCES).toBe(50);
    for (let i = 0; i < KB_SYNC_MAX_SOURCES; i++) w.sync.create(w.input({ folder: `f${i}` }));
    const err = await (async () => {
      try {
        w.sync.create(w.input({ folder: "one-more" }));
      } catch (e) {
        return e as KbSyncError;
      }
      return null;
    })();
    expect(err).toBeInstanceOf(KbSyncError);
    expect(err!.code).toBe("KB_SOURCE_LIMIT");
    expect(err!.status).toBe(409);
    expect(w.sync.list()).toHaveLength(KB_SYNC_MAX_SOURCES);
  });

  test("a folder holds lower-case letters, digits and dashes, and one source owns it per collection", async () => {
    const w = world();
    for (const folder of ["Handbook", "-lead", "has_underscore", "a/b", "..", "", "x".repeat(49)]) {
      expect(await codeOf(() => w.sync.create(w.input({ folder })))).toBe("KB_SOURCE_FOLDER");
    }
    w.sync.create(w.input({ folder: "handbook" }));
    expect(await codeOf(() => w.sync.create(w.input({ folder: "handbook", name: "Second" })))).toBe("KB_SOURCE_FOLDER_TAKEN");
    // The same folder name in another collection is a different folder.
    expect(w.sync.create(w.input({ folder: "handbook", scopeKey: OTHER_SCOPE })).scopeKey).toBe(OTHER_SCOPE);
    expect(w.sync.create(w.input({ folder: "handbook", scopeKey: GLOBAL_SCOPE_KEY })).scopeKey).toBe(GLOBAL_SCOPE_KEY);
  });

  test("the collection is the shared knowledge base or one conversation, never a person's profile", async () => {
    const w = world();
    expect(await codeOf(() => w.sync.create(w.input({ scopeKey: profileScopeKey(INSTANCE, "7") })))).toBe("KB_SCOPE");
    expect(await codeOf(() => w.sync.create(w.input({ scopeKey: "not a scope" })))).toBe("KB_SCOPE");
  });

  test("an importer that is not registered cannot be configured, and settings are checked by the importer's schema", async () => {
    const w = world();
    expect(await codeOf(() => w.sync.create(w.input({ importerId: "unknown" })))).toBe("KB_IMPORTER_UNAVAILABLE");
    expect(await codeOf(() => w.sync.create(w.input({ pluginId: "other-plugin" })))).toBe("KB_IMPORTER_UNAVAILABLE");
    expect(await codeOf(() => w.sync.create(w.input({ config: { site: "not a url" } })))).toBe("KB_SOURCE_CONFIG");
    expect(await codeOf(() => w.sync.create(w.input({ config: { site: "https://docs.example.com", depth: 9 } })))).toBe("KB_SOURCE_CONFIG");
    expect(await codeOf(() => w.sync.create(w.input({ name: "   " })))).toBe("KB_SOURCE_NAME");
    expect(w.sync.list()).toEqual([]);
    // An update of the settings goes through the same schema.
    const source = w.sync.create(w.input());
    expect(await codeOf(() => w.sync.update(source.id, { config: { site: 42 } as unknown as Record<string, unknown> }))).toBe("KB_SOURCE_CONFIG");
    expect(w.sync.get(source.id)!.config).toEqual({ site: "https://docs.example.com" });
  });

  test("an importer is registered once per plugin and id, and its disposer takes it away", () => {
    const w = world();
    const again = () => w.sync.registerImporter({
      pluginId: PLUGIN, id: IMPORTER, name: "Again", sourceSchema: z.object({}), fetch: async () => ({ documents: [], complete: false }),
    });
    expect(again).toThrow("registered twice");
    expect(() => w.sync.registerImporter({
      pluginId: PLUGIN, id: "Bad Id", name: "x", sourceSchema: z.object({}), fetch: async () => ({ documents: [], complete: false }),
    })).toThrow("invalid id");
    expect(w.sync.importerViews().map((v) => `${v.pluginId}/${v.id}`)).toEqual([`${PLUGIN}/${IMPORTER}`]);
    expect(w.sync.importerViews()[0]!.schema).toHaveProperty("properties.site");
    w.disposeImporter();
    expect(w.sync.importerViews()).toEqual([]);
  });
});

describe("running a source", () => {
  test("imports documents under the source's folder, tagged with the plugin, and hands the importer the parsed settings", async () => {
    const w = world();
    const source = w.sync.create(w.input());
    w.script.fetch = deliver([
      { path: "guide/install.md", title: "Install", content: "# Install\n\nRun the okapi installer." },
      { path: "faq.html", format: "html", content: "<h1>FAQ</h1><p>The narwhal answers.</p>", sourceUrl: "https://docs.example.com/faq" },
      { path: "notes.txt", format: "text", content: "Plain quokka notes." },
    ]);
    const stats = await w.sync.run(source.id);
    expect(stats).toMatchObject({ added: 3, updated: 0, unchanged: 0, removed: 0, skipped: 0 });
    // The importer saw the settings with the schema's defaults applied.
    expect(w.script.calls[0]!.config).toEqual({ site: "https://docs.example.com", depth: 2 });
    expect(w.script.calls[0]!.previous.size).toBe(0);

    const install = w.repos.kb.getDocument(SCOPE, "sources/handbook/guide/install.md")!;
    expect(install.createdBy).toBe(`plugin:${PLUGIN}`);
    expect(install.sourceKind).toBe("import");
    expect(w.kb.read(SCOPE, "sources/handbook/guide/install.md")).toContain("Run the okapi installer.");
    expect(w.kb.read(SCOPE, "sources/handbook/faq.md")).toContain("The narwhal answers.");
    expect(w.repos.kb.getDocument(SCOPE, "sources/handbook/faq.md")!.sourceRef).toBe("https://docs.example.com/faq");
    expect(w.kb.read(SCOPE, "sources/handbook/notes.md")).toContain("Plain quokka notes.");
    // Nothing reaches another collection.
    expect(w.repos.kb.listDocuments(OTHER_SCOPE)).toEqual([]);
    expect(w.repos.kb.listDocuments(GLOBAL_SCOPE_KEY)).toEqual([]);

    const after = w.sync.get(source.id)!;
    expect(after.lastStatus).toBe("ok");
    expect(after.lastError).toBeNull();
    expect(after.lastRunAt).toBe(T0);
    expect(after.lastOkAt).toBe(T0);
    expect(after.documents).toBe(3);
    expect(after.nextRunAt).toBe(T0 + KB_SYNC_DEFAULT_INTERVAL_MIN * MIN);
  });

  test("documents with a bad path, no content, an unknown format or a duplicate path are skipped with a note", async () => {
    const w = world();
    const source = w.sync.create(w.input());
    w.script.fetch = deliver([
      { path: "../escape.md", content: "# Out" },
      { path: "ok.md", content: "# Fine\n\nA fine page." },
      { path: "ok.markdown", content: "# Same path\n\nAlso maps to ok.md." },
      { path: "pdf.md", format: "pdf" as "markdown", content: "binary" },
      { path: "empty-content.md", content: 42 as unknown as string },
    ]);
    const stats = await w.sync.run(source.id);
    expect(stats.added).toBe(1);
    expect(stats.skipped).toBe(4);
    expect(stats.notes.length).toBeGreaterThan(0);
    expect(stats.notes.some((n) => n.includes("same path"))).toBe(true);
    expect(w.repos.kb.listDocuments(SCOPE).map((d) => d.path)).toEqual(["sources/handbook/ok.md"]);
  });

  test("a second run leaves unchanged documents alone, updates changed ones and reports the hashes of the last run", async () => {
    const w = world();
    const source = w.sync.create(w.input());
    w.script.fetch = deliver([
      { path: "a.md", content: "# A\n\nFirst alpaca text." },
      { path: "b.md", content: "# B\n\nFirst bison text." },
    ]);
    await w.sync.run(source.id);
    // What an importer gets back is the SHA-256 of the content it delivered: something it can compute itself.
    const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
    const hashes = new Map([["a.md", sha256("# A\n\nFirst alpaca text.")], ["b.md", sha256("# B\n\nFirst bison text.")]]);
    expect(new Map(w.repos.kbSources.docs(source.id).map((d) => [d.path, d.contentHash]))).toEqual(hashes);

    w.script.fetch = deliver([
      { path: "a.md", content: "# A\n\nFirst alpaca text." },
      { path: "b.md", content: "# B\n\nSecond bison text." },
    ]);
    const stats = await w.sync.run(source.id);
    expect(stats).toMatchObject({ added: 0, updated: 1, unchanged: 1, removed: 0 });
    expect(w.script.calls[1]!.previous).toEqual(hashes);
    expect(w.kb.read(SCOPE, "sources/handbook/b.md")).toContain("Second bison text.");
  });

  test("`unchanged` paths are kept; with `complete: true` documents missing from the list are removed", async () => {
    const w = world();
    const source = w.sync.create(w.input());
    w.script.fetch = deliver([
      { path: "keep.md", content: "# Keep\n\nThe kept koala." },
      { path: "gone.md", content: "# Gone\n\nThe gone gecko." },
      { path: "same.md", content: "# Same\n\nThe same seal." },
    ]);
    await w.sync.run(source.id);

    // `keep.md` was not downloaded again but still exists; `gone.md` is gone at the source.
    w.script.fetch = deliver([{ path: "same.md", content: "# Same\n\nThe same seal." }], { unchanged: ["keep.md", "never-seen.md"], complete: true });
    const stats = await w.sync.run(source.id);
    expect(stats).toMatchObject({ added: 0, updated: 0, unchanged: 2, removed: 1 });
    expect(exists(w.repos, SCOPE, "sources/handbook/keep.md")).toBe(true);
    expect(exists(w.repos, SCOPE, "sources/handbook/same.md")).toBe(true);
    expect(exists(w.repos, SCOPE, "sources/handbook/gone.md")).toBe(false);
    expect(() => w.kb.read(SCOPE, "sources/handbook/gone.md")).toThrow();
    expect(w.repos.kbSources.docs(source.id).map((d) => d.path)).toEqual(["keep.md", "same.md"]);
  });

  test("with `complete: false` documents missing from the list are kept", async () => {
    const w = world();
    const source = w.sync.create(w.input());
    w.script.fetch = deliver([
      { path: "one.md", content: "# One\n\nOrca one." },
      { path: "two.md", content: "# Two\n\nOrca two." },
    ]);
    await w.sync.run(source.id);
    w.script.fetch = deliver([{ path: "three.md", content: "# Three\n\nOrca three." }], { complete: false });
    const stats = await w.sync.run(source.id);
    expect(stats.removed).toBe(0);
    expect(stats.added).toBe(1);
    for (const name of ["one", "two", "three"]) expect(exists(w.repos, SCOPE, `sources/handbook/${name}.md`)).toBe(true);
    expect(w.sync.get(source.id)!.documents).toBe(3);
  });

  test("a document that carries a registered secret is refused, not stored masked", async () => {
    const secret = "kbsync-vault-value-7f3a9c21e8";
    registerSecret(secret);
    const w = world();
    const source = w.sync.create(w.input());
    w.script.fetch = deliver([
      { path: "leak.md", content: `# Deploy\n\nUse the token ${secret} to deploy.` },
      { path: "url-leak.md", content: "# Clean body", sourceUrl: `https://docs.example.com/x?key=${secret}` },
      { path: "clean.md", content: "# Clean\n\nNo secret here." },
    ]);
    const stats = await w.sync.run(source.id);
    expect(stats.added).toBe(1);
    expect(stats.skipped).toBe(2);
    expect(stats.notes.join("\n")).toContain("stored secret");
    expect(stats.notes.join("\n")).not.toContain(secret);
    expect(exists(w.repos, SCOPE, "sources/handbook/leak.md")).toBe(false);
    expect(exists(w.repos, SCOPE, "sources/handbook/url-leak.md")).toBe(false);
    expect(() => w.kb.read(SCOPE, "sources/handbook/leak.md")).toThrow();
    // Neither the file nor the bookkeeping keeps the refused document.
    expect(w.repos.kbSources.docs(source.id).map((d) => d.path)).toEqual(["clean.md"]);
    const stored = w.sync.get(source.id)!;
    expect(JSON.stringify(stored)).not.toContain(secret);
  });

  test("takes at most 500 documents per run and then removes nothing, even on a complete list", async () => {
    const imported: string[] = [];
    const w = world({
      importer: {
        importFile: async (input) => {
          imported.push(input.path!);
          return { replaced: false } as Awaited<ReturnType<KbImporter["importFile"]>>;
        },
      },
    });
    const source = w.sync.create(w.input());
    w.repos.kbSources.putDoc(source.id, { path: "old.md", kbPath: "sources/handbook/old.md", hash: "x", contentHash: "x" });
    expect(KB_SYNC_MAX_DOCS).toBe(500);
    w.script.fetch = deliver(
      Array.from({ length: KB_SYNC_MAX_DOCS + 1 }, (_, i) => ({ path: `doc-${i}.md`, content: `# Doc ${i}` })),
      { complete: true },
    );
    const stats = await w.sync.run(source.id);
    expect(stats.added).toBe(KB_SYNC_MAX_DOCS);
    expect(imported).toHaveLength(KB_SYNC_MAX_DOCS);
    expect(imported).not.toContain(`sources/handbook/doc-${KB_SYNC_MAX_DOCS}.md`);
    expect(stats.removed).toBe(0);
    expect(stats.notes.some((n) => n.includes(`${KB_SYNC_MAX_DOCS + 1}`))).toBe(true);
    expect(w.repos.kbSources.docs(source.id).some((d) => d.path === "old.md")).toBe(true);
  });

  test("a failing importer records a failed run with the code only and keeps the previous documents", async () => {
    const w = world();
    const source = w.sync.create(w.input());
    w.script.fetch = deliver([{ path: "base.md", content: "# Base\n\nThe base beaver." }]);
    await w.sync.run(source.id);

    w.clock.t = T0 + 30 * MIN;
    w.script.fetch = async () => {
      throw new Error("upstream said: internal host 10.0.0.5 refused");
    };
    let thrown: unknown;
    try {
      await w.sync.run(source.id);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(KbSyncError);
    expect((thrown as KbSyncError).code).toBe("KB_SOURCE_FAILED");
    expect((thrown as KbSyncError).status).toBe(502);
    // The plugin's own error text is not passed on.
    expect((thrown as KbSyncError).message).not.toContain("10.0.0.5");

    const after = w.sync.get(source.id)!;
    expect(after.lastStatus).toBe("error");
    expect(after.lastError).toBe("KB_SOURCE_FAILED");
    expect(after.lastRunAt).toBe(T0 + 30 * MIN);
    expect(after.lastOkAt).toBe(T0);
    expect(exists(w.repos, SCOPE, "sources/handbook/base.md")).toBe(true);
    expect(after.documents).toBe(1);
  });

  test("an answer without a document list is a failed run of its own kind", async () => {
    const w = world();
    const source = w.sync.create(w.input());
    w.script.fetch = async () => ({ documents: "nope" }) as unknown as PluginKbFetchResult;
    expect(await codeOf(w.sync.run(source.id))).toBe("KB_SOURCE_RESULT");
    expect(w.sync.get(source.id)!.lastError).toBe("KB_SOURCE_RESULT");
    w.script.fetch = async () => null as unknown as PluginKbFetchResult;
    expect(await codeOf(w.sync.run(source.id))).toBe("KB_SOURCE_RESULT");
  });

  test("a run that is stopped while the importer is still fetching fails as a timeout and keeps the documents", async () => {
    const stop = new AbortController();
    const w = world({ signal: stop.signal });
    const source = w.sync.create(w.input());
    w.script.fetch = deliver([{ path: "kept.md", content: "# Kept\n\nThe kept kiwi." }]);
    await w.sync.run(source.id);

    let seenSignal: AbortSignal | undefined;
    // An importer that ignores its signal: the core must not wait for it.
    w.script.fetch = (_config, run) => {
      seenSignal = run.signal;
      return new Promise<never>(() => {});
    };
    const pending = w.sync.run(source.id);
    expect(w.sync.get(source.id)!.running).toBe(true);
    stop.abort();
    expect(await codeOf(pending)).toBe("KB_SOURCE_TIMEOUT");
    expect(seenSignal?.aborted).toBe(true);
    const after = w.sync.get(source.id)!;
    expect(after.lastError).toBe("KB_SOURCE_TIMEOUT");
    expect(after.running).toBe(false);
    expect(exists(w.repos, SCOPE, "sources/handbook/kept.md")).toBe(true);
  });

  test("stored settings the importer no longer accepts fail the run without calling the plugin", async () => {
    const w = world();
    const source = w.sync.create(w.input());
    w.repos.kbSources.update(source.id, { config: { site: "nope" } });
    expect(await codeOf(w.sync.run(source.id))).toBe("KB_SOURCE_CONFIG");
    expect(w.script.calls).toHaveLength(0);
    expect(w.sync.get(source.id)!.lastError).toBe("KB_SOURCE_CONFIG");
  });

  test("a source whose plugin stopped is unavailable: it is not due, a manual run fails, its documents stay", async () => {
    const w = world();
    const source = w.sync.create(w.input());
    w.script.fetch = deliver([{ path: "page.md", content: "# Page\n\nThe page panda." }]);
    await w.sync.run(source.id);

    w.disposeImporter();
    const view = w.sync.get(source.id)!;
    expect(view.available).toBe(false);
    expect(view.nextRunAt).toBeNull();
    let thrown: KbSyncError | undefined;
    try {
      await w.sync.run(source.id);
    } catch (err) {
      thrown = err as KbSyncError;
    }
    expect(thrown?.code).toBe("KB_IMPORTER_UNAVAILABLE");
    expect(thrown?.status).toBe(409);
    expect(w.sync.get(source.id)!.lastError).toBe("KB_IMPORTER_UNAVAILABLE");
    expect(exists(w.repos, SCOPE, "sources/handbook/page.md")).toBe(true);

    // Not picked up by the scheduler either, even long after it was due.
    w.clock.t = T0 + 30 * 24 * 60 * MIN;
    const calls = w.script.calls.length;
    w.sync.tick();
    await w.tasks.idle(1_000);
    expect(w.script.calls.length).toBe(calls);
    // The settings cannot be edited while nobody can check them.
    expect(await codeOf(() => w.sync.update(source.id, { config: { site: "https://docs.example.com/v2" } }))).toBe("KB_IMPORTER_UNAVAILABLE");
  });

  test("a run that is already under way is joined rather than started twice", async () => {
    const w = world();
    const source = w.sync.create(w.input());
    let release!: (value: PluginKbFetchResult) => void;
    w.script.fetch = () => new Promise((resolve) => { release = resolve; });
    const first = w.sync.run(source.id);
    const second = w.sync.run(source.id);
    expect(second).toBe(first);
    release({ documents: [{ path: "x.md", content: "# X\n\nXerus." }], complete: false });
    await first;
    expect(w.script.calls).toHaveLength(1);
  });

  test("an unknown source is a not-found error", async () => {
    const w = world();
    let thrown: KbSyncError | undefined;
    try {
      await w.sync.run(9999);
    } catch (err) {
      thrown = err as KbSyncError;
    }
    expect(thrown?.code).toBe("KB_SOURCE_NOT_FOUND");
    expect(thrown?.status).toBe(404);
    expect(await codeOf(w.sync.remove(9999))).toBe("KB_SOURCE_NOT_FOUND");
    expect(await codeOf(() => w.sync.update(9999, { name: "x" }))).toBe("KB_SOURCE_NOT_FOUND");
  });
});

describe("the schedule", () => {
  test("a source is pulled when never run, then again only after its interval; a disabled one never", async () => {
    const w = world();
    const due = w.sync.create(w.input({ folder: "due", intervalMinutes: 15 }));
    w.sync.create(w.input({ folder: "off", enabled: false }));
    w.script.fetch = deliver([{ path: "p.md", content: "# P\n\nPelican." }]);

    w.sync.tick();
    await w.tasks.idle(2_000);
    expect(w.script.calls).toHaveLength(1);
    expect(w.sync.get(due.id)!.lastRunAt).toBe(T0);
    expect(w.sync.get(due.id)!.nextRunAt).toBe(T0 + 15 * MIN);

    w.clock.t = T0 + 14 * MIN;
    w.sync.tick();
    await w.tasks.idle(2_000);
    expect(w.script.calls).toHaveLength(1);

    w.clock.t = T0 + 15 * MIN;
    w.sync.tick();
    await w.tasks.idle(2_000);
    expect(w.script.calls).toHaveLength(2);
    expect(w.sync.get(due.id)!.lastRunAt).toBe(T0 + 15 * MIN);
  });

  test("a failed run waits for the next interval like a successful one", async () => {
    const w = world();
    const source = w.sync.create(w.input({ intervalMinutes: 30 }));
    w.script.fetch = async () => {
      throw new Error("down");
    };
    w.sync.tick();
    await w.tasks.idle(2_000);
    expect(w.sync.get(source.id)!.lastStatus).toBe("error");
    w.clock.t = T0 + 29 * MIN;
    w.sync.tick();
    await w.tasks.idle(2_000);
    expect(w.script.calls).toHaveLength(1);
  });

  test("no more than two sources are pulled at the same time", async () => {
    const w = world();
    for (const folder of ["one", "two", "three"]) w.sync.create(w.input({ folder }));
    const releases: Array<() => void> = [];
    w.script.fetch = () => new Promise((resolve) => releases.push(() => resolve({ documents: [], complete: false })));
    w.sync.tick();
    expect(w.script.calls).toHaveLength(2);
    expect(w.sync.list().filter((s) => s.running)).toHaveLength(2);
    // The next check finds the third one still waiting while both slots are taken.
    w.sync.tick();
    expect(w.script.calls).toHaveLength(2);
    for (const release of releases.splice(0)) release();
    await w.tasks.idle(2_000);
    w.sync.tick();
    expect(w.script.calls).toHaveLength(3);
    for (const release of releases.splice(0)) release();
    await w.tasks.idle(2_000);
  });
});

describe("removing a source", () => {
  test("without its documents the files stay in the knowledge base", async () => {
    const w = world();
    const source = w.sync.create(w.input());
    w.script.fetch = deliver([{ path: "stay.md", content: "# Stay\n\nThe staying stork." }]);
    await w.sync.run(source.id);
    expect(await w.sync.remove(source.id)).toEqual({ removed: true, documents: 0 });
    expect(w.sync.get(source.id)).toBeNull();
    expect(w.repos.kbSources.docs(source.id)).toEqual([]);
    expect(exists(w.repos, SCOPE, "sources/handbook/stay.md")).toBe(true);
    // The folder is free again.
    expect(w.sync.create(w.input()).folder).toBe("handbook");
  });

  test("with its documents the files it delivered leave the knowledge base, and nothing else does", async () => {
    const w = world();
    const source = w.sync.create(w.input());
    w.kb.write(SCOPE, "notes/own.md", "# Own\n\nThe operator's own note.");
    w.script.fetch = deliver([
      { path: "a.md", content: "# A\n\nAardvark." },
      { path: "b/c.md", content: "# C\n\nCapybara." },
    ]);
    await w.sync.run(source.id);
    // One of them was already deleted by hand.
    w.kb.remove(SCOPE, "sources/handbook/a.md");
    expect(await w.sync.remove(source.id, { deleteDocuments: true })).toEqual({ removed: true, documents: 1 });
    expect(exists(w.repos, SCOPE, "sources/handbook/b/c.md")).toBe(false);
    expect(w.kb.read(SCOPE, "notes/own.md")).toContain("The operator's own note.");
  });
});

describe("a source whose documents change their names", () => {
  test("a document that only changes its extension keeps its file, and is removed when it is really gone", async () => {
    const w = world();
    const source = w.sync.create(w.input());
    const path = sourceDocPath("handbook", "guide.txt")!;
    expect(sourceDocPath("handbook", "guide.md")).toBe(path);

    w.script.fetch = deliver([{ path: "guide.txt", content: "First wording of the guide.", format: "text" }], { complete: true });
    expect(await w.sync.run(source.id)).toMatchObject({ added: 1, removed: 0 });
    w.script.fetch = deliver([{ path: "guide.md", content: "# Guide\n\nSecond wording of the guide." }], { complete: true });
    const renamed = await w.sync.run(source.id);
    expect(renamed.removed).toBe(0);
    expect(renamed.added + renamed.updated).toBe(1);
    // The file the run just wrote is still there, under the one name the source has now.
    expect(w.kb.read(SCOPE, path)).toContain("Second wording");
    expect(w.repos.kbSources.docs(source.id).map((doc) => doc.path)).toEqual(["guide.md"]);

    w.script.fetch = deliver([], { complete: true });
    expect(await w.sync.run(source.id)).toMatchObject({ removed: 1 });
    expect(exists(w.repos, SCOPE, path)).toBe(false);
  });

  test("a note about an unusable path masks a stored secret", async () => {
    const secret = "kb-sync-note-secret-0123456789";
    registerSecret(secret);
    const w = world();
    const source = w.sync.create(w.input());
    w.script.fetch = deliver([{ path: `../${secret}`, content: "x" }]);
    const stats = await w.sync.run(source.id);
    expect(stats.skipped).toBe(1);
    expect(stats.notes).toHaveLength(1);
    expect(JSON.stringify(stats.notes)).not.toContain(secret);
    expect(JSON.stringify(w.sync.get(source.id))).not.toContain(secret);
  });
});

async function syncedGuide() {
  const w = world();
  const { id } = w.sync.create(w.input());
  const guide = { path: "guide.md", content: "# Guide\n\nVersion one." };
  w.script.fetch = deliver([guide]);
  await w.sync.run(id);
  return { ...w, id, guide, path: "sources/handbook/guide.md" };
}

test("a malformed complete inventory keeps the last good copy until a valid deletion", async () => {
  const w = await syncedGuide();
  w.script.fetch = deliver([{ ...w.guide, content: null as unknown as string }], { complete: true });
  expect((await w.sync.run(w.id)).removed).toBe(0);
  expect(w.repos.kbSources.docs(w.id)).toHaveLength(1);
  expect(w.kb.read(SCOPE, w.path)).toBeTruthy();
  w.script.fetch = deliver([], { complete: true });
  expect((await w.sync.run(w.id)).removed).toBe(1);
  expect(w.repos.kbSources.docs(w.id)).toHaveLength(0);
  expect(() => w.kb.read(SCOPE, w.path)).toThrow();
});

test("a missing local copy is fetched again even from an unchanged source", async () => {
  const w = await syncedGuide();
  w.kb.remove(SCOPE, w.path);
  w.script.fetch = async (_, ctx) => ctx.previous.has(w.guide.path)
    ? { documents: [], unchanged: [w.guide.path], complete: true }
    : { documents: [w.guide], complete: true };
  await w.sync.run(w.id);
  expect(w.script.calls.at(-1)!.previous.size).toBe(0);
  expect(exists(w.repos, SCOPE, w.path)).toBe(true);
  expect(w.kb.read(SCOPE, w.path)).toBeTruthy();
  expect(w.repos.kbSources.docs(w.id)).toHaveLength(1);
});

test("failed document removal remains retryable during sync and source deletion", async () => {
  const w = await syncedGuide();
  const remove = w.kb.remove;
  w.kb.remove = () => { throw new Error("I/O failure"); };
  w.script.fetch = deliver([], { complete: true });
  const stats = await w.sync.run(w.id);
  expect(stats.removed).toBe(0);
  expect(stats.notes.length).toBeGreaterThan(0);
  await expect(w.sync.remove(w.id, { deleteDocuments: true })).rejects.toThrow();
  expect(w.repos.kbSources.docs(w.id)).toHaveLength(1);
  w.kb.remove = remove;
  expect((await w.sync.run(w.id)).removed).toBe(1);
  expect(w.repos.kbSources.docs(w.id)).toHaveLength(0);
  expect(() => w.kb.read(SCOPE, w.path)).toThrow();
});

test("an importer cannot confirm a missing local file as unchanged", async () => {
  const w = await syncedGuide();
  w.kb.remove(SCOPE, w.path);
  w.script.fetch = deliver([], { unchanged: [w.guide.path], complete: true });
  expect(await w.sync.run(w.id)).toMatchObject({ unchanged: 0, removed: 1 });
  expect(w.repos.kbSources.docs(w.id)).toHaveLength(0);
});
