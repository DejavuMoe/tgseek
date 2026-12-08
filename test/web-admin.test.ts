import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { OwnerDirectory } from "../src/auth";
import { OwnerPairing } from "../src/auth/pairing";
import type { AppConfig } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import type { Repos } from "../src/db/repo";
import { MarketplaceService, OFFICIAL_SOURCE } from "../src/declarative/marketplace";
import { DeclarativeStore } from "../src/declarative/store";
import { ActionTokenStore } from "../src/format/action-tokens";
import { createKernel, definePlugin, PluginManager } from "../src/kernel";
import { registerSecret } from "../src/logger";
import { McpManager } from "../src/mcp/manager";
import { ConsolidationCoordinator } from "../src/memory/consolidator";
import { PlaybookRegistry } from "../src/playbooks";
import { JobScheduler } from "../src/scheduler/jobs";
import { ADMIN_ACTOR, scopeKeyOf } from "../src/scope";
import { SecretsVault } from "../src/secrets/vault";
import { RuntimeSettings } from "../src/settings";
import { ToolExecutor } from "../src/tools/executor";
import { TaskTracker } from "../src/util/tasks";
import { AdminConfigError, createPlaybookPreview, isLoopbackBind, WebAdminServer, type WebAdminDeps } from "../src/web-admin";
import { maskProxyPassword } from "../src/web-admin/routes";
import { GITHUB_SECURITY_WATCH_ID, githubSecurityWatch } from "../examples/plugins/github-watch/template";
import type { MarketplaceResponse } from "../web-admin/src/lib/types";
import { matchesCategory } from "../web-admin/src/views/plugins/meta";
import { FakeLlm, freshRepos, groupScope, INSTANCE, OWNER_ID, PLATFORM, silentLog, TEST_KEY, TEST_KEYS } from "./helpers";
import { watchManager } from "./watch-fixture";

const sampleTemplate = {
  title: "Test", description: "Test", schemaVersion: 1, paramsSchema: z.object({}), stateSchema: z.object({}),
  collect: async () => ({ collected: {}, coverageGaps: [] }), render: () => ({ outcome: "skipped" as const, summary: "", nextState: {} }),
};

const ADMIN = { username: "admin", password: "correct horse battery" };
// Cheap Argon2id parameters: these tests exercise the console, not the cost of the hash.
const PASSWORD_HASH = await Bun.password.hash(ADMIN.password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 });
const config = { bind: "127.0.0.1", port: 0, trustProxyBind: false };
const disposers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
});

/** A database whose admin account already finished the first-run setup. */
function fixture(overrides: Partial<WebAdminDeps> = {}) {
  const repos = freshRepos();
  disposers.push(() => repos.db.close());
  repos.adminAuth.beginSetup("unused");
  repos.adminAuth.update({ username: ADMIN.username, passwordHash: PASSWORD_HASH, bootstrapTokenHash: null, mustSetup: false });
  const runs: string[] = [];
  const cleared: string[] = [];
  const playbooks = new PlaybookRegistry();
  const secrets = new SecretsVault(repos.secrets, { key: TEST_KEY });
  const deps: WebAdminDeps = {
    repos, owners: new OwnerDirectory(repos.owners), secrets, playbooks,
    runtimeInfo: {
      startedAt: Date.now() - 10_000,
      channels: () => ({ ok: true, running: 1, total: 1, channels: [{ instanceId: INSTANCE, platform: PLATFORM, running: true }] }),
    },
    llm: {
      clearCooldown: (id) => { if (id) cleared.push(id); return 0; },
      cooldowns: () => [{ target: "gateway/chat", until: Date.now() + 10_000 }],
      listModels: async () => ["gpt-4o", "deepseek-chat"],
      probe: async (providerId, modelId) => ({
        providerId, modelId, ok: true,
        steps: [{ name: "basic_inference", ok: true, latencyMs: 12, detail: "private upstream response" }],
      }),
    },
    jobs: {
      update: async (id, patch) => repos.jobs.update(id, patch),
      nextRun: () => null,
      setEnabled: async (id, enabled) => (repos.jobs.setEnabled(id, enabled), repos.jobs.get(id)),
      runNow: (id) => { runs.push(id); return true; },
    },
    ...overrides,
  };
  return { deps, repos, runs, cleared };
}

function serve(deps: WebAdminDeps, settings = config) {
  const { adminAuth, adminSessions } = deps.repos as Repos;
  const server = new WebAdminServer(settings, deps, { adminAuth, adminSessions, keys: TEST_KEYS });
  server.start();
  disposers.push(() => server.stop());
  const base = "http://127.0.0.1:" + server.port;
  return { server, base };
}

