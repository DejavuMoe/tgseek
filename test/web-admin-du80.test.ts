import { afterEach, expect, setSystemTime, test } from "bun:test";
import { GoalEngine } from "../src/goals/engine";
import { containsRegisteredSecret, log } from "../src/logger";
import { PlaybookRegistry } from "../src/playbooks";
import { PluginScopes } from "../src/plugins/scopes";
import { PrivacyGuard } from "../src/privacy";
import { JobReviewer } from "../src/scheduler/review";
import { SecretsVault } from "../src/secrets/vault";
import { RuntimeSettings } from "../src/settings";
import { createToolExecutor } from "../src/tools";
import { WebAdminServer } from "../src/web-admin";
import { MAX_LOG_STREAMS } from "../src/web-admin/agent-routes";
import { embeddingStatusOf } from "../src/web-admin/kb-routes";
import { handleDevUpload } from "../src/web-admin/plugin-routes";
import { consumerRefusal, handleAdminApi, localDailyTrend, type WebAdminDeps } from "../src/web-admin/routes";
import { FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, makePort, makeServices, OWNER_ID, PLATFORM, silentLog, TEST_KEY, TEST_KEYS, toolCtx } from "./helpers";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  setSystemTime();
  while (cleanup.length) await cleanup.pop()!();
});

const scopeKey = GROUP_SCOPE;
const scope = encodeURIComponent(scopeKey);
const goal = { scopeKey, title: "Check", objective: "Report", cadenceMin: 30 };
const provider = { id: "gateway", protocol: "openai" as const, baseUrl: "https://example.test/v1", apiKey: "", extraHeaders: {}, enabled: true };
const model = { providerId: provider.id, modelId: "m", displayName: "M", protocol: null, baseUrl: null, supportsVision: null, enabled: true };
const info = { id: "m", name: "M", type: null, tools: null, free: null, training: null, limitedRegions: false, beta: false, apis: [],
  contextWindow: 8192, maxOutputTokens: 512, meta: { supportsTools: true, priceIn: 5 } };

function fixture() {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Group" });
  const { port } = makePort(repos);
  const services = makeServices(repos, port);
  const privacy = new PrivacyGuard({ log: silentLog, isOwnerDm: () => false, detectPublicIp: false });
  const { auth, owners, jobs, llm } = services;
  llm.cooldowns = () => [];
  const executor = createToolExecutor(silentLog);
  const common = { repos, auth, owners, services: () => services, log: silentLog };
  const goals = new GoalEngine({ ...common, port, privacy, executor, llm: new FakeLlm(() => ({})), timeZone: "UTC" });
  const runtimeSettings = new RuntimeSettings(repos.settings);
  const deps: WebAdminDeps = {
    repos, port, owners, jobs, llm, goals, runtimeSettings, playbooks: new PlaybookRegistry(),
    secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }), jobReview: new JobReviewer({ ...common, tools: executor }),
  };
  function api(path: string, method = "GET", data?: unknown, duringRead?: () => void) {
    const url = new URL("/api/" + path, "http://localhost");
    const req = new Request(url, { method, headers: data === undefined ? {} : { "content-type": "application/json" }, body: JSON.stringify(data) });
    if (duringRead) req.json = async () => { duringRead(); return data; };
    return handleAdminApi(req, url, deps);
  }
  return { repos, deps, goals, runtimeSettings, api, executor, services };
}

test("WA-01 refresh cannot recreate deleted rows or overwrite concurrent edits", async () => {
  const { repos: { providers }, deps, api } = fixture();
  providers.upsert(provider);
  providers.upsertModel(model);
  providers.upsertModel({ ...model, modelId: "gone" });
  deps.llm.listModelInfo = async () => {
    providers.deleteModel(provider.id, "gone");
    providers.upsertModel({ ...model, displayName: "Edited", enabled: false, contextWindow: 256, supportsTools: false });
    return [info, { ...info, id: "gone" }];
  };
  const saved = [{ displayName: "Edited", enabled: false, contextWindow: 256, maxOutputTokens: 512, supportsTools: false, priceIn: 5 }];
  expect(await (await api("providers/gateway/models")).json()).toMatchObject({ saved });
  expect(providers.listModels(provider.id)).toMatchObject(saved);
});

