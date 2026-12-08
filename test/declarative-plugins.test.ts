import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import { MarketplaceService, OFFICIAL_SOURCE } from "../src/declarative/marketplace";
import { declarativePluginSchema, declarativeTemplateSchema, marketplaceIndexSchema } from "../src/declarative/schema";
import { DeclarativeStore } from "../src/declarative/store";
import { createKernel, PluginManager } from "../src/kernel";
import { PlaybookRegistry, PlaybookRunner } from "../src/playbooks";
import { scopeForChat, type Capability } from "../src/scope";
import { SecretsVault } from "../src/secrets/vault";
import { ToolExecutor } from "../src/tools/executor";
import { TaskTracker } from "../src/util/tasks";
import { FakeLlm, freshRepos, GROUP_ID, makePort, makeServices, OWNER_ID, silentLog } from "./helpers";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const plugin = {
  schemaVersion: 1, kind: "plugin", id: "local-tools", name: "Local tools", description: "Declarative utilities", version: "1.0.0",
};
const tool = { description: "Utility", anyOf: ["chat"] };
const template = {
  schemaVersion: 1, kind: "template", id: "demo-template", version: "1.0.0",
  playbook: { id: "demo-playbook", title: "Demo", description: "Demo", setup: { defaultCron: "0 9 * * *" } },
};

function fixture(http = new ReadOnlyHttpClient(), repos = freshRepos(), dir?: string) {
  const dataDir = dir ?? mkdtempSync(join(tmpdir(), "tgseek-declarative-"));
  if (!dir) dirs.push(dataDir);
  const tools = new ToolExecutor([], silentLog);
  const playbooks = new PlaybookRegistry();
  const secrets = new SecretsVault(repos.secrets, { encryptionKey: "declarative-test-encryption-key" });
  const tasks = new TaskTracker();
  const kernel = createKernel({ repos, tools, playbooks, secrets, tasks, http, log: silentLog, appConfig: { timeZone: "UTC" } as AppConfig }, silentLog);
  const plugins = new PluginManager(kernel, []);
  const store = new DeclarativeStore(dataDir, plugins, playbooks, repos, silentLog);
  const { port } = makePort(repos);
  const call = async (name: string, args: Record<string, unknown>, chatId = GROUP_ID, caps: Capability[] = ["chat"], owner = false) => {
    const result = await tools.execute({ id: "test", name, argumentsJson: JSON.stringify(args) }, {
      caller: { id: owner ? OWNER_ID : 42, displayName: "test", isOwner: owner, caps: new Set(caps) },
      scope: scopeForChat({ id: chatId, type: "supergroup" }), chatTitle: "test", isOwnerDm: false,
      services: makeServices(repos, port), log: silentLog,
    });
    return result.isError ? result : JSON.parse(result.content);
  };
  return { dataDir, store, repos, plugins, playbooks, port, call, secrets };
}

function connector(fetchImpl: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
  return new ReadOnlyHttpClient({
    lookup: async () => ["93.184.216.34"],
    fetchImpl: ((input: URL, init?: RequestInit) => Promise.resolve(fetchImpl(input, init))) as typeof fetch,
  });
}

test("strict schemas reject traversal, reserved IDs, invalid versions, capabilities and collector bindings", () => {
  for (const id of ["../bad", "web-admin", "channel-telegram", "UPPER", "a"]) {
    expect(declarativePluginSchema.safeParse({ ...plugin, id }).success).toBe(false);
  }
  for (const override of [{ version: "1.0.0-01" }, { version: "1.2" }, { setup: "() => {}" }]) {
    expect(declarativePluginSchema.safeParse({ ...plugin, ...override }).success).toBe(false);
  }
  for (const overrides of [{ anyOf: [] }, { anyOf: ["root"] }, { name: "sys_test" }, { url: "https://{host}/data" },
    { url: "https://example.com/{token}", auth: { secretParam: "token" } }]) {
    expect(declarativePluginSchema.safeParse({
      ...plugin, tools: [{ ...tool, name: "demo_get", primitive: "http-get-json", url: "https://example.com/", ...overrides }],
    }).success).toBe(false);
  }
  expect(declarativeTemplateSchema.safeParse({
    ...template, playbook: { ...template.playbook, collector: "http-json", url: "https://example.com/", auth: { secretParam: "token" } },
  }).success).toBe(false);
  expect(marketplaceIndexSchema.safeParse({ schemaVersion: 1, id: "official", name: "Example", items: [{ sha256: "bad" }] }).success).toBe(false);
});

