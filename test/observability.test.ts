import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_REVISION, APP_VERSION } from "../src/config";
import { openDatabase } from "../src/db/client";
import { LATEST_SCHEMA_VERSION, MIGRATIONS, migrate } from "../src/db/migrations";
import { createRepos } from "../src/db/repo";
import { PROVIDER_PRESETS } from "../src/llm/presets";
import { LlmRegistry } from "../src/llm/registry";
import { HEARTBEAT_FILE, MESSAGE_RETENTION_MS, Runner } from "../src/scheduler/runner";
import { CAPABILITIES, scopeForChat } from "../src/scope";
import { createToolExecutor } from "../src/tools";
import type { ToolContext, ToolServices } from "../src/tools/types";
import { freshRepos, logLines, makePort, makeServices, OWNER_ID, silentLog } from "./helpers";

const DAY = 86_400_000;

test("v2 and v4 upgrade to usage events without changing seeded state", () => {
  for (const version of [2, 4]) {
    using db = openDatabase(":memory:");
    for (const migration of MIGRATIONS.slice(0, version)) db.run(migration.sql);
    db.run(`PRAGMA user_version = ${version}`);
    const repos = createRepos(db);
    repos.settings.set("keep", "value");
    expect(migrate(db)).toEqual({ from: version, to: LATEST_SCHEMA_VERSION });
    expect(repos.settings.get("keep")).toBe("value");
    expect(repos.usage.summarize(0)).toMatchObject({ calls: 0, failures: 0, fallbackCalls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 });
  }
});

test("UsageRepo summarizes by slot and provider/model and retains the cutoff timestamp", () => {
  const repos = freshRepos();
  using _db = repos.db;
  const main = { providerId: "a", modelId: "m", slot: "chat" };
  const spare = { providerId: "b", modelId: "m", slot: "chat" };
  repos.usage.record({ ...main, createdAt: 9, inputTokens: 99 });
  repos.usage.record({ ...main, createdAt: 10, inputTokens: 12, outputTokens: 6, cachedTokens: 4 });
  repos.usage.record({ ...main, createdAt: 11, ok: false });
  repos.usage.record({ ...spare, createdAt: 12, isFallback: true, outputTokens: 3 });
  repos.usage.record({ ...spare, slot: "digest", createdAt: 13, inputTokens: 3 });
  expect(repos.usage.summarize(10)).toMatchObject({
    calls: 4, failures: 1, fallbackCalls: 1, inputTokens: 15, outputTokens: 9, cachedTokens: 4,
    bySlot: [{ slot: "chat", calls: 3 }, { slot: "digest", calls: 1 }],
    byModel: [{ providerId: "a", modelId: "m", calls: 2 }, { providerId: "b", modelId: "m", calls: 2 }],
  });
  expect(repos.usage.purgeOlderThan(10)).toBe(1);
  expect(repos.usage.summarize(0).calls).toBe(4);
});

test("recording failure leaves both inference success and provider errors intact", async () => {
  const repos = freshRepos();
  using _db = repos.db;
  let status = 200;
  const server = Bun.serve({ port: 0, fetch: () => Response.json({ choices: [{ message: { content: "ok" } }] }, { status }) });
  try {
    const provider = repos.providers.upsert({
      id: "mock", protocol: "openai", baseUrl: server.url.href, enabled: true, apiKey: "mock-secret", extraHeaders: {},
    });
    const registry = new LlmRegistry(repos, silentLog);
    const target = { provider, modelId: "m", temperature: 0, maxTokens: 100, timeoutMs: 1000 };
    repos.db.run("DROP TABLE usage_events");
    const generate = () => registry.generateWith(target, { sessionKey: "test", messages: [{ role: "user", content: "hi" }] });
    expect((await generate()).text).toBe("ok");
    status = 401;
    await expect(generate()).rejects.toThrow("HTTP 401");
  } finally {
    server.stop(true);
  }
});

