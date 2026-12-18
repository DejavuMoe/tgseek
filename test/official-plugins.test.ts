/**
 * The official `kb-sync` and `feed-watch` bundles, exactly as the marketplace
 * serves them, installed through the real `PluginEngine` and run against the
 * real host: `KbSyncService` with the real import path, `PlaybookRunner`, the
 * read-only HTTP client and a local web server.
 *
 * The plugin repository tests these plugins against its own mock host; this is
 * where a drift between that mock and the core would show. The bundles come
 * from the `plugins/` submodule, so the suite is skipped where the submodule is
 * not checked out (CI) or does not hold these plugins yet.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { OwnerDirectory } from "../src/auth";
import type { AppConfig } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import { KbImporter } from "../src/kb/import";
import { KbIndex } from "../src/kb/index";
import { KbSyncService } from "../src/kb/sync";
import { createKernel } from "../src/kernel";
import { containsRegisteredSecret } from "../src/logger";
import { KnowledgeBase } from "../src/memory/kb";
import { PlaybookRegistry, PlaybookRunner } from "../src/playbooks";
import { createPluginManager, PluginEngine, PluginHooks, PluginScopes, registerHostVirtualModules } from "../src/plugins";
import { permissionsHash, type PermissionGrant } from "../src/plugins/permissions";
import { SecretsVault } from "../src/secrets/vault";
import { ToolExecutor } from "../src/tools/executor";
import { TaskTracker } from "../src/util/tasks";
import { isPublicIp } from "../src/web/ssrf";
import { FakeLlm, freshRepos, GROUP_ID, groupScope, makePort, OWNER_ID, silentLog, TEST_KEY } from "./helpers";

const ROOT = join(import.meta.dir, "..", "plugins");

interface IndexItem { id: string; version: string; bundleSha256?: string }

/** Manifest and bundle of an official plugin, or null when the submodule does not hold it. */
function official(id: string): { manifest: Record<string, unknown>; bundle: Uint8Array; version: string } | null {
  const indexFile = join(ROOT, "marketplace.json");
  if (!existsSync(indexFile)) return null;
  const item = (JSON.parse(readFileSync(indexFile, "utf8")) as { items: IndexItem[] }).items.find((entry) => entry.id === id);
  if (!item?.bundleSha256) return null;
  const bundleFile = join(ROOT, "dist", id, `${item.bundleSha256}.mjs`);
  const manifestFile = join(ROOT, "plugins", id, "plugin.json");
  if (!existsSync(bundleFile) || !existsSync(manifestFile)) return null;
  return { manifest: JSON.parse(readFileSync(manifestFile, "utf8")), bundle: new Uint8Array(readFileSync(bundleFile)), version: item.version };
}

const kbSync = official("kb-sync");
const feedWatch = official("feed-watch");

// ---------------------------------------------------------------- a small site

const site = {
  pages: new Map<string, string>(),
  feedItems: [] as string[],
  /** Requests that carried a validator, by path. */
  conditional: [] as string[],
};
const page = (title: string, body: string) => `<!doctype html><html><head><title>${title}</title></head><body><main><h1>${title}</h1><p>${body}</p></main></body></html>`;
const etagOf = (html: string) => `"${Bun.hash(html).toString(16)}"`;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/sitemap.xml") {
      const locs = [...site.pages.keys()].map((path) => `<url><loc>${url.origin}${path}</loc></url>`).join("");
      return new Response(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs}<url><loc>${url.origin}/blog/elsewhere</loc></url></urlset>`, { headers: { "content-type": "application/xml" } });
    }
    if (url.pathname === "/feed.xml") {
      const items = site.feedItems.map((title, i) => `<item><title>${title}</title><link>${url.origin}/posts/${i}</link><guid>post-${i}</guid></item>`).join("");
      return new Response(`<?xml version="1.0"?><rss version="2.0"><channel><title>Site News</title>${items}</channel></rss>`, { headers: { "content-type": "application/rss+xml" } });
    }
    const html = site.pages.get(url.pathname);
    if (html === undefined) return new Response("gone", { status: 404 });
    const etag = etagOf(html);
    if (req.headers.get("if-none-match")) {
      site.conditional.push(url.pathname);
      if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { etag } });
    }
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", etag } });
  },
});
afterAll(() => server.stop(true));
const base = `http://127.0.0.1:${server.port}`;

