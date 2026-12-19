/**
 * Regression suite for v0.6.20 R3:
 * 1. OPS-01: Channel `reconnecting` / `error` health truth in ChannelManager and healthHints()
 * 2. OPS-02: Ghost cooldown filter, cooldown reason/explicit persistence, live counts.memories,
 *    and optional multimodal tool noise suppression in JobReviewer / freezeTools()
 * 3. Core wiring: JobRunner snapshot, ChannelManager settings fallback, PluginEngine channelDrivers,
 *    and KB-01 embedding coverage fallback when embedding slot is cooling or provider_disabled
 * 4. W1-4 review nits: acl_grant auth check before cross-platform probe, and POST /api/secrets
 *    rotation with pre-existing legacy refused consumers
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import { ChannelDriverRegistry, type DriverRegistration, type InstanceBase } from "../src/channels/drivers";
import { ChannelManager } from "../src/channels/manager";
import { ChannelRegistry } from "../src/channels/registry";
import { SLOT_DEFAULTS } from "../src/config";
import {
  collectHealthHints,
  describeHint,
  dismissHint,
  healthHints,
  hintId,
  isHintId,
} from "../src/features/health";
import { KbIndex } from "../src/kb/index";
import { MultimodalClient } from "../src/llm/multimodal";
import { COOLDOWNS_KEY, LlmRegistry } from "../src/llm/registry";
import { MAX_RETRY_HINT_MS } from "../src/llm/retry-hint";
import { registerSecret } from "../src/logger";
import { KnowledgeBase } from "../src/memory/kb";
import { PlaybookRegistry } from "../src/playbooks";
import { JobReviewer } from "../src/scheduler/review";
import { CAPABILITIES, scopeKeyOf } from "../src/scope";
import { SecretsVault } from "../src/secrets/vault";
import type { ChannelInstanceContext } from "../src/sdk/types";
import { createToolExecutor } from "../src/tools";
import type { ToolAvailability } from "../src/tools/executor";
import { TaskTracker } from "../src/util/tasks";
import { handleKbApi, type KbApiDeps } from "../src/web-admin/kb-routes";
import { handleAdminApi, type WebAdminDeps } from "../src/web-admin/routes";
import {
  FakeChannel,
  freshRepos,
  GROUP_ID,
  GROUP_SCOPE,
  groupScope,
  INSTANCE,
  makePort,
  makeServices,
  OWNER_DM,
  OWNER_ID,
  PLATFORM,
  silentLog,
  TEST_KEY,
  toolCtx,
} from "./helpers";

const disposers: Array<() => unknown> = [];
afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
});

function makeRepos(owner = true) {
  const repos = freshRepos({ owner });
  disposers.push(() => repos.db.close());
  return repos;
}

function makeAdminDeps(over: Partial<WebAdminDeps> = {}) {
  const repos = makeRepos();
  const secrets = new SecretsVault(repos.secrets, { key: TEST_KEY });
  const deps: WebAdminDeps = {
    repos,
    owners: new OwnerDirectory(repos.owners),
    secrets,
    playbooks: new PlaybookRegistry(),
    llm: {
      clearCooldown: () => 0,
      cooldowns: () => [],
      probe: async (providerId, modelId) => ({ providerId, modelId, ok: true, steps: [] }),
    },
    jobs: {
      nextRun: () => null,
      setEnabled: async (id) => repos.jobs.get(id),
      runNow: () => true,
    },
    ...over,
  };
  const api = async (path: string, method = "GET", body?: unknown, locale: "en" | "zh-CN" = "en") => {
    const url = new URL(`/api/${path}`, "http://localhost");
    const req = new Request(url, {
      method,
      headers: {
        "x-tgseek-locale": locale,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const res = await handleAdminApi(req, url, deps);
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  return { repos, secrets, deps, api };
}

// ---------------------------------------------------------------------------
// 1. OPS-01: Channel `reconnecting` / `error` Health Truth
// ---------------------------------------------------------------------------

describe("R3.1 · OPS-01 channel reconnecting/error health truth", () => {
  const CAPABILITIES_MIN = {
    richFormat: "plain", maxMessageLength: 1000, supportsThreads: false, supportsEdit: false, supportsDelete: false,
    supportsFiles: false, supportsTyping: false, supportsButtons: false, supportsModeration: false,
  } as const;

  function channelRig() {
    const repos = makeRepos();
    const channels = new ChannelRegistry(silentLog);
    const drivers = new ChannelDriverRegistry(channels, repos.channels, {}, silentLog);
    disposers.push(() => drivers.stopAll());
    const contexts = new Map<string, InstanceBase>();
    const registration: DriverRegistration = {
      pluginId: "weixin-plugin",
      hosts: [],
      driver: {
        platform: "weixin",
        name: "Weixin",
        description: "Test weixin driver",
        capabilities: CAPABILITIES_MIN,
        instanceConfigSchema: z.object({}),
        createInstance(ctx: ChannelInstanceContext) {
          return {
            async start() {},
            async stop() {},
            port: { identity: { platform: "weixin", id: `bot-${ctx.instanceId}`, name: ctx.instanceId }, async send() { return "1"; } },
          };
        },
      },
      context(base) {
        contexts.set(base.instance.id, base);
        return {
          instanceId: base.instance.id, platform: base.instance.platform, name: base.instance.name, config: base.config,
          proxyMode: base.instance.proxyMode, signal: base.signal, http: base.http, webhookPath: base.webhookPath, wsPath: base.wsPath,
          inbound: base.inbound, actions: base.actions, verification: base.verification, reportStatus: base.reportStatus,
        } as unknown as ChannelInstanceContext;
      },
    };
    const manager = new ChannelManager({ drivers, repo: repos.channels, channels, settings: repos.settings, log: silentLog });
    return { repos, channels, drivers, manager, registration, contexts };
  }

  test("ChannelManager.view() surfaces reconnecting and error ahead of running and recovers to running", async () => {
    const { channels, drivers, manager, registration, contexts } = channelRig();
    await channels.startAll(() => undefined);
    drivers.register(registration);
    const created = await manager.create({ id: "weixin-claw", platform: "weixin", name: "Weixin Claw", config: {}, enabled: true });
    expect(created.state).toBe("running");
    expect(created.running).toBe(true);

    // Driver reports reconnecting while its adapter is still registered & running.
    contexts.get("weixin-claw")!.reportStatus({ state: "reconnecting", error: "30 consecutive poll failures" });
    const reconnecting = manager.get("weixin-claw")!;
    expect(reconnecting.state).toBe("reconnecting");
    expect(reconnecting.status).toMatchObject({ state: "reconnecting", error: "30 consecutive poll failures" });

    // Driver reports error while adapter is still registered & running.
    const secret = "wx-session-secret-token-998877";
    registerSecret(secret);
    contexts.get("weixin-claw")!.reportStatus({ state: "error", error: `poll rejected with ${secret}` });
    const errored = manager.get("weixin-claw")!;
    expect(errored.state).toBe("error");
    expect(String(errored.status.error)).not.toContain(secret);
    expect(String(errored.status.error)).toContain("poll rejected");

    // Once driver recovers and reports running again, state returns to running.
    contexts.get("weixin-claw")!.reportStatus({ state: "running" });
    expect(manager.get("weixin-claw")!.state).toBe("running");

    // Disabled takes precedence over error/reconnecting.
    contexts.get("weixin-claw")!.reportStatus({ state: "reconnecting", error: "temporary" });
    await manager.stop("weixin-claw");
    expect(manager.get("weixin-claw")!.state).toBe("disabled");
  });

  test("healthHints() emits channel_problem for enabled reconnecting/error instances without status.problems", () => {
    const repos = makeRepos();
    const leaked = "wx-leak-secret-1234567890";
    registerSecret(leaked);

    // 1. Enabled instance in reconnecting state with custom error (containing a secret) and no explicit problems.
    repos.channels.create({ id: "weixin-claw", pluginId: "channel-weixin", platform: "weixin", name: "WX", enabled: true, config: {} });
    repos.channels.update("weixin-claw", { status: { state: "reconnecting", error: `30 poll failures: ${leaked}` } });

    // 2. Enabled instance in reconnecting state with NO error string -> default message.
    repos.channels.create({ id: "wx-blank", pluginId: "channel-weixin", platform: "weixin", name: "WX2", enabled: true, config: {} });
    repos.channels.update("wx-blank", { status: { state: "reconnecting" } });

    // 3. Enabled instance in error state with NO error string -> default message.
    repos.channels.create({ id: "tg-err", pluginId: "channel-telegram", platform: "telegram", name: "TG", enabled: true, config: {} });
    repos.channels.update("tg-err", { status: { state: "error" } });

    // 4. Enabled instance with explicit status.problems -> ONLY explicit problems, no synthetic duplicate.
    repos.channels.create({ id: "tg-explicit", pluginId: "channel-telegram", platform: "telegram", name: "TG2", enabled: true, config: {} });
    repos.channels.update("tg-explicit", {
      status: {
        state: "reconnecting",
        error: "should not duplicate",
        problems: [{ code: "poll_loop", message: "Polling stalled." }],
      },
    });

    // 5. Disabled instance in error state -> ignored.
    repos.channels.create({ id: "wx-off", pluginId: "channel-weixin", platform: "weixin", name: "WX Off", enabled: false, config: {} });
    repos.channels.update("wx-off", { status: { state: "error", error: "old error" } });

    const hints = healthHints({ repos }).filter((h) => h.code === "channel_problem");
    expect(hints).toHaveLength(4);

    const claw = hints.find((h) => h.instanceId === "weixin-claw")!;
    expect(claw).toMatchObject({ code: "channel_problem", instanceId: "weixin-claw", problem: "reconnecting" });
    expect(claw.message).not.toContain(leaked);
    expect(claw.message).toContain("30 poll failures");

    const blank = hints.find((h) => h.instanceId === "wx-blank")!;
    expect(blank).toEqual({
      code: "channel_problem",
      instanceId: "wx-blank",
      problem: "reconnecting",
      message: "Channel is reconnecting after repeated failures.",
    });

    const tgErr = hints.find((h) => h.instanceId === "tg-err")!;
    expect(tgErr).toEqual({
      code: "channel_problem",
      instanceId: "tg-err",
      problem: "error",
      message: "Channel reported an error state.",
    });

    const explicit = hints.filter((h) => h.instanceId === "tg-explicit");
    expect(explicit).toEqual([
      { code: "channel_problem", instanceId: "tg-explicit", problem: "poll_loop", message: "Polling stalled." },
    ]);

    expect(hints.some((h) => h.instanceId === "wx-off")).toBe(false);

    // hintId, isHintId, dismissHint, describeHint work cleanly for both reconnecting and error.
    expect(hintId(claw)).toBe("channel_problem:weixin-claw:reconnecting");
    expect(hintId(tgErr)).toBe("channel_problem:tg-err:error");
    expect(isHintId("channel_problem:weixin-claw:reconnecting")).toBe(true);
    expect(isHintId("channel_problem:tg-err:error")).toBe(true);
    expect(describeHint(claw)).toContain("weixin-claw");
    expect(describeHint(claw)).toContain("reconnecting");
    expect(dismissHint(repos.settings, "channel_problem:weixin-claw:reconnecting")).toBe(true);
    expect(collectHealthHints({ repos }).hints.some((h) => h.code === "channel_problem" && h.instanceId === "weixin-claw")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. OPS-02: Ghost Cooldown Filter, Cooldown Reason, Live counts.memories, Job Optional Tools
// ---------------------------------------------------------------------------

describe("R3.2 · OPS-02 ghost cooldowns, live memory count & job optional multimodal tools", () => {
  test("overview, health-hints and cooldown clear filter out ghost cooldowns not referenced anywhere", async () => {
    const { repos, deps, api } = makeAdminDeps();
    const now = Date.now();
    const until = now + 90 * 60_000;

    repos.providers.upsert({ id: "opencode-go", protocol: "openai", baseUrl: "https://opencode.ai/v1", apiKey: "sk-1", extraHeaders: {}, enabled: true });
    repos.providers.upsert({ id: "backup-p", protocol: "openai", baseUrl: "https://backup.example/v1", apiKey: "sk-2", extraHeaders: {}, enabled: true });
    repos.providers.upsert({ id: "shared-p", protocol: "openai", baseUrl: "https://shared.example/v1", apiKey: "sk-3", extraHeaders: {}, enabled: true });
    repos.providers.upsert({ id: "override-p", protocol: "openai", baseUrl: "https://ov.example/v1", apiKey: "sk-4", extraHeaders: {}, enabled: true });

    // (a) Configured slot primary + slot fallback
    repos.providers.assignSlot({
      slot: "chat",
      providerId: "opencode-go",
      modelId: "slot-primary",
      temperature: 0.5,
      maxTokens: 1024,
      timeoutMs: 30_000,
      fallbacks: [{ providerId: "backup-p", modelId: "slot-fallback" }],
    });
    repos.providers.assignSlot({
      slot: "digest",
      providerId: "opencode-go",
      modelId: "slot-primary",
      temperature: 0.5,
      maxTokens: 1024,
      timeoutMs: 30_000,
    });

    // (b) Shared fallback chain
    repos.settings.set("llm_fallback", JSON.stringify({
      mode: "manual",
      backups: [{ providerId: "shared-p", modelId: "shared-fb", training: false }],
      providerId: "shared-p",
      modelId: "shared-fb",
    }));

    // (c) Existing provider_models row
    repos.providers.upsertModel({
      providerId: "opencode-go", modelId: "catalog-model", displayName: "Catalog", protocol: null, baseUrl: null, supportsVision: null, enabled: true,
    });

    // (d) Active chat modelOverride (and a departed group override that must NOT count as active)
    const activeGroup = repos.settings.rememberChat({
      instanceId: INSTANCE, platform: PLATFORM, chatId: "-1001", chatType: "group", title: "Active", username: null, isMember: true,
    });
    repos.settings.updateChatConfig(activeGroup.scopeKey, { modelOverride: { providerId: "override-p", modelId: "active-ov" } });
    const leftGroup = repos.settings.rememberChat({
      instanceId: INSTANCE, platform: PLATFORM, chatId: "-1002", chatType: "group", title: "Left", username: null, isMember: false,
    });
    repos.settings.updateChatConfig(leftGroup.scopeKey, { modelOverride: { providerId: "override-p", modelId: "departed-ov" } });

    deps.llm.cooldowns = () => [
      { target: "opencode-go/deepseek-v4.1-flash-fast", until, reason: "rate-limit" }, // ghost: deleted/orphaned
      { target: "override-p/departed-ov", until, reason: "server" }, // ghost: only in departed group
      { target: "opencode-go/slot-primary", until, reason: "rate-limit" },
      { target: "backup-p/slot-fallback", until, reason: "server" },
      { target: "shared-p/shared-fb", until, reason: "timeout" },
      { target: "opencode-go/catalog-model", until, reason: "auth" },
      { target: "override-p/active-ov", until, reason: "network" },
    ];

    const ov = await api("overview");
    expect(ov.status).toBe(200);
    expect((ov.body.cooldowns as Array<{ target: string }>).map((c) => c.target)).toEqual([
      "opencode-go/slot-primary",
      "backup-p/slot-fallback",
      "shared-p/shared-fb",
      "opencode-go/catalog-model",
      "override-p/active-ov",
    ]);

    const cleared = await api("llm/cooldowns/clear", "POST", {});
    expect(cleared.status).toBe(200);
    expect((cleared.body.cooldowns as Array<{ target: string }>).some((c) => c.target === "opencode-go/deepseek-v4.1-flash-fast")).toBe(false);

    // Also verify when shared fallback mode is "off", shared-p/shared-fb is no longer considered active.
    repos.settings.set("llm_fallback", JSON.stringify({
      mode: "off",
      backups: [{ providerId: "shared-p", modelId: "shared-fb", training: false }],
    }));
    const ovOff = await api("overview");
    expect((ovOff.body.cooldowns as Array<{ target: string }>).some((c) => c.target === "shared-p/shared-fb")).toBe(false);
  });

  test("LlmRegistry.restModel() populates reason and preserves explicit retry-after across restart", () => {
    const repos = makeRepos();
    repos.providers.upsert({ id: "gw", protocol: "openai", baseUrl: "https://gw.example/v1", apiKey: "sk-1", extraHeaders: {}, enabled: true });
    repos.providers.assignSlot({ slot: "embedding", providerId: "gw", modelId: "embed-1", ...SLOT_DEFAULTS.embedding });
    const now = 1_750_000_000_000;
    const llm = new LlmRegistry(repos, silentLog, () => now);
    const target = llm.resolve("embedding");

    // 2h explicit Retry-After (> 60 min MAX_AUTO_COOLDOWN_MS, <= MAX_RETRY_HINT_MS)
    const twoHours = 2 * 3_600_000;
    llm.restModel(target, twoHours, "rate-limit");
    expect(llm.cooldowns()).toEqual([
      { target: "gw/embed-1", until: now + twoHours + 30_000, reason: "rate-limit" },
    ]);

    // After restart, explicit wait is preserved (not clamped down to 60 min automatic cap) and reason stays intact.
    const reloaded = new LlmRegistry(repos, silentLog, () => now);
    const [entry] = reloaded.cooldowns();
    expect(entry).toEqual({
      target: "gw/embed-1",
      until: Math.min(now + MAX_RETRY_HINT_MS, now + twoHours + 30_000),
      reason: "rate-limit",
    });
    expect(JSON.parse(repos.settings.get(COOLDOWNS_KEY)!)).toEqual({
      "m:gw/embed-1": { until: now + twoHours + 30_000, reason: "rate-limit", explicit: true },
    });
  });

  test("GET /api/overview counts.memories counts only active live memories (excluding retired and expired)", async () => {
    const { repos, api } = makeAdminDeps();
    const now = Date.now();
    // 2 active memories (one without expiry, one expiring in the future)
    repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "Active permanent", createdBy: OWNER_ID });
    repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "Active future", createdBy: OWNER_ID, expiresAt: now + 3_600_000 });
    // 1 retired memory (superseded_at set)
    const toRetire = repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "Retired memory", createdBy: OWNER_ID });
    repos.memories.retire(GROUP_SCOPE, toRetire.id, "superseded");
    // 1 expired memory (expires_at in the past)
    repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "Expired memory", createdBy: OWNER_ID, expiresAt: now - 60_000 });

    const ov = await api("overview");
    expect(ov.status).toBe(200);
    expect(ov.body.counts.memories).toBe(2);
  });

  test("JobReviewer suppresses tools_hidden warnings for unrequired optional multimodal tools while preserving real warnings", async () => {
    const repos = makeRepos();
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Dev Group" });
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: "-100chan", chatType: "channel", title: "News Channel" });
    const fake = new FakeChannel(INSTANCE, PLATFORM);
    fake.capabilities = { ...fake.capabilities, supportsFiles: true };
    fake.port.sendMedia = async () => "m1";
    const { port, channels } = makePort(repos, fake);
    const admins = new AdminCache(channels, silentLog);
    const owners = new OwnerDirectory(repos.owners);
    const auth = new AuthService(repos.acl, admins, owners);
    const llm = new LlmRegistry(repos, silentLog);
    const multimodal = new MultimodalClient(llm, repos);
    const executor = createToolExecutor(silentLog);
    const services = makeServices(repos, port, { admins, auth, owners, llm, multimodal, tools: executor });

    // 1. freezeTools via job_manage create excludes media_generate_image / media_generate_speech when slots are unconfigured or misconfigured.
    repos.providers.upsert({ id: "openai", protocol: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "sk-1", extraHeaders: {}, enabled: true });
    // Misconfigured image slot (known chat model assigned to image slot) -> configured("image") is false!
    repos.providers.assignSlot({ slot: "image", providerId: "openai", modelId: "gpt-5.4", ...SLOT_DEFAULTS.image });

    const created = await executor.execute(
      {
        id: "create-1",
        name: "job_manage",
        argumentsJson: JSON.stringify({
          action: "create",
          kind: "agent",
          title: "Daily check",
          cron: "0 9 * * *",
          instruction: "Check updates",
        }),
      },
      toolCtx(services, { callerId: OWNER_ID, caps: CAPABILITIES, scopeKey: GROUP_SCOPE, isOwner: true }),
    );
    expect(created.isError).toBe(false);
    const createdPayload = JSON.parse(created.content) as { allowedTools?: string[] };
    expect(createdPayload.allowedTools ?? []).not.toContain("media_generate_image");
    expect(createdPayload.allowedTools ?? []).not.toContain("media_generate_speech");

    // 2. Existing job that previously froze media_generate_image & media_generate_speech (not in requires) -> NO tools_hidden warning!
    const reviewer = new JobReviewer({ repos, auth, owners, tools: executor, services: () => services, log: silentLog });
    const legacyJob = repos.jobs.create({
      title: "Legacy digest",
      scopeKey: GROUP_SCOPE,
      jobKind: "agent",
      cronExpr: "0 9 * * *",
      runAt: null,
      instructionPrompt: "Summarize updates",
      allowedTools: ["chat_history_search", "media_generate_image", "media_generate_speech"],
      params: {},
      createdBy: OWNER_ID,
    });
    const legacyReview = await reviewer.review(legacyJob);
    expect(legacyReview.findings.some((f) => f.code === "tools_hidden")).toBe(false);

    // 3. Same tool explicitly listed in job.requires -> STILL reports missing_dependency (error) AND tools_hidden (warning)!
    const requiredJob = repos.jobs.create({
      title: "Poster job",
      scopeKey: GROUP_SCOPE,
      jobKind: "agent",
      cronExpr: "0 9 * * *",
      runAt: null,
      instructionPrompt: "Generate daily poster",
      allowedTools: ["media_generate_image"],
      requires: [{ tool: "media_generate_image" }],
      params: {},
      createdBy: OWNER_ID,
    });
    const reqReview = await reviewer.review(requiredJob);
    expect(reqReview.findings.some((f) => f.code === "missing_dependency")).toBe(true);
    expect(reqReview.findings.some((f) => f.code === "tools_hidden" && f.tools?.includes("media_generate_image"))).toBe(true);

    // 4. Non-optional hidden tool (e.g. web_search when search is unavailable) STILL warns, while media_generate_image is omitted from the warning list.
    const mixedJob = repos.jobs.create({
      title: "Mixed job",
      scopeKey: GROUP_SCOPE,
      jobKind: "agent",
      cronExpr: "0 9 * * *",
      runAt: null,
      instructionPrompt: "Check web updates",
      allowedTools: ["chat_history_search", "media_generate_image", "web_search"],
      params: {},
      createdBy: OWNER_ID,
    });
    const mixedReview = await reviewer.review(mixedJob);
    const hiddenFinding = mixedReview.findings.find((f) => f.code === "tools_hidden");
    expect(hiddenFinding).toBeDefined();
    expect(hiddenFinding!.tools).toEqual(["web_search"]);

    // 5. media_generate_image hidden by scope (in a channel, not unavailable) STILL warns!
    const chanJob = repos.jobs.create({
      title: "Channel media",
      scopeKey: scopeKeyOf(INSTANCE, "channel", "-100chan"),
      jobKind: "agent",
      cronExpr: "0 9 * * *",
      runAt: null,
      instructionPrompt: "Post image",
      allowedTools: ["media_generate_image"],
      params: {},
      createdBy: OWNER_ID,
    });
    const chanReview = await reviewer.review(chanJob);
    expect(chanReview.findings.find((f) => f.code === "tools_hidden")?.tools).toEqual(["media_generate_image"]);

    // 6. Custom tool excluded with unavailable:no_image / unavailable:no_tts / unavailable:no_stt is also suppressed when unrequired.
    const stubTools = {
      explain: (): ToolAvailability => ({
        offered: ["chat_history_search"],
        deferred: [],
        excluded: {
          "unavailable:no_image": ["custom_img"],
          "unavailable:no_tts": ["custom_tts"],
          "unavailable:no_stt": ["custom_stt"],
        },
        missing: [],
      }),
      visibleNames: () => ["chat_history_search"],
    };
    const stubReviewer = new JobReviewer({ repos, auth, owners, tools: stubTools, services: () => services, log: silentLog });
    const customJob = repos.jobs.create({
      title: "Custom multimodal",
      scopeKey: GROUP_SCOPE,
      jobKind: "agent",
      cronExpr: "0 9 * * *",
      runAt: null,
      instructionPrompt: "Check",
      allowedTools: ["chat_history_search", "custom_img", "custom_tts", "custom_stt"],
      params: {},
      createdBy: OWNER_ID,
    });
    expect((await stubReviewer.review(customJob)).findings.some((f) => f.code === "tools_hidden")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3. Core Wiring & KB-01 Embedding Coverage While Cooling / Disabled
// ---------------------------------------------------------------------------

describe("R3.3 · core wiring and KB-01 embedding coverage fallback", () => {
  test("KB overview, documents and reindex report real embedded coverage while embedding slot is cooling or provider_disabled", async () => {
    const repos = makeRepos();
    const dir = mkdtempSync(join(tmpdir(), "tgseek-r3-kb-"));
    disposers.push(() => rmSync(dir, { recursive: true, force: true }));

    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "KB Group" });
    repos.providers.upsert({
      id: "gateway", protocol: "openai", baseUrl: "https://embed.example/v1", apiKey: "sk-embed", extraHeaders: {}, enabled: true,
    });
    repos.providers.assignSlot({
      slot: "embedding", providerId: "gateway", modelId: "text-embedding-3-small", ...SLOT_DEFAULTS.embedding,
    });

    const now = 1_750_000_000_000;
    const llm = new LlmRegistry(repos, silentLog, () => now);
    const multimodal = new MultimodalClient(llm, repos);
    const kb = new KnowledgeBase(dir);
    const index = new KbIndex({
      repos, files: kb, embedder: () => multimodal.memoryEmbedder() ?? null, scrub: (t) => t,
      tasks: new TaskTracker(), signal: new AbortController().signal,
    });
    kb.write(GROUP_SCOPE, "guide.md", "# Guide\n\nDeployment runbook details.");
    index.syncScope(GROUP_SCOPE);
    const doc = repos.kb.getDocument(GROUP_SCOPE, "guide.md")!;
    const [chunk] = repos.kb.chunksOf(doc.id);
    const realEmbedKey = multimodal.memoryEmbedder()!.model;
    repos.kb.saveEmbedding(chunk!.id, realEmbedKey, new Int8Array([10, 20, 30]));

    const deps: KbApiDeps = {
      kb,
      repos,
      index,
      embeddingModel: () => multimodal.memoryEmbedder()?.model ?? null,
      embeddingStatus: () => multimodal.embeddingStatus(),
      cooldowns: () => llm.cooldowns(),
      maxChunks: () => 1000,
    };
    const call = async (method: string, rest: string[], query: Record<string, string> = {}, jsonBody?: unknown) => {
      const url = new URL(`http://localhost/api/kb/${rest.join("/")}`);
      for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
      const req = new Request(url, {
        method,
        ...(jsonBody !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(jsonBody) } : {}),
      });
      const res = await handleKbApi(req, url, rest, deps);
      return (await res!.json()) as Record<string, any>;
    };

    // Ready baseline: real coverage 1/1.
    const readyDocs = await call("GET", ["documents"], { scope: GROUP_SCOPE });
    expect(readyDocs.coverage).toEqual({ chunks: 1, embedded: 1 });
    expect(readyDocs.embeddingStatus).toEqual({ state: "ready", model: "gateway/text-embedding-3-small", coolingUntil: null });

    // Cool down the embedding model: memoryEmbedder() is now undefined!
    llm.restModel(llm.resolve("embedding"), 300_000, "rate-limit");
    expect(multimodal.memoryEmbedder()).toBeUndefined();
    expect(multimodal.embeddingStatus().state).toBe("cooling");

    const coolingOverview = await call("GET", ["overview"]);
    expect(coolingOverview.embeddingModel).toBe("gateway/text-embedding-3-small");
    expect(coolingOverview.embeddingStatus).toMatchObject({
      state: "cooling",
      model: "gateway/text-embedding-3-small",
      coolingUntil: now + 330_000,
    });
    const scopeSummary = (coolingOverview.scopes as Array<{ scopeKey: string; chunks: number; embedded: number }>).find(
      (s) => s.scopeKey === GROUP_SCOPE,
    );
    expect(scopeSummary).toMatchObject({ chunks: 1, embedded: 1 });

    const coolingDocs = await call("GET", ["documents"], { scope: GROUP_SCOPE });
    expect(coolingDocs.coverage).toEqual({ chunks: 1, embedded: 1 });
    expect(coolingDocs.embeddingModel).toBe("gateway/text-embedding-3-small");
    expect(coolingDocs.embeddingStatus).toMatchObject({ state: "cooling", model: "gateway/text-embedding-3-small" });

    const coolingReindex = await call("POST", ["reindex"], {}, { scope: GROUP_SCOPE });
    expect(coolingReindex.coverage).toEqual({ chunks: 1, embedded: 1 });

    // Disable the provider -> provider_disabled still reports existing coverage 1/1!
    repos.providers.upsert({ ...repos.providers.get("gateway")!, enabled: false });
    const disabledDocs = await call("GET", ["documents"], { scope: GROUP_SCOPE });
    expect(disabledDocs.coverage).toEqual({ chunks: 1, embedded: 1 });
    expect(disabledDocs.embeddingModel).toBe("gateway/text-embedding-3-small");
    expect(disabledDocs.embeddingStatus).toEqual({ state: "provider_disabled", model: "gateway/text-embedding-3-small", coolingUntil: null });
  });

  test("src/index.ts wires JobRunner snapshot, ChannelManager settings fallback, and PluginEngine channelDrivers", () => {
    const src = readFileSync(join(import.meta.dir, "..", "src", "index.ts"), "utf8");
    const jobRunnerBlock = src.slice(src.indexOf("const jobRunner = new JobRunner("), src.indexOf("const rateLimiter ="));
    expect(jobRunnerBlock).toMatch(/\bsnapshot\s*:/);

    const channelManagerLine = src.slice(src.indexOf("const channelManager = new ChannelManager("), src.indexOf("const playground ="));
    expect(channelManagerLine).toMatch(/\bsettings\s*:\s*repos\.settings\b/);

    const pluginEngineBlock = src.slice(src.indexOf("const pluginEngine = new PluginEngine("), src.indexOf("await pluginEngine.loadInstalled()"));
    expect(pluginEngineBlock).toMatch(/\bchannelDrivers\b/);
  });
});

// ---------------------------------------------------------------------------
// 4. W1-4 Review Nits: acl_grant Probe Order & Vault Rotation With Legacy Refused Consumers
// ---------------------------------------------------------------------------

describe("R3.4 · W1-4 nits (acl_grant auth order & vault rotation with legacy consumers)", () => {
  test("acl_grant checks delegableBy authorization BEFORE crossPlatformUserMismatch so non-owners cannot probe foreign users", async () => {
    const repos = makeRepos();
    repos.channels.create({ id: "tg-main", pluginId: "channel-telegram", platform: "telegram", name: "TG", enabled: true, config: {} });
    repos.channels.create({ id: "wx-main", pluginId: "channel-weixin", platform: "weixin", name: "WX", enabled: true, config: {} });
    repos.owners.add({ channelInstanceId: "tg-main", platform: "telegram", platformUserId: OWNER_ID, displayName: "TgOwner", verifiedVia: "test" });
    repos.owners.add({ channelInstanceId: "wx-main", platform: "weixin", platformUserId: "wx-secret-owner-99", displayName: "WxOwner", verifiedVia: "test" });

    const tgScope = scopeKeyOf("tg-main", "chat", "-1001295702174");
    const fake = new FakeChannel("tg-main", "telegram");
    const { port, channels } = makePort(repos, fake);
    const admins = new AdminCache(channels, silentLog);
    const owners = new OwnerDirectory(repos.owners);
    const auth = new AuthService(repos.acl, admins, owners);
    const executor = createToolExecutor(silentLog);
    const services = makeServices(repos, port, { admins, auth, owners, tools: executor });

    // Non-owner moderator holds only `chat` + `acl` (NOT `task` or `mod`).
    const modId = "mod-user-1";
    repos.acl.grant(tgScope, "user", modId, ["chat", "acl"], OWNER_ID);
    const modCtx = toolCtx(services, { callerId: modId, caps: ["chat", "acl"], scopeKey: tgScope, isOwner: false });

    // Attempting to grant an unauthorized capability (`task`) to a foreign-platform owner MUST fail on authorization,
    // NEVER leaking that "wx-secret-owner-99" belongs to "weixin"!
    const probeRes = await executor.execute(
      {
        id: "probe-1",
        name: "acl_grant",
        argumentsJson: JSON.stringify({ subjectType: "user", subjectId: "wx-secret-owner-99", capabilities: ["task"] }),
      },
      modCtx,
    );
    expect(probeRes.isError).toBe(true);
    expect(probeRes.content).toContain("Not allowed to grant: task");
    expect(probeRes.content).not.toContain("weixin");
    expect(probeRes.content).not.toContain("belongs to platform");

    // When the same moderator grants a capability they DO hold (`chat`), crossPlatformUserMismatch still rejects it.
    const validCapMismatch = await executor.execute(
      {
        id: "probe-2",
        name: "acl_grant",
        argumentsJson: JSON.stringify({ subjectType: "user", subjectId: "wx-secret-owner-99", capabilities: ["chat"] }),
      },
      modCtx,
    );
    expect(validCapMismatch.isError).toBe(true);
    expect(validCapMismatch.content).toContain("weixin");
    expect(validCapMismatch.content).toContain("telegram");
  });

  test("POST /api/secrets allows rotating an existing secret with pre-existing legacy refused consumers while blocking newly added refused consumers and kind changes", async () => {
    const { repos, secrets, deps, api } = makeAdminDeps();
    repos.plugins.upsert("gh-only", true, {}, { permissions: { secrets: ["github_pat"] } });
    repos.plugins.upsert("no-secrets", true, {}, { permissions: { secrets: [] } });
    repos.channels.create({ id: "tg-bot", pluginId: "channel-telegram", platform: "telegram", name: "TG", enabled: true, config: {} });
    deps.channelDrivers = {
      list: () => [{ pluginId: "channel-telegram", secretKinds: ["telegram_bot_token"] }],
    } as unknown as WebAdminDeps["channelDrivers"];

    // Seed a legacy secret directly in the vault carrying a refused consumer ("channel:tg-bot" refuses "github_pat").
    secrets.set({
      name: "legacy-gh",
      kind: "github_pat",
      value: "ghp_old_value_111",
      allowedConsumers: ["channel:tg-bot"],
    });

    // 1. Rotating ONLY the value (without touching allowedConsumers or kind) MUST succeed!
    const rotValue = await api("secrets", "POST", { name: "legacy-gh", value: "ghp_rotated_value_222" });
    expect(rotValue.status).toBe(201);
    expect(secrets.resolveForChannel("legacy-gh", "tg-bot").value).toBe("ghp_rotated_value_222");

    // 2. Re-saving with the same kind and same legacy consumer list (e.g., console edit form) + adding a valid consumer MUST succeed!
    const rotKeep = await api("secrets", "POST", {
      name: "legacy-gh",
      kind: "github_pat",
      value: "ghp_rotated_value_333",
      allowedConsumers: ["channel:tg-bot", "plugin:gh-only"],
    });
    expect(rotKeep.status).toBe(201);
    expect(secrets.resolveForPlugin("legacy-gh", "gh-only").value).toBe("ghp_rotated_value_333");

    // 3. Adding a NEW refused consumer ("plugin:no-secrets") MUST still be rejected with 400!
    const addBad = await api("secrets", "POST", {
      name: "legacy-gh",
      allowedConsumers: ["channel:tg-bot", "plugin:gh-only", "plugin:no-secrets"],
    });
    expect(addBad.status).toBe(400);
    expect(addBad.body.code).toBe("CONSUMER_KIND_REFUSED");
    expect(addBad.body.error).toContain("plugin:no-secrets");

    // 4. Changing `kind` MUST check ALL allowedConsumers and reject because of existing refused consumers!
    const changeKind = await api("secrets", "POST", { name: "legacy-gh", kind: "api_key" });
    expect(changeKind.status).toBe(400);
    expect(changeKind.body.code).toBe("CONSUMER_KIND_REFUSED");

    // 5. Creating a brand-new secret with a refused consumer MUST still be rejected!
    const brandNewBad = await api("secrets", "POST", {
      name: "brand-new-gh",
      kind: "github_pat",
      value: "ghp_new_999",
      allowedConsumers: ["channel:tg-bot"],
    });
    expect(brandNewBad.status).toBe(400);
    expect(brandNewBad.body.code).toBe("CONSUMER_KIND_REFUSED");
  });
});