for (const change of ["delete", "url", "protocol"]) test("WA-01 ignores stale upstream after provider " + change, async () => {
  const { repos: { providers }, deps, api } = fixture();
  providers.upsert(provider);
  providers.upsertModel(model);
  deps.llm.listModelInfo = async () => {
    if (change === "delete") providers.delete(provider.id);
    else providers.upsert({ ...provider, ...(change === "url" ? { baseUrl: "https://other.test" } : { protocol: "anthropic" as const }) });
    return [info];
  };
  expect((await api("providers/gateway/models")).status).toBe(change === "delete" ? 404 : 409);
  if (change !== "delete") expect(providers.getModel(provider.id, "m")).toMatchObject({ contextWindow: null, priceIn: null });
});

test("WA-02 removing cadence clears a pending heartbeat even across pause, but keeps explicit reminders", async () => {
  const { goals, api } = fixture();
  const g = goals.create({ ...goal, byOwner: true, ownerId: "admin" });
  const patch = async (input: object) => {
    expect((await api("goals/" + g.id, "PATCH", input)).status).toBe(200);
    return goals.store.get(g.id)!.nextWakeAt;
  };
  expect(g.nextWakeAt).toBeGreaterThan(0);
  expect(await patch({ cadenceMin: 0 })).toBeNull();
  await patch({ cadenceMin: 30 });
  await patch({ status: "paused" });
  await patch({ cadenceMin: 0 });
  expect(await patch({ status: "active" })).toBeNull();
  await patch({ cadenceMin: 30 });
  expect(await patch({ cadenceMin: 0, nextWakeAt: 1234 })).toBe(1234);
  expect(await patch({ cadenceMin: 0 })).toBe(1234);
});

test("WA-02 goal_manage clears a heartbeat through the shared engine", async () => {
  const { goals, executor, services } = fixture();
  services.goals = goals;
  const g = goals.create({ ...goal, byOwner: true, ownerId: OWNER_ID });
  const args = { action: "update", goal_id: g.id, cadence_minutes: 0 };
  const result = await executor.execute({ id: "update", name: "goal_manage", argumentsJson: JSON.stringify(args) }, toolCtx(services, { scopeKey }));
  expect(result.isError).toBeFalsy();
  expect(goals.store.get(g.id)!.nextWakeAt).toBeNull();
});

test("WA-03 create and patch bound state by UTF-8 bytes without truncation", async () => {
  const { api, goals } = fixture();
  const stateMd = "中".repeat(5461) + "a";
  expect((await api("goals", "POST", { ...goal, stateMd })).status).toBe(201);
  const id = goals.store.list()[0]!.id;
  for (const method of ["POST", "PATCH"]) {
    const res = await api(method === "POST" ? "goals" : "goals/" + id, method, { ...(method === "POST" ? goal : {}), stateMd: stateMd + "b" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ field: "stateMd" });
  }
  expect(goals.store.list()).toMatchObject([{ stateMd }]);
});

test("WA-04 rejected and failed settings writes leave the live privacy set untouched", async () => {
  const { api, runtimeSettings, deps } = fixture();
  const label = "du80-test-label";
  runtimeSettings.update({ sandboxEnv: { LABEL: "prefix-" + label } });
  const put = (data: object) => api("settings", "PUT", data);
  expect((await put({ sensitiveValues: [label] })).status).toBe(400);
  expect(containsRegisteredSecret(label)).toBe(false);
  expect((await put({ defaultLocale: "en" })).status).toBe(200);
  deps.runtimeSettings = new RuntimeSettings({ get: () => null, set: () => { throw new Error("storage unavailable"); } });
  expect((await put({ sensitiveValues: [label] })).status).toBe(500);
  expect(containsRegisteredSecret(label)).toBe(false);
  deps.runtimeSettings = runtimeSettings;
  expect((await put({ sandboxEnv: {}, sensitiveValues: ["du80-persisted"] })).status).toBe(200);
  expect(containsRegisteredSecret("du80-persisted")).toBe(true);
  expect((await put({ sensitiveValues: [], sandboxEnv: { LABEL: "du80-persisted" } })).status).toBe(400);
});

test("WA-04 sensitive values match case-insensitively starting at six characters", () => {
  const { runtimeSettings } = fixture();
  runtimeSettings.update({ sandboxEnv: { LABEL: "prefix-du80xY" }, sensitiveValues: ["du80x"] });
  expect(runtimeSettings.update({ defaultLocale: "en" }).defaultLocale).toBe("en");
  expect(() => runtimeSettings.update({ sensitiveValues: ["DU80XY"] })).toThrow("sandboxEnv.LABEL");
});

