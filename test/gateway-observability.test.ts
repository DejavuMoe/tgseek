/**
 * Gateway and observability (v0.6.13):
 *
 * - DU-33: a resting model or key keeps the class of the failure that sent it to rest (never the provider's text),
 *   across a restart, and the console and `sys_status` show it;
 * - DU-35: seven days of input and cached tokens per model on the Models page, and the `low_prompt_cache` hint for
 *   a busy conversation model that reads almost nothing from the provider's prompt cache;
 * - DU-36: a switch per provider for its own web search, and `auto` saying why it uses it;
 * - DU-42: a health hint dismissed in the console stays hidden for good (kept in SQLite), and can be restored.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { OwnerDirectory } from "../src/auth";
import { openDatabase } from "../src/db/client";
import { migrate } from "../src/db/migrations";
import { createRepos, type Repos } from "../src/db/repo";
import type { Provider } from "../src/db/repo/providers";
import {
  collectHealthHints, describeHint, DISMISSED_HINTS_KEY, dismissedHints, dismissHint, healthHints, hintId, isHintId, MAX_DISMISSED_HINTS,
  PROMPT_CACHE_MIN_CALLS, PROMPT_CACHE_WINDOW_MS, promptCacheHints, restoreAllHints, restoreHint, type HealthHint,
} from "../src/features/health";
import { CACHE_REPORTING_KEY, CacheReportingBook, MAX_CACHE_REPORTERS, reportsPromptCache } from "../src/llm/cache-reporting";
import { mediaFailureClass, MultimodalClient } from "../src/llm/multimodal";
import { COOLDOWNS_KEY, LlmRegistry } from "../src/llm/registry";
import { LlmError, type LlmGenerateResult, type ResolvedTarget } from "../src/llm/types";
import { PlaybookRegistry } from "../src/playbooks";
import { SecretsVault } from "../src/secrets/vault";
import { nativeSearchPolicy, RuntimeSettings, runtimeSettingsSchema, searchSettingsSchema, type NativeSearchPolicy, type SearchSettings } from "../src/settings";
import { WebAdminServer, type WebAdminDeps } from "../src/web-admin";
import { handleOnboardingApi } from "../src/web-admin/onboarding-routes";
import { SearchService } from "../src/web/search";
import { ToolError } from "../src/tools/types";
import { msg } from "../src/i18n";
import { freshRepos, silentLog, TEST_KEY, TEST_KEYS } from "./helpers";

const disposers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
});

function repos(): Repos {
  const r = freshRepos();
  disposers.push(() => r.db.close());
  return r;
}

function addProvider(r: Repos, id: string, over: Partial<Provider> = {}): Provider {
  return r.providers.upsert({ id, protocol: "openai", baseUrl: `https://${id}.example/v1`, apiKey: `sk-${id}-key-123456`, extraHeaders: {}, enabled: true, ...over });
}

// ---------------------------------------------------------------------------
// A scripted provider: Chat Completions, Anthropic Messages and embeddings. A model listed in `failures` answers with
// that status (and the wait in `waits`) and a body that echoes a secret; `slow` models answer after the slot's timeout.

let server: ReturnType<typeof Bun.serve>;
const failures = new Map<string, number>();
const waits = new Map<string, string>();
const slow = new Set<string>();
/** Models asked, in order. */
const hits: string[] = [];
/** Keys the endpoint refuses (401), whatever the model. */
const refusedKeys = new Set<string>();
const SECRET_ECHO = "upstream says: invalid key sk-live-SECRET-0123456789 for https://user:pw@internal.example";

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body = (await req.json()) as { model: string };
      hits.push(body.model);
      const key = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? req.headers.get("x-api-key") ?? "";
      if (refusedKeys.has(key)) return Response.json({ error: { message: SECRET_ECHO } }, { status: 401 });
      if (slow.has(body.model)) await Bun.sleep(300);
      const status = failures.get(body.model);
      const wait = waits.get(body.model);
      if (status) return Response.json({ error: { message: SECRET_ECHO } }, { status, headers: wait ? { "retry-after": wait } : {} });
      if (path === "/v1/messages") {
        return Response.json({
          id: "msg_1", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: `reply from ${body.model}` }],
          stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 0 },
        });
      }
      if (path === "/v1/embeddings") return Response.json({ data: [{ embedding: [1, 0, 0.5] }], usage: { prompt_tokens: 3 } });
      // "reporter" says how much came from its cache (0); every other model says nothing about a cache.
      const usage = body.model === "reporter"
        ? { prompt_tokens: 1_000, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } }
        : { prompt_tokens: 1_000, completion_tokens: 5 };
      return Response.json({ choices: [{ message: { content: `reply from ${body.model}` }, finish_reason: "stop" }], usage });
    },
  });
});
afterAll(() => {
  server.stop(true);
});

function gateway(r = repos()) {
  failures.clear();
  waits.clear();
  slow.clear();
  hits.length = 0;
  refusedKeys.clear();
  const baseUrl = `http://localhost:${server.port}/v1`;
  addProvider(r, "main", { baseUrl });
  r.providers.assignSlot({ slot: "chat", providerId: "main", modelId: "primary", temperature: 0.5, maxTokens: 100, timeoutMs: 5_000 });
  const clock = { t: 5_000_000 };
  const registry = new LlmRegistry(r, silentLog, () => clock.t);
  const ask = () => registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "hi" }] });
  return { repos: r, registry, clock, ask };
}