function client(base: string) {
  let cookie = "";
  let csrf = "";
  async function call(path: string, method = "GET", body?: unknown, extra: Record<string, string> = {}) {
    return fetch(base + "/api/" + path, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(csrf && method !== "GET" ? { "x-csrf-token": csrf } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...extra,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }
  async function login(credentials: Record<string, string> = ADMIN, extra?: Record<string, string>) {
    const response = await call("auth/login", "POST", credentials, extra);
    if (response.ok) {
      cookie = response.headers.get("set-cookie")!.split(";")[0]!;
      csrf = (await response.clone().json() as { csrfToken: string }).csrfToken;
    }
    return response;
  }
  return { call, login, get cookie() { return cookie; }, get csrf() { return csrf; } };
}

const chatOf = (chatId: string, title: string, chatType: "group" | "channel" | "private" = "group") =>
  ({ instanceId: INSTANCE, platform: PLATFORM, chatId, chatType, title });

describe("web admin startup and assets", () => {
  test("a non-loopback bind needs explicit permission; the listener starts and stops cleanly", async () => {
    const { deps } = fixture();
    for (const host of ["127.0.0.1", "::1", "localhost"]) expect(isLoopbackBind(host)).toBe(true);
    for (const host of ["0.0.0.0", "::", "127.0.0.1.example.org", "192.168.0.2"]) expect(isLoopbackBind(host)).toBe(false);
    const auth = { adminAuth: (deps.repos as Repos).adminAuth, adminSessions: (deps.repos as Repos).adminSessions, keys: TEST_KEYS };
    expect(() => new WebAdminServer({ ...config, bind: "0.0.0.0" }, deps, auth).start()).toThrow(AdminConfigError);
    expect(() => new WebAdminServer({ ...config, bind: "0.0.0.0" }, deps, auth).start()).toThrow("ADMIN_WEB_TRUST_PROXY_BIND=true");
    const trusted = new WebAdminServer({ ...config, bind: "0.0.0.0", trustProxyBind: true }, deps, auth);
    trusted.start();
    expect(trusted.running).toBe(true);
    await trusted.stop();
    const { server, base } = serve(deps);
    expect(server.port).toBeGreaterThan(0);
    expect((await fetch(base)).status).toBe(200);
    await server.stop();
    expect(server.running).toBe(false);
    await expect(fetch(base)).rejects.toThrow();
  });

  test("assets are embedded and every response has the admin security headers", async () => {
    const { deps } = fixture();
    const { base } = serve(deps);
    for (const [suffix, expected] of [["/", 200], ["/app.css", 200], ["/app.js", 200], ["/api/healthz", 200], ["/api/overview", 401], ["/missing", 404]] as const) {
      const response = await fetch(base + suffix);
      expect(response.status).toBe(expected);
      expect(response.headers.get("content-security-policy")).toContain("script-src 'self'");
      expect(response.headers.get("content-security-policy")).not.toContain("'unsafe-inline'");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("cache-control")).toBe("no-store");
      const text = await response.text();
      if (suffix === "/") {
        expect(text).toMatch(/<script type="module"[^>]*src="\/app\.js"><\/script>/);
        expect(text).toMatch(/<link rel="stylesheet"[^>]*href="\/app\.css">/);
        expect(text).not.toContain("https://");
      }
      if (suffix === "/app.js") {
        // One self-contained bundle: no imports, chunks or eval-style code loading.
        expect(() => new Function(text)).not.toThrow();
        expect(text).not.toMatch(/\bimport\s*\(|\beval\(|new Function\(/);
      }
      if (suffix === "/app.css") expect(text).not.toMatch(/@import|url\(\s*["']?(?:https?:)?\/\//);
    }
  });

  test("the whale favicon is embedded and /favicon.ico never 404s", async () => {
    const { deps } = fixture();
    const { base } = serve(deps);
    const index = await (await fetch(base + "/")).text();
    expect(index).toMatch(/<link rel="icon" type="image\/svg\+xml" href="\/favicon\.svg">/);

    const svg = await fetch(base + "/favicon.svg");
    expect(svg.status).toBe(200);
    expect(svg.headers.get("content-type")).toContain("image/svg+xml");
    expect(svg.headers.get("content-security-policy")).toContain("script-src 'self'");
    const body = await svg.text();
    expect(body).toStartWith("<svg");
    expect(body).not.toMatch(/<script|<style|style=|\son[a-z]+=|href=/);
    expect(body.replaceAll("http://www.w3.org/2000/svg", "")).not.toMatch(/https?:\/\//);

    const ico = await fetch(base + "/favicon.ico", { redirect: "manual" });
    expect(ico.status).toBe(301);
    expect(ico.headers.get("location")).toBe("/favicon.svg");
    expect(ico.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await fetch(base + "/favicon.ico")).status).toBe(200);
    expect((await fetch(base + "/favicon.ico", { method: "POST" })).status).toBe(404);
  });

  test("assets ship real UTF-8 Chinese text and never literal \\uXXXX escapes", async () => {
    // Regression (v0.2.1): String.raw templates + `bun build --compile` served "登录…" verbatim.
    const { deps } = fixture();
    const { base } = serve(deps);
    const literalEscape = /\\u[0-9a-fA-F]{4}/;
    const bodies: Record<string, string> = {};
    for (const path of ["/", "/index.html", "/app.css", "/app.js"]) {
      const response = await fetch(base + path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("charset=utf-8");
      bodies[path] = new TextDecoder("utf-8", { fatal: true }).decode(await response.arrayBuffer());
      expect(bodies[path]).not.toMatch(literalEscape);
    }
    expect(bodies["/"]).toBe(bodies["/index.html"]!);
    expect(bodies["/"]).toContain("<title>tgseek 管理后台</title>");
    expect(bodies["/app.js"]).toContain("登录管理后台");
    expect(bodies["/app.js"]).toContain("模型分工");
    expect(bodies["/app.js"]).toContain("凭据保险箱");
    // The first-run setup screens ship in the same bundle.
    expect(bodies["/app.js"]).toContain("ADMIN_AUTH_TOKEN");
    // Strict CSP (style-src 'self'): no inline <style>, style attributes, or inline scripts.
    expect(bodies["/"]).not.toMatch(/<style|style=|<script>|<script(?![^>]*\bsrc=)[^>]*>/);
    expect(bodies["/app.js"]).not.toMatch(/style=|\.style\b|cssText|setAttribute\(\s*["'`]style/);
    // Zero external resources: URLs may only appear as plain text (placeholders, docs links), never be loaded.
    expect(bodies["/app.js"]).not.toMatch(/(?:src|href)=["'`]?(?:https?:)?\/\/|fetch\(\s*["'`]https?:/);
    for (const file of ["ui.ts", "assets.generated.ts"]) {
      const source = await Bun.file(new URL("../src/web-admin/" + file, import.meta.url)).text();
      expect(source).not.toMatch(/String\.raw\s*`/);
    }
  });

  test("Svelte sources stay XSS-safe and CSP-clean", async () => {
    const glob = new Bun.Glob("**/*.{svelte,ts,html}");
    const root = new URL("../web-admin/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
    let files = 0;
    for await (const file of glob.scan({ cwd: root + "src" })) {
      const source = await Bun.file(root + "src/" + file).text();
      files++;
      expect(source).not.toContain("{@html");
      expect(source).not.toMatch(/\sstyle=|\s(?:style|transition|in|out|animate):[A-Za-z_$]/);
      expect(source).not.toMatch(/(?:src|href)=["']?https?:/);
      // One custom Select, Checkbox and FilePicker for the whole console: no OS-drawn dropdowns, checkboxes, radios or file inputs.
      expect(source).not.toMatch(/<(?:select|option|datalist)[\s>]|type=["'](?:checkbox|radio)["']/);
      if (!file.endsWith("FilePicker.svelte")) expect(source).not.toMatch(/type=["']file["']/);
      else expect(source).toMatch(/class="[^"]*\bsr-only\b[^"]*"[^>]*type="file"|type="file"[^>]*class="[^"]*\bsr-only\b[^"]*"/);
    }
    expect(files).toBeGreaterThan(10);
  });
});

describe("web admin sessions", () => {
  test("login, signed session, CSRF, and logout revocation", async () => {
    const { deps } = fixture();
    const { base } = serve(deps);
    const browser = client(base);
    expect(await (await browser.call("auth/me")).json()).toEqual({ authenticated: false, setupRequired: false });
    const login = await browser.login(ADMIN, { "x-forwarded-proto": "https" });
    const cookie = login.headers.get("set-cookie")!;
    expect(login.status).toBe(200);
    expect(cookie).toContain("HttpOnly; SameSite=Strict; Path=/; Max-Age=43200; Secure");
    expect(await (await browser.call("auth/me")).json()).toEqual({
      authenticated: true, scope: "admin", csrfToken: browser.csrf, setupRequired: false,
      username: ADMIN.username, totpEnabled: false, recoveryCodesLeft: 0,
    });
    const [payload, signature] = browser.cookie.split(".");
    const tampered = payload + "." + (signature![0] === "A" ? "B" : "A") + signature!.slice(1);
    expect((await browser.call("overview", "GET", undefined, { cookie: tampered })).status).toBe(401);
    const otherSession = client(base);
    await otherSession.login();
    const body = { persona: "测试人设" };
    expect((await browser.call("persona", "PUT", body, { "x-csrf-token": "" })).status).toBe(403);
    expect((await browser.call("persona", "PUT", body, { "x-csrf-token": otherSession.csrf })).status).toBe(403);
    expect((await browser.call("persona", "PUT", body)).status).toBe(200);
    const logout = await browser.call("auth/logout", "POST");
    expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await browser.call("overview")).status).toBe(401);
    expect((await otherSession.call("overview")).status).toBe(200);
  });

  test("wrong credentials are rejected without saying which part was wrong", async () => {
    const { deps } = fixture();
    const browser = client(serve(deps).base);
    const wrongUser = await browser.login({ username: "root", password: ADMIN.password });
    const wrongPassword = await browser.login({ username: ADMIN.username, password: "not the password" });
    expect(wrongUser.status).toBe(401);
    expect(wrongPassword.status).toBe(401);
    expect(await wrongUser.json()).toEqual(await wrongPassword.json());
    expect((await browser.login({ username: ADMIN.username })).status).toBe(400);
    // The setup token is worthless once the account exists.
    expect((await browser.login({ token: "anything" })).status).toBe(400);
    expect((await browser.login()).status).toBe(200);
  });

  test("the fifth failure locks the client even when forwarding headers vary", async () => {
    const { deps } = fixture();
    const { base } = serve(deps);
    const browser = client(base);
    for (let n = 0; n < 5; n++) {
      const response = await browser.login({ username: ADMIN.username, password: "wrong-" + n }, { "x-forwarded-for": "192.0.2." + n });
      expect(response.status).toBe(n < 4 ? 401 : 429);
    }
    const locked = await browser.login();
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(890);
    expect(await locked.json()).toMatchObject({ retryAfterSec: expect.any(Number), code: "TOO_MANY_ATTEMPTS" });
  });
});

describe("web admin management API", () => {
  test("overview uses real counts, channel health and per-model usage", async () => {
    const { deps, repos } = fixture();
    repos.usage.record({ slot: "chat", providerId: "gateway", modelId: "model", inputTokens: 45, outputTokens: 2, latencyMs: 310 });
    const browser = client(serve(deps).base);
    await browser.login();
    const data = await (await browser.call("overview")).json();
    expect(data).toMatchObject({
      uptimeSec: expect.any(Number), counts: { memories: 0, channels: 0, owners: 1 },
      channels: { ok: true, running: 1, total: 1, channels: [{ instanceId: INSTANCE, running: true }] },
      usage24h: { calls: 1, inputTokens: 45 }, usage7d: { byModel: [{ providerId: "gateway", modelId: "model" }] },
      usageTrend: [{ tokens: 47, latencyMs: 310 }],
    });
  });

  test("provider changes mask keys, retain omitted credentials, reset cooldown, and assign slots", async () => {
    const { deps, repos, cleared } = fixture();
    const browser = client(serve(deps).base);
    await browser.login();
    const apiKey = "oc_sk_private_value_PHYB";
    const provider = { id: "gateway", protocol: "openai", baseUrl: "https://example.test/v1" };
    const response = await browser.call("providers", "POST", { ...provider, apiKey, extraHeaders: { "x-secret": "private-header" } });
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain(apiKey);
    expect((await browser.call("providers", "POST", { ...provider, enabled: false })).status).toBe(200);
    expect(repos.providers.get("gateway")).toMatchObject({ apiKey, enabled: false });
    expect(cleared).toEqual(["gateway", "gateway"]);
    const data = await (await browser.call("providers")).text();
    expect(data).toContain("oc_s…PHYB");
    expect(data).not.toContain(apiKey);
    expect(data).not.toContain("private-header");
    expect((await browser.call("slots/chat", "PUT", { providerId: "gateway", modelId: "gpt-4o", temperature: 0.5, maxTokens: 2048, timeoutMs: 30_000 })).status).toBe(200);
    const probe = await browser.call("providers/gateway/test", "POST", { modelId: "gpt-4o" });
    expect(await probe.json()).toEqual({ ok: true, steps: [{ name: "basic_inference", ok: true, latencyMs: 12 }] });
    // Custom per-model catalog CRUD + vision override + upstream fetch
    const upstream = await (await browser.call("providers/gateway/models")).json() as { upstream: Array<{ id: string }> };
    expect(upstream.upstream.map((m) => m.id)).toEqual(["gpt-4o", "deepseek-chat"]);
    expect((await browser.call("providers/gateway/models", "POST", {
      modelId: "minimax/m2.5", displayName: "MiniMax", protocol: "anthropic", supportsVision: true,
    })).status).toBe(200);
    expect((await browser.call("slots/chat", "PUT", { providerId: "gateway", modelId: "minimax/m2.5", temperature: 0.5, maxTokens: 2048, timeoutMs: 30_000 })).status).toBe(200);
    const providersPayload = await (await browser.call("providers")).json() as {
      providers: Array<{ id: string; models: Array<{ modelId: string; effectiveProtocol: string; effectiveVision: boolean }> }>;
      slots: Array<{ slot: string; supportsVision: boolean; effectiveProtocol: string }>;
    };
    expect(providersPayload.providers[0]!.models[0]).toMatchObject({ modelId: "minimax/m2.5", effectiveProtocol: "anthropic", effectiveVision: true });
    expect(providersPayload.slots[0]).toMatchObject({ slot: "chat", supportsVision: true, effectiveProtocol: "anthropic" });
    expect((await browser.call("providers/gateway", "DELETE")).status).toBe(409);
    expect((await browser.call("providers/gateway/models", "DELETE", { modelId: "minimax/m2.5" })).status).toBe(200);
    expect(await (await browser.call("presets")).json()).toMatchObject({ presets: expect.any(Array), opencodeGoBaseUrls: expect.any(Object) });
  });

  test("persona and memory CRUD, including independent global and chat scopes", async () => {
    const { deps, repos } = fixture();
    const browser = client(serve(deps).base);
    await browser.login();
    const chat = groupScope("-10");
    expect(await (await browser.call("persona")).json()).toMatchObject({ persona: expect.any(String) });
    expect((await browser.call("persona", "PUT", { persona: "一只守时的鲸鱼" })).status).toBe(200);
    expect(await (await browser.call("persona")).json()).toEqual({ persona: "一只守时的鲸鱼" });
    const create = await browser.call("memories", "POST", { scopeKey: "global", fact: "全局规则", category: "rule", pinned: true });
    expect(create.status).toBe(201);
    const { id, createdBy } = await create.json() as { id: number; createdBy: string };
    expect(createdBy).toBe(ADMIN_ACTOR);
    expect((await browser.call("memories?scope=" + chat, "POST", { fact: "群组偏好" })).status).toBe(201);
    expect(await (await browser.call("memories?scope=" + chat)).json()).toMatchObject({ memories: [{ fact: "群组偏好" }] });
    // A v0.3.x scope key (`chat:-10`) no longer names anything.
    expect((await browser.call("memories?scope=chat:-10")).status).toBe(400);
    expect((await browser.call("memories/" + id + "?scope=" + chat, "DELETE")).status).toBe(404);
    const expiresAt = Date.now() + 100_000;
    expect((await browser.call("memories/" + id + "?scope=global", "PATCH", { pinned: false, expiresAt })).status).toBe(200);
    expect(await (await browser.call("memories?scope=global")).json()).toMatchObject({
      memories: [{ id, fact: "全局规则", category: "rule", pinned: false, expiresAt }],
    });
    expect((await browser.call("memories/" + id, "DELETE")).status).toBe(200);
    expect(repos.memories.get("global", id)).toBeNull();
  });

  test("chat ACL and rolling summaries can be read and edited", async () => {
    const { deps, repos } = fixture();
    const scopeKey = groupScope("-10");
    repos.settings.ensureChat(chatOf("-10", "测试群"));
    const stored = repos.summaries.upsert({ scopeKey, threadId: "3", summary: "旧摘要", lastMsgId: "15", msgCount: 12, updatedAt: 10 });
    const browser = client(serve(deps).base);
    await browser.login();
    const acl = { scopeKey, subject: "chat_admin", capabilities: ["chat"] };
    expect((await browser.call("acl", "PUT", acl)).status).toBe(200);
    expect(await (await browser.call("chats")).json()).toMatchObject({
      chats: [{ title: "测试群", scopeKey, instanceId: INSTANCE, platform: PLATFORM, chatId: "-10", chatType: "group" }],
      acl: [{ capabilities: ["chat"], subjectId: "chat_admin", grantedBy: ADMIN_ACTOR }],
    });
    expect((await browser.call("acl", "DELETE", acl)).status).toBe(200);
    // A user rule in the global scope has to say which channel instance the id belongs to.
    expect((await browser.call("acl", "PUT", { scopeKey: "global", subject: "7", capabilities: ["chat"] })).status).toBe(400);
    expect(await (await browser.call("acl", "PUT", { scopeKey: "global", subject: "7", instanceId: INSTANCE, capabilities: ["chat"] })).json())
      .toMatchObject({ subjectType: "user", subjectId: `${INSTANCE}:7` });

    expect(await (await browser.call("summaries")).json()).toMatchObject({ editable: true, deletable: true, summaries: [stored] });
    const edit = { scopeKey, threadId: "3", summary: "新摘要" };
    expect((await browser.call("summaries", "PUT", { ...edit, summary: "过期编辑", updatedAt: 9 })).status).toBe(409);
    expect(await (await browser.call("summaries", "PUT", { ...edit, updatedAt: stored.updatedAt })).json())
      .toMatchObject({ summary: "新摘要", lastMsgId: "15", msgCount: 12 });
    expect((await browser.call("summaries", "DELETE", { scopeKey, threadId: "3" })).status).toBe(200);
    expect((await browser.call("summaries", "DELETE", { scopeKey, threadId: "3" })).status).toBe(404);
  });

  test("jobs list, run, toggle, and expose history and reset persisted state", async () => {
    const { deps, repos, runs } = fixture();
    const now = Date.now();
    const job = repos.jobs.create({
      title: "检测变化", scopeKey: groupScope("-1"), jobKind: "playbook", playbookId: "sample", cronExpr: null, runAt: now + 10_000,
      instructionPrompt: "", allowedTools: [], params: {}, createdBy: OWNER_ID,
    });
    repos.taskStates.commitSuccess({
      jobId: job.id, playbookId: "sample", schemaVersion: 1, nextState: { count: 4 },
      lastSuccessfulRunAt: now, run: { startedAt: now, finishedAt: now, status: "success", summary: "完成", coverageGaps: [{ area: "测试" }] },
    });
    const browser = client(serve(deps).base);
    await browser.login();
    expect(await (await browser.call("jobs")).json()).toMatchObject({ jobs: [{ id: job.id, title: "检测变化", channelInstanceId: INSTANCE }] });
    const url = "jobs/" + job.id;
    expect(await (await browser.call("jobs")).json()).toMatchObject({ jobs: [{ enabled: true, effectiveStatus: "blocked", blockedReason: "template_unavailable", nextRunAt: null }] });
    for (const body of [{}, { dryRun: true }]) expect((await browser.call(url + "/run", "POST", body)).status).toBe(409);
    const registry = new PlaybookRegistry();
    registry.register({ ...sampleTemplate, id: "sample" }, "sample-plugin");
    deps.playbooks = registry;
    const accepted = await browser.call(url + "/run", "POST");
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({ accepted: true });
    expect(runs).toEqual([job.id]);
    expect(await (await browser.call(url + "/state")).json()).toMatchObject({ state: { state: { count: 4 } } });
    expect(await (await browser.call(url + "/runs")).json()).toMatchObject({ runs: [{ coverageGaps: [{ area: "测试" }] }] });
    expect(await (await browser.call(url + "/state", "DELETE")).json()).toEqual({ deleted: true });
    expect(repos.taskStates.getState(job.id)).toBeNull();
    expect((await browser.call(url + "/toggle", "POST", { enabled: false })).status).toBe(200);
    expect((await browser.call(url + "/run", "POST")).status).toBe(409);
  });

  test("playbook preview renders a report and leaves delivery and stored run history alone", async () => {
    const { deps, repos } = fixture();
    const registry = new PlaybookRegistry();
    registry.register({
      id: "demo", title: "测试", description: "测试", schemaVersion: 1,
      paramsSchema: z.object({}), stateSchema: z.object({ count: z.number() }),
      collect: async () => ({ collected: 1, coverageGaps: [] }),
      render: () => ({ outcome: "deliver", markdown: "报告", summary: "找到一条记录", nextState: { count: 1 } }),
    }, "demo-plugin");
    const job = repos.jobs.create({
      title: "试跑", scopeKey: groupScope("-1"), jobKind: "playbook", playbookId: "demo", cronExpr: null, runAt: Date.now(),
      instructionPrompt: "", allowedTools: [], params: {}, createdBy: OWNER_ID,
    });
    let delivered = 0;
    deps.playbooks = registry;
    deps.previewJob = createPlaybookPreview({
      registry, taskStates: repos.taskStates,
      port: {
        sendRichMarkdown: async () => { delivered++; return []; },
        sendHtml: async () => { delivered++; return []; },
        sendDocumentBuffer: async () => { delivered++; return ""; },
      },
      llm: new FakeLlm(() => ({ text: "hi" })), http: {} as ReadOnlyHttpClient,
      timeZone: "UTC", owners: deps.owners, log: silentLog,
    });
    const browser = client(serve(deps).base);
    await browser.login();
    const result = await browser.call("jobs/" + job.id + "/run", "POST", { dryRun: true });
    expect(await result.json()).toMatchObject({ status: "success", markdown: "报告" });
    expect(delivered).toBe(0);
    expect(repos.taskStates.getState(job.id)).toBeNull();
    expect(repos.taskStates.listRuns(job.id)).toEqual([]);
  });

  test("templates describe readiness and create playbook jobs with shared validation", async () => {
    const { deps, repos } = fixture();
    const registry = new PlaybookRegistry();
    const manager = watchManager(repos, registry);
    await manager.enable("github-watch");
    disposers.push(() => manager.disposeAll());
    deps.plugins = manager;
    deps.playbooks = registry;
    deps.timeZone = "UTC";
    const created: unknown[] = [];
    deps.jobs = { ...deps.jobs, create: (job) => { created.push(job); return repos.jobs.create(job); } };
    const target = groupScope("-100123");
    repos.settings.ensureChat(chatOf("-100123", "测试群"));
    const browser = client(serve(deps).base);
    await browser.login();

    const before = (await (await browser.call("playbooks")).json()) as { playbooks: Array<Record<string, any>> };
    expect(before.playbooks[0]).toMatchObject({ id: GITHUB_SECURITY_WATCH_ID, pluginId: "github-watch", registered: true, ready: true, defaultCron: "0 9 * * *" });
    expect(before.playbooks[0]!.fields.find((f: { key: string }) => f.key === "checks").choices)
      .toEqual(["issues-prs", "dependabot", "code-scanning", "secret-scanning", "notifications"]);
    const body = { playbookId: GITHUB_SECURITY_WATCH_ID, cron: "0 9 * * *", targetScopeKey: target, params: { owner: "octocat" } };
    expect((await browser.call("jobs", "POST", body)).status).toBe(201);

    deps.secrets.set({ name: "gh-ro", kind: "github_pat", value: "ghp_templateTestToken1234567890", allowedConsumers: ["plugin:github-watch"] });
    const after = (await (await browser.call("playbooks")).json()) as { playbooks: Array<Record<string, any>> };
    expect(after.playbooks[0]).toMatchObject({ ready: true });
    expect(after.playbooks[0]!.secrets[0]).toMatchObject({ param: "secretName", candidates: ["gh-ro"] });

    const withSecret = { owner: "octocat", secretName: "gh-ro" };
    expect((await browser.call("jobs", "POST", { ...body, cron: "* * * * *", params: withSecret })).status).toBe(400);
    expect((await browser.call("jobs", "POST", { ...body, targetScopeKey: groupScope("42"), params: withSecret })).status).toBe(404);
    expect((await browser.call("jobs", "POST", { ...body, targetScopeKey: "global", params: withSecret })).status).toBe(400);
    const ok = await browser.call("jobs", "POST", { ...body, params: withSecret });
    expect(ok.status).toBe(201);
    const job = (await ok.json()) as { id: string };
    // Jobs made in the console belong to the console itself, which counts as an owner everywhere.
    expect(repos.jobs.get(job.id)).toMatchObject({
      jobKind: "playbook", playbookId: GITHUB_SECURITY_WATCH_ID, scopeKey: target, channelInstanceId: INSTANCE,
      createdBy: ADMIN_ACTOR, cronExpr: "0 9 * * *", params: withSecret,
    });
    expect(created).toHaveLength(2);
    const beforePatch = repos.jobs.get(job.id)!;
    repos.taskStates.recordSkipped({ jobId: job.id, summary: "fixture", startedAt: 1, finishedAt: 2 });
    const history = repos.taskStates.listRuns(job.id);
    const patched = await browser.call("jobs/" + job.id, "PATCH", { params: { owner: "octocat", checks: ["issues-prs"] } });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ id: job.id, effectiveStatus: "scheduled", blockedReason: null });
    const afterPatch = repos.jobs.get(job.id)!;
    expect(afterPatch.params.secretName).toBeUndefined();
    expect({ ...afterPatch, params: beforePatch.params }).toEqual(beforePatch);
    expect(repos.taskStates.listRuns(job.id)).toEqual(history);
    // A job created by an ordinary member can never be given a vault secret, not even from the console.
    const delegated = repos.jobs.create({ ...beforePatch, createdBy: "7" });
    expect((await browser.call("jobs/" + delegated.id, "PATCH", { params: withSecret })).status).toBe(400);
    expect((await browser.call("jobs/" + job.id, "PATCH", { params: { owner: "octocat", checks: ["other"] } })).status).toBe(400);
  });

  test("vault writes and lists only metadata", async () => {
    const { deps, repos } = fixture();
    const browser = client(serve(deps).base);
    await browser.login();
    const value = "my-private-vault-secret";
    const metadata = { name: "example-key", kind: "bearer", allowedConsumers: ["template:sample"] };
    const created = await browser.call("secrets", "POST", { ...metadata, value });
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ ...metadata, updatedAt: expect.any(Number) });
    expect(deps.secrets.configured).toBe(true);
    const ciphertext = repos.secrets.get(metadata.name)!.ciphertext;
    expect(ciphertext).not.toContain(value);
    const listed = await browser.call("secrets");
    expect(await listed.json()).toEqual({ configured: true, secrets: [{ ...metadata, updatedAt: expect.any(Number) }] });
    const changed = await browser.call("secrets", "POST", {
      name: metadata.name, kind: "header_token", allowedConsumers: ["template:new-watch", "tool:lookup_item"],
      description: "Read-only service key", headerHint: "X-Api-Key",
      bindings: [{ consumer: "template:new-watch", origin: "https://api.example.com", header: "X-Api-Key" }],
    });
    expect(changed.status).toBe(201);
    const newMeta = {
      name: metadata.name, kind: "header_token", allowedConsumers: ["template:new-watch", "tool:lookup_item"],
      description: "Read-only service key", headerHint: "X-Api-Key",
      bindings: [{ consumer: "template:new-watch", origin: "https://api.example.com", header: "X-Api-Key" }],
      updatedAt: expect.any(Number),
    };
    expect(await changed.json()).toEqual(newMeta);
    const unlockedVault = deps.secrets as SecretsVault;
    expect(unlockedVault.resolveForPlaybook(metadata.name, "new-watch", {
      url: "https://api.example.com/items", header: "X-Api-Key",
    }).value).toBe(value);
    // A channel's credential is addressed to one channel instance.
    expect((await browser.call("secrets", "POST", { name: "bot-token", kind: "bot_token", value: "channel-credential-1", allowedConsumers: ["channel:main"] })).status).toBe(201);
    expect(unlockedVault.resolveForChannel("bot-token", "main").value).toBe("channel-credential-1");
    expect(() => unlockedVault.resolveForChannel("bot-token", "other")).toThrow();
    expect(() => unlockedVault.resolveForPlugin("bot-token", "main")).toThrow();
    expect(unlockedVault.delete("bot-token")).toBe(true);
    expect((await browser.call("secrets", "POST", { name: "new-no-value", kind: "api_key" })).status).toBe(400);
    expect((await browser.call("secrets", "POST", { name: metadata.name, allowedConsumers: ["plugin:*"] })).status).toBe(400);
    // The v0.3.x field name is gone.
    expect((await browser.call("secrets", "POST", { name: metadata.name, allowedPlaybooks: ["sample"] })).status).toBe(400);
    expect((await browser.call("secrets", "POST", {
      name: metadata.name, bindings: [{ consumer: "tool:lookup_item", origin: "https://api.example.com/path" }],
    })).status).toBe(400);
    // Without the master key the vault still lists metadata but refuses writes.
    deps.secrets = new SecretsVault(repos.secrets);
    expect(await (await browser.call("secrets")).json()).toEqual({ configured: false, secrets: [newMeta] });
    expect((await browser.call("secrets", "POST", { name: metadata.name, description: "locked" })).status).toBe(503);
    const deleted = await browser.call("secrets/example-key", "DELETE");
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ deleted: true });
    expect((await browser.call("secrets/example-key", "DELETE")).status).toBe(404);
    expect(repos.secrets.get(metadata.name)).toBeNull();
  });

  test("secret consumers include GitHub PAT guidance even when the vault is locked", async () => {
    const { deps, repos } = fixture();
    const registry = new PlaybookRegistry();
    const manager = watchManager(repos, registry);
    await manager.enable("github-watch");
    disposers.push(() => manager.disposeAll());
    deps.plugins = manager;
    deps.playbooks = registry;
    deps.secrets = new SecretsVault(repos.secrets);
    const browser = client(serve(deps).base);
    expect((await browser.call("secrets/consumers")).status).toBe(401);
    await browser.login();
    const response = await browser.call("secrets/consumers");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      consumers: [{ id: "plugin:github-watch", type: "plugin", label: githubSecurityWatch.title }, { id: "plugin:http-json-watch", type: "plugin" }],
      customConsumerTypes: ["template", "plugin", "tool", "mcp"],
      guidance: { github_pat: {
        fineGrained: {
          repositoryAccess: expect.stringContaining("Repository access"), permissionPath: "Permissions → Repository permissions",
          notificationsSupported: false,
          repositoryPermissions: ["Dependabot alerts", "Code scanning alerts", "Secret scanning alerts", "Issues"]
            .map((name) => ({ name, access: "Read-only" })),
        },
        classic: { scopes: ["notifications"], notificationsSupported: true },
      } },
    });
  });

  test("runtime settings replace the old environment variables and never return the proxy password", async () => {
    const { deps, repos } = fixture();
    const runtimeSettings = deps.runtimeSettings = new RuntimeSettings(repos.settings);
    const browser = client(serve(deps).base);
    expect((await browser.call("settings")).status).toBe(401);
    await browser.login();
    expect(await (await browser.call("settings")).json()).toEqual({ settings: {
      logLevel: "info", rateLimitChatPerMin: 20, rateLimitUserPerMin: 8, webProxy: null, webDirectAccess: "owner",
      sensitiveValues: [], detectPublicIp: true, allowDangerousPlugins: false,
    } });
    const proxy = "socks5h://relay:proxy-pass-123@10.0.0.2:1080";
    const saved = await browser.call("settings", "PUT", { webProxy: proxy, rateLimitChatPerMin: 0, sensitiveValues: ["vps.example.org"] });
    expect(saved.status).toBe(200);
    const text = await saved.text();
    expect(text).not.toContain("proxy-pass-123");
    expect(JSON.parse(text).settings).toMatchObject({ webProxy: "socks5h://relay:***@10.0.0.2:1080", rateLimitChatPerMin: 0 });
    expect(runtimeSettings.values.webProxy).toBe(proxy);
    // Saving the form again sends the masked URL back: the stored password survives.
    expect((await browser.call("settings", "PUT", { webProxy: "socks5h://relay:***@10.0.0.2:1080", logLevel: "debug" })).status).toBe(200);
    expect(runtimeSettings.values).toMatchObject({ webProxy: proxy, logLevel: "debug", sensitiveValues: ["vps.example.org"] });
    // A second instance reads the same document back from the database.
    expect(new RuntimeSettings(repos.settings).values).toEqual(runtimeSettings.values);
    for (const bad of [{ webProxy: "ftp://x" }, { logLevel: "loud" }, { rateLimitUserPerMin: -1 }, { unknown: true }]) {
      expect((await browser.call("settings", "PUT", bad)).status).toBe(400);
    }
    expect((await browser.call("settings", "PUT", { webProxy: null })).status).toBe(200);
    expect(runtimeSettings.values.webProxy).toBeNull();
    expect(maskProxyPassword("http://user@host:8080")).toBe("http://user@host:8080");
    expect(maskProxyPassword(null)).toBeNull();
  });

  test("channels, owner identities and pairing codes", async () => {
    const { deps, repos } = fixture();
    const pairing = deps.pairing = new OwnerPairing(repos.pairingCodes, repos.owners);
    repos.channels.create({ id: "main", platform: PLATFORM, pluginId: "channel-fake", name: "Main", enabled: true, config: { mode: "polling" } });
    const browser = client(serve(deps).base);
    expect((await browser.call("channels")).status).toBe(401);
    await browser.login();
    expect(await (await browser.call("channels")).json()).toMatchObject({
      channels: [{ id: "main", platform: PLATFORM, enabled: true, config: { mode: "polling" }, health: { instanceId: "main", running: true } }],
      owners: [{ channelInstanceId: INSTANCE, platformUserId: OWNER_ID }],
    });
    const issued = await browser.call("owners/pairing-code", "POST");
    expect(issued.status).toBe(201);
    const { code, expiresAt } = await issued.json() as { code: string; expiresAt: number };
    expect(expiresAt).toBeGreaterThan(Date.now());
    // The code makes whoever sends it to the bot in a direct chat an owner of that channel instance.
    expect(pairing.redeem({ instanceId: "main", platform: PLATFORM, userId: "4242", displayName: "Second" }, code)).toBe("paired");
    expect(pairing.redeem({ instanceId: "main", platform: PLATFORM, userId: "4343", displayName: "Third" }, code)).toBe("invalid");
    expect(deps.owners.isOwner("main", "4242")).toBe(true);
    expect((await (await browser.call("owners")).json() as { owners: unknown[] }).owners).toHaveLength(2);
    expect((await browser.call("owners/main/4242", "DELETE")).status).toBe(200);
    expect((await browser.call("owners/main/4242", "DELETE")).status).toBe(404);
    expect(deps.owners.isOwner("main", "4242")).toBe(false);
  });
});

test("MCP REST routes manage persisted configuration and expose Vault consumer metadata", async () => {
  const { deps, repos } = fixture();
  const vault = new SecretsVault(repos.secrets, { key: TEST_KEY });
  const executor = new ToolExecutor([], silentLog);
  deps.mcp = new McpManager(repos.settings, executor, { vault, allowDangerousPlugins: false, log: silentLog });
  disposers.push(() => deps.mcp!.close());
  const browser = client(serve(deps).base);
  expect((await browser.call("mcp/servers")).status).toBe(401);
  await browser.login();
  expect(await (await browser.call("mcp/servers")).json()).toEqual({ servers: [] });
  const path = "mcp/servers/sample";
  const server = { id: "sample", url: "http://127.0.0.1:8788/mcp", name: "Example" };
  const created = await browser.call("mcp/servers", "POST", server);
  expect(created.status).toBe(201);
  expect(await created.json()).toEqual({ server: {
    ...server, enabled: false, allowPrivateNetwork: false, secretName: null, headerName: "Authorization", headerScheme: "Bearer",
    capabilities: ["system"], scopes: ["dm"], ownerDmOnly: true, allowedWriteTools: [], timeoutMs: 20_000,
    status: "disabled", lastSyncAt: null, lastError: null, tools: [],
  } });
  expect((await browser.call("mcp/servers", "POST", server)).status).toBe(409);
  expect(await (await browser.call("secrets/consumers")).json()).toMatchObject({
    consumers: [{ id: "mcp:sample", type: "mcp", label: "Example", installed: true }],
  });
  const secret = await browser.call("secrets", "POST", {
    name: "mcp-token", kind: "bearer_token", value: "mcp-test-secret", allowedConsumers: ["mcp:sample"],
  });
  expect(secret.status).toBe(201);
  expect(await secret.text()).not.toContain("mcp-test-secret");
  const patched = await browser.call(path, "PATCH", { enabled: true, secretName: "mcp-token" });
  expect(await patched.json()).toMatchObject({ server: { status: "error", enabled: true, secretName: "mcp-token" } });
  expect((await browser.call(path, "PATCH", { id: "wrong" })).status).toBe(400);
  expect(await (await browser.call(path + "/sync", "POST")).json()).toMatchObject({ server: { status: "error" } });
  expect(await (await browser.call(path, "DELETE")).json()).toEqual({ removed: true });
  expect(await (await browser.call("mcp/servers")).json()).toEqual({ servers: [] });
  expect((await browser.call(path + "/sync", "POST")).status).toBe(404);
});

function seedChat(repos: Repos, chatId: string, isMember = false) {
  const scope = groupScope(chatId);
  const userId = chatId.replace("-", "") + "0";
  repos.settings.rememberChat({ ...chatOf(chatId, scope), username: null, isMember });
  repos.memories.save({ scopeKey: scope, fact: "purge searchable text", targetUserId: null, createdBy: OWNER_ID });
  repos.acl.grant(scope, "role", "chat_admin", ["chat"], OWNER_ID);
  repos.acl.upsertUser({ platform: PLATFORM, userId, username: null, displayName: "member", isBot: false, lastSeenScope: scope });
  for (const threadId of ["", "3"]) {
    const messageId = threadId === "" ? "1" : "4";
    repos.messages.upsert({
      scopeKey: scope, messageId, senderId: userId, senderName: "member", kind: "text", content: "history",
      replyToId: null, createdAt: 1, threadId,
    });
    repos.summaries.upsert({ scopeKey: scope, threadId, summary: "summary", lastMsgId: messageId, msgCount: 1 });
  }
  repos.verifications.put({
    scopeKey: scope, userId, mode: "member", promptRef: { instanceId: INSTANCE, chatId, messageId: "1" },
    correctIdx: 0, attemptsLeft: 2, expiresAt: Date.now() + 60_000,
  });
  repos.pluginKv.set("ext-demo", scope, "item", "true");
  return { scope, userId };
}

const purgeJob = (scopeKey: string) => ({
  title: "purge job", scopeKey, createdBy: OWNER_ID, jobKind: "digest" as const,
  cronExpr: "0 9 * * *", runAt: null, instructionPrompt: "", allowedTools: [], params: {},
});

describe("departed-chat purge API", () => {
  test("requires exact string confirmation and deletes only selected records for the exact scope", async () => {
    const { deps, repos } = fixture();
    const { scope } = seedChat(repos, "-10");
    const neighbor = seedChat(repos, "-100");
    // Same chat id, another scope type and another channel instance: neither is the purged conversation.
    const sameIdChannel = scopeKeyOf(INSTANCE, "channel", "-10");
    const sameIdElsewhere = groupScope("-10", "second");
    for (const scopeKey of [sameIdChannel, sameIdElsewhere]) {
      repos.memories.save({ scopeKey, fact: "same number different scope", targetUserId: null, createdBy: OWNER_ID });
    }
    const disabled = repos.jobs.create(purgeJob(scope));
    repos.jobs.setEnabled(disabled.id, false);
    const browser = client(serve(deps).base);
    const route = `chats/${encodeURIComponent(scope)}/purge`;
    expect((await browser.call(route, "POST", { confirmChatId: "-10" })).status).toBe(401);
    await browser.login();
    expect((await browser.call(route, "POST", { confirmChatId: -10, memories: true })).status).toBe(400);
    expect((await browser.call(route, "POST", { confirmChatId: "-100", memories: true })).status).toBe(400);
    expect((await browser.call("chats/-10/purge", "POST", { confirmChatId: "-10", memories: true })).status).toBe(400);
    expect((await browser.call("chats/global/purge", "POST", { confirmChatId: "global", memories: true })).status).toBe(400);
    expect((await browser.call(route, "POST", { confirmChatId: "-10", memories: true }, { "x-csrf-token": "wrong" })).status).toBe(403);
    const response = await browser.call(route, "POST", { confirmChatId: "-10", memories: true, summaries: true });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true, deleted: { memories: 1, summaries: 2, messages: 0, acl: 0, jobs: 0, chatRemoved: false },
    });
    expect(repos.memories.search(scope, "searchable")).toHaveLength(0);
    expect(repos.memories.listRecent(neighbor.scope)).toHaveLength(1);
    expect(repos.memories.listRecent(sameIdChannel)).toHaveLength(1);
    expect(repos.memories.listRecent(sameIdElsewhere)).toHaveLength(1);
    expect(repos.summaries.get(scope, "3")).toBeNull();
    expect(repos.summaries.get(neighbor.scope, "3")).not.toBeNull();
    expect(repos.messages.recent(scope, 5)).toHaveLength(2);
    expect(repos.acl.list(scope)).toHaveLength(1);
    expect(repos.jobs.get(disabled.id)).not.toBeNull();
    expect(repos.settings.getChat(scope)).not.toBeNull();
  });

  test("live membership wins and failed probes require a departed stored record", async () => {
    const { deps, repos } = fixture();
    const { scope } = seedChat(repos, "-10");
    let live: "member" | "left" | undefined = "member";
    const probes: string[][] = [];
    deps.port = {
      identity: (instanceId) => (instanceId === INSTANCE ? { platform: PLATFORM, id: "44", name: "Bot", username: "bot" } : undefined),
      directory: () => ({
        async getMember(chatId, userId) {
          probes.push([chatId, userId]);
          if (!live) throw new Error("offline");
          return { id: userId, name: "Bot", isBot: true, status: live };
        },
      }),
    };
    const browser = client(serve(deps).base);
    await browser.login();
    const purge = () => browser.call(`chats/${encodeURIComponent(scope)}/purge`, "POST", { confirmChatId: "-10", memories: true });
    const liveConflict = await purge();
    expect(liveConflict.status).toBe(409);
    expect(await liveConflict.json()).toMatchObject({ code: "CHAT_STILL_MEMBER" });
    live = undefined;
    repos.settings.setMembership(scope, true);
    const storedConflict = await purge();
    expect(storedConflict.status).toBe(409);
    expect(await storedConflict.json()).toMatchObject({ code: "CHAT_STILL_MEMBER" });
    expect(repos.memories.listRecent(scope)).toHaveLength(1);
    live = "left";
    expect((await purge()).status).toBe(200);
    expect(repos.memories.listRecent(scope)).toHaveLength(0);
    repos.settings.setMembership(scope, false);
    live = undefined;
    expect((await purge()).status).toBe(200);
    expect(probes).toEqual(Array.from({ length: 4 }, () => ["-10", "44"]));
  });

  test("job conflicts leave all selected data intact, including disabled jobs during chat removal", async () => {
    const { deps, repos } = fixture();
    const { scope } = seedChat(repos, "-10");
    const job = repos.jobs.create(purgeJob(scope));
    const browser = client(serve(deps).base);
    await browser.login();
    for (const removeChat of [false, true]) {
      if (removeChat) repos.jobs.setEnabled(job.id, false);
      const response = await browser.call(`chats/${encodeURIComponent(scope)}/purge`, "POST", {
        confirmChatId: "-10", memories: true, history: true, deleteJobs: false, removeChat,
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "CHAT_HAS_JOBS" });
      expect(repos.memories.listRecent(scope)).toHaveLength(1);
      expect(repos.messages.recent(scope, 5)).toHaveLength(2);
      expect(repos.settings.getChat(scope)).not.toBeNull();
    }
  });

  test("full purge rolls back on failure, then cascades and detaches only matching jobs after commit", async () => {
    const { deps, repos } = fixture();
    const { scope, userId } = seedChat(repos, "-10");
    const neighbor = seedChat(repos, "-100");
    const actions = new ActionTokenStore({ repo: repos.actionTokens });
    actions.registerKind("demo", () => {});
    const issue = (scopeKey: string) => actions.issue({ scopeKey, kind: "demo", requiredCaps: "owner", payload: {} });
    const token = issue(scope);
    const cachedOnly = actions.issue({ scopeKey: scope, kind: "inline", requiredCaps: "owner", payload: {}, handler: () => {} });
    const neighborToken = issue(neighbor.scope);
    deps.actions = actions;
    repos.pluginKv.set("ext-demo", "", "item", "true");
    const scopedJob = repos.jobs.create(purgeJob(scope));
    const secondJob = repos.jobs.create(purgeJob(scope));
    const neighborJob = repos.jobs.create(purgeJob(neighbor.scope));
    for (const { id } of [scopedJob, secondJob, neighborJob]) {
      repos.taskStates.commitSuccess({
        jobId: id, playbookId: "watch", schemaVersion: 1, nextState: {}, lastSuccessfulRunAt: 1,
        run: { status: "success", startedAt: 1, finishedAt: 2, summary: "test", coverageGaps: [] },
      });
    }
    const tasks = new TaskTracker();
    const inFlight = Promise.withResolvers<AbortSignal>();
    const scheduler = new JobScheduler({
      repos, runner: { run: async (_job, { signal } = {}) => {
        inFlight.resolve(signal!);
        await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
        return { status: "done", detail: "" };
      } },
      port: { sendHtml: async () => [] },
      tasks, shutdown: new AbortController().signal, timeZone: "UTC", owners: deps.owners as OwnerDirectory, log: silentLog,
    });
    disposers.push(() => scheduler.stop());
    scheduler.start();
    deps.jobs = scheduler;
    const browser = client(serve(deps).base);
    await browser.login();
    const purge = () => browser.call(`chats/${encodeURIComponent(scope)}/purge`, "POST", {
      confirmChatId: "-10", memories: true, summaries: true, history: true, acl: true, deleteJobs: true, removeChat: true,
    });
    expect(scheduler.runNow(secondJob.id)).toBe(true);
    const runningSignal = await inFlight.promise;
    repos.db.run("CREATE TRIGGER test_purge_failure BEFORE DELETE ON chat_configs BEGIN SELECT RAISE(ABORT, 'rollback'); END");
    expect((await purge()).status).toBe(500);
    expect(repos.taskStates.getState(secondJob.id)).not.toBeNull();
    expect(repos.memories.listRecent(scope)).toHaveLength(1);
    expect(actions.get(token)).toBeDefined();
    expect(scheduler.nextRun(secondJob.id)).not.toBeNull();
    expect(runningSignal.aborted).toBe(false);
    repos.db.run("DROP TRIGGER test_purge_failure");

    const response = await purge();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true, deleted: { memories: 1, summaries: 2, messages: 2, acl: 1, jobs: 2, chatRemoved: true },
    });
    expect(runningSignal.aborted).toBe(true);
    expect(await tasks.idle(1_000)).toBe(true);
    for (const { id } of [scopedJob, secondJob]) {
      expect(repos.jobs.get(id)).toBeNull();
      expect(repos.taskStates.getState(id)).toBeNull();
      expect(repos.taskStates.listRuns(id)).toEqual([]);
      expect(scheduler.nextRun(id)).toBeNull();
    }
    expect(repos.settings.getChat(scope)).toBeNull();
    expect(repos.verifications.get(scope, userId)).toBeNull();
    expect(repos.acl.list(scope)).toEqual([]);
    expect(repos.messages.recent(scope, 5)).toEqual([]);
    expect(repos.actionTokens.get(token)).toBeNull();
    expect(actions.get(token)).toBeUndefined();
    expect(actions.get(cachedOnly)).toBeUndefined();
    expect(repos.pluginKv.get("ext-demo", scope, "item")).toBeNull();
    expect(repos.acl.getUser(PLATFORM, userId)?.lastSeenScope).toBeNull();
    expect(repos.settings.getChat(neighbor.scope)).not.toBeNull();
    expect(repos.verifications.get(neighbor.scope, neighbor.userId)).not.toBeNull();
    expect(repos.taskStates.listRuns(neighborJob.id)).toHaveLength(1);
    expect(scheduler.nextRun(neighborJob.id)).not.toBeNull();
    expect(repos.acl.getUser(PLATFORM, neighbor.userId)?.lastSeenScope).toBe(neighbor.scope);
    expect(actions.get(neighborToken)).toBeDefined();
    expect(repos.pluginKv.get("ext-demo", neighbor.scope, "item")).toBe("true");
    expect(repos.pluginKv.get("ext-demo", "", "item")).toBe("true");
    expect((await purge()).status).toBe(404);
  });
});

test("plugin toggles and config edits are persisted in order; the console itself is not a plugin", async () => {
  const { deps } = fixture();
  const sample = definePlugin({
    id: "sample", name: "示例插件", description: "示例", defaultEnabled: false,
    configSchema: z.object({ message: z.string().default("默认") }), apply() {},
  });
  const manager = new PluginManager(createKernel({}, silentLog), [sample], silentLog);
  deps.plugins = manager;
  const changes: unknown[] = [];
  deps.onPluginConfigChange = (id, enabled, cfg) => { changes.push({ id, enabled, cfg }); };
  disposers.push(() => manager.disposeAll());
  await manager.startDefaults();
  const browser = client(serve(deps).base);
  await browser.login();
  expect(await (await browser.call("plugins")).json()).toMatchObject({ plugins: [{ id: "sample", enabled: false, active: false }] });
  // Web Admin is a resident service now: there is nothing to switch off.
  expect((await browser.call("plugins/web-admin/toggle", "POST", { enabled: false })).status).toBe(404);
  expect((await browser.call("plugins/sample/config", "PUT", { config: { message: "新配置" } })).status).toBe(200);
  expect((await browser.call("plugins/sample/toggle", "POST", { enabled: true })).status).toBe(200);
  expect((await browser.call("plugins/sample/toggle", "POST", { enabled: false })).status).toBe(200);
  expect(changes).toEqual([
    { id: "sample", enabled: false, cfg: { message: "新配置" } },
    { id: "sample", enabled: true, cfg: { message: "新配置" } },
    { id: "sample", enabled: false, cfg: { message: "新配置" } },
  ]);
});

test("extension plugins expose their config and explain failed changes", async () => {
  const registry = new PlaybookRegistry();
  const { deps, repos } = fixture({ playbooks: registry });
  registerSecret("ext-private-token-123");
  const ext = definePlugin({
    id: "ext-demo", name: "扩展示例", description: "示例扩展", kind: "extension", version: "1.2.0", defaultEnabled: false,
    configSchema: z.object({ limit: z.number().int().min(1).default(5), fail: z.boolean().default(false) }),
    contributions: () => ({ tools: ["ext_tool"], playbooks: ["ext-watch"], intervals: 0 }),
    inject: ["playbooks"],
    apply(ctx, cfg) {
      ctx.effect(() => ctx.playbooks.register({ ...sampleTemplate, id: "ext-watch" }, "ext-demo"));
      if (cfg.fail) throw new Error("setup failed with ext-private-token-123");
    },
  });
  const manager = new PluginManager(createKernel({ playbooks: registry }, silentLog), [ext], silentLog);
  disposers.push(() => manager.disposeAll());
  deps.plugins = manager;
  const browser = client(serve(deps).base);
  await browser.login();

  expect(await (await browser.call("plugins")).json()).toEqual({ plugins: [{
    id: "ext-demo", name: "扩展示例", description: "示例扩展", kind: "extension", version: "1.2.0", source: "compiled", removable: false,
    contributes: { tools: [], playbooks: [], intervals: 0 }, enabled: false, active: false, config: {},
    risk: "safe", available: true, blockedReason: null, state: "registered", templateIds: [],
    generation: 0, stateSince: expect.any(Number), lastMountedAt: null, lastStoppedAt: null, lastError: null,
  }] });

  expect(await (await browser.call("playbooks")).json()).toEqual({ playbooks: [] });
  expect((await browser.call("plugins/absent/config", "PUT", { config: {} })).status).toBe(404);
  const disabledReload = await browser.call("plugins/ext-demo/reload", "POST");
  expect(disabledReload.status).toBe(409);
  expect(await disabledReload.json()).toMatchObject({ code: "plugin_disabled" });
  const saved = await browser.call("plugins/ext-demo/config", "PUT", { config: { limit: 7 } });
  expect(await saved.json()).toMatchObject({ enabled: false, active: false, config: { limit: 7 }, contributes: { playbooks: [] } });
  expect(repos.plugins.get("ext-demo")).toMatchObject({ enabled: false, config: { limit: 7 } });

  const invalid = await browser.call("plugins/ext-demo/config", "PUT", { config: { limit: 0 } });
  expect(invalid.status).toBe(400);
  expect((await invalid.json() as { error: string }).error).toStartWith("配置无效：limit:");

  const enabled = await browser.call("plugins/ext-demo/toggle", "POST", { enabled: true });
  expect(await enabled.json()).toMatchObject({ enabled: true, active: true, state: "active", generation: 1, config: { limit: 7, fail: false } });
  const reload = await browser.call("plugins/ext-demo/reload", "POST");
  expect(reload.status).toBe(200);
  expect(await reload.json()).toMatchObject({ risk: "safe", state: "active", available: true, generation: 2,
    lastMountedAt: expect.any(Number), lastStoppedAt: expect.any(Number), lastError: null, config: { limit: 7, fail: false } });

  expect(await (await browser.call("playbooks")).json()).toMatchObject({
    playbooks: [{ id: "ext-watch", plugin: "扩展示例", pluginId: "ext-demo", registered: true }],
  });
  expect(await (await browser.call("secrets/consumers")).json()).toMatchObject({
    consumers: [
      { id: "template:ext-watch", type: "template" },
      { id: "plugin:ext-demo", type: "plugin" },
      { id: "tool:ext_tool", type: "tool" },
    ],
  });

  const failed = await browser.call("plugins/ext-demo/config", "PUT", { config: { limit: 2, fail: true } });
  expect(failed.status).toBe(409);
  const message = (await failed.json() as { error: string }).error;
  expect(message).toStartWith("插件没有启动：setup failed with");
  expect(message).not.toContain("ext-private-token-123");
  expect(await (await browser.call("plugins")).json()).toMatchObject({
    plugins: [{ enabled: true, active: true, state: "active", lastError: { code: "mount_failed", message: expect.any(String), at: expect.any(Number) }, config: { limit: 7, fail: false } }],
  });
  expect(registry.get("ext-watch")?.pluginId).toBe("ext-demo");
  deps.onPluginConfigChange = () => { throw new Error("disk full"); };
  expect((await browser.call("plugins/ext-demo/toggle", "POST", { enabled: false })).status).toBe(409);
  expect(manager.status()[0]).toMatchObject({ enabled: true, active: true, contributes: { playbooks: ["ext-watch"] } });
  expect(manager.configOf("ext-demo")).toMatchObject({ limit: 7 });
  expect(repos.plugins.get("ext-demo")).toMatchObject({ enabled: true, config: { limit: 7 } });
});

test("permissions directory searches literal text, pages results, and reports inherited grants after a preset downgrade", async () => {
  const { deps, repos } = fixture();
  for (const id of ["7", "8"]) repos.acl.upsertUser({ platform: PLATFORM, userId: id, displayName: "Alice" + id, username: "u_" + id, isBot: false });
  const scopeKey = groupScope("-17");
  repos.settings.ensureChat(chatOf("-17", "People"));
  const browser = client(serve(deps).base);
  expect((await browser.call("permissions")).status).toBe(401);
  await browser.login();
  const users = await (await browser.call("permissions?directory=users&q=u_&limit=1&offset=1")).json() as { items: unknown[]; total: number };
  expect(users.total).toBe(2);
  expect(users.items).toHaveLength(1);
  expect(await (await browser.call("permissions?directory=chats&q=People")).json()).toMatchObject({
    directory: "chats", total: 1, items: [{ chatId: "-17", scopeKey, instanceId: INSTANCE }],
    presets: { viewer: ["chat"], moderator: ["chat", "mod"], automation: ["chat", "task"], admin: ["chat", "mod", "task", "acl"] },
    grantableCapabilities: ["chat", "mod", "acl", "task"],
    roles: ["chat_admin", "everyone"],
  });
  // Numeric ids are accepted and stored as strings.
  const target = { scopeKey, subject: 7 };
  const grant = (data: object) => browser.call("permissions/grant", "PUT", data);
  expect(await (await grant({ ...target, preset: "admin" })).json()).toMatchObject({ subjectId: "7", capabilities: ["chat", "mod", "task", "acl"] });
  expect(await (await grant({ ...target, preset: "viewer" })).json()).toMatchObject({ capabilities: ["chat"] });
  for (const patch of [{ capabilities: ["system"] }, { preset: "viewer", capabilities: ["mod"] }, { preset: "system" }]) {
    expect((await grant({ ...target, ...patch })).status).toBe(400);
  }
  // In the global scope a user rule names its channel instance.
  expect((await grant({ scopeKey: "global", subject: "7", capabilities: ["task"] })).status).toBe(400);
  expect(await (await grant({ scopeKey: "global", subject: "7", instanceId: INSTANCE, capabilities: ["task"] })).json())
    .toMatchObject({ scopeKey: "global", subjectId: `${INSTANCE}:7` });
  await grant({ scopeKey, subject: "everyone", capabilities: ["mod"] });
  const inspect = () => browser.call(`permissions?scopeKey=${scopeKey}&subject=7`);
  expect(await (await inspect()).json()).toMatchObject({ explicitRule: { capabilities: ["chat"] }, effective: ["task", "chat", "mod"],
    sources: [{ kind: "rule", rule: { scopeKey: "global" } }, { kind: "rule", rule: { subjectId: "7" } },
      { kind: "rule", rule: { subjectId: "everyone" } }], previewStatus: "partial" });
  // The same user id on another channel instance inherits nothing from this one.
  const elsewhere = groupScope("-17", "second");
  expect(await (await browser.call(`permissions?scopeKey=${elsewhere}&subject=7`)).json()).toMatchObject({ explicitRule: null, effective: [] });
  await grant({ ...target, preset: "moderator" });
  expect(await (await browser.call("permissions/revoke", "DELETE", { ...target, capabilities: ["mod"] })).json()).toMatchObject({
    removed: true, remaining: { capabilities: ["chat"] },
  });
  expect(await (await browser.call("permissions/revoke", "DELETE", target)).json()).toEqual({ removed: true, remaining: null });
  expect(await (await inspect()).json()).toMatchObject({ explicitRule: null, effective: ["task", "mod"] });
  expect(await (await browser.call(`permissions?scopeKey=global&instanceId=${INSTANCE}&subject=${OWNER_ID}`)).json()).toMatchObject({
    explicitRule: null, effective: expect.arrayContaining(["system"]), sources: [{ kind: "owner" }], previewStatus: "complete",
  });
  // Being an owner on one channel instance says nothing about another.
  expect(await (await browser.call(`permissions?scopeKey=global&instanceId=second&subject=${OWNER_ID}`)).json()).toMatchObject({ effective: [], sources: [] });
  expect((await browser.call("permissions?subject=7")).status).toBe(400);
});

test("manual and nightly consolidation share one run, retain protected rows, and expose persisted results", async () => {
  const { deps, repos } = fixture();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const llm = new FakeLlm(async () => { started.resolve(); await resume.promise; return { text: '{"merges":[]}' }; });
  const tasks = new TaskTracker();
  const coordinator = deps.consolidation = new ConsolidationCoordinator(repos, { llm }, tasks);
  const key = groupScope("-21");
  const save = (scopeKey: string, fact: string, pinned = false, expiresAt: number | null = null) =>
    repos.memories.save({ scopeKey, targetUserId: null, createdBy: OWNER_ID, fact, pinned, expiresAt });
  for (let i = 0; i < 15; i++) save(key, "memory " + i);
  save(key, "expired", false, 1);
  const pin = save(key, "pinned", true, 1);
  const global = save("global", "owner rule", false, 1);
  repos.summaries.upsert({ scopeKey: key, threadId: "42", summary: "sum", msgCount: 1, lastMsgId: "42" });
  const browser = client(serve(deps).base);
  await browser.login();
  const byKey = async () => new Map(((await (await browser.call("memories/scopes")).json()) as { scopes: Array<{ scopeKey: string }> })
    .scopes.map((scope) => [scope.scopeKey, scope]));
  const stats = await byKey();
  expect(stats.get(key)).toMatchObject({
    active: 15, expired: 2, pinned: 1, unreviewed: 15, nightlyEligible: true,
    summaryThreads: [{ threadId: "42", msgCount: 1, updatedAt: expect.any(Number) }],
  });
  expect(stats.get("global")).toMatchObject({ expired: 1, nightlyEligible: false, summaryThreads: [] });
  expect((await browser.call("memories/consolidate", "POST", { scopeKey: "global" })).status).toBe(400);
  const response = await browser.call("memories/consolidate", "POST", { scopeKey: key, mode: "full" });
  expect(response.status).toBe(202);
  const run = await response.json() as { runId: string; status: string };
  expect(run.status).toBe("running");
  try {
    await started.promise;
    expect((await browser.call("memories/consolidate", "POST", {})).status).toBe(409);
    expect(coordinator.start("nightly", "full")).toBeNull();
    expect(await (await browser.call("memories/consolidation/" + run.runId)).json()).toMatchObject({ ...run, report: null, finishedAt: null });
  } finally { resume.resolve(); await tasks.idle(2000); }
  expect(await (await browser.call("memories/consolidation/" + run.runId)).json()).toEqual({
    runId: run.runId, status: "success", scopeKey: key, source: "manual", mode: "full", startedAt: expect.any(Number), finishedAt: expect.any(Number),
    report: { scopes: 1, expired: 1, merged: 0, deduplicated: 0 },
  });
  expect((await browser.call("memories/consolidation/missing")).status).toBe(404);
  expect(repos.memories.purgeExpired()).toBe(0);
  expect(repos.memories.get(key, pin.id)).not.toBeNull();
  expect(repos.memories.get("global", global.id)).not.toBeNull();
  for (const scopeKey of [key, groupScope("-22")]) {
    for (let i = 0; i < 8; i++) save(scopeKey, "new memory " + i);
  }
  const { scopes } = await (await browser.call("memories/scopes")).json() as { scopes: Array<{ unreviewed: number; nightlyEligible: boolean }> };
  expect(scopes.reduce((count, scope) => count + scope.unreviewed, 0)).toBe(16);
  expect(scopes.some((scope) => scope.nightlyEligible)).toBe(false);
  const deterministic = await browser.call("memories/consolidate", "POST", {});
  expect(deterministic.status).toBe(202);
  await tasks.idle(2000);
  expect(coordinator.get((await deterministic.json() as { runId: string }).runId)).toMatchObject({ mode: "deterministic", scopeKey: null, status: "success" });
});

test("declarative imports, exports, removal and marketplace REST contract", async () => {
  const { deps, repos } = fixture();
  const dir = mkdtempSync(join(tmpdir(), "tgseek-admin-declarative-"));
  disposers.push(() => rmSync(dir, { recursive: true, force: true }));
  const plugin = {
    schemaVersion: 1, kind: "plugin", id: "api-plugin", version: "1.0.0", name: "API plugin", description: "Example",
    category: "utility",
    tools: [{ name: "api_json_extract", description: "Extract a JSON value.", primitive: "json-extract", anyOf: ["chat", "mod"] }],
  };
  const template = {
    schemaVersion: 1, kind: "template", id: "api-template", version: "1.0.0",
    playbook: {
      id: "api-template", title: "API template", description: "Example", collector: "rss-feed",
      url: "https://example.com/feed", setup: { defaultCron: "0 9 * * *" },
    },
  };
  const pluginUrl = "https://example.com/plugin.json";
  const pluginText = JSON.stringify(plugin);
  const sha256 = new Bun.CryptoHasher("sha256").update(pluginText).digest("hex");
  const http = new ReadOnlyHttpClient({
    lookup: async () => ["93.184.216.34"],
    fetchImpl: (async (url: URL) => {
      if (url.href === pluginUrl) return new Response(pluginText);
      if (url.pathname === "/template.json") return Response.json(template);
      if (url.href === OFFICIAL_SOURCE.url) return Response.json({
        schemaVersion: 1, id: "official", name: "Official", items: [{
          id: plugin.id, kind: plugin.kind, name: plugin.name, description: plugin.description,
          version: plugin.version, category: plugin.category, manifestUrl: pluginUrl, sha256,
        }],
      });
      return new Response(null, { status: 404 });
    }) as typeof fetch,
  });
  const playbooks = deps.playbooks as PlaybookRegistry;
  const manager = new PluginManager(createKernel({
    repos, playbooks, http, log: silentLog, tasks: new TaskTracker(), tools: new ToolExecutor([], silentLog),
    secrets: deps.secrets as SecretsVault, appConfig: { timeZone: "UTC" } as AppConfig,
  }, silentLog), [definePlugin({
    id: "compiled-test", name: "Compiled", description: "Compiled", defaultEnabled: false, configSchema: z.object({}), apply() {},
  })]);
  disposers.push(() => manager.disposeAll());
  const declarative = new DeclarativeStore(dir, manager, playbooks, repos);
  const marketplace = new MarketplaceService(repos.settings, http, declarative);
  const { base } = serve({ ...deps, plugins: manager, declarative, marketplace });
  const api = client(base);
  expect((await api.call("marketplace")).status).toBe(401);
  expect((await api.login()).status).toBe(200);
  async function json(path: string, method = "GET", body?: unknown) {
    const response = await api.call(path, method, body);
    const result = await response.json();
    expect(response.status, JSON.stringify(result)).toBe(200);
    return result;
  }

  expect(await json("plugins")).toMatchObject({ plugins: [{ id: "compiled-test", source: "compiled", removable: false }] });
  expect((await api.call("plugins/compiled-test/export")).status).toBe(404);
  expect((await api.call("plugins/compiled-test", "DELETE")).status).toBe(404);
  expect((await api.call("plugins/import", "POST", { manifest: plugin, url: pluginUrl })).status).toBe(400);
  expect(await json("plugins/import", "POST", { manifest: plugin, enable: true })).toMatchObject({
    plugin: { id: plugin.id, source: "declarative", removable: true, enabled: true, active: true },
  });
  expect(await json(`plugins/${plugin.id}/export`)).toMatchObject({ manifest: plugin });
  expect(await json(`plugins/${plugin.id}?purgeData=1`, "DELETE")).toEqual({ removed: true, purgedData: true });
  expect((await api.call(`plugins/${plugin.id}/export`)).status).toBe(404);

  expect(await json("templates/import", "POST", { url: "https://example.com/template.json" })).toMatchObject({
    template: { id: template.id, source: "declarative", removable: true, registered: true },
  });
  expect(await json("playbooks")).toMatchObject({ playbooks: [{ id: template.id, source: "declarative", removable: true }] });
  expect(await json(`templates/${template.id}/export`)).toMatchObject({ manifest: template });
  expect(await json(`templates/${template.id}`, "DELETE")).toEqual({ removed: true });
  expect((await api.call(`templates/${template.id}/export`)).status).toBe(404);

  const catalog = await json("marketplace?refresh=1") as MarketplaceResponse;
  expect(catalog).toMatchObject({
    sources: [{ id: "official", enabled: true, builtin: true, fetchedAt: expect.any(Number) }],
    items: [{ id: plugin.id, sourceId: "official", compatible: true, updateAvailable: false, installedVersion: null, sha256 }],
  });
  expect(catalog.items.filter((item) => matchesCategory(item, "utility")).map(({ id }) => id)).toEqual([plugin.id]);
  expect(catalog.items.filter((item) => matchesCategory(item, "general"))).toEqual([]);
  expect(await json("secrets/consumers")).toMatchObject({ consumers: [{ id: "plugin:api-plugin", installed: false }] });
  expect(await json("marketplace/install", "POST", { sourceId: "official", itemId: plugin.id, enable: true })).toEqual({
    kind: "plugin", id: plugin.id, version: plugin.version,
  });
  expect(await json("secrets/consumers")).toMatchObject({
    consumers: [{ id: "plugin:api-plugin", type: "plugin", installed: true }],
  });
  expect(await json("marketplace")).toMatchObject({ items: [{ id: plugin.id, installedVersion: plugin.version }] });
  const added = await json("marketplace/sources", "POST", { name: "Alternate", url: "https://example.com/index.json" });
  const custom = (added as { sources: Array<{ id: string }> }).sources[1]!.id;
  expect(await json(`marketplace/sources/${custom}`, "PATCH", { enabled: false })).toMatchObject({
    sources: [{ id: "official" }, { id: custom, builtin: false, enabled: false }],
  });
  expect(await json(`marketplace/sources/${custom}`, "DELETE")).toEqual({ sources: [OFFICIAL_SOURCE] });
  expect(await json("marketplace/sources/official", "DELETE")).toEqual({ sources: [{ ...OFFICIAL_SOURCE, enabled: false }] });
  expect((await api.call("marketplace/install", "POST", { sourceId: "official", itemId: plugin.id })).status).toBe(409);
  expect(await json(`plugins/${plugin.id}`, "DELETE", { purgeData: false })).toEqual({ removed: true, purgedData: false });
});