test("WA-05 provider deletion lists every primary and fallback reference", async () => {
  const { repos: { providers }, api } = fixture();
  providers.upsert(provider);
  providers.upsert({ ...provider, id: "backup" });
  const slot = { providerId: provider.id, modelId: "m", temperature: 1, maxTokens: 1024, timeoutMs: 1000 };
  providers.assignSlot({ ...slot, slot: "chat", fallbacks: [{ providerId: "backup", modelId: "b" }] });
  const remove = () => api("providers/backup", "DELETE");
  expect((await remove()).status).toBe(409);
  providers.assignSlot({ ...slot, slot: "fast", providerId: "backup" });
  const res = await remove();
  expect(res.status).toBe(409);
  const text = await res.text();
  expect(text).toContain("chat");
  expect(text).toContain("fast");
});

test("WA-06 uninstall during body read cannot leave a scope decision", async () => {
  const { repos, deps, api } = fixture();
  repos.plugins.upsert("demo", true);
  deps.pluginScopes = new PluginScopes(repos.pluginScopes);
  deps.pluginEngine = { get: (id: string) => repos.plugins.get(id) } as unknown as WebAdminDeps["pluginEngine"];
  const res = await api("plugins/demo/scopes", "PUT", { scopeKey, enabled: false }, () => repos.plugins.delete("demo"));
  expect(res.status).toBe(404);
  expect(repos.pluginScopes.listFor("demo")).toEqual([]);
});

for (const [path, input] of [
  ["agent/persona/scopes/" + scope, { identity: "new" }],
  ["kb/chat?scope=" + scope, { kbAnswerMode: "strict" }],
  ["learning/chat?scope=" + scope, { learningEnabled: false }],
  ["chats/" + scope + "/rules", {}],
  ["chats/" + scope + "/context", { contextBudget: null }],
  ["chats/" + scope + "/conversation", { locale: "en" }],
  ["chats/" + scope + "/verification", { enabled: false }],
] as const) test("WA-07 purge during PUT " + path, async () => {
  const { deps, api, repos } = fixture();
  deps.kb = {} as NonNullable<WebAdminDeps["kb"]>;
  deps.learning = {} as NonNullable<WebAdminDeps["learning"]>;
  const res = await api(path, "PUT", input, () => repos.db.query("DELETE FROM chat_configs WHERE scope_key = ?").run(scopeKey));
  expect(res.status).toBe(404);
  expect(await res.json()).toMatchObject({ code: "CHAT_NOT_FOUND" });
});

test("WA-08 owner IDs round-trip through exactly one decode", async () => {
  const { repos, api } = fixture();
  repos.channels.create({ id: INSTANCE, platform: PLATFORM, pluginId: "channel-fake", name: "Main", enabled: true, config: {} });
  const userId = "alice+tag=1@example.com";
  expect((await api("owners", "POST", { instanceId: INSTANCE, userId })).status).toBe(201);
  const remove = (value: string) => api("owners/" + INSTANCE + "/" + value, "DELETE");
  expect((await remove("%zz")).status).toBe(400);
  expect((await remove(encodeURIComponent(encodeURIComponent(userId)))).status).toBe(400);
  expect((await remove(encodeURIComponent(userId))).status).toBe(200);
});

test("WA-09 drivers is reserved only on create", async () => {
  const { deps, api } = fixture();
  const channel = { id: "drivers", platform: PLATFORM, name: "Test" };
  deps.channelManager = { create: () => channel, get: () => channel } as unknown as WebAdminDeps["channelManager"];
  const res = await api("channels", "POST", channel);
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ field: "id" });
  expect(await (await api("channels/drivers/status")).json()).toEqual({ channel });
});

test("WA-10 plugin budget stays unchanged without an engine or live plugin", async () => {
  const { deps, api, repos } = fixture();
  repos.plugins.upsert("demo", true);
  const put = () => api("plugins/demo/llm-budget", "PUT", { tokens: 42 });
  expect((await put()).status).toBe(503);
  expect(repos.plugins.get("demo")!.llmDailyTokens).toBeNull();
  deps.pluginEngine = { get: () => null } as unknown as WebAdminDeps["pluginEngine"];
  expect((await put()).status).toBe(404);
  expect(repos.plugins.get("demo")!.llmDailyTokens).toBeNull();
});

