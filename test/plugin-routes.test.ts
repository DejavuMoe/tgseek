/**
 * Console API of Plugin SDK 2.2 (`src/web-admin/plugin-routes.ts`): the
 * runtime view of a plugin, where it is switched on, its model budget, the
 * knowledge-base sources, development mode with its upload token, and the
 * development upload that replaces an installed plugin's code without a new
 * review of the same permissions. The handlers are called directly with real
 * services; one test goes through the real console server for the setup guard.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { OwnerDirectory } from "../src/auth";
import type { AppConfig } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import type { Repos } from "../src/db/repo";
import { KbSyncService, KB_SYNC_DEFAULT_INTERVAL_MIN, KB_SYNC_MAX_DOCS, KB_SYNC_MAX_SOURCES } from "../src/kb/sync";
import { createKernel } from "../src/kernel";
import { PlaybookRegistry } from "../src/playbooks";
import { createPluginManager, PluginEngine, PluginHooks, PluginLlmGateway, PluginScopes, registerHostVirtualModules } from "../src/plugins";
import { MAX_BUNDLE_BYTES } from "../src/plugins/esm-loader";
import { DEFAULT_PLUGIN_LLM_DAILY_TOKENS } from "../src/plugins/host";
import { permissionsHash, type PermissionGrant } from "../src/plugins/permissions";
import { ADMIN_ACTOR, GLOBAL_SCOPE_KEY, profileScopeKey } from "../src/scope";
import { SecretsVault } from "../src/secrets/vault";
import { RuntimeSettings } from "../src/settings";
import { SkillManager } from "../src/skills/manager";
import { ToolExecutor } from "../src/tools/executor";
import { TaskTracker } from "../src/util/tasks";
import { WebAdminServer, type WebAdminDeps } from "../src/web-admin";
import { DEV_TOKEN_KEY, DEV_UPLOAD_PATH, handleDevUpload, handlePluginRuntimeApi, PLUGIN_LLM_BUDGET_MAX, type PluginRuntimeApiDeps } from "../src/web-admin/plugin-routes";
import { searchSettingsSchema } from "../src/settings";
import { SearchService } from "../src/web/search";
import { FakeLlm, freshRepos, groupScope, INSTANCE, PLATFORM, silentLog, TEST_KEY, TEST_KEYS } from "./helpers";
import { pluginPackage, type BundleSpec, type TestPackage } from "./plugin-bundles";

registerHostVirtualModules();

const disposers: Array<() => unknown> = [];
afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
});

const PLUGIN = "demo";
const KNOWN_CHAT = "-100321";
const KNOWN_SCOPE = groupScope(KNOWN_CHAT);
const UNKNOWN_SCOPE = groupScope("-100999");
const PERMISSIONS = { storage: ["memory"], automation: ["llm"] } as const;
const SPEC: BundleSpec = { id: PLUGIN, risk: "standard", permissions: { storage: [...PERMISSIONS.storage], automation: [...PERMISSIONS.automation] } };

const approve = (pkg: TestPackage) => ({ approval: { approved: true, permissionsHash: permissionsHash(pkg.manifest as unknown as PermissionGrant) } });

async function world(opts: { install?: boolean } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "tgseek-plugin-routes-"));
  const repos = freshRepos();
  disposers.push(() => rmSync(dataDir, { recursive: true, force: true }));
  disposers.push(() => repos.db.close());
  const ctx = createKernel({
    repos, tools: new ToolExecutor([], silentLog), playbooks: new PlaybookRegistry(), secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
    http: new ReadOnlyHttpClient(), tasks: new TaskTracker(), log: silentLog, appConfig: { timeZone: "UTC" } as AppConfig,
  }, silentLog);
  const manager = createPluginManager(ctx, silentLog);
  disposers.push(() => manager.disposeAll());
  const engine = new PluginEngine({ dataDir, manager, repos, log: silentLog, coreVersion: "0.6.4" });
  const original = pluginPackage(SPEC);
  if (opts.install !== false) {
    await engine.install({ manifest: original.manifest, bundle: original.bundle, sourceId: null }, approve(original));
    await engine.enable(PLUGIN);
  }

  const scopes = new PluginScopes(repos.pluginScopes);
  const hooks = new PluginHooks({ scopes, log: silentLog });
  const llm = new PluginLlmGateway({ llm: new FakeLlm(() => ({ text: "" })), usage: repos.usage, plugins: repos.plugins, timeZone: "UTC" });
  const skills = new SkillManager({ repo: repos.skills, log: silentLog });
  const search = new SearchService({
    settings: () => searchSettingsSchema.parse({}),
    llm: { resolveForRequest: () => { throw new Error("no model"); }, generate: async () => { throw new Error("no model"); } },
  });
  const removed: string[] = [];
  const kbSync = new KbSyncService({
    repos,
    importer: { importFile: async () => ({ replaced: false }) as Awaited<ReturnType<import("../src/kb/import").KbImporter["importFile"]>> },
    files: { remove: (_scope: string, path: string) => void removed.push(path) },
    tasks: new TaskTracker(),
    log: silentLog,
  });
  const fetchScript: { fetch: () => Promise<{ documents: Array<{ path: string; content: string }>; complete: boolean }> } = {
    fetch: async () => ({ documents: [{ path: "a.md", content: "# A" }], complete: false }),
  };
  kbSync.registerImporter({
    pluginId: PLUGIN, id: "pages", name: "Pages", description: "Pages of a site.",
    sourceSchema: z.object({ site: z.string().url() }),
    fetch: () => fetchScript.fetch(),
  });
  const dev = { on: false };
  const deps: PluginRuntimeApiDeps = {
    repos, engine, scopes, hooks, llm, skills, search, kbSync, devMode: () => dev.on,
  };
  repos.settings.rememberChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: KNOWN_CHAT, chatType: "group", title: "Known group", username: null, isMember: true });
  return { dataDir, repos, ctx, manager, engine, original, scopes, hooks, llm, skills, search, kbSync, fetchScript, removed, dev, deps };
}

type World = Awaited<ReturnType<typeof world>>;

/** Calls the console API the way the server does, in English. */
async function api(w: World, method: string, path: string, body?: unknown, contentType = "application/json") {
  const url = new URL(`http://console.local${path}`);
  const req = new Request(url, {
    method,
    headers: { "x-tgseek-locale": "en", ...(body !== undefined ? { "content-type": contentType } : {}) },
    ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  });
  const res = await handlePluginRuntimeApi(req, url, w.deps);
  if (!res) return { status: 0, body: null as unknown as Record<string, any> };
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

describe("GET /api/plugins/<id>/runtime", () => {
  test("describes a running plugin: conversations, commands, skills, providers, events and its model budget", async () => {
    const w = await world();
    w.hooks.registerCommand({
      pluginId: PLUGIN, name: "standup", description: "Starts a standup.", anyOf: ["chat"], scopes: ["chat"], ownerDmOnly: false, run: async () => {},
    });
    w.hooks.registerCommand({
      pluginId: "someone-else", name: "other", description: "Not ours.", anyOf: ["chat"], scopes: ["chat"], ownerDmOnly: false, run: async () => {},
    });
    w.skills.registerPluginSkill(PLUGIN, { id: "howto", name: "How to", description: "Use the demo.", content: "# Steps" }, () => true);
    w.search.registerProvider(PLUGIN, { name: "Demo search", search: async () => [] });
    const { status, body } = await api(w, "GET", `/api/plugins/${PLUGIN}/runtime`);
    expect(status).toBe(200);
    const runtime = body.runtime;
    expect(runtime.running).toBe(true);
    // Memory means the plugin waits to be switched on per conversation.
    expect(runtime.conversations).toEqual({ optIn: true, byDefault: false, overrides: [] });
    expect(runtime.commands.map((c: { name: string }) => c.name)).toEqual(["standup"]);
    expect(runtime.skills.map((s: { id: string }) => s.id)).toEqual([`${PLUGIN}-howto`]);
    expect(runtime.importers).toEqual([{ id: "pages", name: "Pages", description: "Pages of a site." }]);
    expect(runtime.searchProvider).toBe("Demo search");
    expect(runtime.events).toEqual({ delivered: 0, failed: 0, timedOut: 0, dropped: 0 });
    expect(runtime.llm).toEqual({
      limit: DEFAULT_PLUGIN_LLM_DAILY_TOKENS, used: 0, remaining: DEFAULT_PLUGIN_LLM_DAILY_TOKENS, custom: false,
      defaultLimit: DEFAULT_PLUGIN_LLM_DAILY_TOKENS, max: PLUGIN_LLM_BUDGET_MAX,
    });
  });

  test("an unknown plugin is 404 and an invalid id is refused", async () => {
    const w = await world();
    const missing = await api(w, "GET", "/api/plugins/no-such-plugin/runtime");
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("NOT_FOUND");
    const invalid = await api(w, "GET", "/api/plugins/Not%20Valid/runtime");
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe("INVALID_INPUT");
    // Paths the module does not own are left to the caller.
    expect((await api(w, "GET", "/api/plugins")).status).toBe(0);
    expect((await api(w, "GET", `/api/plugins/${PLUGIN}/unknown-action`)).status).toBe(0);
  });
});

describe("PUT /api/plugins/<id>/scopes", () => {
  test("switches the plugin on or off in a conversation, and null returns it to the default", async () => {
    const w = await world();
    const on = await api(w, "PUT", `/api/plugins/${PLUGIN}/scopes`, { scopeKey: KNOWN_SCOPE, enabled: true });
    expect(on.status).toBe(200);
    expect(on.body.runtime.conversations.overrides).toMatchObject([{ pluginId: PLUGIN, scopeKey: KNOWN_SCOPE, enabled: true, title: "Known group", known: true }]);
    expect(w.repos.pluginScopes.listFor(PLUGIN)).toMatchObject([{ scopeKey: KNOWN_SCOPE, enabled: true, updatedBy: ADMIN_ACTOR }]);

    const off = await api(w, "PUT", `/api/plugins/${PLUGIN}/scopes`, { scopeKey: KNOWN_SCOPE, enabled: false });
    expect(off.body.runtime.conversations.overrides).toMatchObject([{ scopeKey: KNOWN_SCOPE, enabled: false }]);

    const cleared = await api(w, "PUT", `/api/plugins/${PLUGIN}/scopes`, { scopeKey: KNOWN_SCOPE, enabled: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.runtime.conversations.overrides).toEqual([]);
    expect(w.repos.pluginScopes.listFor(PLUGIN)).toEqual([]);
  });

  test("switching on needs a conversation the bot knows; switching off or clearing does not", async () => {
    const w = await world();
    const refused = await api(w, "PUT", `/api/plugins/${PLUGIN}/scopes`, { scopeKey: UNKNOWN_SCOPE, enabled: true });
    expect(refused.status).toBe(404);
    expect(refused.body).toMatchObject({ code: "UNKNOWN_CHAT", field: "scopeKey" });
    expect(w.repos.pluginScopes.listFor(PLUGIN)).toEqual([]);
    const off = await api(w, "PUT", `/api/plugins/${PLUGIN}/scopes`, { scopeKey: UNKNOWN_SCOPE, enabled: false });
    expect(off.status).toBe(200);
    expect(off.body.runtime.conversations.overrides).toMatchObject([{ scopeKey: UNKNOWN_SCOPE, enabled: false, known: false }]);
  });

  test("only a conversation can be chosen: global, a person's profile or a malformed key are refused", async () => {
    const w = await world();
    for (const scopeKey of [GLOBAL_SCOPE_KEY, profileScopeKey(INSTANCE, "7"), "main:chat:", "nonsense", 42]) {
      const res = await api(w, "PUT", `/api/plugins/${PLUGIN}/scopes`, { scopeKey, enabled: false });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("INVALID_INPUT");
    }
    // Extra fields and a missing switch are refused too.
    expect((await api(w, "PUT", `/api/plugins/${PLUGIN}/scopes`, { scopeKey: KNOWN_SCOPE, enabled: true, actor: "owner" })).status).toBe(400);
    expect((await api(w, "PUT", `/api/plugins/${PLUGIN}/scopes`, { scopeKey: KNOWN_SCOPE })).status).toBe(400);
    // A body that is not JSON.
    expect((await api(w, "PUT", `/api/plugins/${PLUGIN}/scopes`, "scopeKey=x", "application/x-www-form-urlencoded")).status).toBe(415);
    expect(w.repos.pluginScopes.listFor(PLUGIN)).toEqual([]);
  });

  test("an unknown plugin cannot be switched on anywhere", async () => {
    const w = await world();
    const res = await api(w, "PUT", "/api/plugins/ghost-plugin/scopes", { scopeKey: KNOWN_SCOPE, enabled: true });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("NOT_FOUND");
    expect(w.repos.pluginScopes.listFor("ghost-plugin")).toEqual([]);
  });
});

describe("PUT /api/plugins/<id>/llm-budget", () => {
  test("sets a daily budget within 0 to 50 000 000 tokens, and null returns to the default", async () => {
    const w = await world();
    const set = await api(w, "PUT", `/api/plugins/${PLUGIN}/llm-budget`, { tokens: 12_345 });
    expect(set.status).toBe(200);
    expect(set.body.runtime.llm).toMatchObject({ limit: 12_345, custom: true });
    expect(w.repos.plugins.get(PLUGIN)!.llmDailyTokens).toBe(12_345);
    expect((await api(w, "PUT", `/api/plugins/${PLUGIN}/llm-budget`, { tokens: 0 })).body.runtime.llm.limit).toBe(0);
    expect((await api(w, "PUT", `/api/plugins/${PLUGIN}/llm-budget`, { tokens: PLUGIN_LLM_BUDGET_MAX })).body.runtime.llm.limit).toBe(PLUGIN_LLM_BUDGET_MAX);
    const reset = await api(w, "PUT", `/api/plugins/${PLUGIN}/llm-budget`, { tokens: null });
    expect(reset.body.runtime.llm).toMatchObject({ limit: DEFAULT_PLUGIN_LLM_DAILY_TOKENS, custom: false });
    expect(w.repos.plugins.get(PLUGIN)!.llmDailyTokens).toBeNull();
  });

  test("refuses values outside the range, fractions, text and unknown plugins", async () => {
    const w = await world();
    w.repos.plugins.setLlmBudget(PLUGIN, 777);
    for (const tokens of [-1, PLUGIN_LLM_BUDGET_MAX + 1, 1.5, "1000", true]) {
      const res = await api(w, "PUT", `/api/plugins/${PLUGIN}/llm-budget`, { tokens });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("INVALID_INPUT");
    }
    expect((await api(w, "PUT", `/api/plugins/${PLUGIN}/llm-budget`, {})).status).toBe(400);
    expect(w.repos.plugins.get(PLUGIN)!.llmDailyTokens).toBe(777);
    const ghost = await api(w, "PUT", "/api/plugins/ghost-plugin/llm-budget", { tokens: 10 });
    expect(ghost.status).toBe(404);
    expect(ghost.body.code).toBe("NOT_FOUND");
  });
});

describe("/api/kb-sources", () => {
  const create = (over: Record<string, unknown> = {}) => ({
    pluginId: PLUGIN, importerId: "pages", name: "Handbook", scopeKey: KNOWN_SCOPE, folder: "handbook", config: { site: "https://docs.example.com" }, ...over,
  });

  test("lists sources with the importers and the limits, and creates one as the console", async () => {
    const w = await world();
    const empty = await api(w, "GET", "/api/kb-sources");
    expect(empty.status).toBe(200);
    expect(empty.body.sources).toEqual([]);
    expect(empty.body.importers.map((i: { pluginId: string; id: string }) => `${i.pluginId}/${i.id}`)).toEqual([`${PLUGIN}/pages`]);
    expect(empty.body.limits).toEqual({
      minIntervalMinutes: 15, maxIntervalMinutes: 7 * 24 * 60, defaultIntervalMinutes: KB_SYNC_DEFAULT_INTERVAL_MIN, maxSources: KB_SYNC_MAX_SOURCES, maxDocuments: KB_SYNC_MAX_DOCS,
    });
    const created = await api(w, "POST", "/api/kb-sources", create());
    expect(created.status).toBe(201);
    expect(created.body.source).toMatchObject({ name: "Handbook", folder: "handbook", scopeKey: KNOWN_SCOPE, createdBy: ADMIN_ACTOR, available: true, intervalMinutes: 360 });
    const global = await api(w, "POST", "/api/kb-sources", create({ scopeKey: GLOBAL_SCOPE_KEY, folder: "shared", intervalMinutes: 15, enabled: false }));
    expect(global.status).toBe(201);
    expect((await api(w, "GET", "/api/kb-sources")).body.sources).toHaveLength(2);
  });

  test("refuses bad input before the service and maps the service's errors to their codes", async () => {
    const w = await world();
    const cases: Array<[Record<string, unknown>, number, string]> = [
      [create({ folder: "Bad Folder" }), 400, "INVALID_INPUT"],
      [create({ intervalMinutes: 5 }), 400, "INVALID_INPUT"],
      [create({ scopeKey: profileScopeKey(INSTANCE, "7") }), 400, "INVALID_INPUT"],
      [create({ extra: true }), 400, "INVALID_INPUT"],
      [create({ importerId: "missing" }), 409, "KB_IMPORTER_UNAVAILABLE"],
      [create({ config: { site: "not a url" } }), 400, "KB_SOURCE_CONFIG"],
      [create({ name: "   " }), 400, "KB_SOURCE_NAME"],
    ];
    for (const [body, status, code] of cases) {
      const res = await api(w, "POST", "/api/kb-sources", body);
      expect({ status: res.status, code: res.body.code }).toEqual({ status, code });
      expect(typeof res.body.error).toBe("string");
    }
    expect((await api(w, "POST", "/api/kb-sources", create())).status).toBe(201);
    const taken = await api(w, "POST", "/api/kb-sources", create({ name: "Again" }));
    expect({ status: taken.status, code: taken.body.code }).toEqual({ status: 409, code: "KB_SOURCE_FOLDER_TAKEN" });
    // The importer's own wording of a settings error is part of the message.
    const config = await api(w, "POST", "/api/kb-sources", create({ folder: "other", config: { site: 1 } }));
    expect(config.body.error).toContain("site");
  });

  test("edits, runs and deletes a source; an unknown one is 404", async () => {
    const w = await world();
    const { body } = await api(w, "POST", "/api/kb-sources", create());
    const id = body.source.id as number;

    const patched = await api(w, "PATCH", `/api/kb-sources/${id}`, { name: "Renamed", intervalMinutes: 60, enabled: false });
    expect(patched.status).toBe(200);
    expect(patched.body.source).toMatchObject({ name: "Renamed", intervalMinutes: 60, enabled: false });
    expect((await api(w, "PATCH", `/api/kb-sources/${id}`, { intervalMinutes: 1 })).status).toBe(400);
    expect((await api(w, "PATCH", `/api/kb-sources/${id}`, { folder: "elsewhere" })).status).toBe(400);

    const ran = await api(w, "POST", `/api/kb-sources/${id}/run`);
    expect(ran.status).toBe(200);
    expect(ran.body.stats).toMatchObject({ added: 1, skipped: 0 });
    expect(ran.body.source).toMatchObject({ id, lastStatus: "ok", documents: 1 });

    w.fetchScript.fetch = async () => {
      throw new Error("boom");
    };
    const failed = await api(w, "POST", `/api/kb-sources/${id}/run`);
    expect({ status: failed.status, code: failed.body.code }).toEqual({ status: 502, code: "KB_SOURCE_FAILED" });
    expect((await api(w, "GET", "/api/kb-sources")).body.sources[0]).toMatchObject({ lastStatus: "error", lastError: "KB_SOURCE_FAILED" });

    for (const [method, path] of [["PATCH", `/api/kb-sources/9999`], ["DELETE", `/api/kb-sources/9999`], ["POST", `/api/kb-sources/9999/run`]] as const) {
      const res = await api(w, method, path, method === "PATCH" ? { name: "x" } : undefined);
      expect({ status: res.status, code: res.body.code }).toEqual({ status: 404, code: "KB_SOURCE_NOT_FOUND" });
    }
    // Ids that are not positive integers are not this module's routes.
    expect((await api(w, "DELETE", "/api/kb-sources/abc")).status).toBe(0);
    expect((await api(w, "DELETE", "/api/kb-sources/-1")).status).toBe(0);

    const deleted = await api(w, "DELETE", `/api/kb-sources/${id}?documents=1`);
    expect(deleted.body).toEqual({ removed: true, documents: 1 });
    expect(w.removed).toEqual(["sources/handbook/a.md"]);
    expect((await api(w, "GET", "/api/kb-sources")).body.sources).toEqual([]);
  });

  test("a run whose importer's plugin stopped answers 409 with its code", async () => {
    const w = await world();
    const { body } = await api(w, "POST", "/api/kb-sources", create());
    // A second service without the importer stands for the plugin having stopped.
    w.deps.kbSync = new KbSyncService({ repos: w.repos, importer: { importFile: async () => { throw new Error("unused"); } }, files: { remove: () => {} }, tasks: new TaskTracker(), log: silentLog });
    const res = await api(w, "POST", `/api/kb-sources/${body.source.id}/run`);
    expect({ status: res.status, code: res.body.code }).toEqual({ status: 409, code: "KB_IMPORTER_UNAVAILABLE" });
    expect((await api(w, "GET", "/api/kb-sources")).body.sources[0]).toMatchObject({ available: false, nextRunAt: null });
  });
});

describe("/api/plugin-dev", () => {
  test("a token is created only in development mode, shown once and stored as a hash", async () => {
    const w = await world();
    expect((await api(w, "GET", "/api/plugin-dev")).body).toEqual({ enabled: false, tokenSet: false, tokenCreatedAt: null, uploadPath: DEV_UPLOAD_PATH });
    const off = await api(w, "POST", "/api/plugin-dev/token");
    expect({ status: off.status, code: off.body.code }).toEqual({ status: 409, code: "DEV_MODE_OFF" });
    expect(w.repos.settings.get(DEV_TOKEN_KEY)).toBeNull();

    w.dev.on = true;
    const created = await api(w, "POST", "/api/plugin-dev/token");
    expect(created.status).toBe(201);
    const token = created.body.token as string;
    expect(token).toMatch(/^tgdev_[A-Za-z0-9_-]{40,}$/);
    expect(created.body).toMatchObject({ enabled: true, tokenSet: true });
    const stored = w.repos.settings.get(DEV_TOKEN_KEY)!;
    expect(stored).not.toContain(token);
    expect(stored).not.toContain(token.slice(6));
    expect(JSON.parse(stored).hash).toBe(createHash("sha256").update(token).digest("hex"));

    const status = await api(w, "GET", "/api/plugin-dev");
    expect(status.body).toMatchObject({ enabled: true, tokenSet: true });
    expect(JSON.stringify(status.body)).not.toContain(token);
    expect(status.body.token).toBeUndefined();

    // A new token replaces the old one.
    const second = (await api(w, "POST", "/api/plugin-dev/token")).body.token as string;
    expect(second).not.toBe(token);
    expect(JSON.parse(w.repos.settings.get(DEV_TOKEN_KEY)!).hash).toBe(createHash("sha256").update(second).digest("hex"));

    const revoked = await api(w, "DELETE", "/api/plugin-dev/token");
    expect(revoked.body).toMatchObject({ tokenSet: false, tokenCreatedAt: null });
    expect(w.repos.settings.get(DEV_TOKEN_KEY)).toBeNull();
  });
});

describe("handleDevUpload", () => {
  async function devWorld() {
    const w = await world();
    w.dev.on = true;
    const token = (await api(w, "POST", "/api/plugin-dev/token")).body.token as string;
    const upload = (pkg: { manifest: unknown; bundle: Uint8Array | Blob } | null, opts: { token?: string | null; method?: string; manifestText?: string; body?: BodyInit; contentType?: string } = {}) => {
      const headers: Record<string, string> = { "x-tgseek-locale": "en" };
      const bearer = opts.token === undefined ? token : opts.token;
      if (bearer !== null) headers.authorization = `Bearer ${bearer}`;
      if (opts.contentType) headers["content-type"] = opts.contentType;
      let body: BodyInit | undefined = opts.body;
      if (!body && pkg) {
        const form = new FormData();
        form.set("manifest", opts.manifestText ?? JSON.stringify(pkg.manifest));
        form.set("bundle", pkg.bundle instanceof Blob ? pkg.bundle : new Blob([pkg.bundle as Uint8Array<ArrayBuffer>]), "index.mjs");
        body = form;
      }
      return handleDevUpload(new Request(`http://console.local${DEV_UPLOAD_PATH}`, { method: opts.method ?? "POST", headers, ...(body ? { body } : {}) }), {
        repos: w.repos, engine: w.engine, devMode: () => w.dev.on,
      });
    };
    const read = async (res: Response) => ({ status: res.status, body: (await res.json()) as Record<string, any> });
    return { ...w, token, upload, read };
  }

  test("replaces an installed plugin's code when its permissions are unchanged", async () => {
    const w = await devWorld();
    const next = pluginPackage({ ...SPEC, version: "1.0.1" });
    const { status, body } = await w.read(await w.upload(next));
    expect(status).toBe(200);
    expect(body.plugin).toMatchObject({ id: PLUGIN, version: "1.0.1", enabled: true, active: true, sha256: next.sha256 });
    expect(w.repos.plugins.get(PLUGIN)).toMatchObject({ version: "1.0.1", sha256: next.sha256, enabled: true });
    // The same version with other code is what a development loop uploads on every save.
    const edited = pluginPackage({ ...SPEC, version: "1.0.1", head: "const edited = true;" });
    const again = await w.read(await w.upload(edited));
    expect(again.status).toBe(200);
    expect(again.body.plugin.sha256).toBe(edited.sha256);
  });

  test("a build that asks for other permissions needs the console's review", async () => {
    const w = await devWorld();
    const wider = pluginPackage({ ...SPEC, version: "1.0.1", permissions: { ...SPEC.permissions, network: ["api.example.com"] } });
    const { status, body } = await w.read(await w.upload(wider));
    expect(status).toBe(409);
    expect(body.code).toBe("APPROVAL_REQUIRED");
    expect(w.repos.plugins.get(PLUGIN)).toMatchObject({ version: "1.0.0", sha256: w.original.sha256 });
    // Narrower permissions are other permissions as well.
    const narrower = pluginPackage({ ...SPEC, version: "1.0.1", permissions: { storage: ["memory"] } });
    expect((await w.read(await w.upload(narrower))).body.code).toBe("APPROVAL_REQUIRED");
    // Another risk tier with the same permissions too.
    const riskier = pluginPackage({ ...SPEC, version: "1.0.1", risk: "elevated" });
    expect((await w.read(await w.upload(riskier))).body.code).toBe("APPROVAL_REQUIRED");
    expect(w.repos.plugins.get(PLUGIN)!.sha256).toBe(w.original.sha256);
  });

  test("a plugin that is not installed, or an older version, is refused", async () => {
    const w = await devWorld();
    const stranger = pluginPackage({ id: "stranger", version: "1.0.0" });
    const notInstalled = await w.read(await w.upload(stranger));
    expect(notInstalled).toMatchObject({ status: 409, body: { code: "DEV_NOT_INSTALLED" } });
    expect(w.repos.plugins.get("stranger")).toBeNull();
    const older = pluginPackage({ ...SPEC, version: "0.9.0" });
    expect((await w.read(await w.upload(older))).body.code).toBe("DEV_DOWNGRADE");
    expect(w.repos.plugins.get(PLUGIN)!.version).toBe("1.0.0");
  });

  test("refused while development mode is off, whatever the token", async () => {
    const w = await devWorld();
    w.dev.on = false;
    const res = await w.read(await w.upload(pluginPackage({ ...SPEC, version: "1.0.1" })));
    expect(res).toMatchObject({ status: 403, body: { code: "DEV_MODE_OFF" } });
    // Without an engine nothing can be installed either.
    w.dev.on = true;
    const noEngine = await handleDevUpload(new Request(`http://console.local${DEV_UPLOAD_PATH}`, { method: "POST", headers: { authorization: `Bearer ${w.token}` } }), {
      repos: w.repos, devMode: () => true,
    });
    expect(noEngine.status).toBe(403);
    expect(w.repos.plugins.get(PLUGIN)!.version).toBe("1.0.0");
  });

  test("refused without a token, with a wrong one, after it was revoked or replaced", async () => {
    const w = await devWorld();
    const pkg = pluginPackage({ ...SPEC, version: "1.0.1" });
    for (const token of [null, "", "tgdev_wrong", w.token.slice(0, -1), `${w.token}x`]) {
      const res = await w.read(await w.upload(pkg, { token }));
      expect(res).toMatchObject({ status: 401, body: { code: "DEV_TOKEN_INVALID" } });
    }
    // A Basic header carrying the token is not a bearer token.
    const basic = await handleDevUpload(new Request(`http://console.local${DEV_UPLOAD_PATH}`, { method: "POST", headers: { authorization: `Basic ${w.token}` } }), {
      repos: w.repos, engine: w.engine, devMode: () => true,
    });
    expect(basic.status).toBe(401);

    const replaced = (await api(w, "POST", "/api/plugin-dev/token")).body.token as string;
    expect((await w.upload(pkg)).status).toBe(401);
    await api(w, "DELETE", "/api/plugin-dev/token");
    expect((await w.upload(pkg, { token: replaced })).status).toBe(401);
    expect(w.repos.plugins.get(PLUGIN)!.version).toBe("1.0.0");
  });

  test("refuses other methods, other bodies, missing parts, a bad manifest and oversized parts", async () => {
    const w = await devWorld();
    const pkg = pluginPackage({ ...SPEC, version: "1.0.1" });
    expect((await w.upload(null, { method: "GET" })).status).toBe(405);
    expect((await w.read(await w.upload(null, { body: JSON.stringify(pkg.manifest), contentType: "application/json" }))).body.code).toBe("MULTIPART_REQUIRED");

    const onlyManifest = new FormData();
    onlyManifest.set("manifest", JSON.stringify(pkg.manifest));
    expect((await w.read(await w.upload(null, { body: onlyManifest }))).body.code).toBe("PARTS_REQUIRED");
    const onlyBundle = new FormData();
    onlyBundle.set("bundle", new Blob([pkg.bundle]), "index.mjs");
    expect((await w.read(await w.upload(null, { body: onlyBundle }))).body.code).toBe("PARTS_REQUIRED");

    const badManifest = await w.read(await w.upload(pkg, { manifestText: "{ not json" }));
    expect(badManifest).toMatchObject({ status: 400, body: { code: "INVALID_MANIFEST" } });

    const huge = await w.read(await w.upload({ manifest: pkg.manifest, bundle: new Blob([new Uint8Array(MAX_BUNDLE_BYTES + 1)]) }));
    expect(huge).toMatchObject({ status: 413, body: { code: "TOO_LARGE" } });
    expect(w.repos.plugins.get(PLUGIN)!.version).toBe("1.0.0");
  });
});

describe("the console server in front of the development upload", () => {
  const ADMIN = { username: "admin", password: "correct horse battery" };

  async function serve(w: World, opts: { setUp: boolean }) {
    const repos = w.repos as Repos;
    if (opts.setUp) {
      const hash = await Bun.password.hash(ADMIN.password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 });
      repos.adminAuth.beginSetup("unused");
      repos.adminAuth.update({ username: ADMIN.username, passwordHash: hash, bootstrapTokenHash: null, mustSetup: false });
    } else {
      repos.adminAuth.beginSetup("setup-token-hash");
    }
    const runtimeSettings = new RuntimeSettings(repos.settings);
    const deps: WebAdminDeps = {
      repos, owners: new OwnerDirectory(repos.owners), secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }), playbooks: new PlaybookRegistry(),
      runtimeInfo: { startedAt: Date.now(), channels: () => ({ ok: true, running: 0, total: 0, channels: [] }) },
      llm: { clearCooldown: () => 0, cooldowns: () => [], probe: async (providerId, modelId) => ({ providerId, modelId, ok: true, steps: [] }) },
      jobs: { nextRun: () => null, setEnabled: async (id) => repos.jobs.get(id), runNow: () => true },
      pluginEngine: w.engine, runtimeSettings,
    };
    const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, deps, { adminAuth: repos.adminAuth, adminSessions: repos.adminSessions, settings: repos.settings, keys: TEST_KEYS });
    server.start();
    disposers.push(() => server.stop());
    return { base: `http://127.0.0.1:${server.port}`, runtimeSettings };
  }

  function form(pkg: TestPackage): FormData {
    const body = new FormData();
    body.set("manifest", JSON.stringify(pkg.manifest));
    body.set("bundle", new Blob([pkg.bundle]), "index.mjs");
    return body;
  }

  test("before the admin account exists the upload answers ADMIN_SETUP_REQUIRED, even with a valid token", async () => {
    const w = await world();
    const { base, runtimeSettings } = await serve(w, { setUp: false });
    runtimeSettings.update({ pluginDevMode: true });
    // A token left in the database from earlier must not open the route during setup.
    w.dev.on = true;
    const token = (await api(w, "POST", "/api/plugin-dev/token")).body.token as string;
    const res = await fetch(base + DEV_UPLOAD_PATH, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form(pluginPackage({ ...SPEC, version: "1.0.1" })) });
    expect(res.status).toBe(403);
    expect(JSON.stringify(await res.json())).toContain("ADMIN_SETUP_REQUIRED");
    expect(w.repos.plugins.get(PLUGIN)!.version).toBe("1.0.0");
  });

  test("after setup the route takes the development token instead of a session, and follows the runtime setting", async () => {
    const w = await world();
    const { base, runtimeSettings } = await serve(w, { setUp: true });
    w.dev.on = true;
    const token = (await api(w, "POST", "/api/plugin-dev/token")).body.token as string;
    const pkg = pluginPackage({ ...SPEC, version: "1.0.2" });
    const off = await fetch(base + DEV_UPLOAD_PATH, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form(pkg) });
    expect(off.status).toBe(403);
    expect(((await off.json()) as { code: string }).code).toBe("DEV_MODE_OFF");

    runtimeSettings.update({ pluginDevMode: true });
    const wrong = await fetch(base + DEV_UPLOAD_PATH, { method: "POST", headers: { authorization: "Bearer tgdev_nope" }, body: form(pkg) });
    expect(wrong.status).toBe(401);
    const ok = await fetch(base + DEV_UPLOAD_PATH, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form(pkg) });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { plugin: { version: string } }).plugin.version).toBe("1.0.2");

    // The token management itself stays behind the admin session.
    const anonymous = await fetch(base + "/api/plugin-dev/token", { method: "POST" });
    expect([401, 403]).toContain(anonymous.status);
  });
});