test("every tool primitive runs through SDK authorization and uses scoped data and vault redaction", async () => {
  const urls: string[] = [];
  const h = fixture(connector((url, init) => {
    urls.push(url.href);
    return Response.json({ value: [new Headers(init?.headers).get("authorization") ?? "plain"] });
  }));
  using db = h.repos.db;
  h.secrets.set({ name: "web-key", kind: "bearer", value: "test-private-secret", allowedPlaybooks: ["plugin:local-tools"] });
  try {
    await h.store.installPlugin({ ...plugin, configSchema: { q: { type: "string", default: "a&b" } }, tools: [
      { ...tool, name: "demo_notes", primitive: "kv-notes" },
      { ...tool, name: "demo_time", primitive: "time-format", timeZone: "Asia/Taipei" },
      { ...tool, name: "demo_extract", primitive: "json-extract", extractPath: "values.0" },
      { ...tool, name: "demo_get", primitive: "http-get-json", url: "https://example.com/data?q={q}", extractPath: "value.0", auth: { secretName: "web-key" } },
    ] }, true);
    expect(await h.call("demo_notes", { action: "add", key: "a", text: "hello" })).toEqual({ saved: true });
    expect(await h.call("demo_notes", { action: "list" })).toEqual({ notes: [{ key: "a", text: "hello" }], total: 1 });
    expect(await h.call("demo_notes", { action: "list" }, -100777)).toEqual({ notes: [], total: 0 });
    expect(await h.call("demo_notes", { action: "list" }, GROUP_ID, [])).toMatchObject({ isError: true });
    expect(await h.call("demo_notes", { action: "remove", key: "a" })).toEqual({ removed: true });
    expect(await h.call("demo_time", { timestamp: "2026-12-08T00:30:00Z" })).toEqual({ timeZone: "Asia/Taipei", value: "2026-12-08 08:30" });
    expect(await h.call("demo_extract", { json: '{"values":[123]}' })).toEqual({ value: 123 });
    expect(await h.call("demo_extract", { json: '{"values":[]}' })).toMatchObject({ isError: true });
    expect(await h.call("demo_get", { q: "a&b" })).toMatchObject({ isError: true });
    expect(urls).toEqual([]);
    expect(await h.call("demo_get", {}, GROUP_ID, ["chat"], true)).toEqual({ value: "Bearer [redacted]" });
    expect(await h.call("demo_get", { q: "overridden" }, GROUP_ID, ["chat"], true)).toMatchObject({ isError: true });
    expect(urls).toEqual(["https://example.com/data?q=a%26b"]);
  } finally { await h.plugins.disposeAll(); }
});