test("WA-11 interleaved turns page by their last event", async () => {
  const { repos, api } = fixture();
  for (const [seq, turnId] of ["old", "A", "B", "B", "A"].entries()) {
    repos.sessionEvents.append({ scopeKey, turnId, seq, laneKey: turnId, callerId: turnId, kind: "user", content: turnId });
  }
  const path = "sessions?scope=" + scope + "&limit=2";
  expect(await (await api(path)).json()).toMatchObject({ turns: [{ turnId: "A" }, { turnId: "B" }], nextBefore: 4 });
  expect(await (await api(path + "&before=4")).json()).toMatchObject({ turns: [{ turnId: "old" }], nextBefore: null });
});

test("WA-12 full and paged job reviews reach the job after 200 disabled jobs", async () => {
  const { repos, api } = fixture();
  const input = { scopeKey, jobKind: "agent" as const, cronExpr: "0 9 * * *", runAt: null, instructionPrompt: "check", allowedTools: [], params: {}, createdBy: "admin" };
  for (let i = 0; i < 200; i++) repos.jobs.setEnabled(repos.jobs.create({ ...input, title: String(i) }).id, false);
  const last = repos.jobs.create({ ...input, title: "last" });
  repos.taskStates.recordOutcome({ jobId: last.id, startedAt: 1, finishedAt: 2, status: "failed", summary: "failed" });
  repos.db.query("UPDATE scheduled_jobs SET created_at = 1 WHERE id != ?").run(last.id);
  const all = await (await api("jobs/review")).json() as { reviews: { jobId: string }[] };
  expect(all.reviews).toHaveLength(201);
  expect(all.reviews.at(-1)).toMatchObject({ jobId: last.id, findings: expect.arrayContaining([expect.objectContaining({ code: "last_run_failed" })]) });
  const page = await (await api("jobs/review?limit=200", "POST")).json() as { reviews: unknown[]; nextCursor: string };
  expect(page).toMatchObject({ hasMore: true });
  expect(page.reviews).toEqual(all.reviews.slice(0, 200));
  expect(await (await api("jobs/review?limit=200&after=" + encodeURIComponent(page.nextCursor), "POST")).json())
    .toMatchObject({ reviews: [all.reviews[200]], hasMore: false, nextCursor: null });
});

test("WA-13 active and paused goals survive 500 newer historical goals", async () => {
  const { repos, goals, api } = fixture();
  const create = () => goals.create({ ...goal, byOwner: true, ownerId: "admin" });
  const active = create();
  const paused = goals.update(create().id, { status: "paused" });
  repos.db.run("UPDATE goals SET created_at = 1");
  for (let i = 0; i < 500; i++) goals.update(create().id, { status: "completed" });
  const result = await (await api("goals?scope=" + scope)).json() as { goals: { id: string }[] };
  expect(result.goals).toHaveLength(502);
  expect(result.goals.map(g => g.id)).toEqual(expect.arrayContaining([active.id, paused.id]));
});

test("WA-14 daily keys include both DST transition days exactly once", () => {
  for (const [now, dates] of [
    ["2026-03-09T00:30:00-04:00", ["2026-03-07", "2026-03-08", "2026-03-09"]],
    ["2026-11-01T23:30:00-05:00", ["2026-10-30", "2026-10-31", "2026-11-01"]],
  ] as const) expect(localDailyTrend([], Date.parse(now), "America/New_York", 3).map(d => d.date)).toEqual([...dates]);
});

test("WA-15 the rolling day includes both partial hours and all empty hours", async () => {
  const { repos, api } = fixture();
  const windowEnd = Date.parse("2026-03-09T12:30:00Z");
  const windowStart = windowEnd - 86_400_000;
  setSystemTime(new Date(windowEnd));
  for (const createdAt of [windowStart - 1, windowStart + 900_000, windowEnd - 1]) {
    repos.usage.record({ slot: "chat", providerId: "p", modelId: "m", createdAt });
  }
  const view = await (await api("overview")).json() as { usageTrendHourly: { calls: number }[] };
  expect(view).toMatchObject({ windowStart, windowEnd, usage24h: { calls: 2 } });
  expect(view.usageTrendHourly).toHaveLength(25);
  expect(view.usageTrendHourly[0]?.calls).toBe(1);
  expect(view.usageTrendHourly.reduce((n, row) => n + row.calls, 0)).toBe(2);
});

