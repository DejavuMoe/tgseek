import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { loadConfig } from "../src/config";
import { createKernel, definePlugin, PluginManager } from "../src/kernel";
import { PlaybookRegistry } from "../src/playbooks";
import { GITHUB_SECURITY_WATCH_ID, githubSecurityWatch } from "../src/plugins/github-watch/template";
import { webAdminPlugin } from "../src/plugins/web-admin";
import { SecretsVault } from "../src/secrets/vault";
import { registerSecret } from "../src/logger";
import { AdminConfigError, createPlaybookPreview, isLoopbackBind, WebAdminServer, type WebAdminDeps } from "../src/web-admin";
import { FakeLlm, freshRepos, OWNER_ID, silentLog } from "./helpers";
import type { ReadOnlyHttpClient } from "../src/connectors";

const AUTH = "test-admin-credential";
const config = { bind: "127.0.0.1", port: 0, trustProxyBind: false, authToken: AUTH };
const disposers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
});

function fixture(overrides: Partial<WebAdminDeps> = {}) {
  const repos = freshRepos();
  disposers.push(() => repos.db.close());
  const runs: string[] = [];
  const cleared: string[] = [];
  const playbooks = new PlaybookRegistry();
  const secrets = new SecretsVault(repos.secrets, { encryptionKey: "test-vault-encryption-key" });
  const deps: WebAdminDeps = {
    repos, ownerId: OWNER_ID, secrets, playbooks,
    runtimeInfo: { startedAt: Date.now() - 10_000, isPolling: () => true, heartbeatAt: async () => 123 },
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
  const server = new WebAdminServer(settings, deps);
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
  async function login(credential = AUTH, extra?: Record<string, string>) {
    const response = await call("auth/login", "POST", { credential }, extra);
    if (response.ok) {
      cookie = response.headers.get("set-cookie")!.split(";")[0]!;
      csrf = (await response.clone().json() as { csrfToken: string }).csrfToken;
    }
    return response;
  }
  return { call, login, get cookie() { return cookie; }, get csrf() { return csrf; } };
}

describe("web admin startup and authentication", () => {
  test("admin environment configuration defaults and validates flags and ports", () => {
    const env = { TG_BOT_TOKEN: "123456:" + "x".repeat(30), OWNER_TG_ID: "1" };
    expect(loadConfig(env).adminWeb).toEqual({
      enabled: false, bind: "127.0.0.1", port: 8787, trustProxyBind: false,
      authToken: undefined, passwordHash: undefined,
    });
    expect(loadConfig({ ...env, ADMIN_WEB_ENABLED: "true", ADMIN_WEB_TRUST_PROXY_BIND: "off", ADMIN_WEB_PORT: "0" }).adminWeb)
      .toMatchObject({ enabled: true, trustProxyBind: false, port: 0 });
    expect(() => loadConfig({ ...env, ADMIN_WEB_ENABLED: "maybe" })).toThrow("ADMIN_WEB_ENABLED");
    expect(() => loadConfig({ ...env, ADMIN_WEB_PORT: "65536" })).toThrow("ADMIN_WEB_PORT");
  });

  test("bind guardrails require a credential and explicit permission for non-loopback", async () => {
    const { deps } = fixture();
    for (const host of ["127.0.0.1", "::1", "localhost"]) expect(isLoopbackBind(host)).toBe(true);
    for (const host of ["0.0.0.0", "::", "127.0.0.1.example.org", "192.168.0.2"]) expect(isLoopbackBind(host)).toBe(false);
    expect(() => new WebAdminServer({ ...config, authToken: undefined }, deps).start()).toThrow(AdminConfigError);
    expect(() => new WebAdminServer({ ...config, authToken: " " }, deps).start()).toThrow(AdminConfigError);
    expect(() => new WebAdminServer({ ...config, bind: "0.0.0.0" }, deps).start()).toThrow("ADMIN_WEB_TRUST_PROXY_BIND=true");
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
    for (const [suffix, expected] of [["/", 200], ["/app.css", 200], ["/app.js", 200], ["/api/overview", 401], ["/missing", 404]] as const) {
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
    }
    expect(files).toBeGreaterThan(10);
  });

  test("login, signed session, CSRF, and logout revocation", async () => {
    const { deps } = fixture();
    const { base } = serve(deps);
    const browser = client(base);
    expect(await (await browser.call("auth/me")).json()).toEqual({ authenticated: false });
    const login = await browser.login(AUTH, { "x-forwarded-proto": "https" });
    const cookie = login.headers.get("set-cookie")!;
    expect(login.status).toBe(200);
    expect(cookie).toContain("HttpOnly; SameSite=Strict; Path=/; Max-Age=43200; Secure");
    expect(await (await browser.call("auth/me")).json()).toEqual({ authenticated: true, csrfToken: browser.csrf });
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

  test("password hash alone grants access with the correct password", async () => {
    const { deps } = fixture();
    const passwordHash = await Bun.password.hash("test-passphrase", { algorithm: "bcrypt", cost: 4 });
    const server = new WebAdminServer({ ...config, authToken: undefined, passwordHash }, deps);
    server.start();
    disposers.push(() => server.stop());
    const browser = client("http://127.0.0.1:" + server.port);
    expect((await browser.login("wrong")).status).toBe(401);
    expect((await browser.login("test-passphrase")).status).toBe(200);
  });

  test("the fifth failure locks the client even when forwarding headers vary", async () => {
    const { deps } = fixture();
    const { base } = serve(deps);
    const browser = client(base);
    for (let n = 0; n < 5; n++) {
      const response = await browser.login("wrong-" + n, { "x-forwarded-for": "192.0.2." + n });
      expect(response.status).toBe(n < 4 ? 401 : 429);
    }
    const locked = await browser.login();
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(890);
    expect(await locked.json()).toMatchObject({ retryAfterSec: expect.any(Number) });
  });
});

describe("web admin management API", () => {
  test("overview uses real counts and per-model usage", async () => {
    const { deps, repos } = fixture();
    repos.usage.record({ slot: "chat", providerId: "gateway", modelId: "model", inputTokens: 45, outputTokens: 2, latencyMs: 310 });
    const browser = client(serve(deps).base);
    await browser.login();
    const data = await (await browser.call("overview")).json();
    expect(data).toMatchObject({
      polling: true, heartbeatAt: 123, uptimeSec: expect.any(Number), counts: { memories: 0 },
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
    expect(await (await browser.call("persona")).json()).toMatchObject({ persona: expect.any(String) });
    expect((await browser.call("persona", "PUT", { persona: "一只守时的鲸鱼" })).status).toBe(200);
    expect(await (await browser.call("persona")).json()).toEqual({ persona: "一只守时的鲸鱼" });
    const create = await browser.call("memories", "POST", { scopeKey: "global", fact: "全局规则", category: "rule", pinned: true });
    expect(create.status).toBe(201);
    const { id } = await create.json() as { id: number };
    expect((await browser.call("memories?scope=chat:-10", "POST", { fact: "群组偏好" })).status).toBe(201);
    expect(await (await browser.call("memories?scope=chat:-10")).json()).toMatchObject({ memories: [{ fact: "群组偏好" }] });
    expect((await browser.call("memories/" + id + "?scope=chat:-10", "DELETE")).status).toBe(404);
    const expiresAt = Date.now() + 100_000;
    expect((await browser.call("memories/" + id + "?scope=global", "PATCH", { pinned: false, expiresAt })).status).toBe(200);
    expect(await (await browser.call("memories?scope=global")).json()).toMatchObject({
      memories: [{ id, fact: "全局规则", category: "rule", pinned: false, expiresAt }],
    });
    expect((await browser.call("memories/" + id, "DELETE")).status).toBe(200);
    expect(repos.memories.get("global", id)).toBeNull();
  });

  test("chat ACL and optional summaries can be read and edited", async () => {
    const { deps, repos } = fixture();
    repos.settings.ensureChat(-10, "group", "测试群");
    const summary = { chatId: -10, threadId: 3, summary: "旧摘要", lastMsgId: 15, msgCount: 12, updatedAt: 10 };
    let removed = false;
    deps.repos = { ...repos, summaries: {
      list: () => removed ? [] : [summary],
      get: (chatId, threadId) => !removed && chatId === -10 && threadId === 3 ? summary : null,
      upsert: (next) => ({ ...next, updatedAt: 11 }),
      delete: (chatId, threadId) => { if (chatId === -10 && threadId === 3 && !removed) { removed = true; return true; } return false; },
    } };
    const browser = client(serve(deps).base);
    await browser.login();
    const acl = { scopeKey: "chat:-10", subject: "tg_admin", capabilities: ["chat"] };
    expect((await browser.call("acl", "PUT", acl)).status).toBe(200);
    expect(await (await browser.call("chats")).json()).toMatchObject({
      chats: [{ title: "测试群", scopeKey: "chat:-10" }], acl: [{ capabilities: ["chat"], subjectId: "tg_admin" }],
    });
    expect((await browser.call("acl", "DELETE", acl)).status).toBe(200);
    expect(await (await browser.call("summaries")).json()).toMatchObject({ editable: true, deletable: true, summaries: [summary] });
    expect((await browser.call("summaries", "PUT", { ...summary, summary: "过期编辑", updatedAt: 9 })).status).toBe(409);
    expect(await (await browser.call("summaries", "PUT", { ...summary, summary: "新摘要", lastMsgId: 0 })).json())
      .toMatchObject({ summary: "新摘要", lastMsgId: 15, msgCount: 12, updatedAt: 11 });
    expect((await browser.call("summaries", "DELETE", { chatId: -10, threadId: 3 })).status).toBe(200);
    expect((await browser.call("summaries", "DELETE", { chatId: -10, threadId: 3 })).status).toBe(404);
  });

  test("jobs list, run, toggle, and expose history and reset persisted state", async () => {
    const { deps, repos, runs } = fixture();
    const now = Date.now();
    const job = repos.jobs.create({
      title: "检测变化", scopeKey: "chat:-1", jobKind: "playbook", playbookId: "sample", cronExpr: null, runAt: now + 10_000,
      instructionPrompt: "", allowedTools: [], params: {}, targetChatId: -1, createdBy: OWNER_ID,
    });
    repos.taskStates.commitSuccess({
      jobId: job.id, playbookId: "sample", schemaVersion: 1, nextState: { count: 4 },
      lastSuccessfulRunAt: now, run: { startedAt: now, finishedAt: now, status: "success", summary: "完成", coverageGaps: [{ area: "测试" }] },
    });
    const browser = client(serve(deps).base);
    await browser.login();
    expect(await (await browser.call("jobs")).json()).toMatchObject({ jobs: [{ id: job.id, title: "检测变化" }] });
    const url = "jobs/" + job.id;
    expect(await (await browser.call("jobs")).json()).toMatchObject({ jobs: [{ enabled: true, effectiveStatus: "blocked", blockedReason: "template_unavailable", nextRunAt: null }] });
    for (const body of [{}, { dryRun: true }]) expect((await browser.call(url + "/run", "POST", body)).status).toBe(409);
    const registry = new PlaybookRegistry();
    registry.register({ ...githubSecurityWatch, id: "sample" }, "sample-plugin");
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
      title: "试跑", scopeKey: "chat:-1", jobKind: "playbook", playbookId: "demo", cronExpr: null, runAt: Date.now(),
      instructionPrompt: "", allowedTools: [], params: {}, targetChatId: -1, createdBy: OWNER_ID,
    });
    let delivered = 0;
    deps.playbooks = registry;
    deps.previewJob = createPlaybookPreview({
      registry, taskStates: repos.taskStates,
      port: {
        sendRichMarkdown: async () => { delivered++; return []; },
        sendHtml: async () => { delivered++; return []; },
        sendDocumentBuffer: async () => { delivered++; return 0; },
      },
      llm: new FakeLlm(() => ({ text: "hi" })), http: {} as ReadOnlyHttpClient,
      timeZone: "UTC", ownerId: OWNER_ID, log: silentLog,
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
    registry.register(githubSecurityWatch, "github-watch");
    deps.playbooks = registry;
    deps.timeZone = "UTC";
    const created: unknown[] = [];
    deps.jobs = { ...deps.jobs, create: (job) => { created.push(job); return repos.jobs.create(job); } };
    repos.settings.ensureChat(-100123, "supergroup", "测试群");
    const browser = client(serve(deps).base);
    await browser.login();

    const before = (await (await browser.call("playbooks")).json()) as { playbooks: Array<Record<string, any>> };
    expect(before.playbooks[0]).toMatchObject({ id: GITHUB_SECURITY_WATCH_ID, pluginId: "github-watch", registered: true, ready: true, defaultCron: "0 9 * * *" });
    expect(before.playbooks[0]!.fields.find((f: { key: string }) => f.key === "checks").choices)
      .toEqual(["issues-prs", "dependabot", "code-scanning", "secret-scanning", "notifications"]);
    const body = { playbookId: GITHUB_SECURITY_WATCH_ID, cron: "0 9 * * *", targetChatId: -100123, params: { owner: "octocat" } };
    expect((await browser.call("jobs", "POST", body)).status).toBe(201);

    deps.secrets.set({ name: "gh-ro", kind: "github_pat", value: "ghp_templateTestToken1234567890", allowedPlaybooks: [GITHUB_SECURITY_WATCH_ID] });
    const after = (await (await browser.call("playbooks")).json()) as { playbooks: Array<Record<string, any>> };
    expect(after.playbooks[0]).toMatchObject({ ready: true });
    expect(after.playbooks[0]!.secrets[0]).toMatchObject({ param: "secretName", candidates: ["gh-ro"] });

    expect((await browser.call("jobs", "POST", { ...body, cron: "* * * * *", params: { owner: "octocat", secretName: "gh-ro" } })).status).toBe(400);
    expect((await browser.call("jobs", "POST", { ...body, targetChatId: 42, params: { owner: "octocat", secretName: "gh-ro" } })).status).toBe(404);
    const ok = await browser.call("jobs", "POST", { ...body, params: { owner: "octocat", secretName: "gh-ro" } });
    expect(ok.status).toBe(201);
    const job = (await ok.json()) as { id: string };
    expect(repos.jobs.get(job.id)).toMatchObject({
      jobKind: "playbook", playbookId: GITHUB_SECURITY_WATCH_ID, scopeKey: "chat:-100123", targetChatId: -100123,
      createdBy: OWNER_ID, cronExpr: "0 9 * * *", params: { owner: "octocat", secretName: "gh-ro" },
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
    const delegated = repos.jobs.create({ ...beforePatch, createdBy: 7 });
    expect((await browser.call("jobs/" + delegated.id, "PATCH", { params: { owner: "octocat", secretName: "gh-ro" } })).status).toBe(400);
    expect((await browser.call("jobs/" + job.id, "PATCH", { params: { owner: "octocat", checks: ["other"] } })).status).toBe(400);
  });

  test("vault writes and lists only metadata", async () => {
    const { deps, repos } = fixture();
    const browser = client(serve(deps).base);
    await browser.login();
    const value = "my-private-vault-secret";
    const metadata = { name: "example-key", kind: "bearer", allowedPlaybooks: ["sample"] };
    const created = await browser.call("secrets", "POST", { ...metadata, value });
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ ...metadata, updatedAt: expect.any(Number) });
    expect(deps.secrets.configured).toBe(true);
    const ciphertext = repos.secrets.get(metadata.name)!.ciphertext;
    expect(ciphertext).not.toContain(value);
    const listed = await browser.call("secrets");
    expect(await listed.json()).toEqual({ configured: true, secrets: [{ ...metadata, updatedAt: expect.any(Number) }] });
    expect((await browser.call("secrets/example-key", "DELETE")).status).toBe(200);
    expect(repos.secrets.get(metadata.name)).toBeNull();
  });
});

test("Cordis mounts, reloads and disposes the listener and guards self-disable", async () => {
  const { deps } = fixture();
  const probe = Bun.serve({ port: 0, hostname: config.bind, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  const ctx = createKernel({ appConfig: {
    ...loadConfig({ TG_BOT_TOKEN: "123456:" + "z".repeat(30), OWNER_TG_ID: String(OWNER_ID) }),
    adminWeb: { ...config, port, enabled: true },
  } }, silentLog);
  ctx.provide("webAdminDeps", deps);
  const sample = definePlugin({
    id: "sample", name: "示例插件", description: "示例", defaultEnabled: false,
    configSchema: z.object({ message: z.string().default("默认") }), apply() {},
  });
  const manager = new PluginManager(ctx, [webAdminPlugin, sample], silentLog);
  deps.plugins = manager;
  const changes: unknown[] = [];
  deps.onPluginConfigChange = (id, enabled, cfg) => { changes.push({ id, enabled, cfg }); };
  disposers.push(() => manager.disposeAll());
  await manager.startDefaults();
  expect(manager.status()).toMatchObject([{ id: "web-admin", enabled: false }, { id: "sample", enabled: false }]);
  await manager.enable("web-admin");
  const base = "http://127.0.0.1:" + port;
  expect((await fetch(base)).status).toBe(200);
  const browser = client(base);
  await browser.login();
  expect((await browser.call("plugins/web-admin/toggle", "POST", { enabled: false })).status).toBe(409);
  expect((await browser.call("plugins/sample/config", "PUT", { config: { message: "新配置" } })).status).toBe(200);
  expect((await browser.call("plugins/sample/toggle", "POST", { enabled: false })).status).toBe(200);
  expect(await (await browser.call("plugins")).json()).toMatchObject({ plugins: [{ active: true }, { active: false }] });
  expect(changes).toEqual([
    { id: "sample", enabled: false, cfg: { message: "新配置" } },
    { id: "sample", enabled: false, cfg: { message: "新配置" } },
  ]);
  await manager.reload("web-admin");
  expect((await fetch(base)).status).toBe(200);
  expect((await browser.call("overview")).status).toBe(401);
  await browser.login();
  const closed = await browser.call("plugins/web-admin/toggle", "POST", { enabled: false, confirmSelfDisable: true });
  expect(closed.status).toBe(200);
  await expect(fetch(base)).rejects.toThrow();
  await manager.enable("web-admin");
  await manager.fiberOf("web-admin")!.dispose();
  await expect(fetch(base)).rejects.toThrow();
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
      ctx.effect(() => ctx.playbooks.register({ ...githubSecurityWatch, id: "ext-watch" }, "ext-demo"));
      if (cfg.fail) throw new Error("setup failed with ext-private-token-123");
    },
  });
  const manager = new PluginManager(createKernel({ playbooks: registry }, silentLog), [ext], silentLog);
  disposers.push(() => manager.disposeAll());
  deps.plugins = manager;
  const browser = client(serve(deps).base);
  await browser.login();

  expect(await (await browser.call("plugins")).json()).toEqual({ plugins: [{
    id: "ext-demo", name: "扩展示例", description: "示例扩展", kind: "extension", version: "1.2.0",
    contributes: { tools: [], playbooks: [], intervals: 0 }, enabled: false, active: false, config: {},
  }] });

  expect(await (await browser.call("playbooks")).json()).toEqual({ playbooks: [] });
  expect((await browser.call("plugins/absent/config", "PUT", { config: {} })).status).toBe(404);
  const saved = await browser.call("plugins/ext-demo/config", "PUT", { config: { limit: 7 } });
  expect(await saved.json()).toMatchObject({ enabled: false, active: false, config: { limit: 7 }, contributes: { playbooks: [] } });
  expect(repos.plugins.get("ext-demo")).toMatchObject({ enabled: false, config: { limit: 7 } });

  const invalid = await browser.call("plugins/ext-demo/config", "PUT", { config: { limit: 0 } });
  expect(invalid.status).toBe(400);
  expect((await invalid.json() as { error: string }).error).toStartWith("配置无效：limit:");

  const enabled = await browser.call("plugins/ext-demo/toggle", "POST", { enabled: true });
  expect(await enabled.json()).toMatchObject({ enabled: true, active: true, config: { limit: 7, fail: false } });

  expect(await (await browser.call("playbooks")).json()).toMatchObject({
    playbooks: [{ id: "ext-watch", plugin: "扩展示例", pluginId: "ext-demo", registered: true }],
  });

  const failed = await browser.call("plugins/ext-demo/config", "PUT", { config: { limit: 2, fail: true } });
  expect(failed.status).toBe(409);
  const message = (await failed.json() as { error: string }).error;
  expect(message).toStartWith("插件没有启动：setup failed with");
  expect(message).not.toContain("ext-private-token-123");
  expect(await (await browser.call("plugins")).json()).toMatchObject({
    plugins: [{ enabled: true, active: true, config: { limit: 7, fail: false } }],
  });
  expect(registry.get("ext-watch")?.pluginId).toBe("ext-demo");
  deps.onPluginConfigChange = () => { throw new Error("disk full"); };
  expect((await browser.call("plugins/ext-demo/toggle", "POST", { enabled: false })).status).toBe(409);
  expect(manager.status()[0]).toMatchObject({ enabled: true, active: true, contributes: { playbooks: ["ext-watch"] } });
  expect(manager.configOf("ext-demo")).toMatchObject({ limit: 7 });
  expect(repos.plugins.get("ext-demo")).toMatchObject({ enabled: true, config: { limit: 7 } });
});
