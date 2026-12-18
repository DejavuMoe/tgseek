import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InboundImage } from "../src/channels/types";
import { APP_REVISION, APP_VERSION } from "../src/config";
import { openDatabase } from "../src/db/client";
import { migrate } from "../src/db/migrations";
import { createRepos, type Repos } from "../src/db/repo";
import { collectInboundImages, imageMime, MAX_IMAGE_BYTES, MAX_IMAGES_PER_TURN } from "../src/llm/media";
import { callerKeyOf } from "../src/llm/budget";
import { PROVIDER_PRESETS } from "../src/llm/presets";
import { LlmRegistry } from "../src/llm/registry";
import { Logger, redact, registerSecret, setLogSink } from "../src/logger";
import { Runner } from "../src/scheduler/runner";
import { SecretsVault } from "../src/secrets/vault";
import { createToolExecutor } from "../src/tools";
import { ToolExecutor } from "../src/tools/executor";
import { createSecretManageTool } from "../src/tools/secrets";
import type { ToolContext } from "../src/tools/types";
import { KeyedSerialQueue, TaskTracker } from "../src/util/tasks";
import { inQuietHours } from "../src/util/time";
import { addOwner, freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, logLines, makePort, makeServices, OWNER_DM, OWNER_ID, PLATFORM, silentLog, TEST_KEY, toolCtx } from "./helpers";

const DAY = 86_400_000;

describe("logger", () => {
  test("redacts registered secrets and credential shapes", () => {
    registerSecret("super-secret-value");
    expect(redact("key=super-secret-value")).toBe("key=<redacted>");
    expect(redact(`token 123456:${"x".repeat(35)}`)).toBe("token <redacted:bot-token>");
    expect(redact(`https://api.example/bot123456789:${"x".repeat(34)}-/getMe`)).toBe("https://api.example/bot<redacted:bot-token>/getMe");
    expect(redact("Authorization: Bearer abcdefghijklmnop")).toBe("Authorization: Bearer <redacted>");
    expect(redact("sk-ant-api03-abcdefghijklmnopqrstu")).toBe("<redacted:api-key>");
    // Text bound for a chat uses the caller's mask instead of the log marker.
    expect(redact("key=super-secret-value", "[x]")).toBe("key=[x]");
  });

  test("writes JSON lines with bindings, and secrets never reach the sink", () => {
    const lines: string[] = [];
    setLogSink((l) => lines.push(l));
    try {
      new Logger({ mod: "x" }).info("hello", { n: 1, err: new Error("boom"), note: "uses super-secret-value" });
    } finally {
      setLogSink((l) => logLines.push(l));
    }
    const parsed = JSON.parse(lines[0]!);
    expect(parsed).toMatchObject({ level: "info", msg: "hello", mod: "x", n: 1, err: { message: "boom" } });
    expect(lines[0]).not.toContain("super-secret-value");
  });
});

describe("quiet hours", () => {
  const at = (hhmm: string) => Date.parse(`2026-12-07T${hhmm}:00+08:00`);
  test("handles windows that wrap past midnight", () => {
    const q = { enabled: true, start: "23:00", end: "07:00" };
    expect(inQuietHours(q, at("23:30"), "Asia/Shanghai")).toBe(true);
    expect(inQuietHours(q, at("03:00"), "Asia/Shanghai")).toBe(true);
    expect(inQuietHours(q, at("07:00"), "Asia/Shanghai")).toBe(false);
    expect(inQuietHours(q, at("12:00"), "Asia/Shanghai")).toBe(false);
    expect(inQuietHours({ ...q, enabled: false }, at("03:00"), "Asia/Shanghai")).toBe(false);
    // The same instant is outside the window in another zone.
    expect(inQuietHours(q, at("03:00"), "UTC")).toBe(false);
    expect(inQuietHours({ enabled: true, start: "nope", end: "07:00" }, at("03:00"), "Asia/Shanghai")).toBe(false);
  });
});