async function listener() {
  const w = fixture();
  const { repos, deps } = w;
  const password = "local test password";
  repos.adminAuth.beginSetup("unused");
  const passwordHash = await Bun.password.hash(password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 });
  repos.adminAuth.update({ username: "admin", passwordHash, bootstrapTokenHash: null, mustSetup: false });
  const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, deps, { ...repos, keys: TEST_KEYS });
  server.start();
  cleanup.push(() => server.stop());
  const base = "http://127.0.0.1:" + server.port + "/api/";
  const headers = new Headers({ "content-type": "application/json", connection: "close" });
  const call = (path: string, method: string, body?: unknown) => fetch(base + path, { method, headers, body: JSON.stringify(body) });
  const login = await call("auth/login", "POST", { username: "admin", password });
  headers.set("cookie", login.headers.get("set-cookie")!.split(";")[0]!);
  headers.set("x-csrf-token", (await login.json() as { csrfToken: string }).csrfToken);
  function respond(path: string, method: string, body?: string, timeout?: (seconds?: number) => void) {
    const url = new URL(base + path);
    const req = new Request(url, { method, headers, body });
    if (body !== undefined) req.headers.set("content-length", String(Buffer.byteLength(body)));
    return server.respond(req, url, "127.0.0.1", timeout);
  }
  return { ...w, call, respond };
}

test("WA-16 sync owns its timeout and job reviews receive the extended idle timeout", async () => {
  const { respond } = await listener();
  const results = [];
  for (const [method, path, body] of [
    ["POST", "kb-sources/1/run", "{}"],
    ["DELETE", "kb-sources/1"],
    ["GET", "jobs/review"],
    ["POST", "jobs/review", "{}"],
    ["GET", "kb-sources/1"],
  ] as const) {
    const timeoutsMs: number[] = [];
    const response = await respond(path, method, body, (seconds = 150) => timeoutsMs.push(seconds * 1000));
    results.push([`${method} ${path}`, timeoutsMs, response.status]);
  }
  expect(results).toEqual([
    ["POST kb-sources/1/run", [0], 503],
    ["DELETE kb-sources/1", [0], 503],
    ["GET jobs/review", [150_000], 200],
    ["POST jobs/review", [150_000], 200],
    ["GET kb-sources/1", [], 503],
  ]);
});

test("WA-16 real listener keeps manual sync and concurrent delete alive past 15 seconds", async () => {
  const { deps, call } = await listener();
  const runStarted = Promise.withResolvers<void>();
  const deleteStarted = Promise.withResolvers<void>();
  const wait = Promise.all([runStarted.promise, deleteStarted.promise]).then(() => Bun.sleep(20_000));
  deps.kbSync = {
    run: async () => { runStarted.resolve(); await wait; return { imported: 1 }; },
    get: () => ({ id: 1 }),
    remove: async () => { deleteStarted.resolve(); await wait; return { deleted: true }; },
  } as unknown as WebAdminDeps["kbSync"];
  const [run, remove] = await Promise.all([call("kb-sources/1/run", "POST"), call("kb-sources/1", "DELETE")]);
  expect(await run.json()).toMatchObject({ stats: { imported: 1 } });
  expect(await remove.json()).toMatchObject({ deleted: true });
}, 30_000);

test("WA-17 slow log readers release their slots and drain only a bounded queue", async () => {
  const { api } = fixture();
  const open = () => api("logs/stream");
  const readers = await Promise.all(Array.from({ length: MAX_LOG_STREAMS }, open));
  try {
    expect((await open()).status).toBe(429);
    for (let i = 0; i < 80; i++) log.warn("中".repeat(2048));
    const replay = await api("logs/stream?backlog=100");
    expect(replay.status).toBe(200);
    for (const response of [...readers, replay]) expect((await response.arrayBuffer()).byteLength).toBeLessThanOrEqual(256 * 1024);
  } finally {
    for (const response of readers) if (!response.bodyUsed) await response.body?.cancel();
  }
});

test("WA-18 full CJK summaries and persona layers fit only on their PUT routes", async () => {
  const { repos, call, respond } = await listener();
  const key = { scopeKey, threadId: "" };
  repos.summaries.upsert({ ...key, summary: "old", lastMsgId: "1", msgCount: 1 });
  const summary = "中".repeat(32000);
  const layer = "中".repeat(8000);
  const put = async (path: string, data: object) => {
    const res = await call(path, "PUT", data);
    await res.arrayBuffer();
    return res.status;
  };
  expect(await put("summaries", { ...key, summary })).toBe(200);
  expect(repos.summaries.get(scopeKey, "")?.summary).toBe(summary);
  for (const path of ["agent/persona", "agent/persona/scopes/" + scope]) {
    expect(await put(path, { identity: layer, rules: layer, ownerPrefs: layer })).toBe(200);
  }
  // Windows may reset an upload when Bun sends the 413 before reading the request body.
  expect((await respond("settings", "PUT", JSON.stringify({ summary }))).status).toBe(413);
  expect((await respond("summaries", "PUT", JSON.stringify({ summary: summary.repeat(2) }))).status).toBe(413);
});

