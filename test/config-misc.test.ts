import { describe, expect, test } from "bun:test";
import { ConfigError, loadConfig, OPENCODE_GO_BASE_URLS, seedDefaults } from "../src/config";
import { MODEL_SLOTS } from "../src/db/repo/providers";
import { DEFAULT_PERSONA, LEGACY_DEFAULT_PERSONAS } from "../src/llm/prompts";
import { Logger, redact, registerSecret, setLogSink } from "../src/logger";
import { Runner } from "../src/scheduler/runner";
import { inQuietHours } from "../src/util/time";
import { KeyedSerialQueue, TaskTracker } from "../src/util/tasks";
import { freshRepos, logLines, silentLog } from "./helpers";

const TOKEN = `123456789:${"A".repeat(35)}`;

describe("config", () => {
  test("parses env with defaults", () => {
    const cfg = loadConfig({ TG_BOT_TOKEN: TOKEN, OWNER_TG_ID: "42", OPENCODE_GO_API_KEY: "k", OPENCODE_GO_DEFAULT_MODEL: "m", OPENCODE_GO_BASE_URL: "" });
    expect(cfg.ownerId).toBe(42);
    expect(cfg.dataDir).toBe("/data");
    expect(cfg.timeZone).toBe("Asia/Shanghai");
    expect(cfg.seed.protocol).toBe("openai");
    expect(cfg.seed.baseUrl).toBe(OPENCODE_GO_BASE_URLS.openai);
    const anth = loadConfig({ TG_BOT_TOKEN: TOKEN, OWNER_TG_ID: "42", OPENCODE_GO_PROTOCOL: "anthropic" });
    expect(anth.seed.baseUrl).toBe("https://opencode.ai/inference/go/anthropic");
  });

  test("generic env overrides legacy values and seeds the selected provider", () => {
    const cfg = loadConfig({
      TG_BOT_TOKEN: TOKEN, OWNER_TG_ID: "1",
      OPENCODE_GO_API_KEY: "legacy-key", OPENCODE_GO_DEFAULT_MODEL: "legacy-model",
      OPENCODE_GO_PROTOCOL: "anthropic", OPENCODE_GO_BASE_URL: "https://old.example",
      LLM_PROVIDER_ID: "custom", LLM_PROTOCOL: "openai-responses", LLM_BASE_URL: "https://new.example/v1",
      LLM_API_KEY: "new-key", LLM_DEFAULT_MODEL: "new-model", RATE_LIMIT_CHAT_PER_MIN: "0",
    });
    expect(cfg.seed).toEqual({ providerId: "custom", protocol: "openai-responses", baseUrl: "https://new.example/v1", apiKey: "new-key", model: "new-model" });
    expect(cfg.rateLimit).toEqual({ chatPerMin: 0, userPerMin: 8 });
    const repos = freshRepos();
    seedDefaults(repos, cfg, silentLog);
    expect(repos.providers.get("custom")?.protocol).toBe("openai-responses");
    expect(repos.providers.listSlots().map(({ providerId, modelId }) => [providerId, modelId])).toEqual(
      MODEL_SLOTS.map(() => ["custom", "new-model"]),
    );
    repos.db.close();
  });

  test("presets provide cold-start defaults, including keyless local providers", () => {
    const env = { TG_BOT_TOKEN: TOKEN, OWNER_TG_ID: "1", OPENCODE_GO_DEFAULT_MODEL: "local-model" };
    const local = loadConfig({ ...env, LLM_PRESET: "ollama" });
    expect(local.seed).toEqual({ providerId: "ollama", protocol: "openai", baseUrl: "http://localhost:11434/v1", apiKey: "ollama", model: "local-model" });
    expect(local.rateLimit).toEqual({ chatPerMin: 20, userPerMin: 8 });
    const go = loadConfig({ ...env, LLM_PRESET: "opencode-go", LLM_PROTOCOL: "anthropic", OPENCODE_GO_API_KEY: "legacy" });
    expect(go.seed).toMatchObject({ protocol: "anthropic", baseUrl: OPENCODE_GO_BASE_URLS.anthropic, apiKey: "legacy" });
    expect(() => loadConfig({ ...env, LLM_PRESET: "unknown" })).toThrow("LLM_PRESET");
    expect(() => loadConfig({ ...env, RATE_LIMIT_USER_PER_MIN: "-1" })).toThrow("RATE_LIMIT_USER_PER_MIN");
    expect(() => loadConfig({ ...env, RATE_LIMIT_CHAT_PER_MIN: "1.5" })).toThrow("RATE_LIMIT_CHAT_PER_MIN");
  });

  test("rejects invalid env with readable errors", () => {
    expect(() => loadConfig({ TG_BOT_TOKEN: "bad", OWNER_TG_ID: "x" })).toThrow(ConfigError);
    expect(() => loadConfig({ TG_BOT_TOKEN: TOKEN, OWNER_TG_ID: "1", TZ: "Mars/Base" })).toThrow("TZ");
    expect(() => loadConfig({ TG_BOT_TOKEN: TOKEN, OWNER_TG_ID: "1", WEB_PROXY: "socks4://h:1" })).toThrow(ConfigError);
    expect(() => loadConfig({ TG_BOT_TOKEN: TOKEN, OWNER_TG_ID: "1", DETECT_PUBLIC_IP: "maybe" })).toThrow("DETECT_PUBLIC_IP");
    expect(() => loadConfig({ TG_BOT_TOKEN: TOKEN, OWNER_TG_ID: "1", WEB_DIRECT_ACCESS: "everyone" })).toThrow("WEB_DIRECT_ACCESS");
  });

  test("web proxy and privacy settings", () => {
    const plain = loadConfig({ TG_BOT_TOKEN: TOKEN, OWNER_TG_ID: "1" });
    expect(plain.web).toEqual({ proxy: undefined, directAccess: "owner" });
    expect(plain.privacy).toEqual({ sensitiveValues: [], detectPublicIp: true });
    const cfg = loadConfig({
      TG_BOT_TOKEN: TOKEN,
      OWNER_TG_ID: "1",
      WEB_PROXY: "socks5h://warpsocks:1080",
      WEB_DIRECT_ACCESS: "none",
      SENSITIVE_VALUES: " 203.0.113.9 , vps.example.org ,, ",
      DETECT_PUBLIC_IP: "off",
    });
    expect(cfg.web.proxy).toEqual({ kind: "socks", socks: { host: "warpsocks", port: 1080, username: undefined, password: undefined, remoteDns: true } });
    expect(cfg.web.directAccess).toBe("none");
    expect(cfg.privacy).toEqual({ sensitiveValues: ["203.0.113.9", "vps.example.org"], detectPublicIp: false });
  });

  test("seeds provider and slots only once", () => {
    const repos = freshRepos();
    const cfg = loadConfig({ TG_BOT_TOKEN: TOKEN, OWNER_TG_ID: "1", OPENCODE_GO_API_KEY: "key-1234567", OPENCODE_GO_DEFAULT_MODEL: "kimi-k3" });
    seedDefaults(repos, cfg, silentLog);
    expect(repos.providers.list().map((p) => p.id)).toEqual(["opencode-go"]);
    expect(repos.providers.listSlots().map((s) => s.slot).sort()).toEqual([...MODEL_SLOTS].sort());
    expect(repos.settings.get("base_persona")).toBe(DEFAULT_PERSONA);
    // Later env changes do not overwrite runtime configuration.
    repos.providers.assignSlot({ slot: "chat", providerId: "opencode-go", modelId: "glm-5", temperature: 0.5, maxTokens: 100, timeoutMs: 1000 });
    seedDefaults(repos, { ...cfg, seed: { ...cfg.seed, apiKey: "other", model: "other" } }, silentLog);
    expect(repos.providers.get("opencode-go")?.apiKey).toBe("key-1234567");
    expect(repos.providers.getSlot("chat")?.modelId).toBe("glm-5");
  });

  test("first start without API key fails clearly", () => {
    const repos = freshRepos();
    const cfg = loadConfig({ TG_BOT_TOKEN: TOKEN, OWNER_TG_ID: "1" });
    expect(() => seedDefaults(repos, cfg, silentLog)).toThrow("OPENCODE_GO_API_KEY");
  });

  test("the built-in persona is upgraded, a customized one is kept", () => {
    const cfg = loadConfig({ TG_BOT_TOKEN: TOKEN, OWNER_TG_ID: "1", OPENCODE_GO_API_KEY: "key-1234567", OPENCODE_GO_DEFAULT_MODEL: "m" });
    const repos = freshRepos();
    repos.settings.set("base_persona", LEGACY_DEFAULT_PERSONAS[0]!);
    seedDefaults(repos, cfg, silentLog);
    expect(repos.settings.get("base_persona")).toBe(DEFAULT_PERSONA);
    expect(DEFAULT_PERSONA).toContain("本鲸");
    repos.settings.set("base_persona", "自定义人设：一只猫");
    seedDefaults(repos, cfg, silentLog);
    expect(repos.settings.get("base_persona")).toBe("自定义人设：一只猫");
  });

  test("the old guard budget is raised for reasoning models, a tuned one is kept", () => {
    const cfg = loadConfig({ TG_BOT_TOKEN: TOKEN, OWNER_TG_ID: "1", OPENCODE_GO_API_KEY: "key-1234567", OPENCODE_GO_DEFAULT_MODEL: "m" });
    const repos = freshRepos();
    seedDefaults(repos, cfg, silentLog);
    expect(repos.providers.getSlot("guard")).toMatchObject({ maxTokens: 4096, timeoutMs: 60_000 });
    // As seeded by v0.1.0 / v0.1.1.
    repos.providers.assignSlot({ slot: "guard", providerId: "opencode-go", modelId: "m", temperature: 0.9, maxTokens: 1024, timeoutMs: 20_000 });
    seedDefaults(repos, cfg, silentLog);
    expect(repos.providers.getSlot("guard")).toMatchObject({ modelId: "m", temperature: 0.9, maxTokens: 4096, timeoutMs: 60_000 });
    repos.providers.assignSlot({ slot: "guard", providerId: "opencode-go", modelId: "m", temperature: 0.9, maxTokens: 1024, timeoutMs: 30_000 });
    seedDefaults(repos, cfg, silentLog);
    expect(repos.providers.getSlot("guard")).toMatchObject({ maxTokens: 1024, timeoutMs: 30_000 });
  });

  test("new groups start with the whale wake keywords, DMs with none", () => {
    const repos = freshRepos();
    expect(repos.settings.ensureChat(-100777, "supergroup", "G").wakeKeywords).toEqual(["本鲸", "大肥鱼", "肥鱼", "胖头鱼", "鲸鱼娘"]);
    expect(repos.settings.ensureChat(55, "private", "P").wakeKeywords).toEqual([]);
    repos.settings.updateChatConfig(-100777, { wakeKeywords: ["小助手"] });
    expect(repos.settings.ensureChat(-100777, "supergroup", "G2").wakeKeywords).toEqual(["小助手"]);
  });
});