describe("runner housekeeping", () => {
  const runnerFor = (repos: Repos) =>
    new Runner({ repos, verification: { expireDue: async () => 0 }, pool: { refill: () => undefined }, timeZone: "Asia/Shanghai", log: silentLog });

  test("prunes only drafts resolved more than 90 days ago", () => {
    const repos = freshRepos();
    using _db = repos.db;
    const now = Date.now() + 100 * DAY;
    const draft = () => repos.skillDrafts.create({ skillId: "example", action: "update", content: "test", scopes: [] });
    const pending = draft();
    const approved = draft();
    const rejected = draft();
    const recent = draft();
    repos.skillDrafts.resolve(approved.id, "approved");
    repos.skillDrafts.resolve(rejected.id, "rejected");
    repos.skillDrafts.resolve(recent.id, "approved");
    repos.db.query("UPDATE skill_drafts SET resolved_at = ? WHERE id = ?").run(now - 90 * DAY, recent.id);

    expect(runnerFor(repos).housekeeping(now)).toBe(true);
    expect(repos.skillDrafts.get(approved.id)).toBeNull();
    expect(repos.skillDrafts.get(rejected.id)).toBeNull();
    expect(repos.skillDrafts.get(pending.id)?.status).toBe("pending");
    expect(repos.skillDrafts.get(recent.id)?.status).toBe("approved");
  });

  test("draft pruning failure still allows pairing cleanup and daily completion", () => {
    const repos = freshRepos();
    using _db = repos.db;
    const prune = spyOn(repos.skillDrafts, "pruneResolved").mockImplementation(() => { throw new Error("drafts unavailable"); });
    const pairing = spyOn(repos.pairingCodes, "purgeExpired");
    try {
      expect(runnerFor(repos).housekeeping()).toBe(true);
      expect(prune).toHaveBeenCalledTimes(1);
      expect(pairing).toHaveBeenCalledTimes(1);
      expect(repos.settings.get("last_housekeeping_date")).not.toBeNull();
    } finally {
      prune.mockRestore();
      pairing.mockRestore();
    }
  });

  test("repeated starts and stops run one refill per active period", () => {
    const repos = freshRepos();
    using _db = repos.db;
    let refills = 0;
    const runner = new Runner({
      repos, verification: { expireDue: async () => 0 }, pool: { refill: () => refills++ }, timeZone: "UTC", log: silentLog,
    });
    try {
      runner.start();
      runner.start();
      expect(refills).toBe(1);
      runner.stop();
      runner.stop();
      runner.start();
      expect(refills).toBe(2);
    } finally {
      runner.stop();
    }
  });

  test("runs once per local day after 04:00 and purges old messages, usage and playbook runs", () => {
    const repos = freshRepos();
    using _db = repos.db;
    const runner = runnerFor(repos);
    const now = Date.parse("2026-12-07T05:00:00+08:00");
    const message = (messageId: string, content: string, createdAt: number) =>
      repos.messages.upsert({ scopeKey: GROUP_SCOPE, messageId, senderId: "1", senderName: "a", replyToId: null, kind: "text", content, createdAt });
    message("1", "old", now - 31 * DAY);
    message("2", "new", now - 1000);
    const usage = { slot: "chat", providerId: "p", modelId: "m" };
    repos.usage.record({ ...usage, createdAt: now - 31 * DAY });
    repos.usage.record({ ...usage, createdAt: now - DAY });
    const { id: jobId } = repos.jobs.create({
      title: "t", scopeKey: OWNER_DM, jobKind: "playbook", playbookId: "http-json-watch", cronExpr: "0 9 * * *", runAt: null,
      instructionPrompt: "", allowedTools: [], params: {}, createdBy: OWNER_ID,
    });
    repos.taskStates.recordSkipped({ jobId, startedAt: now - 91 * DAY, finishedAt: now - 91 * DAY, summary: "old" });
    repos.taskStates.recordSkipped({ jobId, startedAt: now - 89 * DAY, finishedAt: now - 89 * DAY, summary: "recent" });

    expect(runner.housekeeping(now)).toBe(true);
    expect(repos.messages.countByScope(GROUP_SCOPE)).toBe(1);
    expect(repos.usage.summarize(0).calls).toBe(1);
    expect(repos.taskStates.listRuns(jobId).map((r) => r.summary)).toEqual(["recent"]);
    expect(runner.housekeeping(now + 3_600_000)).toBe(false);
    // Next day, before 04:00: wait.
    expect(runner.housekeeping(Date.parse("2026-12-08T02:00:00+08:00"))).toBe(false);
    expect(runner.housekeeping(Date.parse("2026-12-08T04:10:00+08:00"))).toBe(true);
  });

  test("expired admin sessions, action tokens and pairing codes go with it, and the WAL is checkpointed", () => {
    const dir = mkdtempSync(join(tmpdir(), "tgseek-housekeeping-"));
    try {
      const db = openDatabase(join(dir, "tgseek.sqlite"));
      migrate(db);
      const repos = createRepos(db);
      const now = Date.parse("2026-12-07T05:00:00+08:00");
      const sql: string[] = [];
      const run = spyOn(repos.db, "run");
      try {
        expect(runnerFor(repos).housekeeping(now)).toBe(true);
        for (const call of run.mock.calls) sql.push(String(call[0]));
      } finally {
        run.mockRestore();
      }
      expect(sql.some((s) => s.includes("wal_checkpoint(PASSIVE)"))).toBe(true);
      expect(repos.settings.get("last_housekeeping_date")).toBe("2026-12-07");
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a failing sweep is logged, not thrown, and does not block the next one", async () => {
    const repos = freshRepos();
    using _db = repos.db;
    let calls = 0;
    const runner = new Runner({
      repos,
      verification: {
        expireDue: async () => {
          calls++;
          if (calls === 1) throw new Error("channel down");
          return 2;
        },
      },
      pool: { refill: () => undefined },
      timeZone: "Asia/Shanghai",
      log: silentLog,
    });
    await runner.sweep();
    await runner.sweep();
    expect(calls).toBe(2);
  });
});

describe("task utilities", () => {
  test("serial queue runs per key in order and bounds depth", async () => {
    const q = new KeyedSerialQueue(2);
    const order: number[] = [];
    const slow = (n: number) => async () => {
      await Bun.sleep(5);
      order.push(n);
    };
    const a = q.enqueue("k", slow(1));
    const b = q.enqueue("k", slow(2));
    expect(q.enqueue("k", slow(3))).toBeNull();
    // Another key is not held back.
    const other = q.enqueue("other", slow(9));
    expect(other).not.toBeNull();
    await Promise.all([a, b, other]);
    expect(order.filter((n) => n !== 9)).toEqual([1, 2]);
    expect(q.depth("k")).toBe(0);
  });

  test("a failed task does not stall the tasks queued behind it", async () => {
    const q = new KeyedSerialQueue(3);
    const order: string[] = [];
    const failing = q.enqueue("k", async () => {
      order.push("first");
      throw new Error("boom");
    });
    const next = q.enqueue("k", async () => {
      order.push("second");
    });
    await expect(failing).rejects.toThrow("boom");
    await next;
    expect(order).toEqual(["first", "second"]);
  });

  test("tracker drains and refuses new work afterwards", async () => {
    const t = new TaskTracker();
    let done = false;
    const errors: unknown[] = [];
    t.spawn(async () => {
      await Bun.sleep(10);
      done = true;
    });
    t.spawn(async () => {
      throw new Error("background failure");
    }, (err) => errors.push(err));
    expect(await t.drain(1000)).toBe(true);
    expect(done).toBe(true);
    expect(errors).toHaveLength(1);
    expect(t.spawn(async () => undefined)).toBe(false);
    // A task that outlives the deadline is reported, not awaited forever.
    const slow = new TaskTracker();
    slow.spawn(() => Bun.sleep(200));
    expect(await slow.drain(10)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Usage accounting

describe("usage accounting", () => {
  test("UsageRepo summarizes by slot and provider/model and keeps the cutoff timestamp", () => {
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
      calls: 4,
      failures: 1,
      fallbackCalls: 1,
      inputTokens: 15,
      outputTokens: 9,
      cachedTokens: 4,
      bySlot: [{ slot: "chat", calls: 3 }, { slot: "digest", calls: 1 }],
      byModel: [{ providerId: "a", modelId: "m", calls: 2 }, { providerId: "b", modelId: "m", calls: 2 }],
    });
    expect(repos.usage.purgeOlderThan(10)).toBe(1);
    expect(repos.usage.summarize(0).calls).toBe(4);
  });

  test("a usage-recording failure leaves both inference success and provider errors intact", async () => {
    const repos = freshRepos();
    using _db = repos.db;
    let status = 200;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ choices: [{ message: { content: "ok" } }] }, { status }) });
    try {
      const provider = repos.providers.upsert({ id: "mock", protocol: "openai", baseUrl: server.url.href, enabled: true, apiKey: "mock-secret", extraHeaders: {} });
      const registry = new LlmRegistry(repos, silentLog);
      const target = { provider, modelId: "m", temperature: 0, maxTokens: 100, timeoutMs: 5000 };
      const generate = () => registry.generateWith(target, { purpose: "chat", sessionKey: "test", messages: [{ role: "user", content: "hi" }] });
      expect((await generate()).text).toBe("ok");
      expect(repos.usage.summarize(0)).toMatchObject({ calls: 1, failures: 0 });
      repos.db.run("DROP TABLE usage_events");
      expect((await generate()).text).toBe("ok");
      status = 401;
      await expect(generate()).rejects.toThrow("HTTP 401");
    } finally {
      server.stop(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Owner-DM system tools

function systemWorld(repos: Repos = freshRepos(), over: Parameters<typeof makeServices>[2] = {}) {
  const { port, channels } = makePort(repos);
  const executor = createToolExecutor(silentLog);
  const services = makeServices(repos, port, { channels, tools: executor, llm: new LlmRegistry(repos, silentLog), ...over });
  const ownerDm = toolCtx(services);
  const execute = (name: string, args: object, ctx: ToolContext = ownerDm) => executor.execute({ id: "c", name, argumentsJson: JSON.stringify(args) }, ctx);
  return { repos, executor, services, ownerDm, execute, channels };
}

describe("sys_verify_questions", () => {
  test("an owner reads the library, asks for more and rotates, in their direct chat or a group; nobody else sees the tool", async () => {
    const calls: unknown[][] = [];
    const state = { locale: "zh-CN" as const, size: 3, target: 30, modelReady: true, pausedUntil: 0 };
    const verifyPool = {
      status: () => [state],
      generate: (locale: string, count: number, payer?: unknown) => { calls.push(["generate", locale, count, payer]); return { ...state, target: 35 }; },
      rotate: (locale: string, count: number, payer?: unknown) => { calls.push(["rotate", locale, count, payer]); return { ...state, size: 1, removed: 2 }; },
    };
    const repos = freshRepos();
    addOwner(repos);
    const world = systemWorld(repos, { verifyPool });
    // Only in a live turn of the owner's own.
    const live = (ctx: ToolContext): ToolContext => ({ ...ctx, turn: { triggerMessageId: "1" } });
    const ownerDm = live(world.ownerDm);
    expect(JSON.parse((await world.execute("sys_verify_questions", { action: "status" }, ownerDm)).content)).toEqual({ libraries: [state] });
    expect(JSON.parse((await world.execute("sys_verify_questions", { action: "generate", count: 5 }, ownerDm)).content)).toMatchObject({ ok: true, target: 35, writing: 32 });
    expect(JSON.parse((await world.execute("sys_verify_questions", { action: "rotate", count: 2, language: "zh-CN" }, ownerDm)).content)).toMatchObject({ ok: true, removed: 2, writing: 29 });
    const dmPayer = { scopeKey: OWNER_DM, callerKey: callerKeyOf(INSTANCE, OWNER_ID) };
    expect(calls).toEqual([["generate", "zh-CN", 5, dmPayer], ["rotate", "zh-CN", 2, dmPayer]]);
    expect((await world.execute("sys_verify_questions", { action: "generate" }, ownerDm)).isError).toBe(true);
    expect((await world.execute("sys_verify_questions", { action: "generate", count: 51 }, ownerDm)).isError).toBe(true);
    // The owner in a group gets counts, never a question, and the questions are paid as if asked in their direct chat (DU-93).
    const ownerInGroup = live(toolCtx(world.services, { scopeKey: GROUP_SCOPE }));
    expect(world.executor.visibleNames(ownerInGroup)).toContain("sys_verify_questions");
    expect(JSON.parse((await world.execute("sys_verify_questions", { action: "status" }, ownerInGroup)).content)).toEqual({ libraries: [state] });
    await world.execute("sys_verify_questions", { action: "generate", count: 3 }, ownerInGroup);
    expect(calls[2]).toEqual(["generate", "zh-CN", 3, dmPayer]);
    // No guard model: nothing could be written, and rotating would only empty the library.
    state.modelReady = false;
    expect((await world.execute("sys_verify_questions", { action: "rotate", count: 2 }, ownerDm)).isError).toBe(true);
    expect(calls).toHaveLength(3);
    // A moderator in the group never gets it.
    const inGroup = live(toolCtx(world.services, { scopeKey: GROUP_SCOPE, callerId: "2000", caps: ["chat", "mod"] }));
    expect(world.executor.visibleNames(inGroup)).not.toContain("sys_verify_questions");
    expect((await world.execute("sys_verify_questions", { action: "status" }, inGroup)).isError).toBe(true);
    // Not even one handed every capability: the tool also asks whether the caller is an owner, when offered and when run.
    const notOwner = live(toolCtx(world.services, { scopeKey: GROUP_SCOPE, callerId: "2000", caps: ["chat", "mod", "system"], isOwner: false }));
    expect(world.executor.visibleNames(notOwner)).not.toContain("sys_verify_questions");
    expect((await world.execute("sys_verify_questions", { action: "status" }, notOwner)).isError).toBe(true);
    // An owner's scheduled job, goal wakeup or background task does not get it, nor does a call without a turn.
    for (const auto of [{ job: { id: "j", title: "t" } }, { goalId: "g" }, { backgroundTaskId: "b" }]) {
      const ctx = { ...ownerInGroup, ...auto };
      expect(world.executor.visibleNames(ctx)).not.toContain("sys_verify_questions");
      expect((await world.execute("sys_verify_questions", { action: "status" }, ctx)).isError).toBe(true);
    }
    expect(world.executor.visibleNames(world.ownerDm)).not.toContain("sys_verify_questions");
    expect(world.executor.visibleNames(live(toolCtx(systemWorld(repos).services)))).not.toContain("sys_verify_questions");
  });
});

describe("sys_status", () => {
  test("is owner-DM only and reports runtime, disk usage, counts, channels and both usage windows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tgseek-status-"));
    try {
      const db = openDatabase(join(dir, "tgseek.sqlite"));
      migrate(db);
      const repos = createRepos(db);
      addOwner(repos);
      const now = Date.now();
      const startedAt = now - 120_000;
      const w = systemWorld(repos);
      const world = systemWorld(repos, { runtimeInfo: { startedAt, channels: () => w.channels.health() } });
      repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: OWNER_ID, chatType: "private", title: "owner" });
      repos.verifications.put({
        scopeKey: GROUP_SCOPE, userId: "2", mode: "member", promptRef: { instanceId: INSTANCE, chatId: GROUP_ID, messageId: "3" },
        correctIdx: 0, attemptsLeft: 1, expiresAt: now + DAY,
      });
      const event = { slot: "chat", providerId: "p", modelId: "m" };
      repos.usage.record({ ...event, inputTokens: 4, cachedTokens: 2, createdAt: now - 1000 });
      repos.usage.record({ ...event, ok: false, isFallback: true, createdAt: now - 2 * DAY });
      repos.usage.record({ ...event, createdAt: now - 9 * DAY });

      const reply = await world.execute("sys_status", {});
      expect(reply.isError).toBe(false);
      const status = JSON.parse(reply.content);
      expect(status).toMatchObject({
        version: APP_VERSION,
        revision: APP_REVISION,
        startedAt,
        db: { chats: 1, messages: 0, memories: 0, enabledJobs: 0, disabledJobs: 0, pendingVerifications: 1 },
        llm: { slots: [], fallback: { backups: [], primariesCoolingDown: [] } },
        usage24h: { calls: 1, failures: 0, fallbackCalls: 0, inputTokens: 4, outputTokens: 0, cachedTokens: 2, bySlot: [{ slot: "chat", calls: 1 }] },
        usage7d: { calls: 2, failures: 1, fallbackCalls: 1 },
        channels: { ok: true, running: 1, total: 1, channels: [{ instanceId: INSTANCE, platform: PLATFORM, running: true }] },
      });
      expect(status.uptimeSec).toBeGreaterThanOrEqual(120);
      expect(status.memoryMb.rss).toBeGreaterThan(0);
      expect(status.db.sizeKb).toBeGreaterThan(0);

      // Not in a group, not for another person's DM, and not for an owner outside their DM.
      const inGroup = toolCtx(world.services, { scopeKey: GROUP_SCOPE });
      expect((await world.execute("sys_status", {}, inGroup)).isError).toBe(true);
      expect((await world.execute("sys_status", {}, { ...world.ownerDm, isOwnerDm: false })).isError).toBe(true);
      const stranger = toolCtx(world.services, { callerId: "7", caps: ["chat", "mod", "task", "acl", "system"] });
      expect(stranger.isOwnerDm).toBe(false);
      expect((await world.execute("sys_status", {}, stranger)).isError).toBe(true);
      expect(world.executor.visibleNames(stranger)).not.toContain("sys_status");
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("with no channel connected it still answers", async () => {
    const w = systemWorld();
    const status = JSON.parse((await w.execute("sys_status", {})).content);
    expect(status.channels).toBeNull();
    expect(status.db.sizeKb).toBeNull(); // in-memory database
  });
});

describe("sys_provider_upsert", () => {
  test("applies the preset defaults, supports local keys, and accepts overrides", async () => {
    const w = systemWorld();
    using _db = w.repos.db;
    expect(Object.keys(PROVIDER_PRESETS).length).toBeGreaterThanOrEqual(10);
    for (const [id, preset] of Object.entries(PROVIDER_PRESETS)) {
      expect(preset.id).toBe(id);
      expect(preset.name.length).toBeGreaterThan(0);
      expect(preset.note.length).toBeGreaterThan(0);
      const saved = await w.execute("sys_provider_upsert", { id, preset: id, apiKey: preset.requiresApiKey ? "test-cloud-key" : undefined });
      expect(saved.isError).toBe(false);
      // The key comes back masked, never in full.
      expect(saved.content).not.toContain("test-cloud-key");
      expect(w.repos.providers.get(id)).toMatchObject({ baseUrl: preset.baseUrl, protocol: preset.protocol });
    }
    expect(w.repos.providers.get("ollama")?.apiKey).toBe("ollama");
    expect((await w.execute("sys_provider_upsert", { id: "local", preset: "ollama", apiKey: "local", baseUrl: "http://localhost:8888/v1" })).isError).toBe(false);
    expect(w.repos.providers.get("local")).toMatchObject({ apiKey: "local", baseUrl: "http://localhost:8888/v1" });
    expect((await w.execute("sys_provider_upsert", { id: "other", preset: "openai", apiKey: "short" })).isError).toBe(true);
    expect((await w.execute("sys_provider_upsert", { id: "other", preset: "openai" })).isError).toBe(true);
    expect((await w.execute("sys_provider_upsert", { id: "go-anthropic", preset: "opencode-go", protocol: "anthropic", apiKey: "test-cloud-key" })).isError).toBe(false);
    expect(w.repos.providers.get("go-anthropic")?.baseUrl).toEndWith("/inference/go/anthropic");
    const listed = await w.execute("sys_provider_list", {});
    expect(listed.isError).toBe(false);
    expect(listed.content).not.toContain("test-cloud-key");
    // A member of a group can neither see nor run it.
    const member = toolCtx(w.services, { callerId: "7", scopeKey: GROUP_SCOPE, caps: ["chat", "mod", "task", "acl"] });
    expect((await w.execute("sys_provider_upsert", { id: "evil", preset: "openai", apiKey: "attacker-key-1" }, member)).isError).toBe(true);
    expect(w.repos.providers.get("evil")).toBeNull();
  });
});

describe("sys_secret_manage", () => {
  const input = { name: "github-token", kind: "bearer_token", value: "fixture-secret-value-123", allowedConsumers: ["template:github-security-watch"] };

  test("enforces the owner DM and returns only write outcomes or metadata", async () => {
    const repos = freshRepos();
    using _db = repos.db;
    const vault = new SecretsVault(repos.secrets, { key: TEST_KEY });
    const tool = createSecretManageTool(vault);
    const executor = new ToolExecutor([tool], silentLog);
    const services = makeServices(repos, makePort(repos).port);
    const ctx = toolCtx(services);
    const run = (args: object, context: ToolContext = ctx) => executor.execute({ id: "call", name: tool.name, argumentsJson: JSON.stringify(args) }, context);
    const set = { action: "set", ...input };
    expect(executor.getVisibleTools(ctx)).toHaveLength(1);
    expect((await run(set, { ...ctx, isOwnerDm: false })).isError).toBe(true);
    expect((await run(set, toolCtx(services, { scopeKey: GROUP_SCOPE }))).isError).toBe(true);
    expect((await run(set, { ...ctx, caller: { ...ctx.caller, caps: new Set() } })).isError).toBe(true);
    expect((await run(set, { ...ctx, job: { id: "job", title: "Watch" } })).isError).toBe(true);
    expect((await run(set, toolCtx(services, { callerId: "7", caps: ["chat", "mod", "task", "acl", "system"] }))).isError).toBe(true);
    expect(vault.list()).toEqual([]);

    const saved = await run(set);
    expect(saved.isError).toBe(false);
    expect(saved.content).not.toContain(input.value);
    const meta = JSON.parse(saved.content);
    expect(meta).toMatchObject({ name: input.name, kind: input.kind, allowedConsumers: input.allowedConsumers });
    expect(JSON.stringify(repos.secrets.list())).not.toContain(input.value);
    const listed = await run({ action: "list" });
    expect(JSON.parse(listed.content)).toEqual([meta]);
    expect(listed.content).not.toContain(input.value);
    // A consumer outside the known kinds is refused as a tool error.
    expect((await run({ ...set, name: "other-token", allowedConsumers: ["everything"] })).isError).toBe(true);
    expect(JSON.parse((await run({ action: "delete", name: input.name })).content)).toEqual({ deleted: true });
    expect(vault.list()).toEqual([]);
  });

  test("without a master key nothing can be stored", async () => {
    const repos = freshRepos();
    using _db = repos.db;
    const tool = createSecretManageTool(new SecretsVault(repos.secrets));
    const executor = new ToolExecutor([tool], silentLog);
    const ctx = toolCtx(makeServices(repos, makePort(repos).port));
    const out = await executor.execute({ id: "call", name: tool.name, argumentsJson: JSON.stringify({ action: "set", ...input }) }, ctx);
    expect(out.isError).toBe(true);
    expect(repos.secrets.list()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Inbound images

const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4);
const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2);
const webp = new Uint8Array([...Buffer.from("RIFF"), 0, 0, 0, 0, ...Buffer.from("WEBP"), 1, 2]);

function image(mime: string, bytes: Uint8Array, over: Partial<InboundImage> = {}): InboundImage & { loads: number } {
  const img = {
    mime,
    loads: 0,
    async load() {
      img.loads++;
      return bytes;
    },
    ...over,
  };
  return img;
}

describe("inbound images", () => {
  test.each([
    ["image/jpeg", jpeg],
    ["image/png", png],
    ["image/webp", webp],
  ] as const)("accepts %s validated by its signature", async (mime, bytes) => {
    expect(imageMime(bytes)).toBe(mime);
    expect(await collectInboundImages([image(mime, bytes)], { supportsVision: true })).toEqual({
      images: [{ type: "image", mimeType: mime, base64: Buffer.from(bytes).toString("base64") }],
      notes: [],
    });
    const spoofed = await collectInboundImages([image(mime, new TextEncoder().encode("<html>"))], { supportsVision: true });
    expect(spoofed).toEqual({ images: [], notes: ["[note: an image does not match its declared format and was skipped]"] });
  });

  test("a text-only model gets one note and nothing is downloaded", async () => {
    const candidates = [image("image/jpeg", jpeg), image("image/png", png)];
    expect(await collectInboundImages(candidates, { supportsVision: false })).toEqual({
      images: [],
      notes: ["[note: the message carries an image, but the current chat model has no vision, so the image cannot be seen]"],
    });
    expect(candidates.map((c) => c.loads)).toEqual([0, 0]);
    expect(await collectInboundImages([], { supportsVision: false })).toEqual({ images: [], notes: [] });
  });

  test("at most eight images per turn", async () => {
    expect(MAX_IMAGES_PER_TURN).toBe(8);
    const candidates = Array.from({ length: 11 }, () => image("image/jpeg", jpeg));
    const result = await collectInboundImages(candidates, { supportsVision: true });
    expect(result.images).toHaveLength(8);
    expect(candidates.map((c) => c.loads)).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0]);
  });

  test("oversized and unsupported attachments are skipped before any download", async () => {
    const big = image("image/png", png, { size: MAX_IMAGE_BYTES + 1 });
    const pdf = image("application/pdf", png);
    expect(await collectInboundImages([big, pdf], { supportsVision: true })).toEqual({
      images: [],
      notes: ["[note: an image is larger than 4 MB and was skipped]", "[note: an attachment has an unsupported format and was skipped]"],
    });
    expect([big.loads, pdf.loads]).toEqual([0, 0]);
    // The platform under-reported the size: the bytes themselves are measured too.
    const lying = image("image/jpeg", new Uint8Array(MAX_IMAGE_BYTES + 1), { size: 10 });
    expect(await collectInboundImages([lying], { supportsVision: true })).toEqual({ images: [], notes: ["[note: an image is larger than 4 MB and was skipped]"] });
  });

  test("a mismatched signature or a failed download becomes a note; the others still load", async () => {
    const mismatch = image("image/jpeg", png);
    const failing = image("image/jpeg", jpeg, {
      load: async () => {
        throw new Error("HTTP 500");
      },
    });
    const good = image("image/png", png);
    const result = await collectInboundImages([mismatch, failing, good], { supportsVision: true });
    expect(result.notes).toEqual(["[note: an image does not match its declared format and was skipped]", "[note: an image could not be downloaded and was skipped]"]);
    expect(result.images).toEqual([{ type: "image", mimeType: "image/png", base64: Buffer.from(png).toString("base64") }]);
  });

  test("each download gets a 15-second deadline", async () => {
    const abort = new AbortController();
    const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(abort.signal);
    try {
      let seen: AbortSignal | undefined;
      const stalled = image("image/jpeg", jpeg, {
        load: (signal) =>
          new Promise<Uint8Array>((_resolve, reject) => {
            seen = signal;
            signal?.addEventListener("abort", () => reject(new Error("aborted")));
            queueMicrotask(() => abort.abort());
          }),
      });
      const result = await collectInboundImages([stalled], { supportsVision: true });
      expect(timeout).toHaveBeenCalledWith(15_000);
      expect(seen).toBe(abort.signal);
      expect(result).toEqual({ images: [], notes: ["[note: an image could not be downloaded and was skipped]"] });
    } finally {
      timeout.mockRestore();
    }
  });
});