test("WA-19 text and file manifests enforce the same byte limit on both upload paths", async () => {
  const { deps, repos, runtimeSettings, api } = fixture();
  runtimeSettings.update({ pluginDevMode: true });
  deps.pluginEngine = {} as NonNullable<WebAdminDeps["pluginEngine"]>;
  const { token } = await (await api("plugin-dev/token", "POST")).json() as { token: string };
  for (const extra of ["", "x"]) {
    const manifest = "中".repeat(87381) + "x" + extra;
    for (const part of [manifest, new Blob([manifest])]) {
      const form = new FormData();
      form.set("manifest", part);
      form.set("bundle", new Blob(["x"]));
      for (const dev of [false, true]) {
        const url = new URL(dev ? "/api/dev/plugins/upload" : "/api/plugins/upload", "http://localhost");
        const req = new Request(url, { method: "POST", body: form, headers: { authorization: "Bearer " + token } });
        const res = dev ? await handleDevUpload(req, { repos, engine: deps.pluginEngine, devMode: () => true }) : await handleAdminApi(req, url, deps);
        expect(res.status).toBe(extra ? 413 : 400);
      }
    }
  }
});

test("WA-20 moderation rejects invalid limits and cursors", async () => {
  const { api } = fixture();
  const path = "chats/" + scope + "/moderation?";
  expect((await api(path + "limit=1&before=2")).status).toBe(200);
  for (const key of ["limit", "before"]) {
    for (const value of ["1.5", "abc", "-1", "0", ""]) expect((await api(path + key + "=" + value)).status).toBe(400);
  }
});

test("W0-4 the embedding slot is reported with the reason no model serves it (DEF-01)", () => {
  const { repos } = fixture();
  const none = { state: "unconfigured" as const, model: null, coolingUntil: null };
  expect(embeddingStatusOf({ repos })).toEqual(none);
  repos.providers.upsert(provider);
  repos.providers.upsertModel({ ...model, modelId: "embed" });
  repos.providers.assignSlot({ slot: "embedding", providerId: provider.id, modelId: "embed", temperature: 1, maxTokens: 1024, timeoutMs: 1000 });
  const until = Date.now() + 60_000;
  // A model in use is ready, named from the index key (a backup may be the one serving).
  expect(embeddingStatusOf({ repos, embeddingModel: () => JSON.stringify(["backup", "openai", "hash", "embed-2"]) })).toEqual({ state: "ready", model: "backup/embed-2", coolingUntil: null });
  expect(embeddingStatusOf({ repos, embeddingModel: () => "opaque" })).toEqual({ state: "ready", model: "gateway/embed", coolingUntil: null });
  // None in use: resting after a failure, with the time it is asked again; a rest that is over or another model's says nothing.
  expect(embeddingStatusOf({ repos, cooldowns: () => [{ target: "gateway/embed", until }] })).toEqual({ state: "cooling", model: "gateway/embed", coolingUntil: until });
  expect(embeddingStatusOf({ repos, cooldowns: () => [{ target: "gateway/embed", until: Date.now() - 1 }, { target: "gateway/m", until }] })).toEqual(none);
  repos.providers.upsert({ ...provider, enabled: false });
  expect(embeddingStatusOf({ repos, cooldowns: () => [{ target: "gateway/embed", until }] })).toEqual({ state: "provider_disabled", model: "gateway/embed", coolingUntil: null });
  // The gateway's own account wins, and only its three fields are passed on.
  const own = { state: "cooling" as const, model: "x/y", coolingUntil: 5, apiKey: "never" };
  expect(embeddingStatusOf({ repos, embeddingStatus: () => own })).toEqual({ state: "cooling", model: "x/y", coolingUntil: 5 });
});