describe("logger", () => {
  test("redacts registered secrets and credential shapes", () => {
    registerSecret("super-secret-value");
    expect(redact("key=super-secret-value")).toBe("key=<redacted>");
    expect(redact(`token ${TOKEN}`)).toBe("token <redacted:bot-token>");
    expect(redact("Authorization: Bearer abcdefghijklmnop")).toBe("Authorization: Bearer <redacted>");
    expect(redact("sk-ant-api03-abcdefghijklmnopqrstu")).toBe("<redacted:api-key>");
  });

  test("writes JSON lines with bindings", () => {
    const lines: string[] = [];
    setLogSink((l) => lines.push(l));
    new Logger({ mod: "x" }).info("hello", { n: 1, err: new Error("boom") });
    setLogSink((l) => logLines.push(l));
    const parsed = JSON.parse(lines[0]!);
    expect(parsed).toMatchObject({ level: "info", msg: "hello", mod: "x", n: 1, err: { message: "boom" } });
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
  });
});

describe("runner housekeeping", () => {
  test("runs once per local day after 04:00 and purges old messages and playbook runs", () => {
    const repos = freshRepos();
    const runner = new Runner({
      repos,
      verification: { expireDue: async () => 0 },
      pool: { refill: () => undefined },
      dataDir: ".",
      timeZone: "Asia/Shanghai",
      log: silentLog,
    });
    const now = Date.parse("2026-12-07T05:00:00+08:00");
    repos.messages.upsert({ chatId: -1, msgId: 1, senderId: 1, senderName: "a", replyToMsgId: null, kind: "text", content: "old", createdAt: now - 31 * 86_400_000 });
    repos.messages.upsert({ chatId: -1, msgId: 2, senderId: 1, senderName: "a", replyToMsgId: null, kind: "text", content: "new", createdAt: now - 1000 });
    const { id: jobId } = repos.jobs.create({ title: "t", scopeKey: "dm:1", jobKind: "playbook", playbookId: "http-json-watch", cronExpr: "0 9 * * *", runAt: null, instructionPrompt: "", allowedTools: [], params: {}, targetChatId: 1, createdBy: 1 });
    repos.taskStates.recordSkipped({ jobId, startedAt: now - 91 * 86_400_000, finishedAt: now - 91 * 86_400_000, summary: "old" });
    repos.taskStates.recordSkipped({ jobId, startedAt: now - 89 * 86_400_000, finishedAt: now - 89 * 86_400_000, summary: "recent" });
    expect(runner.housekeeping(now)).toBe(true);
    expect(repos.messages.countByChat(-1)).toBe(1);
    expect(repos.taskStates.listRuns(jobId).map((r) => r.summary)).toEqual(["recent"]);
    expect(runner.housekeeping(now + 3_600_000)).toBe(false);
    // Next day, before 04:00: wait.
    expect(runner.housekeeping(Date.parse("2026-12-08T02:00:00+08:00"))).toBe(false);
    expect(runner.housekeeping(Date.parse("2026-12-08T04:10:00+08:00"))).toBe(true);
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
    await Promise.all([a, b]);
    expect(order).toEqual([1, 2]);
    expect(q.depth("k")).toBe(0);
  });

  test("tracker drains and refuses new work afterwards", async () => {
    const t = new TaskTracker();
    let done = false;
    t.spawn(async () => {
      await Bun.sleep(10);
      done = true;
    });
    expect(await t.drain(1000)).toBe(true);
    expect(done).toBe(true);
    expect(t.spawn(async () => undefined)).toBe(false);
  });
});