describe("DU-33: why a model rests", () => {
  test("a rest keeps the class of the failure, never the provider's text, and survives a restart", async () => {
    const { repos: r, registry, clock, ask } = gateway();
    failures.set("primary", 429);
    await expect(ask()).rejects.toThrow();
    expect(registry.cooldowns()).toEqual([{ target: "main/primary", until: expect.any(Number), reason: "rate-limit" }]);
    expect(registry.cooldownReason({ provider: r.providers.get("main")!, modelId: "primary" })).toBe("rate-limit");

    const stored = r.settings.get(COOLDOWNS_KEY)!;
    expect(stored).not.toContain("SECRET");
    expect(stored).not.toContain("sk-");
    expect(stored).not.toContain("internal.example");
    expect(JSON.parse(stored)).toEqual({ "m:main/primary": { until: expect.any(Number), reason: "rate-limit" } });

    // Another process reads the same record.
    const restarted = new LlmRegistry(r, silentLog, () => clock.t);
    expect(restarted.cooldowns()).toEqual([{ target: "main/primary", until: expect.any(Number), reason: "rate-limit" }]);
  });

  test("each failure class is named: a server error, a refused account, a timeout", async () => {
    const { registry, ask } = gateway();
    failures.set("primary", 500);
    await expect(ask()).rejects.toThrow();
    expect(registry.cooldowns()[0]?.reason).toBe("server");
    registry.clearCooldown();
    failures.set("primary", 402);
    await expect(ask()).rejects.toThrow();
    expect(registry.cooldowns()[0]?.reason).toBe("auth");
    // A model rested outside `generate` (an embedding call) names its class; a named wait says how long, never why.
    registry.clearCooldown();
    const target = registry.resolve("chat");
    registry.restModel(target, undefined, "timeout");
    expect(registry.cooldowns()[0]?.reason).toBe("timeout");
    registry.restModel(target, 90_000);
    expect(registry.cooldowns()[0]?.reason).toBe("other");
    registry.restModel(target, 90_000, "server");
    expect(registry.cooldowns()[0]?.reason).toBe("server");
    registry.restModel(target);
    expect(registry.cooldowns()[0]?.reason).toBe("other");
  });

  test("a 503 that names a wait is a server error, not a rate limit, in chat and in embeddings", async () => {
    const { registry, clock, ask } = gateway();
    failures.set("primary", 503);
    waits.set("primary", "120");
    await expect(ask()).rejects.toThrow();
    expect(registry.cooldowns()).toEqual([{ target: "main/primary", until: clock.t + 150_000, reason: "server" }]);

    const r = repos();
    addProvider(r, "main", { baseUrl: `http://localhost:${server.port}/v1` });
    r.providers.assignSlot({ slot: "embedding", providerId: "main", modelId: "busy-vectors", temperature: 0, maxTokens: 0, timeoutMs: 5_000 });
    failures.set("busy-vectors", 503);
    waits.set("busy-vectors", "120");
    const llm = new LlmRegistry(r, silentLog);
    expect(await new MultimodalClient(llm, r).embed("query")).toBeNull();
    expect(llm.cooldowns()).toEqual([{ target: "main/busy-vectors", until: expect.any(Number), reason: "server" }]);
  });

  test("an embedding call that runs past its timeout rests the model as a timeout", async () => {
    gateway();
    const r = repos();
    addProvider(r, "main", { baseUrl: `http://localhost:${server.port}/v1` });
    r.providers.assignSlot({ slot: "embedding", providerId: "main", modelId: "slow-vectors", temperature: 0, maxTokens: 0, timeoutMs: 100 });
    slow.add("slow-vectors");
    const llm = new LlmRegistry(r, silentLog);
    expect(await new MultimodalClient(llm, r).embed("query")).toBeNull();
    expect(llm.cooldowns()).toEqual([{ target: "main/slow-vectors", until: expect.any(Number), reason: "timeout" }]);
    // Asked twice (one hiccup is tried again), and both times recorded as timeouts.
    expect(hits.filter((model) => model === "slow-vectors")).toHaveLength(2);
    expect(r.usage.failures(0)).toMatchObject([{ modelId: "slow-vectors", failures: 2, byClass: { timeout: 2 } }]);
  });

  test("the class of a media failure comes from what the call saw, else from the status of the refusal", () => {
    expect(mediaFailureClass(new ToolError(msg("llm.media.timeout")))).toBe("timeout");
    expect(mediaFailureClass(new ToolError(msg("llm.media.httpFailed", { status: 503 })))).toBe("server");
    expect(mediaFailureClass(new ToolError(msg("llm.media.httpFailed", { status: 429 })))).toBe("rate-limit");
    expect(mediaFailureClass(new ToolError(msg("llm.media.httpFailed", { status: 401 })))).toBe("auth");
    expect(mediaFailureClass(new ToolError(msg("llm.media.httpFailed", { status: 404 })))).toBe("not-found");
    expect(mediaFailureClass(new ToolError(msg("llm.media.noVector")))).toBe("other");
    expect(mediaFailureClass(new LlmError("socket hang up: fetch failed"))).toBe("network");
  });

  test("a rest from before reasons were kept still holds, without a reason; a stored reason that is no class is dropped", () => {
    const r = repos();
    addProvider(r, "main");
    const clock = { t: 1_000 };
    r.settings.set(COOLDOWNS_KEY, JSON.stringify({
      "m:main/old": 60_000,
      "m:main/odd": { until: 60_000, reason: "sk-live-SECRET-0123456789" },
      "m:main/new": { until: 60_000, reason: "timeout" },
      "m:main/gone": { until: 500, reason: "server" },
      "m:main/bad": { reason: "server" },
    }));
    const registry = new LlmRegistry(r, silentLog, () => clock.t);
    expect(registry.cooldowns()).toEqual([
      { target: "main/old", until: 60_000 },
      { target: "main/odd", until: 60_000 },
      { target: "main/new", until: 60_000, reason: "timeout" },
    ]);
  });

  test("a refused key rests with its class; the status view counts keys by class and never shows a key", async () => {
    const { repos: r, registry, ask } = gateway();
    r.providers.upsert({ ...r.providers.get("main")!, apiKeys: ["sk-main-second-123456"] });
    refusedKeys.add("sk-main-key-123456");
    expect((await ask()).text).toBe("reply from primary");
    const keys = registry.keyCooldowns();
    expect(keys).toEqual([{ providerId: "main", resting: 1, keys: 2, until: expect.any(Number), reasons: { auth: 1 } }]);
    expect(JSON.stringify(keys)).not.toContain("sk-");
  });
});