test("W0-4 a page of lessons carries the whole count of each kind (DEF-03)", async () => {
  const { repos, deps, api } = fixture();
  deps.learning = {} as NonNullable<WebAdminDeps["learning"]>;
  const add = (kind: "global" | "tool", subject: string, text: string) => repos.lessons.add({ kind, scopeKey: "global", subject, text, origin: "owner", source: "turn" }).lesson;
  for (let i = 0; i < 5; i++) add("global", "", "Global lesson number " + i);
  add("tool", "web_search", "Search with the product's full name");
  const retired = add("tool", "web_search", "Quote the query exactly");
  repos.lessons.retire(retired.id, "removed");
  const counts = async (query: string) => (await (await api("learning/lessons?scope=global" + query)).json() as { lessons: unknown[]; kindCounts: Record<string, number>; nextBefore: number | null });
  const whole = { global: 5, chat: 0, member: 0, tool: 1, skill: 0 };
  // The newest two are shown; the count is of all six, on every page and under a kind filter.
  const first = await counts("&limit=2");
  expect(first.lessons).toHaveLength(2);
  expect(first.kindCounts).toEqual(whole);
  expect((await counts("&limit=2&before=" + first.nextBefore)).kindCounts).toEqual(whole);
  expect((await counts("&kind=tool")).kindCounts).toEqual(whole);
  expect((await counts("")).kindCounts).toEqual(whole);
  expect((await counts("&retired=1")).kindCounts).toEqual({ global: 0, chat: 0, member: 0, tool: 1, skill: 0 });
});

test("W0-4 a vault grant is called refused only from what this installation approved, never from a marketplace listing (OPS-03)", async () => {
  const { repos, deps, api } = fixture();
  const secrets = deps.secrets as SecretsVault;
  // reader and any run and are approved for this kind (by name, by `*`); broken is installed and approved for it but
  // failed to load, so it is not among the running; quiet runs and is approved for no secret kind.
  repos.plugins.upsert("reader", true, {}, { permissions: { secrets: ["api_key"] } });
  repos.plugins.upsert("any", true, {}, { permissions: { secrets: ["*"] } });
  repos.plugins.upsert("broken", true, {}, { permissions: { secrets: ["api_key"] } });
  repos.plugins.upsert("quiet", true, {}, { permissions: { tools: ["quiet_tool"] } });
  const running = (id: string, tools: string[] = []) => ({ id, name: id, kind: "extension", contributes: { tools }, templateIds: [] });
  deps.plugins = { status: () => [running("reader", ["reader_tool"]), running("any"), running("quiet", ["quiet_tool"])] } as unknown as WebAdminDeps["plugins"];
  // The listing says none of them reads a secret: remote text that decides nothing about an installed plugin.
  const listed = (id: string) => ({ id, name: "Listed " + id, permissions: { secrets: [] } });
  deps.marketplace = { cachedItems: () => ["reader", "any", "broken", "remote"].map(listed) } as unknown as WebAdminDeps["marketplace"];
  const granted = ["plugin:reader", "tool:reader_tool", "plugin:any", "plugin:broken", "plugin:quiet", "tool:quiet_tool", "*"];
  secrets.set({ name: "key", kind: "api_key", value: "fixture-value-for-key", allowedConsumers: granted });

  // The console marks a refusal from these kinds: the broken plugin gets none from the listing, an uninstalled one keeps its own.
  const { consumers } = await (await api("secrets/consumers")).json() as { consumers: Array<{ id: string; installed?: boolean; kinds?: string[] }> };
  const shown = (id: string) => consumers.find((consumer) => consumer.id === id);
  expect(shown("plugin:reader")).toMatchObject({ installed: true, kinds: ["api_key"] });
  expect(shown("plugin:quiet")).toMatchObject({ installed: true, kinds: [] });
  expect(shown("plugin:broken")).toBeUndefined();
  expect(shown("plugin:remote")).toMatchObject({ installed: false, kinds: [] });

  const prune = async (refused: string[]) => (await (await api("secrets/key/prune", "POST", { refused })).json() as { removed: string[] }).removed;
  // Naming a consumer removes nothing while its approved kinds cover this secret, running or not; `*` and a name that is not granted neither.
  expect(await prune(["plugin:reader", "tool:reader_tool", "plugin:any", "plugin:broken", "*", "plugin:remote"])).toEqual([]);
  expect(secrets.list()[0]!.allowedConsumers).toEqual(granted);
  expect(await prune(granted)).toEqual(["plugin:quiet", "tool:quiet_tool"]);
  expect(secrets.list()[0]!.allowedConsumers).toEqual(["plugin:reader", "tool:reader_tool", "plugin:any", "plugin:broken", "*"]);
  expect(secrets.resolveForPlugin("key", "broken").value).toBe("fixture-value-for-key");

  // A channel instance is judged by the kinds of its loaded driver; without one nothing is said.
  repos.channels.create({ id: "tg-main", pluginId: "driver-on", platform: "fake-a", name: "Main", enabled: true, config: {} });
  repos.channels.create({ id: "tg-idle", pluginId: "driver-off", platform: "fake-b", name: "Idle", enabled: true, config: {} });
  deps.channelDrivers = { list: () => [{ pluginId: "driver-on", secretKinds: ["bot_token"] }] } as unknown as WebAdminDeps["channelDrivers"];
  const refuses = consumerRefusal(deps);
  expect(refuses("channel:tg-main", "api_key")).toBe(true);
  expect(["channel:tg-main"].filter((consumer) => refuses(consumer, "bot_token"))).toEqual([]);
  expect(["channel:tg-idle", "channel:unknown", "plugin:remote", "mcp:files", "template:anything", "*"].filter((consumer) => refuses(consumer, "api_key"))).toEqual([]);
});