test("installs, exports, restores, updates and purges manifests with startup isolation", async () => {
  const h = fixture();
  using db = h.repos.db;
  await h.store.installPlugin(plugin);
  const m = { ...template, playbook: { ...template.playbook, collector: "http-json", url: "https://example.com/" } };
  await h.store.installTemplate(m);
  const dir = join(h.dataDir, "plugins", plugin.id);
  expect(readdirSync(dir)).toEqual(["plugin.json"]);
  expect(JSON.parse(readFileSync(join(dir, "plugin.json"), "utf8"))).toEqual(h.store.exportPlugin(plugin.id)!);
  mkdirSync(join(h.dataDir, "plugins", "broken"));
  writeFileSync(join(h.dataDir, "plugins", "broken", "plugin.json"), "[");
  writeFileSync(join(h.dataDir, "templates", "wrong-id.json"), JSON.stringify(m));
  const boot = fixture(new ReadOnlyHttpClient(), h.repos, h.dataDir);
  boot.store.loadAll();
  expect(boot.plugins.status()).toMatchObject([{ id: plugin.id, source: "declarative" }]);
  expect(boot.playbooks.list().map((def) => def.id)).toEqual([template.id]);
  expect(boot.store.exportTemplate(template.id)).toMatchObject(m);
  await boot.store.installPlugin({ ...plugin, version: "1.1.0" });
  expect(boot.store.exportPlugin(plugin.id)?.version).toBe("1.1.0");
  boot.repos.pluginKv.set(plugin.id, "chat:1", "note", '"keep"');
  expect(await boot.store.removePlugin(plugin.id)).toEqual({ removed: true, purgedData: false });
  expect(boot.repos.pluginKv.count(plugin.id)).toBe(1);
  await boot.store.installPlugin(plugin);
  expect(await boot.store.removePlugin(plugin.id, { purgeData: true })).toEqual({ removed: true, purgedData: true });
  expect(boot.repos.pluginKv.count(plugin.id)).toBe(0);
  expect(boot.repos.plugins.get(plugin.id)).toBeNull();
  await boot.store.removeTemplate(template.id);
  expect(boot.playbooks.get(template.id)).toBeUndefined();
  expect(boot.store.exportTemplate(template.id)).toBeUndefined();
  await boot.store.installTemplate(m);
  expect(boot.playbooks.has(template.id)).toBe(true);
  await expect(boot.store.installPlugin({ ...plugin, minCoreVersion: "100.0.0" })).rejects.toThrow("newer core");
});

test("collectors deliver once, skip unchanged data and preserve baseline on HTTP failure", async () => {
  let value = 1;
  let fail = false;
  let feedEntries = '<item><guid>1</guid><title>One</title></item>';
  let releaseTag = "v1";
  let analyzed = 0;
  const http = connector((url) => {
    if (url.pathname === "/data") return Response.json({ value: [value] }, { status: fail ? 500 : 200 });
    if (url.pathname === "/feed") return new Response(`<rss><channel><title>Feed</title>${feedEntries}</channel></rss>`);
    if (url.pathname.endsWith("/releases/latest")) return Response.json({ tag_name: releaseTag, name: null, body: "Notes" });
    if (url.pathname.endsWith("/issues")) return Response.json([]);
    if (url.pathname.endsWith("/dependabot/alerts")) return Response.json([{ number: 1, security_advisory: { ghsa_id: "GHSA-2222-3333-4444" } }]);
    if (url.pathname.includes("/advisories/")) return Response.json({ ghsa_id: "GHSA-2222-3333-4444", summary: "Advisory" });
    return Response.json({}, { status: 404 });
  });
  const h = fixture(http);
  using db = h.repos.db;
  const runner = new PlaybookRunner({
    registry: h.playbooks, taskStates: h.repos.taskStates, port: h.port, http, vault: h.secrets,
    llm: new FakeLlm(() => { analyzed++; return { text: "summary", toolCalls: [] }; }),
    log: silentLog, timeZone: "UTC", ownerId: OWNER_ID,
  });
  h.secrets.set({ name: "github-key", kind: "github_pat", value: "github-test-token", allowedPlaybooks: ["template:github-security"] });
  const run = async (kind: string, spec: Record<string, unknown>, params = {}) => {
    await h.store.installTemplate({ ...template, id: kind, playbook: { ...template.playbook, collector: kind, ...spec } });
    const job = h.repos.jobs.create({
      jobKind: "playbook", playbookId: kind, scopeKey: `chat:${GROUP_ID}`, createdBy: OWNER_ID,
      title: kind, targetChatId: GROUP_ID, cronExpr: null, runAt: Date.now(), allowedTools: [], instructionPrompt: "", params,
    });
    expect((await runner.run(job)).status).toBe("success");
    expect((await runner.run(job)).status).toBe("skipped");
    return job;
  };
  const json = await run("http-json", { url: "https://example.com/data", extractPath: "value.0", triagePrompt: "Summarize the change" });
  expect(analyzed).toBe(1);
  const baseline = h.repos.taskStates.getState(json.id);
  fail = true;
  expect((await runner.run(json)).status).toBe("failed");
  expect(h.repos.taskStates.getState(json.id)).toEqual(baseline);
  fail = false;
  value++;
  expect((await runner.run(json)).status).toBe("success");
  const rss = await run("rss-feed", { url: "https://example.com/feed" });
  feedEntries += '<item><guid>2</guid><title>Two</title></item>';
  expect((await runner.run(rss)).status).toBe("success");
  const releases = await run("github-releases", { repo: "owner/repo" });
  await run("github-security", {
    repo: "owner/repo", secretParam: "token",
    setup: { ...template.playbook.setup, secrets: [{ param: "token", kind: "github_pat", label: "GitHub", hint: "Read-only" }] },
  }, { token: "github-key" });
  releaseTag = "v2";
  expect((await runner.run(releases)).status).toBe("success");
});