// ---------------------------------------------------------------------------
// DU-35

function recordCalls(r: Repos, over: { providerId?: string; modelId?: string; slot?: string; calls: number; input: number; cached: number; at?: number; ok?: boolean }) {
  for (let i = 0; i < over.calls; i++) {
    r.usage.record({
      createdAt: over.at ?? Date.now() - 3_600_000, slot: over.slot ?? "chat", purpose: "chat", providerId: over.providerId ?? "claude", modelId: over.modelId ?? "sonnet",
      inputTokens: over.input, outputTokens: 50, cachedTokens: over.cached, ok: over.ok ?? true,
    });
  }
}

/** Notes a model as one whose answers carry a prompt-cache count, as the registry does after such an answer. */
function reporting(r: Repos, providerId = "claude", modelId = "sonnet") {
  new CacheReportingBook(r.settings).note(providerId, modelId);
}

describe("DU-35: prompt cache that is visible", () => {
  test("a busy conversation model with a near-zero cache share gets the hint; healthy, quiet or old use does not", () => {
    const r = repos();
    addProvider(r, "claude", { protocol: "anthropic", baseUrl: "https://api.anthropic.com" });
    reporting(r);
    const now = Date.now();
    expect(promptCacheHints(r, now)).toEqual([]);

    // Twelve calls of 10k tokens, 2% from the cache: busy and broken.
    recordCalls(r, { calls: 12, input: 10_000, cached: 200 });
    const [hint] = promptCacheHints(r, now);
    expect(hint).toEqual({ code: "low_prompt_cache", providerId: "claude", modelId: "sonnet", calls: 12, inputTokens: 120_000, cachedTokens: 2_400, rate: 0.02 });
    expect(healthHints({ repos: r }).map((h) => h.code)).toContain("low_prompt_cache");
    expect(describeHint(hint!)).toContain("2.0%");
    expect(hintId(hint!)).toBe("low_prompt_cache:claude/sonnet");

    // A healthy cache share is silent.
    const healthy = repos();
    addProvider(healthy, "claude", { protocol: "anthropic", baseUrl: "https://api.anthropic.com" });
    reporting(healthy);
    recordCalls(healthy, { calls: 12, input: 10_000, cached: 6_000 });
    expect(promptCacheHints(healthy, now)).toEqual([]);

    // Too few calls, too few tokens, too long ago, another slot, failed calls, or a provider since removed: silent.
    for (const quiet of [
      { calls: PROMPT_CACHE_MIN_CALLS - 1, input: 50_000, cached: 0 },
      { calls: 20, input: 1_000, cached: 0 },
      { calls: 20, input: 10_000, cached: 0, at: now - PROMPT_CACHE_WINDOW_MS - 60_000 },
      { calls: 20, input: 10_000, cached: 0, slot: "embedding" },
      { calls: 20, input: 10_000, cached: 0, ok: false },
      { calls: 20, input: 10_000, cached: 0, providerId: "removed" },
    ]) {
      const q = repos();
      addProvider(q, "claude", { protocol: "anthropic", baseUrl: "https://api.anthropic.com" });
      reporting(q);
      reporting(q, "removed");
      recordCalls(q, quiet);
      expect(promptCacheHints(q, now)).toEqual([]);
    }

    // The agent slot counts too, and the share is over the slots together.
    const agent = repos();
    addProvider(agent, "claude", { protocol: "anthropic", baseUrl: "https://api.anthropic.com" });
    reporting(agent);
    recordCalls(agent, { calls: 6, input: 10_000, cached: 0 });
    recordCalls(agent, { calls: 6, input: 10_000, cached: 0, slot: "agent" });
    expect(promptCacheHints(agent, now).map((h) => h.calls)).toEqual([12]);
  });

  test("a switched-off provider or model, or one that never reported a cache count, gets no hint", () => {
    const now = Date.now();
    const busy = (setup: (r: Repos) => void) => {
      const r = repos();
      addProvider(r, "claude", { protocol: "anthropic", baseUrl: "https://api.anthropic.com" });
      reporting(r);
      recordCalls(r, { calls: 12, input: 10_000, cached: 0 });
      setup(r);
      return promptCacheHints(r, now);
    };
    expect(busy(() => {})).toHaveLength(1);
    // The provider switched off.
    expect(busy((r) => r.providers.upsert({ ...r.providers.get("claude")!, enabled: false }))).toEqual([]);
    // The model switched off; a saved, enabled row still counts.
    const row = { providerId: "claude", modelId: "sonnet", displayName: "Sonnet", protocol: null, baseUrl: null, supportsVision: true };
    expect(busy((r) => r.providers.upsertModel({ ...row, enabled: false }))).toEqual([]);
    expect(busy((r) => r.providers.upsertModel({ ...row, enabled: true }))).toHaveLength(1);
    // A stored 0 from a provider that never said anything about its cache is not a broken cache.
    expect(busy((r) => r.settings.set(CACHE_REPORTING_KEY, "{}"))).toEqual([]);
  });

  test("the registry notes a model as reporting a cache count only when its answer carried one, even 0", async () => {
    const { repos: r, registry } = gateway();
    const ask = (modelId: string) => registry.generateWith({ ...registry.resolve("chat"), modelId }, { purpose: "chat", sessionKey: "s", messages: [{ role: "user", content: "hi" }] });
    await ask("silent");
    expect(reportsPromptCache(r.settings, "main", "silent")).toBe(false);
    await ask("reporter");
    expect(reportsPromptCache(r.settings, "main", "reporter")).toBe(true);
    // A failed call says nothing.
    failures.set("failing", 500);
    await ask("failing").catch(() => {});
    expect(reportsPromptCache(r.settings, "main", "failing")).toBe(false);
    // A busy reporter with a zero share is flagged; the silent one with the same numbers is not.
    recordCalls(r, { providerId: "main", modelId: "reporter", calls: 12, input: 10_000, cached: 0 });
    recordCalls(r, { providerId: "main", modelId: "silent", calls: 12, input: 10_000, cached: 0 });
    expect(promptCacheHints(r, Date.now()).map((h) => h.modelId)).toEqual(["reporter"]);
  });

  test("the record of reporting models is bounded and survives a damaged value", () => {
    const r = repos();
    let t = 0;
    const book = new CacheReportingBook(r.settings, () => ++t);
    for (let i = 0; i < MAX_CACHE_REPORTERS + 3; i++) book.note("p", `m${i}`);
    const stored = JSON.parse(r.settings.get(CACHE_REPORTING_KEY)!) as Record<string, number>;
    expect(Object.keys(stored)).toHaveLength(MAX_CACHE_REPORTERS);
    expect(reportsPromptCache(r.settings, "p", "m0")).toBe(false);
    expect(reportsPromptCache(r.settings, "p", `m${MAX_CACHE_REPORTERS + 2}`)).toBe(true);
    r.settings.set(CACHE_REPORTING_KEY, "{broken");
    expect(reportsPromptCache(r.settings, "p", "m1")).toBe(false);
    new CacheReportingBook(r.settings).note("p", "again");
    expect(reportsPromptCache(r.settings, "p", "again")).toBe(true);
  });

  test("the Models page lists seven days of use per model with its cache share; the overview names why a model rests", async () => {
    const { deps, repos: r, browser } = await console_();
    addProvider(r, "claude", { protocol: "anthropic", baseUrl: "https://api.anthropic.com" });
    r.providers.upsertModel({ providerId: "claude", modelId: "sonnet", displayName: "Sonnet", protocol: null, baseUrl: null, supportsVision: true, enabled: true });
    r.providers.upsertModel({ providerId: "claude", modelId: "idle", displayName: "Idle", protocol: null, baseUrl: null, supportsVision: true, enabled: true });
    r.providers.upsertModel({ providerId: "claude", modelId: "empty", displayName: "Empty", protocol: null, baseUrl: null, supportsVision: true, enabled: true });
    recordCalls(r, { calls: 4, input: 10_000, cached: 2_500 });
    // Calls without input tokens (failures, or a provider that reports none): no share to compute.
    recordCalls(r, { modelId: "empty", calls: 3, input: 0, cached: 0, ok: false });
    recordCalls(r, { calls: 2, input: 10_000, cached: 0, at: Date.now() - 8 * 86_400_000 });
    deps.llm.cooldowns = () => [{ target: "claude/sonnet", until: 42, reason: "rate-limit" }];

    const listing = (await (await browser.call("providers")).json()) as { providers: Array<{ id: string; models: Array<{ modelId: string; usage7d: unknown; cooldown: unknown }> }> };
    const models = listing.providers.find((p) => p.id === "claude")!.models;
    expect(models.find((m) => m.modelId === "sonnet")).toMatchObject({
      usage7d: { calls: 4, failures: 0, inputTokens: 40_000, cachedTokens: 10_000, cacheRate: 0.25 },
      cooldown: { until: 42, reason: "rate-limit" },
    });
    expect(models.find((m) => m.modelId === "idle")).toMatchObject({ usage7d: null, cooldown: null });
    expect(models.find((m) => m.modelId === "empty")).toMatchObject({ usage7d: { calls: 3, failures: 3, inputTokens: 0, cachedTokens: 0, cacheRate: null } });

    const overview = (await (await browser.call("overview")).json()) as { cooldowns: unknown };
    expect(overview.cooldowns).toEqual([{ target: "claude/sonnet", until: 42, reason: "rate-limit" }]);
  });
});