test("W0-4 the vault clean-up refuses a malformed list of names and still takes no body (OPS-03)", async () => {
  const { deps } = fixture();
  const secrets = deps.secrets as SecretsVault;
  secrets.set({ name: "key", kind: "api_key", value: "fixture-value-for-key", allowedConsumers: ["*", "template:gone"] });
  const send = (body: string | undefined, type?: string) => {
    const url = new URL("/api/secrets/key/prune", "http://localhost");
    return handleAdminApi(new Request(url, { method: "POST", headers: type ? { "content-type": type } : {}, body }), url, deps);
  };
  const json = "application/json";
  for (const body of ['{"refused":"plugin:demo"}', '{"refused":[""]}', '{"refused":[7]}', '{"refused":["*"],"all":true}', '["plugin:demo"]', "{not json",
    JSON.stringify({ refused: Array.from({ length: 101 }, (_, i) => "plugin:p" + i) })]) {
    expect((await send(body, json)).status, body.slice(0, 40)).toBe(400);
  }
  // A body that is not announced as JSON is not read as one.
  expect((await send('{"refused":["*"]}', "text/plain")).status).toBe(415);
  expect((await send('{"refused":["*"]}')).status).toBe(415);
  expect(secrets.list()[0]!.allowedConsumers).toEqual(["*", "template:gone"]);
  // As many names as a secret may list are accepted, and an empty body means none, whatever its headers say.
  const full = await send(JSON.stringify({ refused: Array.from({ length: 100 }, (_, i) => "plugin:p" + i) }), json);
  expect(await full.json()).toMatchObject({ removed: ["template:gone"] });
  for (const type of [json, "text/plain", undefined]) {
    const empty = await send(undefined, type);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toMatchObject({ removed: [], secret: { allowedConsumers: ["*"] } });
  }
  expect((await send("  \n", json)).status).toBe(200);
});

test("W0-4 a global learning entry names its person only when one name fits (DEF-08)", async () => {
  const { repos, deps, api } = fixture();
  deps.learning = {} as NonNullable<WebAdminDeps["learning"]>;
  repos.channels.create({ id: "first", pluginId: "channel-fake", platform: "fake-a", name: "First", enabled: true, config: {} });
  repos.channels.create({ id: "second", pluginId: "channel-fake", platform: "fake-b", name: "Second", enabled: true, config: {} });
  const know = (platform: string, userId: string, displayName: string) => repos.acl.upsertUser({ platform, userId, displayName, isBot: false });
  know("fake-a", "42", "Ann");
  know("fake-a", "43", "Bob");
  know("fake-b", "43", "Robert");
  know("fake-a", "44", "Cy");
  know("fake-b", "44", "Cy");
  const entry = { kind: "lesson" as const, action: "add" as const, origin: "owner" as const, source: "turn" as const, summary: "x", status: "applied" as const };
  // Recorded first, listed last: a scope that names no instance, from the same id as a global entry.
  repos.learningEvents.record({ ...entry, scopeKey: "nowhere", originUserId: "42" });
  for (const originUserId of ["45", "44", "43", "42"]) repos.learningEvents.record({ ...entry, scopeKey: "global", originUserId });
  const { events } = await (await api("learning/events")).json() as { events: Array<{ scopeKey: string; originUserId: string; originName: string | null }> };
  expect(events.map((event) => [event.scopeKey, event.originUserId, event.originName])).toEqual([
    // One name on one platform, or the same name on both, is the person; two names or none say nothing.
    ["global", "42", "Ann"], ["global", "43", null], ["global", "44", "Cy"], ["global", "45", null],
    // The name found for a global entry is not handed to a scope the console cannot place.
    ["nowhere", "42", null],
  ]);
});