test("marketplace hashes exact bytes, caches catalogs, and isolates bad sources", async () => {
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(plugin))]);
  const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  let sha256 = "0".repeat(64);
  let fetches = 0;
  const manifestUrl = "https://example.com/plugin.json";
  const http = connector((url) => {
    if (url.href === manifestUrl) return new Response(bytes);
    if (url.href !== OFFICIAL_SOURCE.url) return new Response("bad catalog", { status: 502 });
    fetches++;
    return Response.json({ schemaVersion: 1, id: "official", name: "Official", items: [{
      id: plugin.id, name: plugin.name, description: plugin.description, kind: plugin.kind, version: plugin.version, manifestUrl, sha256,
    }] });
  });
  const h = fixture(http);
  using db = h.repos.db;
  const market = new MarketplaceService(h.repos.settings, http, h.store);
  expect(market.listSources()).toEqual([OFFICIAL_SOURCE]);
  await market.addSource("Bad", "https://example.com/bad.json");
  const catalog = await market.fetchCatalog();
  expect(catalog.sources[1]?.error).toBeDefined();
  expect(catalog.items[0]).toMatchObject({ sourceId: "official", installedVersion: null, compatible: true, updateAvailable: false });
  await expect(market.installFromMarketplace("official", plugin.id)).rejects.toThrow("SHA-256 mismatch");
  expect(h.plugins.has(plugin.id)).toBe(false);
  expect(fetches).toBe(1);
  sha256 = hash;
  await market.fetchCatalog({ force: true });
  expect(await market.installFromMarketplace("official", plugin.id)).toEqual({ kind: "plugin", id: plugin.id, version: plugin.version });
  expect((await market.fetchCatalog()).items[0]?.installedVersion).toBe(plugin.version);
});

test("declarative downloads preserve the SSRF and fail-closed proxy policies", async () => {
  const requests: Array<RequestInit & { proxy?: string }> = [];
  const http = new ReadOnlyHttpClient({
    proxy: "http://proxy.example:8080", lookup: async () => ["93.184.216.34"],
    fetchImpl: (async (_input: URL, init: RequestInit & { proxy?: string }): Promise<Response> => {
      requests.push(init);
      throw new Error("Proxy unavailable");
    }) as typeof fetch,
  });
  const h = fixture(http);
  using db = h.repos.db;
  const market = new MarketplaceService(h.repos.settings, http, h.store);
  await expect(market.addSource("Local", "https://127.0.0.1/catalog.json")).rejects.toThrow("public HTTPS");
  await expect(market.downloadManifest("https://127.0.0.1/plugin.json")).rejects.toThrow("Could not download");
  expect(requests).toHaveLength(0);
  expect((await market.fetchCatalog()).sources[0]?.error).toBeDefined();
  expect(requests).toHaveLength(1);
  expect(requests[0]?.proxy).toBe("http://proxy.example:8080");
});