// ---------------------------------------------------------------------------
// DU-36

const OFFICIAL_ANTHROPIC = (id = "claude", baseUrl = "https://api.anthropic.com"): ResolvedTarget => ({
  provider: { id, protocol: "anthropic", baseUrl, apiKey: "sk-test-key-123456", apiKeys: [], extraHeaders: {}, enabled: true, updatedAt: 0 },
  modelId: "sonnet", temperature: 0.5, maxTokens: 300, timeoutMs: 5_000,
});

function searchService(settings: Partial<SearchSettings>, chat: ResolvedTarget, policies: Record<string, NativeSearchPolicy> = {}) {
  const calls: unknown[] = [];
  const service = new SearchService({
    settings: () => searchSettingsSchema.parse(settings),
    nativeSearchPolicy: (providerId) => nativeSearchPolicy(policies, providerId),
    llm: {
      resolveForRequest: () => chat,
      generate: async (params) => {
        calls.push(params);
        return { text: "News.", toolCalls: [], finishReason: "stop", latencyMs: 1, citations: [{ url: "https://example.org/n", title: "N" }] } as LlmGenerateResult;
      },
    },
  });
  return { service, calls };
}

describe("DU-36: native search made plain", () => {
  test("off never asks the provider to search, on vouches for a relay, auto follows what is known", async () => {
    // auto: the provider's official host is known to search.
    expect(searchService({ mode: "native" }, OFFICIAL_ANTHROPIC()).service.status()).toEqual({ mode: "native", provider: "native" });
    expect(searchService({ mode: "auto" }, OFFICIAL_ANTHROPIC(), { claude: "auto" }).service.status().provider).toBe("native");

    // off: neither mode uses it, and the console's check does not ask it either.
    const off = searchService({ mode: "native" }, OFFICIAL_ANTHROPIC(), { claude: "off" });
    expect(off.service.status()).toEqual({ mode: "native", provider: null, problem: "provider_search_off" });
    expect(await off.service.detectNative()).toEqual({ result: "unsupported", sources: 0 });
    expect(off.calls).toEqual([]);
    await expect(off.service.search({ query: "x", count: 3 }, { scopeKey: null })).rejects.toThrow("switched off for the chat model's provider");
    expect(searchService({ mode: "auto" }, OFFICIAL_ANTHROPIC(), { claude: "off" }).service.status()).toEqual({ mode: "auto", provider: null, problem: "nothing_available" });
    // Another provider's switch changes nothing for this one.
    expect(searchService({ mode: "auto" }, OFFICIAL_ANTHROPIC(), { other: "off" }).service.status().provider).toBe("native");

    // on: a relay nobody checked yet is used in `auto` mode, as `native` mode would.
    const relay = OFFICIAL_ANTHROPIC("relay", "https://relay.example.com");
    expect(searchService({ mode: "auto" }, relay).service.status()).toMatchObject({ provider: null, problem: "nothing_available", detectable: true });
    expect(searchService({ mode: "auto" }, relay, { relay: "on" }).service.status()).toMatchObject({ provider: "native" });
  });

  test("auto says why it uses the provider's own search: no backend, or one that cannot run", async () => {
    expect(searchService({ mode: "auto" }, OFFICIAL_ANTHROPIC()).service.status()).toEqual({
      mode: "auto", provider: "native", backendProblem: "no_backend", fallbackReason: "backend_unconfigured",
    });
    expect(searchService({ mode: "auto", backend: "brave" }, OFFICIAL_ANTHROPIC()).service.status()).toEqual({
      mode: "auto", provider: "native", backendProblem: "no_key", fallbackReason: "backend_unavailable",
    });
    expect(searchService({ mode: "auto", backend: "plugin", plugin: "web-kit" }, OFFICIAL_ANTHROPIC()).service.status()).toMatchObject({
      backendProblem: "plugin_unavailable", fallbackReason: "backend_unavailable",
    });
    // A SearXNG token named in the settings needs the vault: without one the backend cannot run.
    expect(searchService({ mode: "auto", backend: "searxng", baseUrl: "https://s.example.org", secret: "searx-token" }, OFFICIAL_ANTHROPIC()).service.status()).toEqual({
      mode: "auto", provider: "native", backendProblem: "no_vault", fallbackReason: "backend_unavailable",
    });
    expect(searchService({ mode: "backend", backend: "searxng", baseUrl: "https://s.example.org", secret: "searx-token" }, OFFICIAL_ANTHROPIC()).service.status()).toEqual({
      mode: "backend", provider: null, problem: "no_vault",
    });
    // A usable backend, or another mode: no fallback to explain.
    expect(searchService({ mode: "auto", backend: "searxng", baseUrl: "https://s.example.org" }, OFFICIAL_ANTHROPIC()).service.status()).toEqual({ mode: "auto", provider: "searxng" });
    expect(searchService({ mode: "native", backend: "brave" }, OFFICIAL_ANTHROPIC()).service.status()).toEqual({ mode: "native", provider: "native" });

    // `GET /api/search/status` carries it.
    const r = repos();
    const { service } = searchService({ mode: "auto", backend: "searxng" }, OFFICIAL_ANTHROPIC());
    const response = await handleOnboardingApi(new Request("http://admin/api/search/status"), new URL("http://admin/api/search/status"), { repos: r, search: service });
    expect(await response!.json()).toEqual({
      status: { mode: "auto", provider: "native", backendProblem: "no_address", fallbackReason: "backend_unavailable" },
      pluginProviders: [],
    });
  });

  test("the gateway never sends a native search to a provider switched off, not even as a backup", async () => {
    const r = repos();
    addProvider(r, "main", { protocol: "anthropic", baseUrl: `http://localhost:${server.port}` });
    r.providers.assignSlot({ slot: "chat", providerId: "main", modelId: "primary", temperature: 0.5, maxTokens: 100, timeoutMs: 5_000 });
    const registry = new LlmRegistry(r, silentLog);
    const policies: Record<string, NativeSearchPolicy> = { main: "off" };
    registry.nativeSearchPolicy = (providerId) => nativeSearchPolicy(policies, providerId);
    const request = { purpose: "search" as const, slot: "chat" as const, sessionKey: "s", messages: [{ role: "user" as const, content: "x" }], nativeSearch: { maxUses: 1 } };
    const refused = await registry.generate(request).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(LlmError);
    expect((refused as LlmError).kind).toBe("unsuitable");
    // A refused request is the request's, not the model's: nothing rests.
    expect(registry.cooldowns()).toEqual([]);
    await expect(registry.generateWith(registry.resolve("chat"), request)).rejects.toThrow("switched off for this provider");
  });

  test("a backup on a provider switched off is skipped for a native search; another backup answers", async () => {
    gateway();
    const r = repos();
    const baseUrl = `http://localhost:${server.port}`;
    for (const id of ["main", "offp", "onp"]) addProvider(r, id, { protocol: "anthropic", baseUrl });
    r.providers.assignSlot({ slot: "chat", providerId: "main", modelId: "primary", temperature: 0.5, maxTokens: 100, timeoutMs: 5_000 });
    r.settings.set("llm_fallback", JSON.stringify({ mode: "manual", backups: [
      { providerId: "offp", modelId: "backup-off", training: false },
      { providerId: "onp", modelId: "backup-on", training: false },
    ] }));
    const registry = new LlmRegistry(r, silentLog);
    const policies: Record<string, NativeSearchPolicy> = { offp: "off" };
    registry.nativeSearchPolicy = (providerId) => nativeSearchPolicy(policies, providerId);
    expect(registry.resolveFallbacks(registry.resolve("chat")).map((target) => target.modelId)).toEqual(["backup-off", "backup-on"]);
    failures.set("primary", 500);
    const search = { purpose: "search" as const, slot: "chat" as const, sessionKey: "s", messages: [{ role: "user" as const, content: "x" }], nativeSearch: { maxUses: 1 } };
    expect((await registry.generate(search)).text).toBe("reply from backup-on");
    expect(hits).toEqual(["primary", "backup-on"]);
    expect(hits).not.toContain("backup-off");

    // An ordinary request still uses the first backup: the switch is about search only.
    hits.length = 0;
    registry.clearCooldown();
    expect((await registry.generate({ ...search, nativeSearch: undefined, purpose: "chat" })).text).toBe("reply from backup-off");
    // With that provider's search back on, it is the first backup for a search again.
    hits.length = 0;
    registry.clearCooldown();
    policies.offp = "auto";
    expect((await registry.generate(search)).text).toBe("reply from backup-off");
  });

  test("the switch is a runtime setting of its own, validated, kept apart from the search object", () => {
    const store = new Map<string, string>();
    const kv = { get: (key: string) => store.get(key) ?? null, set: (key: string, value: string) => void store.set(key, value) };
    const settings = new RuntimeSettings(kv);
    expect(settings.values.nativeSearchProviders).toEqual({});
    settings.update({ nativeSearchProviders: { claude: "off", relay: "on" } });
    // Saving the search object (what the console does) keeps the switches.
    settings.update({ search: searchSettingsSchema.parse({ mode: "auto" }) });
    expect(new RuntimeSettings(kv).values.nativeSearchProviders).toEqual({ claude: "off", relay: "on" });
    expect(nativeSearchPolicy(settings.values.nativeSearchProviders, "claude")).toBe("off");
    expect(nativeSearchPolicy(settings.values.nativeSearchProviders, "unnamed")).toBe("auto");
    expect(nativeSearchPolicy(settings.values.nativeSearchProviders, "constructor")).toBe("auto");
    for (const bad of [{ claude: "maybe" }, { "Bad Id": "off" }, Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`p${i}`, "off"]))]) {
      expect(() => settings.update({ nativeSearchProviders: bad as Record<string, NativeSearchPolicy> })).toThrow();
    }
    // A stored document from before the switch existed reads as "auto everywhere".
    expect(runtimeSettingsSchema.parse({}).nativeSearchProviders).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// DU-42

describe("DU-42: hints dismissed for good", () => {
  test("ids are stable for the same problem and differ for another one; odd parts are digested", () => {
    const channel = (problem: string, message: string): HealthHint => ({ code: "channel_problem", instanceId: "tg1", problem, message });
    expect(hintId(channel("group_privacy", "Privacy is on."))).toBe("channel_problem:tg1:group_privacy");
    expect(hintId(channel("group_privacy", "Privacy mode is on, reworded."))).toBe("channel_problem:tg1:group_privacy");
    expect(hintId(channel("webhook_unset", "No webhook."))).not.toBe(hintId(channel("group_privacy", "x")));
    expect(hintId({ code: "search_off" })).toBe("search_off:off");
    expect(hintId({ code: "search_off", problem: "no_key" })).toBe("search_off:no_key");
    expect(hintId({ code: "jobs_attention", failed: 1, uncertain: 0 })).toBe(hintId({ code: "jobs_attention", failed: 3, uncertain: 2 }));
    const odd = hintId({ code: "low_prompt_cache", providerId: "p", modelId: "a model with spaces?", calls: 1, inputTokens: 1, cachedTokens: 0, rate: 0 });
    expect(odd).toMatch(/^low_prompt_cache:h[0-9a-f]{16}$/);
    expect(isHintId(odd)).toBe(true);
    // Every id a hint produces is accepted back.
    const ids = [
      hintId({ code: "self_service_wanted", scopeKey: "main:chat:-100", title: "G", kind: "self_mute", count: 1 }),
      hintId({ code: "channel_problem", instanceId: "odd id:x", problem: "group_privacy", message: "m" }),
      "access_closed", "digest_unset", "jobs_attention", "search_off:off", "search_off:no_key", "low_prompt_cache:claude/sonnet", odd,
    ];
    expect(ids[0]).toBe("self_service_wanted:main:chat:-100:self_mute");
    expect(ids[1]).toMatch(/^channel_problem:h[0-9a-f]{16}:group_privacy$/);
    for (const id of ids) expect(isHintId(id)).toBe(true);
    // Odd model and conversation parts are digested and still accepted back; a provider id with a slash is digested too.
    for (const id of [
      hintId({ code: "low_prompt_cache", providerId: "p", modelId: "", calls: 1, inputTokens: 1, cachedTokens: 0, rate: 0 }),
      hintId({ code: "low_prompt_cache", providerId: "Odd/Provider", modelId: "m", calls: 1, inputTokens: 1, cachedTokens: 0, rate: 0 }),
      hintId({ code: "self_service_wanted", scopeKey: "main:chat:a!b=c", title: "G", kind: "self_kick", count: 1 }),
    ]) {
      expect(id).toMatch(/:h[0-9a-f]{16}(?::self_kick)?$/);
      expect(isHintId(id)).toBe(true);
    }
    expect(isHintId("low_prompt_cache:openrouter/anthropic/claude:free")).toBe(true);
    // A hint without facts takes no suffix; one with facts needs every part; a fact must be one the hint can carry.
    for (const bad of [
      "", "unknown_code", "Digest_unset", "digest_unset:", "digest_unset:x", "access_closed:foo", "jobs_attention:3",
      "channel_problem", "channel_problem:", "channel_problem:tg1", "channel_problem:tg1:", "channel_problem:tg:1:x", "channel_problem:tg1:Bad",
      "search_off", "search_off:", "search_off:made_up", "low_prompt_cache", "low_prompt_cache:",
      "self_service_wanted", "self_service_wanted:main:chat:-100", "self_service_wanted:main:chat:-100:mute",
      // The model part is a digest or `<provider>/<model>`, both present.
      "low_prompt_cache:x", "low_prompt_cache:p/", "low_prompt_cache:/m", "low_prompt_cache:Bad_Provider/m", "low_prompt_cache:h0123", "low_prompt_cache:H0123456789abcdef",
      // The conversation part is a digest or a conversation scope key.
      "self_service_wanted:x:self_mute", "self_service_wanted:global:self_mute", "self_service_wanted:main:group:-100:self_mute",
      "self_service_wanted::self_mute", "self_service_wanted:main:chat::self_mute", "self_service_wanted:hABC:self_kick",
      "digest_unset:a b", "low_prompt_cache:a\nb", `low_prompt_cache:${"x".repeat(300)}`,
    ]) {
      expect([bad, isHintId(bad)]).toEqual([bad, false]);
    }
  });

  test("dismissing persists in SQLite across fresh repositories, hides the hint, counts it, and restoring brings it back", () => {
    const dir = mkdtempSync(join(tmpdir(), "tgseek-hints-"));
    disposers.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "tgseek.sqlite");
    const open = () => {
      const db = openDatabase(file);
      migrate(db);
      return createRepos(db);
    };
    const first = open();
    // A chat model without a digest model: the `digest_unset` hint.
    addProvider(first, "p");
    first.providers.assignSlot({ slot: "chat", providerId: "p", modelId: "m", temperature: 0.5, maxTokens: 100, timeoutMs: 5_000 });
    expect(collectHealthHints({ repos: first })).toEqual({ hints: [{ code: "digest_unset", id: "digest_unset" }], dismissedCount: 0, dismissedIds: [] });
    expect(dismissHint(first.settings, "digest_unset", 1_000)).toBe(true);
    expect(collectHealthHints({ repos: first })).toEqual({ hints: [], dismissedCount: 1, dismissedIds: ["digest_unset"] });
    first.db.close();

    const second = open();
    disposers.push(() => second.db.close());
    expect(dismissedHints(second.settings)).toEqual(new Map([["digest_unset", 1_000]]));
    expect(collectHealthHints({ repos: second })).toEqual({ hints: [], dismissedCount: 1, dismissedIds: ["digest_unset"] });
    // Raw `healthHints` (what the tests and `describeHint` see) is unchanged.
    expect(healthHints({ repos: second }).map((h) => h.code)).toEqual(["digest_unset"]);
    expect(restoreHint(second.settings, "digest_unset")).toBe(true);
    expect(restoreHint(second.settings, "digest_unset")).toBe(false);
    expect(collectHealthHints({ repos: second }).hints.map((h) => h.id)).toEqual(["digest_unset"]);

    // A dismissal of a hint that does not apply now is kept and not counted; restore-all forgets every one.
    dismissHint(second.settings, "access_closed");
    dismissHint(second.settings, "digest_unset");
    expect(collectHealthHints({ repos: second }).dismissedCount).toBe(1);
    expect(restoreAllHints(second.settings)).toBe(2);
    expect(collectHealthHints({ repos: second }).dismissedCount).toBe(0);
  });

  test("at most 64 dismissals are kept, the oldest forgotten first; bad ids and a damaged record hide nothing", () => {
    const r = repos();
    for (let i = 0; i < MAX_DISMISSED_HINTS + 6; i++) dismissHint(r.settings, `channel_problem:tg${i}:x`, 1_000 + i);
    const kept = dismissedHints(r.settings);
    expect(kept.size).toBe(MAX_DISMISSED_HINTS);
    expect(kept.has("channel_problem:tg0:x")).toBe(false);
    expect(kept.has(`channel_problem:tg${MAX_DISMISSED_HINTS + 5}:x`)).toBe(true);
    // Dismissing one again makes it the newest.
    dismissHint(r.settings, "channel_problem:tg6:x", 9_999);
    dismissHint(r.settings, "digest_unset", 10_000);
    expect(dismissedHints(r.settings).has("channel_problem:tg6:x")).toBe(true);
    expect(dismissedHints(r.settings).has("channel_problem:tg7:x")).toBe(false);

    expect(dismissHint(r.settings, "not_a_hint")).toBe(false);
    r.settings.set(DISMISSED_HINTS_KEY, "{broken");
    expect(dismissedHints(r.settings).size).toBe(0);
    r.settings.set(DISMISSED_HINTS_KEY, JSON.stringify({ digest_unset: "yesterday", "bad id": 1, access_closed: 5 }));
    expect([...dismissedHints(r.settings).keys()]).toEqual(["access_closed"]);
  });

  test("the console dismisses and restores through the API, behind the session and its CSRF token", async () => {
    const { repos: r, base, browser } = await console_();
    addProvider(r, "p");
    r.providers.assignSlot({ slot: "chat", providerId: "p", modelId: "m", temperature: 0.5, maxTokens: 100, timeoutMs: 5_000 });
    type Hints = { hints: Array<{ id: string; code: string }>; dismissedCount: number; dismissedIds: string[] };

    const before = (await (await browser.call("overview")).json()) as { healthHints: Hints };
    expect(before.healthHints).toEqual({ hints: [{ code: "digest_unset", id: "digest_unset" }], dismissedCount: 0, dismissedIds: [] });

    // No session, or no CSRF token: refused, nothing kept.
    expect((await fetch(`${base}/api/health-hints/digest_unset/dismiss`, { method: "POST" })).status).toBe(401);
    expect((await browser.call("health-hints/digest_unset/dismiss", "POST", undefined, { "x-csrf-token": "wrong" })).status).toBe(403);
    expect(dismissedHints(r.settings).size).toBe(0);

    const dismissed = await browser.call("health-hints/digest_unset/dismiss", "POST");
    expect(dismissed.status).toBe(200);
    expect(await dismissed.json()).toEqual({ id: "digest_unset", dismissed: true, changed: true, hints: [], dismissedCount: 1, dismissedIds: ["digest_unset"] });
    expect((await (await browser.call("overview")).json() as { healthHints: Hints }).healthHints).toEqual({ hints: [], dismissedCount: 1, dismissedIds: ["digest_unset"] });
    expect(await (await browser.call("health-hints")).json()).toEqual({ hints: [], dismissedCount: 1, dismissedIds: ["digest_unset"] });
    const onboarding = (await (await browser.call("onboarding")).json()) as { hints: unknown[]; dismissedHints: unknown };
    expect(onboarding.hints).toEqual([]);
    expect(onboarding.dismissedHints).toEqual({ count: 1, ids: ["digest_unset"] });

    // An id of an unknown or impossible shape is refused.
    for (const bad of [
      "not_a_hint", "digest_unset:x", "access_closed:foo", "channel_problem", "low_prompt_cache", "search_off", encodeURIComponent("digest_unset:a b"),
      encodeURIComponent("low_prompt_cache:x"), encodeURIComponent("low_prompt_cache:p/"), encodeURIComponent("low_prompt_cache:/m"),
      encodeURIComponent("self_service_wanted:x:self_mute"), encodeURIComponent("self_service_wanted:main:chat:-100:mute"),
    ]) {
      const refused = await browser.call(`health-hints/${bad}/dismiss`, "POST");
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ code: "INVALID_HINT_ID" });
    }

    // Undo one, then restore all.
    const undone = await browser.call("health-hints/digest_unset/dismiss", "DELETE");
    expect(await undone.json()).toMatchObject({ dismissed: false, changed: true, hints: [{ id: "digest_unset" }], dismissedCount: 0 });
    await browser.call("health-hints/digest_unset/dismiss", "POST");
    await browser.call(`health-hints/${encodeURIComponent("channel_problem:tg1:x")}/dismiss`, "POST");
    expect(dismissedHints(r.settings).has("channel_problem:tg1:x")).toBe(true);
    const restored = await browser.call("health-hints/restore", "POST");
    expect(await restored.json()).toEqual({ restored: 2, hints: [{ code: "digest_unset", id: "digest_unset" }], dismissedCount: 0, dismissedIds: [] });
  });
});