test("Runner gates heartbeats on health, purges usage, and performs a passive checkpoint", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tgseek-runner-"));
  try {
    using db = openDatabase(join(dir, "test.sqlite"));
    migrate(db);
    const repos = createRepos(db);
    let healthy = false;
    const deps = {
      repos, dataDir: dir, timeZone: "UTC", log: silentLog,
      verification: { expireDue: async () => 0 }, pool: { refill: () => {} },
    };
    const runner = new Runner({ ...deps, isHealthy: () => healthy });
    const file = () => Bun.file(join(dir, HEARTBEAT_FILE));
    await runner.heartbeat();
    expect(await file().exists()).toBe(false);
    expect(logLines.at(-1)).toContain("heartbeat skipped");
    healthy = true;
    await runner.heartbeat();
    expect(Number(await file().text())).toBeGreaterThan(0);
    healthy = false;
    await Bun.write(file(), "old");
    await runner.heartbeat();
    expect(await file().text()).toBe("old");
    await new Runner(deps).heartbeat();
    expect(Number(await file().text())).toBeGreaterThan(0);

    const now = Date.UTC(2026, 0, 1, 5);
    const event = { slot: "chat", providerId: "p", modelId: "m" };
    repos.usage.record({ ...event, createdAt: now - MESSAGE_RETENTION_MS - 1 });
    repos.usage.record({ ...event, createdAt: now - MESSAGE_RETENTION_MS });
    repos.memories.save({ scopeKey: "chat:-1", targetUserId: null, fact: "过期活动", createdBy: 1, expiresAt: now - 1000 });
    repos.memories.save({ scopeKey: "chat:-1", targetUserId: null, fact: "未来活动", createdBy: 1, expiresAt: now + DAY });
    const run = spyOn(db, "run");
    try {
      expect(runner.housekeeping(now)).toBe(true);
      expect(repos.usage.summarize(0).calls).toBe(1);
      expect(repos.memories.listFiltered("chat:-1", { includeExpired: true }).map((m) => m.fact)).toEqual(["未来活动"]);
      expect(run).toHaveBeenCalledWith("PRAGMA wal_checkpoint(PASSIVE);");
      expect(runner.housekeeping(now)).toBe(false);
    } finally {
      run.mockRestore();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function systemTools(repos = freshRepos(), over: Partial<ToolServices> = {}) {
  const llm = new LlmRegistry(repos, silentLog);
  const services = makeServices(repos, makePort(repos).port, { llm, ...over });
  const ctx: ToolContext = {
    caller: { id: OWNER_ID, displayName: "owner", isOwner: true, caps: new Set(CAPABILITIES) },
    scope: scopeForChat({ id: OWNER_ID, type: "private" }),
    isOwnerDm: true, chatTitle: "", services, log: silentLog,
  };
  const executor = createToolExecutor(silentLog);
  return {
    repos,
    ctx,
    execute: (name: string, args: Record<string, unknown>, context = ctx) =>
      executor.execute({ id: "t", name, argumentsJson: JSON.stringify(args) }, context),
  };
}

test("provider upsert applies the preset defaults, supports local keys, and accepts overrides", async () => {
  const { repos, execute } = systemTools();
  using _db = repos.db;
  expect(Object.keys(PROVIDER_PRESETS)).toHaveLength(10);
  for (const [id, preset] of Object.entries(PROVIDER_PRESETS)) {
    expect(preset.id).toBe(id);
    expect(preset.name.length).toBeGreaterThan(0);
    expect(preset.note.length).toBeGreaterThan(0);
    expect((await execute("sys_provider_upsert", { id, preset: id, apiKey: preset.requiresApiKey ? "test-cloud-key" : undefined })).isError).toBe(false);
    expect(repos.providers.get(id)).toMatchObject({ baseUrl: preset.baseUrl, protocol: preset.protocol });
  }
  expect(repos.providers.get("ollama")?.apiKey).toBe("ollama");
  expect((await execute("sys_provider_upsert", { id: "local", preset: "ollama", apiKey: "local", baseUrl: "http://localhost:8888/v1" })).isError).toBe(false);
  expect(repos.providers.get("local")).toMatchObject({ apiKey: "local", baseUrl: "http://localhost:8888/v1" });
  expect((await execute("sys_provider_upsert", { id: "other", preset: "openai", apiKey: "short" })).isError).toBe(true);
  expect((await execute("sys_provider_upsert", { id: "other", preset: "openai" })).isError).toBe(true);
  expect((await execute("sys_provider_upsert", {
    id: "go-anthropic", preset: "opencode-go", protocol: "anthropic", apiKey: "test-cloud-key",
  })).isError).toBe(false);
  expect(repos.providers.get("go-anthropic")?.baseUrl).toEndWith("/inference/go/anthropic");
});

test("sys_status is owner-DM only and reports runtime, disk usage, counts, and both usage windows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tgseek-status-"));
  try {
    using db = openDatabase(join(dir, "test.sqlite"));
    migrate(db);
    const repos = createRepos(db);
    const now = Date.now();
    const startedAt = now - 120_000;
    let polling = true;
    const { execute, ctx } = systemTools(repos, { runtimeInfo: { startedAt, isPolling: () => polling } });
    repos.settings.ensureChat(OWNER_ID, "private", "owner");
    repos.verifications.put({ chatId: 1, userId: 2, mode: "member", promptChatId: 1, promptMsgId: 3, correctIdx: 0, attemptsLeft: 1, expiresAt: now + DAY });
    const event = { slot: "chat", providerId: "p", modelId: "m" };
    repos.usage.record({ ...event, inputTokens: 4, cachedTokens: 2, createdAt: now - 1000 });
    repos.usage.record({ ...event, ok: false, isFallback: true, createdAt: now - 2 * DAY });
    repos.usage.record({ ...event, createdAt: now - 9 * DAY });
    const reply = await execute("sys_status", {});
    expect(reply.isError).toBe(false);
    const status = JSON.parse(reply.content);
    expect(status).toMatchObject({
      version: APP_VERSION, revision: APP_REVISION, startedAt, polling: true,
      db: { chats: 1, messages: 0, memories: 0, enabledJobs: 0, disabledJobs: 0, pendingVerifications: 1 },
      llm: { slots: [], fallback: { backups: [], primariesCoolingDown: [] } },
      usage24h: { calls: 1, failures: 0, fallbackCalls: 0, inputTokens: 4, outputTokens: 0, cachedTokens: 2, bySlot: [{ slot: "chat", calls: 1 }] },
      usage7d: { calls: 2, failures: 1, fallbackCalls: 1 },
    });
    expect(status.uptimeSec).toBeGreaterThanOrEqual(120);
    expect(status.memoryMb.rss).toBeGreaterThan(0);
    expect(status.db.sizeKb).toBeGreaterThan(0);
    polling = false;
    expect(JSON.parse((await execute("sys_status", {})).content).polling).toBe(false);
    expect((await execute("sys_status", {}, { ...ctx, isOwnerDm: false })).isError).toBe(true);
    expect((await execute("sys_status", {}, {
      ...ctx, isOwnerDm: false, scope: scopeForChat({ id: -1001, type: "supergroup" }),
    })).isError).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