// ---------------------------------------------------------------- the host

const disposers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
});

function host() {
  registerHostVirtualModules();
  const dataDir = mkdtempSync(join(tmpdir(), "tgseek-official-"));
  const kbDir = join(dataDir, "memory");
  const repos = freshRepos({ owner: true });
  const kb = new KnowledgeBase(kbDir);
  const index = new KbIndex({
    repos, files: kb, embedder: () => null, scrub: (text) => text, maxChunks: () => 100_000,
    tasks: new TaskTracker(), signal: new AbortController().signal, log: silentLog,
  });
  kb.onChange = (scopeKey, path, content) => {
    if (content === null) index.remove(scopeKey, path);
    else index.indexContent(scopeKey, path, content);
  };
  const importer = new KbImporter({
    repos, files: kb, index,
    web: { fetchDocument: async () => { throw new Error("not used"); } } as unknown as ConstructorParameters<typeof KbImporter>[0]["web"],
    llm: new FakeLlm(() => ({ text: "" })), documentSlot: () => null, carriesSecret: containsRegisteredSecret,
  });
  const sync = new KbSyncService({ repos, importer, files: kb, tasks: new TaskTracker(), log: silentLog });
  const scopes = new PluginScopes(repos.pluginScopes);
  const hooks = new PluginHooks({ scopes, log: silentLog });
  const playbooks = new PlaybookRegistry();
  const secrets = new SecretsVault(repos.secrets, { key: TEST_KEY });
  const http = new ReadOnlyHttpClient({ isAllowedIp: (ip) => ip === "127.0.0.1" || isPublicIp(ip) });
  const ctx = createKernel({
    repos, tools: new ToolExecutor([], silentLog), playbooks, secrets, http, tasks: new TaskTracker(), log: silentLog,
    appConfig: { timeZone: "UTC" } as AppConfig, pluginHost: { scopes, hooks, kbImporters: sync },
  }, silentLog);
  const manager = createPluginManager(ctx, silentLog);
  // The core's own version, as in the real host: an official bundle may need a newer core than the SDK minimum.
  const engine = new PluginEngine({ dataDir, manager, repos, log: silentLog });
  disposers.push(async () => {
    await manager.disposeAll();
    repos.db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const install = async (plugin: NonNullable<ReturnType<typeof official>>) => {
    const approval = { approved: true, permissionsHash: permissionsHash(plugin.manifest as unknown as PermissionGrant) };
    const installed = await engine.install({ manifest: plugin.manifest, bundle: plugin.bundle }, { approval });
    await engine.enable(installed.id);
    return installed;
  };
  return { repos, kb, sync, playbooks, secrets, http, engine, install };
}

// ---------------------------------------------------------------- kb-sync

describe.skipIf(!kbSync)("the official kb-sync bundle in the real host", () => {
  test("its web importer fills a source folder, confirms unchanged pages with a 304 and removes a page that is gone", async () => {
    site.pages.clear();
    site.conditional.length = 0;
    site.pages.set("/docs/install", page("Install", "Run the installer, then open the console on port 8787."));
    site.pages.set("/docs/upgrade", page("Upgrade", "Pull the new image and restart the service."));
    const h = host();
    const installed = await h.install(kbSync!);
    expect(installed).toMatchObject({ id: "kb-sync", version: kbSync!.version });
    expect(h.sync.importerViews().map((view) => `${view.pluginId}/${view.id}`).sort()).toEqual(["kb-sync/github", "kb-sync/notion", "kb-sync/web"]);

    const scope = groupScope(GROUP_ID);
    const source = h.sync.create({
      pluginId: "kb-sync", importerId: "web", name: "Docs", scopeKey: scope, folder: "docs",
      config: { sitemap: `${base}/sitemap.xml`, pathPrefix: "/docs/" }, createdBy: "system:web-admin",
    });
    expect(source).toMatchObject({ available: true, lastStatus: "never" });

    const first = await h.sync.run(source.id);
    expect(first).toMatchObject({ added: 2, updated: 0, unchanged: 0, removed: 0, skipped: 0 });
    const paths = h.repos.kb.listDocuments(scope).map((doc) => doc.path).sort();
    expect(paths).toHaveLength(2);
    for (const path of paths) expect(path.startsWith("sources/docs/")).toBe(true);
    const install = paths.find((path) => path.includes("install"))!;
    // The core converted the page: Markdown with the heading, no markup, its origin kept.
    const stored = h.kb.read(scope, install);
    expect(stored).toContain("Run the installer");
    expect(stored).not.toContain("<p>");
    expect(h.repos.kb.getDocument(scope, install)?.sourceRef).toBe(`${base}/docs/install`);
    expect(h.sync.get(source.id)).toMatchObject({ lastStatus: "ok", documents: 2 });

    // Nothing changed: both pages are asked for with their validator and answered 304.
    const second = await h.sync.run(source.id);
    expect(second).toMatchObject({ added: 0, updated: 0, unchanged: 2, removed: 0 });
    expect([...site.conditional].sort()).toEqual(["/docs/install", "/docs/upgrade"]);

    // One page changes, the other leaves the sitemap: an update and a removal after a complete run.
    site.pages.set("/docs/install", page("Install", "Run the installer, then open the console on port 9000."));
    site.pages.delete("/docs/upgrade");
    const third = await h.sync.run(source.id);
    expect(third).toMatchObject({ added: 0, updated: 1, unchanged: 0, removed: 1 });
    expect(h.kb.read(scope, install)).toContain("port 9000");
    expect(h.repos.kb.listDocuments(scope).map((doc) => doc.path)).toEqual([install]);

    // The plugin switched off: the source waits, its documents stay.
    await h.engine.disable("kb-sync");
    expect(h.sync.get(source.id)).toMatchObject({ available: false, documents: 1 });
    expect(h.sync.importerViews()).toEqual([]);
  }, 60_000);
});

// ---------------------------------------------------------------- feed-watch

describe.skipIf(!feedWatch)("the official feed-watch bundle in the real host", () => {
  test("its RSS playbook records a baseline, stays quiet without news and reports a new entry", async () => {
    site.feedItems = ["First post"];
    const h = host();
    await h.install(feedWatch!);
    expect(h.playbooks.list().map((def) => def.id).sort()).toEqual(["feed-watch-releases", "feed-watch-rss"]);

    const { port, fake } = makePort(h.repos);
    const job = h.repos.jobs.create({
      jobKind: "playbook", playbookId: "feed-watch-rss", scopeKey: groupScope(GROUP_ID), createdBy: OWNER_ID,
      title: "", cronExpr: null, runAt: Date.now(), allowedTools: [], instructionPrompt: "", params: { url: `${base}/feed.xml` },
    });
    const runner = new PlaybookRunner({
      registry: h.playbooks, taskStates: h.repos.taskStates, port,
      llm: new FakeLlm(() => { throw Error("unexpected LLM invocation"); }), http: h.http,
      vault: h.secrets, log: silentLog, timeZone: "UTC", owners: new OwnerDirectory(h.repos.owners),
    });
    const sent = () => fake.calls.filter((call) => /^send/.test(call.method)).length;

    const baseline = await runner.run(job);
    expect(baseline).toMatchObject({ status: "success", summary: "Baseline (1 entries)" });
    expect(sent()).toBe(1);

    expect(await runner.run(job)).toMatchObject({ status: "skipped", summary: "No new entry" });
    expect(sent()).toBe(1);

    site.feedItems.push("Second post");
    const report = await runner.run(job);
    expect(report).toMatchObject({ status: "success", summary: "1 new entry" });
    expect(report.messageIds.length).toBeGreaterThan(0);
    expect(sent()).toBe(2);
    expect(JSON.stringify(fake.calls.at(-1))).toContain("Second post");
    expect(JSON.stringify(fake.calls.at(-1))).not.toContain("First post");
  }, 60_000);
});
