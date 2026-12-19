/**
 * Regression suite for v0.6.20 W1-4:
 * 1. Expanded health hints (model_cooling, stale_override, slot_kind_mismatch,
 *    plugin_hooks_degraded, vault_consumers_issue, jobs_attention.pausedFailed)
 * 2. Cross-platform user-ID check in ACL (PUT /api/acl, PUT /api/permissions/grant, acl_grant)
 * 3. Vault consumer kind check on write (POST /api/secrets via consumerRefusal)
 * 4. Plugin host zero-SDK fixes (CJK token estimate, sanitized error classes,
 *    distinct memory save refusal reasons, history replyToUserId)
 * 5. PluginHooks.subscribedKinds, channel-driver dynamicTools visibility,
 *    and ChannelManager lastInboundAt DB fallback
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import { ChannelDriverRegistry, type DriverRegistration } from "../src/channels/drivers";
import { ChannelManager } from "../src/channels/manager";
import { ChannelRegistry } from "../src/channels/registry";
import type { AppConfig } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import {
  collectHealthHints,
  describeHint,
  dismissHint,
  healthHints,
  hintId,
  isHintId,
  type HealthHint,
} from "../src/features/health";
import { createKernel } from "../src/kernel";
import { BudgetExhaustedError } from "../src/llm/budget";
import { LlmError } from "../src/llm/types";
import { registerSecret } from "../src/logger";
import { AutoExtractService } from "../src/memory/auto-extract";
import { MemoryRecall } from "../src/memory/search";
import { PlaybookRegistry } from "../src/playbooks";
import {
  createPluginManager,
  PluginEngine,
  PluginHooks,
  PluginScopes,
  registerHostVirtualModules,
} from "../src/plugins";
import { createHistoryReader, createMemoryBridge, PluginLlmGateway } from "../src/plugins/host";
import { permissionsHash, type PermissionGrant } from "../src/plugins/permissions";
import { CAPABILITIES, scopeKeyOf } from "../src/scope";
import { PluginBudgetError, PluginToolError } from "../src/sdk/errors";
import { defineChannelTool, type ChannelInstanceContext } from "../src/sdk";
import { SecretsVault } from "../src/secrets/vault";
import { createToolExecutor } from "../src/tools";
import { TaskTracker } from "../src/util/tasks";
import { handlePluginRuntimeApi } from "../src/web-admin/plugin-routes";
import { handleAdminApi, type WebAdminDeps } from "../src/web-admin/routes";
import {
  addOwner,
  FakeChannel,
  FakeLlm,
  freshRepos,
  groupScope,
  inbound,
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
import { ledgerSetup } from "./learning-helpers";
import { pluginPackage, type TestPackage } from "./plugin-bundles";

registerHostVirtualModules();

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
// 1. Expanded Health Hints
// ---------------------------------------------------------------------------

describe("W1-4.1 · expanded health hints", () => {
  const NOW = 1_750_000_000_000;
  const MIN = 60_000;

  test("model_cooling surfaces primary slot models cooling > 30 minutes, deduped and capped at 5", () => {
    const repos = makeRepos();
    for (let i = 1; i <= 7; i++) {
      repos.providers.upsert({
        id: `p${i}`, protocol: "openai", baseUrl: `https://p${i}.example/v1`, apiKey: `sk-key-${i}`, extraHeaders: {}, enabled: true,
      });
    }
    const baseSlot = { temperature: 0.5, maxTokens: 1024, timeoutMs: 30_000 };
    repos.providers.assignSlot({ slot: "chat", providerId: "p1", modelId: "gpt-4o", ...baseSlot });
    repos.providers.assignSlot({ slot: "agent", providerId: "p1", modelId: "gpt-4o", ...baseSlot }); // duplicate primary
    repos.providers.assignSlot({ slot: "digest", providerId: "p2", modelId: "gpt-4o-mini", ...baseSlot });
    repos.providers.assignSlot({ slot: "guard", providerId: "p3", modelId: "m3", ...baseSlot });
    repos.providers.assignSlot({ slot: "planner", providerId: "p4", modelId: "m4", ...baseSlot });
    repos.providers.assignSlot({ slot: "fast", providerId: "p5", modelId: "m5", ...baseSlot });
    repos.providers.assignSlot({ slot: "embedding", providerId: "p6", modelId: "text-embedding-3-small", ...baseSlot });

    const hints = healthHints({
      repos,
      now: () => NOW,
      cooldowns: () => [
        { providerId: "p1", modelId: "gpt-4o", until: NOW + 45 * MIN },
        { providerId: "p2", modelId: "gpt-4o-mini", until: NOW + 30 * MIN }, // exactly 30 min -> ignored
        { providerId: "p3", modelId: "m3", until: NOW + 31 * MIN },
        { providerId: "p4", modelId: "m4", until: NOW + 60 * MIN },
        { providerId: "p5", modelId: "m5", until: NOW + 90 * MIN },
        { providerId: "p6", modelId: "text-embedding-3-small", until: NOW + 120 * MIN },
        { providerId: "p7", modelId: "unassigned", until: NOW + 180 * MIN }, // not a primary slot model -> ignored
      ],
    }).filter((h) => h.code === "model_cooling");

    expect(hints).toHaveLength(5);
    expect(hints[0]).toEqual({ code: "model_cooling", providerId: "p1", modelId: "gpt-4o", minutesLeft: 45 });
    expect(hints.some((h) => h.providerId === "p2")).toBe(false);
    expect(hints.some((h) => h.providerId === "p7")).toBe(false);

    const id = hintId(hints[0]!);
    expect(id).toBe("model_cooling:p1/gpt-4o");
    expect(isHintId(id)).toBe(true);
    expect(isHintId("model_cooling")).toBe(false);
    expect(isHintId("model_cooling:bad_prov/m")).toBe(false);
    expect(describeHint(hints[0]!)).toContain("p1/gpt-4o");
    expect(describeHint(hints[0]!)).toContain("45");
  });

  test("stale_override flags active groups and DMs with missing/disabled provider or disabled model row, capped at 5", () => {
    const repos = makeRepos();
    repos.providers.upsert({ id: "alive", protocol: "openai", baseUrl: "https://a.example/v1", apiKey: "sk-1", extraHeaders: {}, enabled: true });
    repos.providers.upsert({ id: "off", protocol: "openai", baseUrl: "https://b.example/v1", apiKey: "sk-2", extraHeaders: {}, enabled: false });
    repos.providers.upsertModel({ providerId: "alive", modelId: "disabled-model", displayName: "D", protocol: null, baseUrl: null, supportsVision: null, enabled: false });
    repos.providers.upsertModel({ providerId: "alive", modelId: "ok-model", displayName: "OK", protocol: null, baseUrl: null, supportsVision: null, enabled: true });

    const setOverride = (chatId: string, chatType: "group" | "private", isMember: boolean, providerId: string, modelId: string) => {
      const cfg = repos.settings.rememberChat({
        instanceId: INSTANCE, platform: PLATFORM, chatId, chatType, title: `Chat ${chatId}`, username: null, isMember,
      });
      repos.settings.updateChatConfig(cfg.scopeKey, { modelOverride: { providerId, modelId } });
      return cfg.scopeKey;
    };

    const s1 = setOverride("-1", "group", true, "missing", "gpt-4o");
    const s2 = setOverride("u1", "private", false, "off", "gpt-4o"); // DM counts as active even if isMember=false
    const s3 = setOverride("-2", "group", true, "alive", "disabled-model");
    setOverride("-3", "group", false, "missing", "gpt-4o"); // departed group -> ignored
    setOverride("-4", "group", true, "alive", "ok-model"); // healthy enabled model -> ignored
    setOverride("-5", "group", true, "alive", "unlisted-model"); // enabled provider + unlisted model -> ignored
    setOverride("-6", "group", true, "missing", "m6");
    setOverride("-7", "group", true, "missing", "m7");
    setOverride("-8", "group", true, "missing", "m8"); // 6th stale -> capped at 5

    const hints = healthHints({ repos }).filter((h) => h.code === "stale_override");
    expect(hints).toHaveLength(5);
    expect(hints.map((h) => h.scopeKey)).toEqual(expect.arrayContaining([s1, s2, s3]));
    expect(hints.some((h) => h.scopeKey.endsWith(":-3"))).toBe(false);
    expect(hints.some((h) => h.scopeKey.endsWith(":-4"))).toBe(false);
    expect(hints.some((h) => h.scopeKey.endsWith(":-5"))).toBe(false);

    const first = hints.find((h) => h.scopeKey === s1)!;
    expect(first).toMatchObject({ code: "stale_override", scopeKey: s1, title: "Chat -1", providerId: "missing", modelId: "gpt-4o" });
    expect(isHintId(hintId(first))).toBe(true);
    expect(isHintId("stale_override")).toBe(false);
    expect(isHintId("stale_override:not-a-scope")).toBe(false);
    expect(describeHint(first)).toContain("missing/gpt-4o");
  });

  test("slot_kind_mismatch flags wrong-kind multimodal slots while allowing Gemini chat on stt and unknown-kind models", () => {
    const repos = makeRepos();
    repos.providers.upsert({ id: "openai", protocol: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "sk-1", extraHeaders: {}, enabled: true });
    repos.providers.upsert({ id: "gemini", protocol: "gemini", baseUrl: "https://generativelanguage.googleapis.com", apiKey: "sk-2", extraHeaders: {}, enabled: true });
    const base = { temperature: 0, maxTokens: 1024, timeoutMs: 30_000 };

    // Wrong kinds:
    repos.providers.assignSlot({ slot: "embedding", providerId: "openai", modelId: "gpt-5.4", ...base });
    repos.providers.assignSlot({ slot: "image", providerId: "openai", modelId: "text-embedding-3-small", ...base });
    // Allowed: Gemini chat model on stt!
    repos.providers.assignSlot({ slot: "stt", providerId: "gemini", modelId: "gemini-2.5-flash", ...base });
    // Allowed: unlisted unknown-kind model (kindKnown === false) on tts!
    repos.providers.assignSlot({ slot: "tts", providerId: "openai", modelId: "custom-org-model-xyz", ...base });

    const hints = healthHints({ repos }).filter((h) => h.code === "slot_kind_mismatch");
    expect(hints).toEqual([
      { code: "slot_kind_mismatch", slot: "embedding", providerId: "openai", modelId: "gpt-5.4", kind: "chat" },
      { code: "slot_kind_mismatch", slot: "image", providerId: "openai", modelId: "text-embedding-3-small", kind: "embedding" },
    ]);
    for (const h of hints) {
      expect(isHintId(hintId(h))).toBe(true);
      expect(describeHint(h)).toContain(h.slot);
      expect(describeHint(h)).toContain(h.modelId);
    }
    expect(isHintId("slot_kind_mismatch")).toBe(false);
    expect(isHintId("slot_kind_mismatch:chat")).toBe(false);
  });

  test("plugin_hooks_degraded flags dropped > 0, timedOut >= 3, or failed >= 5", () => {
    const repos = makeRepos();
    const hints = healthHints({
      repos,
      hookStats: () => [
        { pluginId: "ok-plugin", stats: { delivered: 10, dropped: 0, timedOut: 2, failed: 4 } },
        { pluginId: "drop-plugin", stats: { delivered: 5, dropped: 1, timedOut: 0, failed: 0 } },
        { pluginId: "slow-plugin", stats: { delivered: 5, dropped: 0, timedOut: 3, failed: 0 } },
        { pluginId: "crash-plugin", stats: { delivered: 5, dropped: 0, timedOut: 0, failed: 5 } },
      ],
    }).filter((h) => h.code === "plugin_hooks_degraded");

    expect(hints).toEqual([
      { code: "plugin_hooks_degraded", pluginId: "drop-plugin", dropped: 1, timedOut: 0, failed: 0 },
      { code: "plugin_hooks_degraded", pluginId: "slow-plugin", dropped: 0, timedOut: 3, failed: 0 },
      { code: "plugin_hooks_degraded", pluginId: "crash-plugin", dropped: 0, timedOut: 0, failed: 5 },
    ]);
    const id = hintId(hints[0]!);
    expect(id).toBe("plugin_hooks_degraded:drop-plugin");
    expect(isHintId(id)).toBe(true);
    expect(isHintId("plugin_hooks_degraded")).toBe(false);
    expect(describeHint(hints[0]!)).toContain("drop-plugin");
  });

  test("vault_consumers_issue and jobs_attention.pausedFailed surface and are dismissible", () => {
    const repos = makeRepos();
    const scope = groupScope("-100");
    // Auto-paused job: disabled, failCount >= 3, last run failed
    const paused = repos.jobs.create({
      title: "GitHub Security Patrol", scopeKey: scope, jobKind: "agent", cronExpr: "0 9 * * *",
      runAt: null, instructionPrompt: "check", allowedTools: [], params: {}, createdBy: OWNER_ID,
    });
    repos.jobs.recordRun(paused.id, NOW - 3000, "e1");
    repos.jobs.recordRun(paused.id, NOW - 2000, "e2");
    repos.jobs.recordRun(paused.id, NOW - 1000, "e3");
    repos.jobs.setEnabled(paused.id, false);
    repos.taskStates.recordFailure({ jobId: paused.id, startedAt: NOW - 1000, finishedAt: NOW, error: "e3", summary: "failed" });

    // Disabled job with failCount < 3 -> NOT counted
    const manualOff = repos.jobs.create({
      title: "Manual Off", scopeKey: scope, jobKind: "agent", cronExpr: "0 9 * * *",
      runAt: null, instructionPrompt: "check", allowedTools: [], params: {}, createdBy: OWNER_ID,
    });
    repos.jobs.recordRun(manualOff.id, NOW - 1000, "e1");
    repos.jobs.setEnabled(manualOff.id, false);
    repos.taskStates.recordFailure({ jobId: manualOff.id, startedAt: NOW - 1000, finishedAt: NOW, error: "e1", summary: "failed" });

    const hints = healthHints({ repos, vaultIssues: () => 2 });
    const vaultHint = hints.find((h) => h.code === "vault_consumers_issue");
    const jobsHint = hints.find((h) => h.code === "jobs_attention");
    expect(vaultHint).toEqual({ code: "vault_consumers_issue", count: 2 });
    expect(jobsHint).toEqual({ code: "jobs_attention", failed: 0, uncertain: 0, pausedFailed: 1 });
    expect(isHintId("vault_consumers_issue")).toBe(true);
    expect(isHintId("vault_consumers_issue:extra")).toBe(false);
    expect(describeHint(vaultHint!)).toContain("2");
    expect(describeHint(jobsHint!)).toContain("1");

    expect(dismissHint(repos.settings, "vault_consumers_issue")).toBe(true);
    expect(collectHealthHints({ repos, vaultIssues: () => 2 }).hints.some((h) => h.code === "vault_consumers_issue")).toBe(false);
  });

  test("routes.ts wires cooldowns, hookStats, and vaultIssues into overview, health-hints, and onboarding", async () => {
    const { repos, secrets, deps, api } = makeAdminDeps();
    const now = Date.now();
    repos.providers.upsert({ id: "p1", protocol: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "sk-1", extraHeaders: {}, enabled: true });
    repos.providers.assignSlot({ slot: "chat", providerId: "p1", modelId: "gpt-4o", temperature: 0.5, maxTokens: 1024, timeoutMs: 30_000 });
    repos.providers.assignSlot({ slot: "digest", providerId: "p1", modelId: "gpt-4o-mini", temperature: 0.5, maxTokens: 1024, timeoutMs: 30_000 });
    deps.llm.cooldowns = () => [{ target: "p1/gpt-4o", until: now + 60 * 60_000, reason: "rate-limit" }];

    repos.plugins.upsert("noisy", true, {}, { permissions: { secrets: [] } });
    deps.plugins = {
      status: () => [{ id: "noisy", name: "Noisy", kind: "extension", active: true, contributes: { tools: [] }, templateIds: [] }],
    } as unknown as WebAdminDeps["plugins"];
    deps.pluginHooks = {
      allCommands: () => [],
      stats: (id: string) => id === "noisy" ? { delivered: 1, dropped: 2, timedOut: 0, failed: 0 } : { delivered: 0, dropped: 0, timedOut: 0, failed: 0 },
    };
    secrets.set({ name: "gh-pat", kind: "github_pat", value: "ghp_fixture1234567890", allowedConsumers: ["plugin:noisy"] });

    const overview = await api("overview");
    const onboarding = await api("onboarding");
    const direct = await api("health-hints");
    const expected: Array<HealthHint["code"]> = ["model_cooling", "plugin_hooks_degraded", "vault_consumers_issue"];
    expect((overview.body.healthHints.hints as HealthHint[]).map((h) => h.code).sort()).toEqual(expected);
    expect((onboarding.body.hints as HealthHint[]).map((h) => h.code).sort()).toEqual(expected);
    expect((direct.body.hints as HealthHint[]).map((h) => h.code).sort()).toEqual(expected);
  });
});

// ---------------------------------------------------------------------------
// 2. Cross-Platform User-ID Check in ACL (SEC-07)
// ---------------------------------------------------------------------------

describe("W1-4.2 · cross-platform ACL user-ID validation", () => {
  test("rejects explicit cross-platform IDs and known foreign-platform users via HTTP APIs while preserving valid & synthetic IDs", async () => {
    const { repos, api } = makeAdminDeps();
    repos.channels.create({ id: "tg-main", pluginId: "channel-telegram", platform: "telegram", name: "TG", enabled: true, config: {} });
    repos.channels.create({ id: "wx-main", pluginId: "channel-weixin", platform: "weixin", name: "WX", enabled: true, config: {} });
    repos.channels.create({ id: "fs-main", pluginId: "channel-feishu", platform: "feishu", name: "FS", enabled: true, config: {} });
    repos.channels.create({ id: "sl-main", pluginId: "channel-slack", platform: "slack", name: "SL", enabled: true, config: {} });
    const tgScope = scopeKeyOf("tg-main", "chat", "-1001295702174");
    const wxScope = scopeKeyOf("wx-main", "chat", "room1");
    const fsScope = scopeKeyOf("fs-main", "chat", "oc_123");

    // 1. WeChat ID into Telegram group -> rejected in both PUT /api/acl and PUT /api/permissions/grant
    const wxInTg = await api("acl", "PUT", { scopeKey: tgScope, subject: "o9cq80-abc123@im.wechat", capabilities: ["chat"] }, "en");
    expect(wxInTg.status).toBe(400);
    expect(wxInTg.body.code).toBe("CROSS_PLATFORM_USER");
    expect(wxInTg.body.error).toContain("weixin");
    expect(wxInTg.body.error).toContain("telegram");

    const wxInTgZh = await api("permissions/grant", "PUT", { scopeKey: tgScope, subject: "bot-xyz@im.bot", capabilities: ["chat"] }, "zh-CN");
    expect(wxInTgZh.status).toBe(400);
    expect(wxInTgZh.body.code).toBe("CROSS_PLATFORM_USER");
    expect(wxInTgZh.body.error).toContain("weixin");

    // Feishu OpenID into Telegram -> rejected
    const fsInTg = await api("acl", "PUT", { scopeKey: tgScope, subject: "ou_a1b2c3d4e5f6", capabilities: ["chat"] }, "en");
    expect(fsInTg.status).toBe(400);
    expect(fsInTg.body.code).toBe("CROSS_PLATFORM_USER");

    // Same IDs on their matching platforms -> accepted!
    expect((await api("acl", "PUT", { scopeKey: wxScope, subject: "o9cq80-abc123@im.wechat", capabilities: ["chat"] })).status).toBe(200);
    expect((await api("acl", "PUT", { scopeKey: fsScope, subject: "ou_a1b2c3d4e5f6", capabilities: ["chat"] })).status).toBe(200);

    // 2. Authoritative check: Slack owner/known user cannot be granted into Telegram
    repos.owners.add({ channelInstanceId: "sl-main", platform: "slack", platformUserId: "U01SLACKOWNER", displayName: "SlackOwner", verifiedVia: "web_admin" });
    repos.acl.upsertUser({ platform: "slack", userId: "U02SLACKMEM", displayName: "SlackMem", isBot: false });
    expect((await api("acl", "PUT", { scopeKey: tgScope, subject: "U01SLACKOWNER", capabilities: ["chat"] })).status).toBe(400);
    expect((await api("permissions/grant", "PUT", { scopeKey: tgScope, subject: "U02SLACKMEM", capabilities: ["chat"] })).status).toBe(400);

    // If the same userId IS also known on telegram, it is allowed
    repos.acl.upsertUser({ platform: "telegram", userId: "U02SLACKMEM", displayName: "TgSameId", isBot: false });
    expect((await api("acl", "PUT", { scopeKey: tgScope, subject: "U02SLACKMEM", capabilities: ["chat"] })).status).toBe(200);

    // 3. Synthetic test user IDs ("u1", "alice") not known on another platform -> still allowed!
    expect((await api("acl", "PUT", { scopeKey: tgScope, subject: "u1", capabilities: ["chat"] })).status).toBe(200);
    expect((await api("acl", "PUT", { scopeKey: tgScope, subject: "alice", capabilities: ["chat"] })).status).toBe(200);

    // 4. Legacy bad cross-platform rule already in DB can still be revoked via DELETE /api/acl
    repos.acl.grant(tgScope, "user", "o9cq80-legacy@im.wechat", ["chat"], OWNER_ID);
    const del = await api("acl", "DELETE", { scopeKey: tgScope, subject: "o9cq80-legacy@im.wechat" });
    expect(del.status).toBe(200);
    expect(repos.acl.getRule(tgScope, "user", "o9cq80-legacy@im.wechat")).toBeNull();
  });

  test("acl_grant tool rejects cross-platform user IDs while acl_revoke still cleans up legacy rules", async () => {
    const repos = makeRepos();
    repos.channels.create({ id: "tg-main", pluginId: "channel-telegram", platform: "telegram", name: "TG", enabled: true, config: {} });
    repos.channels.create({ id: "wx-main", pluginId: "channel-weixin", platform: "weixin", name: "WX", enabled: true, config: {} });
    repos.owners.add({ channelInstanceId: "tg-main", platform: "telegram", platformUserId: OWNER_ID, displayName: "Owner", verifiedVia: "test" });
    repos.owners.add({ channelInstanceId: "wx-main", platform: "weixin", platformUserId: "wx-owner-42", displayName: "WxOwner", verifiedVia: "test" });

    const tgScope = scopeKeyOf("tg-main", "chat", "-1001295702174");
    const fake = new FakeChannel("tg-main", "telegram");
    const { port, channels } = makePort(repos, fake);
    const admins = new AdminCache(channels, silentLog);
    const owners = new OwnerDirectory(repos.owners);
    const auth = new AuthService(repos.acl, admins, owners);
    const executor = createToolExecutor(silentLog);
    const services = makeServices(repos, port, { admins, auth, tools: executor });
    const ctx = toolCtx(services, { callerId: OWNER_ID, caps: CAPABILITIES, scopeKey: tgScope, isOwner: true });

    const wxRes = await executor.execute(
      { id: "c1", name: "acl_grant", argumentsJson: JSON.stringify({ subjectType: "user", subjectId: "o9cq80-1@im.wechat", capabilities: ["chat"] }) },
      ctx,
    );
    expect(wxRes.isError).toBe(true);
    expect(wxRes.content).toContain("weixin");
    expect(wxRes.content).toContain("telegram");

    const ownerRes = await executor.execute(
      { id: "c2", name: "acl_grant", argumentsJson: JSON.stringify({ subjectType: "user", subjectId: "wx-owner-42", capabilities: ["chat"] }) },
      ctx,
    );
    expect(ownerRes.isError).toBe(true);
    expect(ownerRes.content).toContain("weixin");

    // Revoking an existing legacy bad rule still succeeds
    repos.acl.grant(tgScope, "user", "o9cq80-1@im.wechat", ["chat"], OWNER_ID);
    const rev = await executor.execute(
      { id: "c3", name: "acl_revoke", argumentsJson: JSON.stringify({ subjectType: "user", subjectId: "o9cq80-1@im.wechat" }) },
      ctx,
    );
    expect(rev.isError).toBe(false);
    expect(repos.acl.getRule(tgScope, "user", "o9cq80-1@im.wechat")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 3. Vault Consumer Kind Check on Write (SEC-08)
// ---------------------------------------------------------------------------

describe("W1-4.3 · vault consumer kind validation on write", () => {
  test("POST /api/secrets rejects locally refused consumers (plugin, tool, channel) and ignores marketplace cache", async () => {
    const { repos, deps, api } = makeAdminDeps();
    repos.plugins.upsert("gh-only", true, {}, { permissions: { secrets: ["github_pat"], tools: ["gh_tool"] } });
    repos.plugins.upsert("no-secrets", true, {}, { permissions: { tools: ["plain_tool"] } });
    repos.plugins.upsert("wildcard-secrets", true, {}, { permissions: { secrets: ["*"] } });
    repos.channels.create({ id: "tg-bot", pluginId: "channel-telegram", platform: "telegram", name: "TG", enabled: true, config: {} });

    deps.plugins = {
      status: () => [
        { id: "gh-only", name: "GH", kind: "extension", contributes: { tools: ["gh_tool"] }, templateIds: [] },
        { id: "no-secrets", name: "NoSec", kind: "extension", contributes: { tools: ["plain_tool"] }, templateIds: [] },
        { id: "wildcard-secrets", name: "Wild", kind: "extension", contributes: { tools: [] }, templateIds: [] },
      ],
    } as unknown as WebAdminDeps["plugins"];
    deps.channelDrivers = {
      list: () => [{ pluginId: "channel-telegram", secretKinds: ["telegram_bot_token"] }],
    } as unknown as WebAdminDeps["channelDrivers"];
    // Marketplace listing claims remote-plugin accepts nothing — MUST NOT block local write!
    deps.marketplace = {
      cachedItems: () => [{ id: "remote-plugin", name: "Remote", permissions: { secrets: [] } }],
    } as unknown as WebAdminDeps["marketplace"];

    // 1. Channel refusing github_pat -> HTTP 400 + localized error
    const badChan = await api("secrets", "POST", {
      name: "my-gh-pat", kind: "github_pat", value: "ghp_test123", allowedConsumers: ["channel:tg-bot"],
    }, "en");
    expect(badChan.status).toBe(400);
    expect(badChan.body.code).toBe("CONSUMER_KIND_REFUSED");
    expect(badChan.body.error).toContain("channel:tg-bot");
    expect(badChan.body.error).toContain("github_pat");

    // 2. Installed plugin refusing api_key (Chinese locale)
    const badPlugin = await api("secrets", "POST", {
      name: "my-api", kind: "api_key", value: "sk-123", allowedConsumers: ["plugin:gh-only"],
    }, "zh-CN");
    expect(badPlugin.status).toBe(400);
    expect(badPlugin.body.code).toBe("CONSUMER_KIND_REFUSED");
    expect(badPlugin.body.error).toContain("plugin:gh-only");

    // 3. Tool of a running plugin with no secrets permission -> refused
    const badTool = await api("secrets", "POST", {
      name: "tool-key", kind: "github_pat", value: "ghp_123", allowedConsumers: ["tool:plain_tool"],
    }, "en");
    expect(badTool.status).toBe(400);
    expect(badTool.body.code).toBe("CONSUMER_KIND_REFUSED");

    // 4. Matching local consumers, wildcard secret permission, unknown/uninstalled consumer, marketplace-only consumer, template, mcp, * -> ALLOWED
    const ok = await api("secrets", "POST", {
      name: "ok-pat",
      kind: "github_pat",
      value: "ghp_ok123",
      allowedConsumers: ["plugin:gh-only", "tool:gh_tool", "plugin:wildcard-secrets", "plugin:remote-plugin", "tool:custom_uninstalled", "mcp:srv", "template:t1", "*"],
    });
    expect(ok.status).toBe(201);

    // 5. Matching channel consumer -> ALLOWED
    const okChan = await api("secrets", "POST", {
      name: "tg-tok", kind: "telegram_bot_token", value: "123:abc", allowedConsumers: ["channel:tg-bot"],
    });
    expect(okChan.status).toBe(201);

    // 6. Changing an existing secret's kind so its kept consumer refuses it -> rejected HTTP 400!
    const badKindChange = await api("secrets", "POST", { name: "tg-tok", kind: "github_pat" });
    expect(badKindChange.status).toBe(400);
    expect(badKindChange.body.code).toBe("CONSUMER_KIND_REFUSED");
  });
});

// ---------------------------------------------------------------------------
// 4. Plugin Host Zero-SDK Fixes
// ---------------------------------------------------------------------------

describe("W1-4.4 · plugin host fixes (CJK estimate, error classes, memory reasons, history replyToUserId)", () => {
  const PLUGIN = "demo-bot";
  const never = new AbortController().signal;

  test("PluginLlmGateway uses CJK-aware estimateTokens for budget gating and fallback accounting", async () => {
    const repos = makeRepos();
    repos.plugins.upsert(PLUGIN, true);
    repos.plugins.setLlmBudget(PLUGIN, 100);
    const llm = new FakeLlm(() => ({ text: "你好".repeat(30) })); // 60 CJK chars = 60 tokens
    const gateway = new PluginLlmGateway({ llm, usage: repos.usage, plugins: repos.plugins, timeZone: "UTC" });

    // 150 CJK chars is ~150 tokens (> 100 limit), whereas old /4 would wrongly estimate 38 tokens!
    const err = await gateway
      .generate(PLUGIN, { purpose: "summary", messages: [{ role: "user", content: "测".repeat(150) }] }, never)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PluginBudgetError);
    expect(llm.calls).toHaveLength(0);

    // 30 CJK chars fits inside 100 budget; fallback charge counts 30 input + 60 output = 90 tokens!
    const res = await gateway.generate(PLUGIN, { purpose: "summary", messages: [{ role: "user", content: "测".repeat(30) }] }, never);
    expect(res.budget.used).toBe(90);
    expect(res.budget.remaining).toBe(10);
  });

  test("PluginLlmGateway exposes sanitized error classes without leaking upstream bodies or URLs", async () => {
    const repos = makeRepos();
    const cases: Array<[unknown, string]> = [
      [new BudgetExhaustedError({ kind: "global", subject: null, limit: { usd: 1, tokens: 0 }, spent: { tokens: 100, costMicroUsd: 1_000_000 } }), "The model call failed (budget)."],
      [new LlmError("rate limited https://secret.internal/v1 key=sk-secret", 429, "sk-secret"), "The model call failed (HTTP 429, rate-limit)."],
      [new LlmError("unauthorized sk-secret", 401, "Bearer sk-secret"), "The model call failed (HTTP 401, auth)."],
      [new LlmError("upstream 503", 503, "internal trace"), "The model call failed (HTTP 503, server)."],
      [new LlmError("blocked by policy", undefined, "unsafe", { kind: "policy" }), "The model call failed (refusal)."],
      [new LlmError("context_length_exceeded", 400, "prompt is too long"), "The model call failed (HTTP 400, too-long)."],
      [new Error("request timed out"), "The model call failed (timeout)."],
      [new TypeError("fetch failed"), "The model call failed (network)."],
    ];

    for (const [thrown, expectedMessage] of cases) {
      const llm = new FakeLlm(() => { throw thrown; });
      const gateway = new PluginLlmGateway({ llm, usage: repos.usage, plugins: repos.plugins, timeZone: "UTC" });
      const err = await gateway
        .generate(PLUGIN, { purpose: "summary", messages: [{ role: "user", content: "hi" }] }, never)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PluginToolError);
      expect(err).not.toBeInstanceOf(PluginBudgetError);
      expect((err as Error).message).toBe(expectedMessage);
      expect((err as Error).message).not.toContain("sk-secret");
      expect((err as Error).message).not.toContain("secret.internal");
    }
  });

  test("createMemoryBridge().save() distinguishes protected value, stale past event, and full conversation memory", async () => {
    const secret = "w14-protected-secret-9f2a8b";
    registerSecret(secret);
    const repos = makeRepos();
    const { ledger } = ledgerSetup({ repos, actions: false });
    const writer = new AutoExtractService({
      repos,
      llm: new FakeLlm(() => { throw new Error("unused"); }),
      slotAvailable: () => false,
      enabled: () => true,
      mode: () => "auto",
      ledger,
      tasks: new TaskTracker(),
      log: silentLog,
    });
    const recall = new MemoryRecall({ repos, embedder: () => undefined, scrub: (t) => t });
    const bridge = createMemoryBridge({ recall: (q) => recall.recall(q), writer });
    const scope = groupScope("-100501");

    // 1. Protected value -> says protected value, NOT memory full
    const secRefusal = await bridge.save(PLUGIN, scope, `Deploy token is ${secret}`, {});
    expect(secRefusal).toEqual({ status: "refused", reason: "the text holds a protected value" });

    // 2. Stale past event -> distinct reason
    const staleRefusal = await bridge.save(PLUGIN, scope, "Conference happened on 2020-01-15", { category: "event" });
    expect(staleRefusal.status).toBe("refused");
    expect(staleRefusal.reason).toContain("past");
    expect(staleRefusal.reason).not.toContain("protected");
    expect(staleRefusal.reason).not.toContain("full");

    // 3. Full conversation memory -> says memory is full, NOT protected value
    const insert = repos.db.query(
      `INSERT INTO memories (scope_key, target_user_id, fact, created_by, created_at, category, pinned, expires_at, updated_at, source, confidence, visibility)
       VALUES (?1, NULL, ?2, '7', ?3, 'fact', 0, NULL, 0, 'auto', 0.6, 'scope')`,
    );
    repos.db.transaction(() => {
      for (let i = 0; i < 2_000; i++) insert.run(scope, `Human memory item #${i}`, Date.now());
    })();
    const fullRefusal = await bridge.save(PLUGIN, scope, "Clean plugin observation", {});
    expect(fullRefusal).toEqual({ status: "refused", reason: "the conversation's memory is full" });
  });

  test("createHistoryReader() populates replyToUserId from fetched batch and DB lookup", () => {
    const repos = makeRepos();
    const scope = groupScope("-100502");
    repos.messages.upsert({ scopeKey: scope, messageId: "m1", senderId: "alice-1", senderName: "Alice", replyToId: null, kind: "text", content: "older root", createdAt: 1_000 });
    repos.messages.upsert({ scopeKey: scope, messageId: "m2", senderId: "bob-2", senderName: "Bob", replyToId: "m1", kind: "text", content: "reply to older", createdAt: 2_000 });
    repos.messages.upsert({ scopeKey: scope, messageId: "m3", senderId: "carol-3", senderName: "Carol", replyToId: "m2", kind: "text", content: "reply in batch", createdAt: 3_000 });
    repos.messages.upsert({ scopeKey: scope, messageId: "m4", senderId: "dave-4", senderName: "Dave", replyToId: "missing-99", kind: "text", content: "reply to missing", createdAt: 4_000 });

    const read = createHistoryReader(repos.messages);
    // Limit 3 fetches m2, m3, m4 (so m1 is outside batch and must be resolved via messages.get)
    const history = read(scope, 3);
    expect(history.map((m) => m.messageId)).toEqual(["m2", "m3", "m4"]);
    expect(history[0]!.replyToMessageId).toBe("m1");
    expect(history[0]!.replyToUserId).toBe("alice-1");
    expect(history[1]!.replyToMessageId).toBe("m2");
    expect(history[1]!.replyToUserId).toBe("bob-2");
    expect(history[2]!.replyToMessageId).toBe("missing-99");
    expect(history[2]!.replyToUserId).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 5. Hook Subscriptions, Channel-Driver Dynamic Tools & lastInboundAt Fallback
// ---------------------------------------------------------------------------

describe("W1-4.5 · hook subscriptions, channel-driver dynamicTools & lastInboundAt fallback", () => {
  const CAPABILITIES_MIN = {
    richFormat: "plain", maxMessageLength: 1000, supportsThreads: false, supportsEdit: false, supportsDelete: false,
    supportsFiles: false, supportsTyping: false, supportsButtons: false, supportsModeration: false,
  } as const;

  test("PluginHooks.subscribedKinds tracks active subscriptions and runtime API exposes subscribed & dynamicTools", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "tgseek-w14-"));
    const repos = makeRepos();
    disposers.push(() => rmSync(dataDir, { recursive: true, force: true }));

    const scopes = new PluginScopes(repos.pluginScopes);
    const hooks = new PluginHooks({ scopes, log: silentLog });
    expect(hooks.subscribedKinds("obs")).toEqual([]);
    const offMsg = hooks.on("message", "obs", () => {});
    const offReact = hooks.on("reaction", "obs", () => {});
    expect(hooks.subscribedKinds("obs")).toEqual(["message", "reaction"]);
    offMsg();
    expect(hooks.subscribedKinds("obs")).toEqual(["reaction"]);
    offReact();
    expect(hooks.subscribedKinds("obs")).toEqual([]);

    // Set up a channel driver plugin with dynamic native tools
    const channels = new ChannelRegistry(silentLog);
    const tools = createToolExecutor(silentLog);
    const channelDrivers = new ChannelDriverRegistry(channels, repos.channels, {}, silentLog, {}, tools);
    await channels.startAll(() => undefined);
    disposers.push(() => channelDrivers.stopAll());

    const ctx = createKernel({
      repos, tools, playbooks: new PlaybookRegistry(), secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
      channels, channelDrivers, http: new ReadOnlyHttpClient(), tasks: new TaskTracker(), log: silentLog,
      appConfig: { timeZone: "UTC" } as AppConfig, pluginHost: { scopes, hooks },
    }, silentLog);
    const manager = createPluginManager(ctx, silentLog);
    disposers.push(() => manager.disposeAll());
    const engine = new PluginEngine({ dataDir, manager, repos, channelDrivers, log: silentLog, coreVersion: "0.6.20" });

    const pkg = pluginPackage({
      id: "chan-demo",
      risk: "elevated",
      permissions: { channel: ["demo"], tools: ["demo_topic", "demo_pin"], automation: ["observe:message"] },
      setup: `
        api.on("message", () => {});
      `,
    });
    const approve = (p: TestPackage) => ({ approval: { approved: true, permissionsHash: permissionsHash(p.manifest as unknown as PermissionGrant) } });
    await engine.install({ manifest: pkg.manifest, bundle: pkg.bundle, sourceId: null }, approve(pkg));
    await engine.enable("chan-demo");

    // Register a driver owned by chan-demo with 2 dynamic channel tools
    const reg: DriverRegistration = {
      pluginId: "chan-demo",
      hosts: [],
      toolPermissions: ["demo_topic", "demo_pin"],
      driver: {
        platform: "demo",
        name: "Demo",
        description: "Demo channel",
        capabilities: CAPABILITIES_MIN,
        instanceConfigSchema: z.object({}),
        createInstance(c: ChannelInstanceContext) {
          return {
            async start() {},
            async stop() {},
            port: { identity: { platform: "demo", id: "b1", name: "Bot" }, async send() { return "1"; } },
            tools: [
              defineChannelTool({ name: "demo_topic", description: "Topic", schema: z.object({}), anyOf: ["chat"], async execute() { return { ok: true }; } }),
              defineChannelTool({ name: "demo_pin", description: "Pin", schema: z.object({}), anyOf: ["chat"], async execute() { return { ok: true }; } }),
            ],
          };
        },
      },
      context(base) {
        return {
          instanceId: base.instance.id, platform: base.instance.platform, name: base.instance.name, config: base.config,
          proxyMode: base.instance.proxyMode, signal: base.signal, http: base.http, webhookPath: base.webhookPath, wsPath: base.wsPath,
          inbound: base.inbound, actions: base.actions, verification: base.verification, reportStatus: base.reportStatus,
        } as unknown as ChannelInstanceContext;
      },
    };
    channelDrivers.register(reg);
    const chManager = new ChannelManager({ drivers: channelDrivers, repo: repos.channels, channels, settings: repos.settings, log: silentLog });
    await chManager.create({ id: "demo-1", platform: "demo", name: "Demo 1", config: {}, enabled: true });

    // PluginView exposes dynamicTools AND merges them into contributes.tools
    const view = engine.get("chan-demo")!;
    expect(view.dynamicTools).toEqual(["demo_pin", "demo_topic"]);
    expect(view.contributes.tools).toEqual(expect.arrayContaining(["demo_pin", "demo_topic"]));

    // GET /api/plugins/<id>/runtime exposes both subscribed and dynamicTools
    const url = new URL("http://localhost/api/plugins/chan-demo/runtime");
    const res = await handlePluginRuntimeApi(new Request(url), url, { repos, engine, scopes, hooks, channelDrivers });
    expect(res!.status).toBe(200);
    const runtime = ((await res!.json()) as { runtime: Record<string, any> }).runtime;
    expect(runtime.subscribed).toEqual(["message"]);
    expect(runtime.events).toEqual({ delivered: 0, failed: 0, timedOut: 0, dropped: 0 });
    expect(runtime.dynamicTools).toEqual(["demo_pin", "demo_topic"]);

    // Also verified through handleAdminApi even when PluginEngine was NOT given channelDrivers!
    const engineWithoutDrivers = new PluginEngine({ dataDir, manager, repos, log: silentLog, coreVersion: "0.6.20" });
    const adminDeps: WebAdminDeps = {
      repos,
      owners: new OwnerDirectory(repos.owners),
      secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
      playbooks: new PlaybookRegistry(),
      llm: { clearCooldown: () => 0, cooldowns: () => [], probe: async (p, m) => ({ providerId: p, modelId: m, ok: true, steps: [] }) },
      jobs: { nextRun: () => null, setEnabled: async (id) => repos.jobs.get(id), runNow: () => true },
      pluginEngine: engineWithoutDrivers,
      pluginScopes: scopes,
      pluginHooks: hooks,
      channelDrivers,
    };
    const pluginsRes = await handleAdminApi(new Request("http://localhost/api/plugins"), new URL("http://localhost/api/plugins"), adminDeps);
    const listed = ((await pluginsRes.json()) as { plugins: Array<{ id: string; dynamicTools?: string[]; contributes: { tools: string[] } }> }).plugins;
    const listedChan = listed.find((p) => p.id === "chan-demo")!;
    expect(listedChan.dynamicTools).toEqual(["demo_pin", "demo_topic"]);
    expect(listedChan.contributes.tools).toEqual(expect.arrayContaining(["demo_pin", "demo_topic"]));

    // Stopping the channel instance clears dynamicTools
    await chManager.stop("demo-1");
    expect(engine.get("chan-demo")!.dynamicTools ?? []).toEqual([]);
    const stoppedRtRes = await handlePluginRuntimeApi(new Request(url), url, { repos, engine, scopes, hooks, channelDrivers });
    expect(((await stoppedRtRes!.json()) as { runtime: { dynamicTools: string[] } }).runtime.dynamicTools).toEqual([]);
  });

  test("ChannelManager falls back to stored chat lastMessageAt on restart and prefers live lastInboundAt once received", async () => {
    const repos = makeRepos();
    const channels = new ChannelRegistry(silentLog);
    const drivers = new ChannelDriverRegistry(channels, repos.channels, {}, silentLog);
    await channels.startAll(() => undefined);
    disposers.push(() => drivers.stopAll());

    const reg: DriverRegistration = {
      pluginId: "wx-plugin",
      hosts: [],
      driver: {
        platform: "weixin",
        name: "Weixin",
        description: "Test",
        capabilities: CAPABILITIES_MIN,
        instanceConfigSchema: z.object({}),
        createInstance(c: ChannelInstanceContext) {
          return {
            async start() {},
            async stop() {},
            port: { identity: { platform: "weixin", id: "bot1", name: "WX" }, async send() { return "1"; } },
          };
        },
      },
      context(base) {
        return {
          instanceId: base.instance.id, platform: base.instance.platform, name: base.instance.name, config: base.config,
          proxyMode: base.instance.proxyMode, signal: base.signal, http: base.http, webhookPath: base.webhookPath, wsPath: base.wsPath,
          inbound: base.inbound, actions: base.actions, verification: base.verification, reportStatus: base.reportStatus,
        } as unknown as ChannelInstanceContext;
      },
    };
    drivers.register(reg);

    // Seed stored chat history for wx-claw BEFORE start (simulating restart)
    const chat1 = repos.settings.ensureChat({ instanceId: "wx-claw", platform: "weixin", chatId: "u1", chatType: "private", title: "U1" });
    const chat2 = repos.settings.ensureChat({ instanceId: "wx-claw", platform: "weixin", chatId: "u2", chatType: "private", title: "U2" });
    const other = repos.settings.ensureChat({ instanceId: "other-bot", platform: "weixin", chatId: "u3", chatType: "private", title: "U3" });
    repos.settings.touchLastMessage(chat1.scopeKey, 1_700_000_100_000);
    repos.settings.touchLastMessage(chat2.scopeKey, 1_700_000_500_000);
    repos.settings.touchLastMessage(other.scopeKey, 1_700_000_999_000); // different instance -> must NOT bleed

    // 1. Direct ChannelManager with `settings` dep
    const manager = new ChannelManager({ drivers, repo: repos.channels, channels, settings: repos.settings, log: silentLog });
    const created = await manager.create({ id: "wx-claw", platform: "weixin", name: "WX Claw", config: {}, enabled: true });
    expect(created.health?.lastInboundAt).toBe(1_700_000_500_000);

    // Instance with no history stays undefined
    const fresh = await manager.create({ id: "wx-empty", platform: "weixin", name: "WX Empty", config: {}, enabled: true });
    expect(fresh.health?.lastInboundAt).toBeUndefined();

    // 2. ChannelManager constructed WITHOUT `settings` (as in src/index.ts), served through handleAdminApi GET /api/channels
    const bareManager = new ChannelManager({ drivers, repo: repos.channels, channels, log: silentLog });
    const adminDeps: WebAdminDeps = {
      repos,
      owners: new OwnerDirectory(repos.owners),
      secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }),
      playbooks: new PlaybookRegistry(),
      llm: { clearCooldown: () => 0, cooldowns: () => [], probe: async (p, m) => ({ providerId: p, modelId: m, ok: true, steps: [] }) },
      jobs: { nextRun: () => null, setEnabled: async (id) => repos.jobs.get(id), runNow: () => true },
      channelManager: bareManager,
      channelDrivers: drivers,
    };
    const apiRes = await handleAdminApi(new Request("http://localhost/api/channels"), new URL("http://localhost/api/channels"), adminDeps);
    const list = ((await apiRes.json()) as { channels: Array<{ id: string; health: { lastInboundAt?: number } | null }> }).channels;
    expect(list.find((c) => c.id === "wx-claw")?.health?.lastInboundAt).toBe(1_700_000_500_000);
    expect(list.find((c) => c.id === "wx-empty")?.health?.lastInboundAt).toBeUndefined();

    // 3. Once a live inbound message arrives, live lastInboundAt takes precedence!
    const beforeLive = Date.now();
    await channels.dispatch("wx-claw", { type: "message", message: inbound({ text: "hello", instanceId: "wx-claw", platform: "weixin" }) });
    const afterLive = manager.get("wx-claw")!;
    expect(afterLive.health?.lastInboundAt).toBeGreaterThanOrEqual(beforeLive);
  });
});