// ---------------------------------------------------------------------------
// A console with a finished setup, signed in.

const ADMIN = { username: "admin", password: "correct horse battery" };
const PASSWORD_HASH = await Bun.password.hash(ADMIN.password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 });

async function console_() {
  const r = repos();
  r.adminAuth.beginSetup("unused");
  r.adminAuth.update({ username: ADMIN.username, passwordHash: PASSWORD_HASH, bootstrapTokenHash: null, mustSetup: false });
  const deps: WebAdminDeps = {
    repos: r, owners: new OwnerDirectory(r.owners), secrets: new SecretsVault(r.secrets, { key: TEST_KEY }), playbooks: new PlaybookRegistry(),
    llm: { clearCooldown: () => 0, cooldowns: () => [], probe: async (providerId, modelId) => ({ providerId, modelId, ok: true, steps: [] }) },
    jobs: { nextRun: () => null, setEnabled: async (id) => r.jobs.get(id), runNow: () => true },
  };
  const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, deps, { adminAuth: r.adminAuth, adminSessions: r.adminSessions, settings: r.settings, keys: TEST_KEYS });
  server.start();
  disposers.push(() => server.stop());
  const base = `http://127.0.0.1:${server.port}`;
  let cookie = "";
  let csrf = "";
  const call = (path: string, method = "GET", body?: unknown, extra: Record<string, string> = {}) =>
    fetch(`${base}/api/${path}`, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(csrf && method !== "GET" ? { "x-csrf-token": csrf } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...extra,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const login = await call("auth/login", "POST", ADMIN);
  expect(login.status).toBe(200);
  cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  csrf = ((await login.json()) as { csrfToken: string }).csrfToken;
  return { deps, repos: r, base, browser: { call } };
}
