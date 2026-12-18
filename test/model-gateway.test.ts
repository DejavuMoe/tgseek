/**
 * Model gateway (v0.6.5): the bundled catalog and what overrides
 * it, cost, daily budgets, a conversation's own model, API-key rotation,
 * persisted cooldowns, a slot's own backups, native structured output with
 * its refusal path, prompt-cache breakpoints and the reasoning effort.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { z } from "zod";
import { BudgetGuard, formatBudget } from "../src/agent/budget-guard";
import { modelLimitsFor } from "../src/agent/context";
import type { Provider, ReasoningEffort } from "../src/db/repo/providers";
import { anthropicAdapter, toAnthropicPayload } from "../src/llm/adapters/anthropic";
import { geminiAdapter } from "../src/llm/adapters/gemini";
import { dropNulls, strictJsonSchema } from "../src/llm/adapters/http";
import { openAiResponsesAdapter } from "../src/llm/adapters/openai-responses";
import { openAiAdapter } from "../src/llm/adapters/openai";
import { BudgetExhaustedError, BudgetService, callerKeyOf } from "../src/llm/budget";
import { MODEL_CATALOG } from "../src/llm/model-catalog.data";
import { catalogRow, modelCapabilities, usageCostMicroUsd, visionHint } from "../src/llm/model-catalog";
import { PROVIDER_PRESETS } from "../src/llm/presets";
import { LlmRegistry } from "../src/llm/registry";
import { rememberChatSearchDialect } from "../src/llm/search-dialects";
import { generateStructured, jsonSchemaOf } from "../src/llm/structured";
import type { AdapterRequest, LlmMessage, ResolvedTarget } from "../src/llm/types";
import { runtimeSettingsSchema } from "../src/settings";
import { parseScopeKey } from "../src/scope";
import { FakeLlm, freshRepos, GROUP_SCOPE, INSTANCE, OWNER_DM, OWNER_ID, silentLog } from "./helpers";

// ---------------------------------------------------------------------------
// A scripted provider

interface Seen {
  path: string;
  key: string;
  body: Record<string, unknown>;
}
const seen: Seen[] = [];
/** Answers one request; the default is a plain text answer. */
let answer: (req: Seen) => Response | undefined = () => undefined;
let server: ReturnType<typeof Bun.serve>;
let base = "";

const ok = (text: string, usage = { prompt_tokens: 1_000, completion_tokens: 100 }) =>
  Response.json({ choices: [{ message: { content: text }, finish_reason: "stop" }], usage });
const refuse = (status: number, message = "no") => Response.json({ error: { message } }, { status });

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const key = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? request.headers.get("x-api-key") ?? request.headers.get("x-goog-api-key") ?? "";
      const entry: Seen = { path: url.pathname, key, body: (await request.json().catch(() => ({}))) as Record<string, unknown> };
      seen.push(entry);
      return answer(entry) ?? (url.pathname.endsWith("/messages")
        ? Response.json({ content: [{ type: "text", text: "ok" }], usage: { input_tokens: 5, output_tokens: 5 } })
        : url.pathname.includes(":generateContent")
          ? Response.json({ candidates: [{ content: { parts: [{ text: "ok" }] } }] })
          : url.pathname.endsWith("/responses")
            ? Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] })
            : ok("ok"));
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.stop(true));

function provider(id: string, more: Partial<Provider> = {}): Provider {
  return { id, protocol: "openai", baseUrl: `${base}/${id}/v1`, apiKey: `sk-${id}-primary-key`, apiKeys: [], extraHeaders: {}, enabled: true, updatedAt: 0, ...more };
}
const slot = (providerId: string, modelId: string) => ({ slot: "chat" as const, providerId, modelId, temperature: 0.5, maxTokens: 500, timeoutMs: 5_000 });
function reset(next: typeof answer = () => undefined): void {
  seen.length = 0;
  answer = next;
}
const user = (content: string): LlmMessage[] => [{ role: "user", content }];

// ---------------------------------------------------------------------------

describe("model catalog (MG-1)", () => {
  test("a listed model has its price, window and capabilities; a snapshot date and a gateway prefix do not hide it", () => {
    const caps = modelCapabilities({ id: "anthropic", protocol: "anthropic" }, "claude-opus-5-5");
    expect(caps).toMatchObject({ listed: true, vision: true, documents: true, tools: true, reasoning: true, jsonSchema: true, fixedSampling: true, priceIn: 4, priceOut: 20, priceCached: 0.2 });
    expect(caps.contextWindow).toBeGreaterThanOrEqual(200_000);
    expect(catalogRow("anthropic/claude-opus-5-5")).toBe(MODEL_CATALOG["claude-opus-5-5"]!);
    expect(catalogRow("claude-opus-5-5-20261001")).toBe(MODEL_CATALOG["claude-opus-5-5"]!);
    expect(catalogRow("my-own-model")).toBeUndefined();
  });

  test("what the operator states wins; the catalog answers the rest; a name is only the last resort", () => {
    const stated = modelCapabilities({ id: "anthropic", protocol: "anthropic" }, "claude-opus-5-5", { supportsVision: false, supportsJsonSchema: false, priceIn: 1, priceOut: 2 });
    // A stated input price without a cache price does not borrow the catalog's cache price.
    expect(stated).toMatchObject({ vision: false, jsonSchema: false, priceIn: 1, priceOut: 2, priceCached: null, documents: true });
    // A relative of a listed model shares its capabilities, never its price.
    const relative = modelCapabilities({ id: "gateway", protocol: "openai" }, "claude-opus-5-5-thinking-max");
    expect(relative).toMatchObject({ listed: false, vision: true, reasoning: true, priceIn: null, priceOut: null });
    // A model nobody lists: tools assumed, no reasoning setting, no schema enforcement, no price.
    const unknown = modelCapabilities({ id: "local", protocol: "openai" }, "my-own-model");
    expect(unknown).toMatchObject({ listed: false, tools: true, streaming: true, reasoning: false, jsonSchema: false, fixedSampling: false, priceIn: null });
    expect(modelCapabilities({ id: "local", protocol: "openai" }, "my-own-model", { supportsTools: false }).tools).toBe(false);
  });

  test("the vision default of every preset provider is the one its preset states", () => {
    for (const preset of Object.values(PROVIDER_PRESETS)) {
      const hint = visionHint({ id: preset.id, protocol: preset.protocol });
      expect(modelCapabilities({ id: preset.id, protocol: preset.protocol }, "some-unlisted-model").vision).toBe(preset.defaultVision);
      expect(hint === preset.id || hint === preset.protocol).toBe(true);
    }
  });

  test("the context window of a turn comes from the row, then the catalog, and follows the conversation's own model", () => {
    const repos = freshRepos();
    using _db = repos.db;
    repos.providers.upsert(provider("p"));
    repos.providers.assignSlot(slot("p", "my-own-model"));
    expect(modelLimitsFor(repos.providers, "chat").contextWindow).toBe(32_000);
    const listed = MODEL_CATALOG["claude-opus-5-5"]![3];
    expect(modelLimitsFor(repos.providers, "chat", { providerId: "p", modelId: "claude-opus-5-5" }).contextWindow).toBe(listed!);
    repos.providers.upsertModel({ providerId: "p", modelId: "claude-opus-5-5", displayName: "", protocol: null, baseUrl: null, supportsVision: null, enabled: true, contextWindow: 50_000 });
    expect(modelLimitsFor(repos.providers, "chat", { providerId: "p", modelId: "claude-opus-5-5" }).contextWindow).toBe(50_000);
  });

  test("a provider's listing fills only what nobody stated, and says where it came from", () => {
    const repos = freshRepos();
    using _db = repos.db;
    repos.providers.upsert(provider("p"));
    repos.providers.upsertModel({ providerId: "p", modelId: "m", displayName: "", protocol: null, baseUrl: null, supportsVision: null, enabled: true, priceIn: 3 });
    expect(repos.providers.fillModelMeta("p", "m", { priceIn: 9, priceOut: 12, supportsTools: true }, "provider")).toBe(true);
    expect(repos.providers.getModel("p", "m")).toMatchObject({ priceIn: 3, priceOut: 12, supportsTools: true });
    // Nothing left to fill.
    expect(repos.providers.fillModelMeta("p", "m", { priceIn: 9, priceOut: 1 }, "provider")).toBe(false);
  });
});

describe("cost (MG-3)", () => {
  const price = { priceIn: 4, priceOut: 20, priceCached: 0.2 };

  test("a price per million tokens times tokens is millionths of a dollar", () => {
    // OpenAI-style usage: the cached part is inside the input.
    expect(usageCostMicroUsd(price, { inputTokens: 1_000, outputTokens: 100, cachedTokens: 400 }, "openai")).toBe(600 * 4 + 400 * 0.2 + 100 * 20);
    // Anthropic reports fresh input, cache reads and cache writes apart; a write costs a quarter more.
    expect(usageCostMicroUsd(price, { inputTokens: 600, outputTokens: 100, cachedTokens: 400, cacheWriteTokens: 200, promptTokens: 1_200 }, "anthropic"))
      .toBe(600 * 4 + 200 * 4 * 1.25 + 400 * 0.2 + 100 * 20);
  });

  test("without a cache price Anthropic's rule applies there and the full input price elsewhere; without a price there is no cost", () => {
    const noCache = { priceIn: 10, priceOut: 0, priceCached: null };
    expect(usageCostMicroUsd(noCache, { inputTokens: 0, outputTokens: 0, cachedTokens: 1_000, promptTokens: 1_000 }, "anthropic")).toBe(1_000);
    expect(usageCostMicroUsd(noCache, { inputTokens: 1_000, outputTokens: 0, cachedTokens: 1_000 }, "openai")).toBe(10_000);
    expect(usageCostMicroUsd({ priceIn: null, priceOut: null, priceCached: null }, { inputTokens: 5, outputTokens: 5 })).toBeNull();
    expect(usageCostMicroUsd(price, undefined)).toBeNull();
  });

  test("every call is recorded with its cost and with whom it was for", async () => {
    const repos = freshRepos();
    using _db = repos.db;
    repos.providers.upsert(provider("p"));
    repos.providers.assignSlot(slot("p", "claude-opus-5-5"));
    const registry = new LlmRegistry(repos, silentLog);
    reset();
    const caller = callerKeyOf(INSTANCE, "42")!;
    await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", scopeKey: GROUP_SCOPE, callerKey: caller, messages: user("hi") });
    // 1 000 input at $4 and 100 output at $20 per million.
    expect(repos.usage.spend(0, { callerKey: caller })).toEqual({ tokens: 1_100, costMicroUsd: 6_000 });
    expect(repos.usage.spend(0, { scopeKey: GROUP_SCOPE }).costMicroUsd).toBe(6_000);
    expect(repos.usage.summarize(0)).toMatchObject({ costMicroUsd: 6_000, unpricedTokens: 0 });
    // A model without a price counts as tokens only.
    repos.providers.assignSlot(slot("p", "my-own-model"));
    await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", messages: user("hi") });
    expect(repos.usage.summarize(0)).toMatchObject({ costMicroUsd: 6_000, unpricedTokens: 1_100 });
    expect(repos.usage.byScope(0)).toMatchObject([{ scopeKey: GROUP_SCOPE, calls: 1, costMicroUsd: 6_000 }]);
  });
});

describe("daily budgets (MG-3)", () => {
  const defaults = runtimeSettingsSchema.parse({});
  const day = Date.UTC(2026, 11, 11, 12);

  function setup(limits: Partial<typeof defaults>) {
    const repos = freshRepos({ owner: true });
    let now = day;
    const settings = { ...defaults, ...limits };
    const budget = new BudgetService({ usage: repos.usage, settings: () => settings, timeZone: "UTC", now: () => now });
    const spend = (scopeKey: string, callerKey: string | undefined, tokens: number, costMicroUsd: number | null, createdAt = now) =>
      repos.usage.record({ createdAt, slot: "chat", providerId: "p", modelId: "m", inputTokens: tokens, outputTokens: 0, scopeKey, callerKey, costMicroUsd: costMicroUsd ?? undefined, purpose: "chat" });
    const tick = (ms: number) => { now += ms; };
    return { repos, budget, settings, spend, tick, advance: (ms: number) => { tick(ms); budget.reset(); } };
  }

  test("no budget stops nothing; the widest used-up budget is named first", () => {
    const { repos, budget, spend, settings } = setup({});
    using _db = repos.db;
    const alice = callerKeyOf(INSTANCE, "42")!;
    spend(GROUP_SCOPE, alice, 9_000_000, 900_000_000);
    expect(budget.active()).toBe(false);
    expect(budget.check({ scopeKey: GROUP_SCOPE, callerKey: alice })).toBeNull();
    Object.assign(settings, { budgetMemberDailyTokens: 1_000, budgetChatDailyUsd: 5, budgetDailyUsd: 10 });
    expect(budget.active()).toBe(true);
    expect(budget.check({ scopeKey: GROUP_SCOPE, callerKey: alice })).toMatchObject({ kind: "global", subject: null });
    Object.assign(settings, { budgetDailyUsd: 0 });
    expect(budget.check({ scopeKey: GROUP_SCOPE, callerKey: alice })).toMatchObject({ kind: "chat", subject: GROUP_SCOPE });
    // Another conversation, the same person: only their own budget is left to stop them.
    expect(budget.check({ scopeKey: OWNER_DM, callerKey: alice })).toMatchObject({ kind: "member", subject: alice });
    expect(budget.check({ scopeKey: OWNER_DM, callerKey: callerKeyOf(INSTANCE, "43") })).toBeNull();
  });

  test("a model without a price counts against the tokens only, and yesterday counts for nothing", () => {
    const { repos, budget, spend, advance } = setup({ budgetDailyUsd: 1, budgetDailyTokens: 5_000 });
    using _db = repos.db;
    spend(GROUP_SCOPE, undefined, 4_000, null);
    expect(budget.check({ scopeKey: GROUP_SCOPE })).toBeNull();
    spend(GROUP_SCOPE, undefined, 1_000, null);
    // No sleep or reset: the previous request has already spent the balance.
    expect(budget.check({ scopeKey: GROUP_SCOPE })).toMatchObject({ kind: "global", spent: { tokens: 5_000, costMicroUsd: 0 } });
    advance(86_400_000);
    expect(budget.check({ scopeKey: GROUP_SCOPE })).toBeNull();
  });

  test("incremental balances match the ledger for late rows, ties, failures and mixed subjects", () => {
    const { repos, budget, spend } = setup({});
    using _db = repos.db;
    const alice = callerKeyOf(INSTANCE, "42")!;
    const bob = callerKeyOf(INSTANCE, "43")!;
    const filters = [{}, { scopeKey: GROUP_SCOPE }, { callerKey: alice }, { scopeKey: GROUP_SCOPE, callerKey: alice }];
    const compare = () => {
      for (const by of filters) expect(budget.spent(by)).toEqual(repos.usage.spend(budget.dayStart(), by));
    };
    spend(GROUP_SCOPE, alice, 7, 13);
    compare();
    spend(OWNER_DM, alice, 3, null, day - 60_000);
    spend(GROUP_SCOPE, bob, 21, 4);
    spend(GROUP_SCOPE, alice, 500, 30, budget.dayStart() - 1);
    compare();
    repos.usage.record({
      createdAt: day, scopeKey: GROUP_SCOPE, callerKey: alice, slot: "chat", providerId: "p", modelId: "m",
      inputTokens: -1, outputTokens: 2, costMicroUsd: 2.7, ok: false,
    });
    compare();
    expect(budget.spent()).toEqual({ tokens: 33, costMicroUsd: 20 });
    expect(budget.spent({ callerKey: alice })).toEqual({ tokens: 12, costMicroUsd: 16 });
    expect(budget.spent({ scopeKey: GROUP_SCOPE, callerKey: alice })).toEqual({ tokens: 9, costMicroUsd: 16 });
    for (let i = 0; i < 320; i++) spend(OWNER_DM, bob, 1, 0);
    compare();
  });

  test("a committed purge, a rollback and a reused row id cannot corrupt the daily balance", () => {
    const { repos, budget, spend } = setup({ budgetDailyTokens: 20 });
    using db = repos.db;
    spend(GROUP_SCOPE, undefined, 10, 5);
    expect(budget.spent().tokens).toBe(10);
    expect(() => db.transaction(() => {
      spend(GROUP_SCOPE, undefined, 100, 50);
      expect(budget.check({})?.kind).toBe("global");
      throw new Error("roll back");
    })()).toThrow("roll back");
    expect(budget.check({})).toBeNull();
    spend(GROUP_SCOPE, undefined, 10, 5);
    expect(budget.spent()).toEqual({ tokens: 20, costMicroUsd: 10 });
    expect(repos.usage.purgeOlderThan(day + 1)).toBe(2);
    expect(budget.spent()).toEqual({ tokens: 0, costMicroUsd: 0 });
    db.transaction(() => spend(GROUP_SCOPE, undefined, 2, 3))();
    expect(budget.spent()).toEqual({ tokens: 2, costMicroUsd: 3 });
  });

  test("frequent writes never postpone a full refresh or double-count another writer's rows", () => {
    const { repos, budget, spend, tick } = setup({});
    using db = repos.db;
    spend(GROUP_SCOPE, undefined, 5, 2);
    expect(budget.spent().tokens).toBe(5);
    db.run("UPDATE usage_events SET input_tokens = 10");
    for (let i = 0; i < 2; i++) {
      tick(1_000);
      spend(GROUP_SCOPE, undefined, 1, 0);
      budget.spent();
    }
    db.run("INSERT INTO usage_events (created_at, slot, provider_id, model_id, input_tokens) VALUES (?, 'chat', 'p', 'm', 8)", [day]);
    tick(1_000);
    expect(budget.spent().tokens).toBe(20);
    spend(GROUP_SCOPE, undefined, 1, 0);
    expect(budget.spent().tokens).toBe(21);
    db.run("UPDATE usage_events SET input_tokens = 0");
    tick(-1);
    expect(budget.spent().tokens).toBe(0);
  });

  test("an admission reads one clock instant for all three limits at local midnight", () => {
    const { repos, settings, spend } = setup({ budgetDailyTokens: 99, budgetChatDailyTokens: 99, budgetMemberDailyTokens: 10 });
    using _db = repos.db;
    const callerKey = callerKeyOf(INSTANCE, "42")!;
    spend(GROUP_SCOPE, callerKey, 10, 4);
    let at = day + 4 * 3_600_000 - 1;
    const budget = new BudgetService({ usage: repos.usage, settings: () => settings, timeZone: "Asia/Taipei", now: () => at++ });
    expect(budget.check({ scopeKey: GROUP_SCOPE, callerKey })?.kind).toBe("member");
    expect(budget.check({ scopeKey: GROUP_SCOPE, callerKey })).toBeNull();
  });

  test("a snapshot cannot transfer spend to a different member or time window", () => {
    const { repos, budget, spend, tick } = setup({});
    using _db = repos.db;
    const callerKey = callerKeyOf(INSTANCE, "42")!;
    spend(GROUP_SCOPE, callerKey, 8, 12);
    const from = budget.dayStart();
    const initial = repos.usage.spendSnapshot(from, { callerKey });
    expect(repos.usage.spendSnapshot(from, { callerKey }, initial)).toBe(initial);
    expect(repos.usage.spendSnapshot(from, { callerKey: callerKeyOf(INSTANCE, "43")! }, initial).spend.tokens).toBe(0);
    expect(repos.usage.spendSnapshot(day + 1, { callerKey }, initial).spend.tokens).toBe(0);
    const copy = budget.spent();
    copy.tokens = 99;
    expect(budget.spent().tokens).toBe(8);
    tick(12 * 3_600_000 - 1);
    expect(budget.spent().tokens).toBe(8);
    tick(1);
    expect(budget.spent().tokens).toBe(0);
  });

  test("an owner's own request is exempt only while the setting says so", () => {
    const { repos, budget, spend, settings } = setup({ budgetDailyTokens: 100 });
    using _db = repos.db;
    spend(OWNER_DM, undefined, 100, null);
    expect(budget.check({ scopeKey: OWNER_DM, exempt: true })).toBeNull();
    expect(() => budget.assert({ scopeKey: OWNER_DM })).toThrow(BudgetExhaustedError);
    settings.budgetOwnersExempt = false;
    expect(budget.check({ scopeKey: OWNER_DM, exempt: true })).toMatchObject({ kind: "global" });
  });

  test("an exhausted global budget also stops automatic connection probes", async () => {
    const { repos, budget, spend } = setup({ budgetDailyTokens: 100 });
    using _db = repos.db;
    repos.providers.upsert(provider("p"));
    const registry = new LlmRegistry(repos, silentLog);
    registry.budget = budget;
    reset();
    spend(GROUP_SCOPE, undefined, 100, null);
    await expect(registry.probe("p", "m")).rejects.toThrow(BudgetExhaustedError);
    expect(seen).toEqual([]);
  });

  test("explicit model restrictions apply at the final provider request", async () => {
    const { repos } = setup({});
    using _db = repos.db;
    repos.providers.upsert(provider("p"));
    repos.providers.assignSlot(slot("p", "m"));
    repos.providers.upsertModel({ providerId: "p", modelId: "m", displayName: "", protocol: null, baseUrl: null, supportsVision: null, enabled: true,
      supportsTools: false, supportsStreaming: false, supportsDocuments: false, nativeSearch: false });
    const registry = new LlmRegistry(repos, silentLog);
    reset();
    const request = { slot: "chat" as const, sessionKey: "x", messages: user("hello") };
    reset(() => Response.json({ choices: [{ message: { content: "", tool_calls: [
      { id: "unexpected", type: "function", function: { name: "example", arguments: "{}" } },
    ] }, finish_reason: "tool_calls" }] }));
    const response = await registry.generate({ purpose: "chat", ...request, tools: [{ name: "example", description: "test", parameters: {} }], onDelta: () => {} });
    expect(response.toolCalls).toEqual([]);
    expect(seen[0]!.body.tools).toBeUndefined();
    expect(seen[0]!.body.stream).not.toBe(true);
    await expect(registry.generate({ purpose: "chat", ...request, requireDocuments: true })).rejects.toThrow("cannot read documents");
    await expect(registry.generate({ purpose: "chat", ...request, nativeSearch: { maxUses: 2 } })).rejects.toThrow("disabled");
    expect(seen).toHaveLength(1);
  });

  test("a Chat Completions search is asked in the known way; an unchecked backup is not asked, and a check asks only the model itself", async () => {
    const { repos } = setup({});
    using _db = repos.db;
    repos.providers.upsert(provider("p"));
    repos.providers.assignSlot({ ...slot("p", "m"), fallbacks: [{ providerId: "p", modelId: "backup" }] });
    const registry = new LlmRegistry(repos, silentLog);
    const request = { slot: "chat" as const, sessionKey: "x", purpose: "search" as const, messages: user("Search request: x") };

    // The way a search found for this model is the one sent.
    rememberChatSearchDialect(repos.settings, "p", "m", "plugin");
    reset();
    await registry.generate({ ...request, nativeSearch: { maxUses: 3 } });
    expect(seen.map((r) => [r.body.model, r.body.plugins])).toEqual([["m", [{ id: "web", max_results: 6 }]]]);
    // A way named outside a check is not taken from the caller.
    reset();
    await registry.generate({ ...request, nativeSearch: { maxUses: 3, dialect: "zhipu" } });
    expect(seen[0]!.body.plugins).toBeDefined();
    expect(seen[0]!.body.tools).toBeUndefined();

    // The model is down: a backup nobody checked is not asked to search, it would answer from memory.
    reset((req) => (req.body.model === "m" ? refuse(503) : undefined));
    await expect(registry.generate({ ...request, nativeSearch: { maxUses: 3 } })).rejects.toThrow();
    expect(seen.every((r) => r.body.model === "m")).toBe(true);
    // Once the backup is marked as searching and its way is known, it takes over, in its own way.
    registry.clearCooldown();
    repos.providers.noteNativeSearch("p", "backup", true);
    rememberChatSearchDialect(repos.settings, "p", "backup", "deepseek");
    reset((req) => (req.body.model === "m" ? refuse(503) : undefined));
    await registry.generate({ ...request, nativeSearch: { maxUses: 3 } });
    expect(seen.at(-1)!.body).toMatchObject({ model: "backup", tools: [{ type: "deepseek_web_search" }] });

    // A check: the way it names is sent, a refusal goes to no backup and rests nothing.
    registry.clearCooldown();
    reset((req) => (req.body.model === "m" ? refuse(404) : undefined));
    await expect(registry.generate({ ...request, nativeSearch: { maxUses: 3, dialect: "zhipu", probe: true } })).rejects.toThrow();
    expect(seen.map((r) => [r.body.model, r.body.tools])).toEqual([["m", [{ type: "web_search", web_search: { enable: true, search_result: true } }]]]);
    reset();
    await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "x", messages: user("hello") });
    expect(seen.map((r) => r.body.model)).toEqual(["m"]);
  });

  test("the registry asks no model once a budget is used up, and never tries another model for it", async () => {
    const { repos, budget, spend } = setup({ budgetChatDailyTokens: 100 });
    using _db = repos.db;
    repos.providers.upsert(provider("p"));
    repos.providers.assignSlot({ ...slot("p", "m"), fallbacks: [{ providerId: "p", modelId: "backup" }] });
    const registry = new LlmRegistry(repos, silentLog);
    registry.budget = budget;
    reset();
    spend(GROUP_SCOPE, undefined, 100, null);
    await expect(registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", scopeKey: GROUP_SCOPE, messages: user("hi") })).rejects.toThrow(BudgetExhaustedError);
    expect(seen).toEqual([]);
    // Another conversation is not held back, and neither is an exempt request.
    expect((await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", scopeKey: OWNER_DM, messages: user("hi") })).text).toBe("ok");
    expect((await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", scopeKey: GROUP_SCOPE, budgetExempt: true, messages: user("hi") })).text).toBe("ok");
  });

  test("the member is told once a day in the conversation, the owners once per budget, and nothing of what was written is passed on", async () => {
    const { repos, budget, spend, advance } = setup({ budgetMemberDailyTokens: 100 });
    using _db = repos.db;
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: "fake", chatId: parseScopeKey(GROUP_SCOPE)!.chatId, chatType: "group", title: "Book <club>" });
    const sent: Array<{ to: string; html: string; replyTo?: string }> = [];
    const guard = new BudgetGuard({
      budget, repos,
      port: { sendHtml: async (to: string, html: string, opts?: { replyTo?: string }) => { sent.push({ to, html, replyTo: opts?.replyTo }); return []; } } as never,
      ownerDms: () => [parseScopeKey(OWNER_DM)!],
    });
    const scope = parseScopeKey(GROUP_SCOPE)!;
    expect(guard.admit({ scope, callerId: "42", isOwner: false, messageId: "m1" })).toBeNull();
    spend(GROUP_SCOPE, callerKeyOf(INSTANCE, "42"), 100, 2_500_000);
    expect(guard.admit({ scope, callerId: "42", isOwner: false, messageId: "m2" })).toMatchObject({ kind: "member" });
    expect(guard.admit({ scope, callerId: "42", isOwner: false, messageId: "m3" })).toMatchObject({ kind: "member" });
    // Autonomous work for the same person: skipped without another word.
    expect(guard.admit({ scope, callerId: "42", isOwner: false })).toMatchObject({ kind: "member" });
    await Bun.sleep(5);
    expect(sent.map((m) => [m.to, m.replyTo])).toEqual([[GROUP_SCOPE, "m2"], [OWNER_DM, undefined]]);
    expect(sent[1]!.html).toContain("Book &lt;club&gt;");
    expect(sent[1]!.html).toContain("100 / 100");
    // Someone else in the group is answered as before.
    expect(guard.admit({ scope, callerId: "43", isOwner: false, messageId: "m4" })).toBeNull();
    // The next day starts clean; a new stop is announced again.
    advance(86_400_000);
    expect(guard.admit({ scope, callerId: "42", isOwner: false, messageId: "m5" })).toBeNull();
    expect(formatBudget("en", { usd: 2, tokens: 50_000 }, { tokens: 12_345, costMicroUsd: 1_234_567 })).toBe("$1.23 / $2.00, 12,345 / 50,000 tokens");
  });
});

describe("routing (MG-2, MG-6)", () => {
  test("a conversation answers with its own model on the slot's settings; a provider that is gone falls back to the slot", async () => {
    const repos = freshRepos();
    using _db = repos.db;
    repos.providers.upsert(provider("p"));
    repos.providers.upsert(provider("q"));
    repos.providers.assignSlot(slot("p", "slot-model"));
    const registry = new LlmRegistry(repos, silentLog);
    reset();
    await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", messages: user("hi"), model: { providerId: "q", modelId: "own-model" } });
    expect(seen[0]).toMatchObject({ path: "/q/v1/chat/completions", body: { model: "own-model", max_tokens: 500, temperature: 0.5 } });
    repos.providers.upsert({ ...provider("q"), enabled: false });
    await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", messages: user("hi"), model: { providerId: "q", modelId: "own-model" } });
    expect(seen[1]).toMatchObject({ path: "/p/v1/chat/completions", body: { model: "slot-model" } });
  });

  test("a failing own model is answered by the slot's model; a failing slot model by the slot's own backups, in order", async () => {
    const repos = freshRepos();
    using _db = repos.db;
    repos.providers.upsert(provider("p"));
    repos.providers.assignSlot({ ...slot("p", "slot-model"), fallbacks: [{ providerId: "p", modelId: "backup-1" }, { providerId: "p", modelId: "backup-2" }] });
    const registry = new LlmRegistry(repos, silentLog);
    reset((req) => (req.body.model === "own-model" || req.body.model === "backup-1" ? refuse(500) : undefined));
    const own = await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", messages: user("hi"), model: { providerId: "p", modelId: "own-model" } });
    expect(own.text).toBe("ok");
    expect(seen.map((r) => r.body.model)).toEqual(["own-model", "slot-model"]);
    reset((req) => (req.body.model === "slot-model" || req.body.model === "backup-1" ? refuse(500) : undefined));
    registry.clearCooldown();
    await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", messages: user("hi") });
    expect(seen.map((r) => r.body.model)).toEqual(["slot-model", "backup-1", "backup-2"]);
  });

  test("a request with tools tries the backups that take tools first, and says when its tools were left out (DU-113)", async () => {
    const repos = freshRepos();
    using _db = repos.db;
    repos.providers.upsert(provider("p"));
    repos.providers.assignSlot({ ...slot("p", "slot-model"), fallbacks: [{ providerId: "p", modelId: "flash" }, { providerId: "p", modelId: "pro" }] });
    repos.providers.upsertModel({ providerId: "p", modelId: "flash", displayName: "", protocol: null, baseUrl: null, supportsVision: null, enabled: true,
      supportsTools: false, supportsStreaming: null, supportsDocuments: null, nativeSearch: null });
    const registry = new LlmRegistry(repos, silentLog);
    const tools = [{ name: "example", description: "test", parameters: {} }];
    reset((req) => (req.body.model === "slot-model" ? refuse(500) : undefined));
    const withTools = await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", messages: user("hi"), tools });
    expect(seen.map((r) => r.body.model)).toEqual(["slot-model", "pro"]);
    expect(withTools).toMatchObject({ fallback: true });
    expect(withTools.toolsDropped).toBeUndefined();
    // Without tools the slot's own order stands.
    registry.clearCooldown();
    reset((req) => (req.body.model === "slot-model" ? refuse(500) : undefined));
    await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", messages: user("hi") });
    expect(seen.map((r) => r.body.model)).toEqual(["slot-model", "flash"]);
    // When only the toolless backup is left, the answer says its tools were left out.
    registry.clearCooldown();
    reset((req) => (req.body.model === "slot-model" || req.body.model === "pro" ? refuse(500) : undefined));
    const dropped = await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", messages: user("hi"), tools });
    expect(seen.map((r) => r.body.model)).toEqual(["slot-model", "pro", "flash"]);
    expect(dropped.toolsDropped).toBe(true);
    expect(seen.at(-1)!.body.tools).toBeUndefined();
  });

  test("upstream text and probe previews are scrubbed before clipping", async () => {
    const repos = freshRepos();
    using _db = repos.db;
    const credential = "opaque-probe-example";
    repos.providers.upsert(provider("clip", { apiKey: credential }));
    const registry = new LlmRegistry(repos, silentLog);
    reset(() => new Response("x".repeat(190) + credential, { status: 400 }));
    const probe = () => registry.probe("clip", "m", { listModels: false });
    expect(JSON.stringify(await probe())).not.toContain("opaque-");
    reset(() => ok(seen.length === 1 ? "PONG" : "y".repeat(70) + credential));
    expect(JSON.stringify(await probe())).not.toContain("opaque-");
    expect(seen).toHaveLength(2);
  });

  test("a paused search is billed even when its continuation causes a key change", async () => {
    const repos = freshRepos();
    using _db = repos.db;
    repos.providers.upsert(provider("p", { protocol: "anthropic", apiKeys: ["test-rotation-secondary"] }));
    repos.providers.assignSlot(slot("p", "claude-sonnet-4-6"));
    const registry = new LlmRegistry(repos, silentLog);
    reset(() => {
      if (seen.length === 1) return Response.json({
        stop_reason: "pause_turn", content: [{ type: "text", text: "search" }],
        usage: { input_tokens: 15, output_tokens: 3, cache_read_input_tokens: 7 },
      });
      if (seen.length === 2) return refuse(429);
    });
    const result = await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", messages: user("hi"), nativeSearch: { maxUses: 2 } });
    expect(result.text).toBe("ok");
    expect(seen).toHaveLength(3);
    expect(repos.db.query("SELECT input_tokens, output_tokens, ok FROM usage_events ORDER BY rowid").all()).toEqual([
      { input_tokens: 22, output_tokens: 3, ok: 0 }, { input_tokens: 5, output_tokens: 5, ok: 1 },
    ]);
  });

  test("a rate-limited key rests and the provider's next key answers at once; the rest is remembered across a restart", async () => {
    const repos = freshRepos();
    using _db = repos.db;
    repos.providers.upsert(provider("p", { apiKeys: ["sk-p-second-key", "sk-p-third-key"] }));
    repos.providers.assignSlot(slot("p", "m"));
    const registry = new LlmRegistry(repos, silentLog);
    reset((req) => (req.key === "sk-p-primary-key" ? refuse(429, "slow down") : undefined));
    expect((await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", messages: user("hi") })).text).toBe("ok");
    expect(seen.map((r) => r.key)).toEqual(["sk-p-primary-key", "sk-p-second-key"]);
    expect(registry.keyCooldowns()).toMatchObject([{ providerId: "p", resting: 1, keys: 3 }]);
    // The model itself is not cooling: only one of its keys is.
    expect(registry.cooldowns()).toEqual([]);
    // The resting key is tried last from now on, also by a new process.
    const restarted = new LlmRegistry(repos, silentLog);
    reset();
    await restarted.generate({ purpose: "chat", slot: "chat", sessionKey: "s", messages: user("hi") });
    expect(seen.map((r) => r.key)).toEqual(["sk-p-second-key"]);
    expect(restarted.keyCooldowns()).toMatchObject([{ providerId: "p", resting: 1 }]);
    // No key is ever written into the record of what rests.
    expect(repos.settings.get("llm_cooldowns")).not.toContain("sk-p-");
    restarted.clearCooldown("p");
    expect(restarted.keyCooldowns()).toEqual([]);
  });

  test("when every key is refused the request fails over like any other failure, and the cooled model is remembered", async () => {
    const repos = freshRepos();
    using _db = repos.db;
    repos.providers.upsert(provider("p", { apiKeys: ["sk-p-second-key"] }));
    repos.providers.assignSlot({ ...slot("p", "m"), fallbacks: [{ providerId: "p", modelId: "backup" }] });
    const registry = new LlmRegistry(repos, silentLog);
    reset((req) => (req.body.model === "m" ? refuse(401, "bad key") : undefined));
    await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", messages: user("hi") });
    expect(seen.map((r) => [r.key, r.body.model])).toEqual([["sk-p-primary-key", "m"], ["sk-p-second-key", "m"], ["sk-p-primary-key", "backup"]]);
    const restarted = new LlmRegistry(repos, silentLog);
    expect(restarted.cooldowns().map((c) => c.target)).toEqual(["p/m"]);
  });
});

describe("structured output (MG-7)", () => {
  const shape = z.object({ verdict: z.enum(["yes", "no"]), reason: z.string().max(200).optional(), tags: z.array(z.string()).max(3).default([]) });

  test("a strict schema closes every object, drops what providers do not enforce and gives up on what cannot be expressed", () => {
    const json = jsonSchemaOf(shape)!;
    expect(json.name).toBe("answer");
    const loose = strictJsonSchema(json.schema, false)!;
    expect(loose).toMatchObject({ type: "object", additionalProperties: false, required: ["verdict"] });
    expect(JSON.stringify(loose)).not.toMatch(/maxLength|maxItems|default/);
    // OpenAI's strict mode: every property is required, and one that was optional may be null.
    const strict = strictJsonSchema(json.schema, true)!;
    expect(strict.required).toEqual(["verdict", "reason", "tags"]);
    expect((strict.properties as Record<string, unknown>).reason).toEqual({ anyOf: [{ type: "string" }, { type: "null" }] });
    expect(strictJsonSchema({ type: "object", additionalProperties: { type: "string" } }, false)).toBeNull();
    expect(strictJsonSchema({ type: "object", properties: { a: { allOf: [{ type: "string" }] } } }, false)).toBeNull();
    expect(dropNulls<unknown>({ a: null, b: [{ c: null, d: 1 }], e: "x" })).toEqual({ b: [{ d: 1 }], e: "x" });
    expect(jsonSchemaOf(z.array(z.string()))).toBeNull();
  });

  test("a model that enforces schemas gets the schema; the nulls it writes for optional fields are accepted", async () => {
    const repos = freshRepos();
    using _db = repos.db;
    repos.providers.upsert(provider("p"));
    repos.providers.assignSlot(slot("p", "gpt-6-sol"));
    const registry = new LlmRegistry(repos, silentLog);
    expect(registry.capabilities(provider("p"), "gpt-6-sol").jsonSchema).toBe(true);
    reset(() => ok('{"verdict":"yes","reason":null,"tags":null}'));
    const outcome = await generateStructured(registry, { purpose: "chat", slot: "chat", sessionKey: "s", messages: user("judge") }, shape);
    expect(outcome).toMatchObject({ ok: true, value: { verdict: "yes", tags: [] }, repaired: false });
    const format = seen[0]!.body.response_format as { type: string; json_schema: { strict: boolean; schema: { required: string[] } } };
    expect(format.type).toBe("json_schema");
    expect(format.json_schema.strict).toBe(true);
    expect(format.json_schema.schema.required).toEqual(["verdict", "reason", "tags"]);
  });

  test("a provider that refuses the schema is asked again in plain JSON mode, and not sent a schema after that", async () => {
    const repos = freshRepos();
    using _db = repos.db;
    repos.providers.upsert(provider("p"));
    repos.providers.assignSlot(slot("p", "gpt-6-sol"));
    const registry = new LlmRegistry(repos, silentLog);
    reset((req) => ((req.body.response_format as { type?: string } | undefined)?.type === "json_schema" ? refuse(400, "response_format json_schema is not supported") : ok('{"verdict":"no"}')));
    const first = await generateStructured(registry, { purpose: "chat", slot: "chat", sessionKey: "s", messages: user("judge") }, shape);
    expect(first).toMatchObject({ ok: true, value: { verdict: "no" } });
    expect(seen.map((r) => (r.body.response_format as { type: string }).type)).toEqual(["json_schema", "json_object"]);
    // Remembered, by this process and by the next one. The model is not cooled for it.
    await generateStructured(new LlmRegistry(repos, silentLog), { purpose: "chat", slot: "chat", sessionKey: "s", messages: user("judge") }, shape);
    expect((seen[2]!.body.response_format as { type: string }).type).toBe("json_object");
    expect(registry.cooldowns()).toEqual([]);
  });

  test("a model that enforces nothing is asked for plain JSON and validated here, with the one repair", async () => {
    const llm = new FakeLlm((_p, i) => ({ text: i === 0 ? '{"verdict":"maybe"}' : 'Here you go: {"verdict":"yes"}' }));
    const outcome = await generateStructured(llm, { purpose: "chat", slot: "chat", sessionKey: "s", messages: user("judge") }, shape);
    expect(outcome).toMatchObject({ ok: true, repaired: true, value: { verdict: "yes" } });
    expect(llm.calls.map((c) => [c.jsonMode, c.jsonSchema?.name])).toEqual([[true, "answer"], [true, "answer"]]);
  });
});

describe("prompt cache (MG-4)", () => {
  const systems: LlmMessage[] = [
    { role: "system", content: "STABLE", cache: true },
    { role: "system", content: "SEMI", cache: true },
    { role: "system", content: "VOLATILE" },
    { role: "user", content: "hello" },
  ];

  test("Anthropic: a breakpoint after each marked layer, and after the conversation only while tools are offered", () => {
    const plain = toAnthropicPayload(systems);
    expect(plain.system.map((b) => [b.type === "text" ? b.text : "", Boolean((b as { cache_control?: unknown }).cache_control)])).toEqual([["STABLE", true], ["SEMI", true], ["VOLATILE", false]]);
    expect(JSON.stringify(plain.turns)).not.toContain("cache_control");
    const withTools = toAnthropicPayload(systems, true);
    expect(withTools.turns.at(-1)!.content.at(-1)).toMatchObject({ type: "text", text: "hello", cache_control: { type: "ephemeral" } });
    // Never more breakpoints than the provider takes: two layers and the conversation.
    expect(JSON.stringify(withTools).match(/cache_control/g)).toHaveLength(3);
    // The caller's messages are not written to.
    expect(JSON.stringify(systems)).not.toContain("cache_control");
    // Nothing marked: the last system block, as before.
    const unmarked = toAnthropicPayload([{ role: "system", content: "A" }, { role: "system", content: "B" }, { role: "user", content: "x" }]);
    expect(unmarked.system.map((b) => Boolean((b as { cache_control?: unknown }).cache_control))).toEqual([false, true]);
  });

  test("OpenAI gets a cache key only at its own address, and never the session key itself", async () => {
    const repos = freshRepos();
    using _db = repos.db;
    repos.providers.upsert(provider("p"));
    repos.providers.assignSlot(slot("p", "gpt-6-sol"));
    const registry = new LlmRegistry(repos, silentLog);
    reset();
    await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "secret-session", messages: user("hi") });
    expect(seen[0]!.body.prompt_cache_key).toBeUndefined();
    const target: ResolvedTarget = { provider: { ...provider("p"), baseUrl: "https://api.openai.com/v1" }, modelId: "gpt-6", temperature: 0.5, maxTokens: 10, timeoutMs: 1_000 };
    const request: AdapterRequest = { target, sessionKey: "s", messages: user("hi"), cacheKey: "k-123", signal: AbortSignal.timeout(5_000) };
    const sent: Array<Record<string, unknown>> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
      sent.push(JSON.parse(init?.body ?? "{}") as Record<string, unknown>);
      return ok("ok");
    }) as never;
    try {
      await openAiAdapter.generate(request);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(sent[0]!.prompt_cache_key).toBe("k-123");
  });
});

describe("reasoning effort and sampling (MG-2)", () => {
  const efforts: ReasoningEffort[] = ["off", "low", "medium", "high"];
  const target = (protocol: Provider["protocol"], modelId: string): ResolvedTarget =>
    ({ provider: provider("p", { protocol, baseUrl: `${base}/p` }), modelId, temperature: 0.5, maxTokens: 100, timeoutMs: 5_000 });
  const request = (t: ResolvedTarget, effort: ReasoningEffort | undefined, reasoning = true): AdapterRequest =>
    ({ target: t, sessionKey: "s", messages: user("hi"), reasoningEffort: effort, caps: { reasoning, fixedSampling: false, jsonSchema: false }, signal: AbortSignal.timeout(5_000) });

  test("each protocol gets the effort in its own words, and only a model that has the setting", async () => {
    reset();
    for (const effort of efforts) await openAiAdapter.generate(request(target("openai", "gpt-6"), effort));
    expect(seen.map((r) => r.body.reasoning_effort)).toEqual(["low", "low", "medium", "high"]);
    reset();
    for (const effort of efforts) await openAiResponsesAdapter.generate(request(target("openai-responses", "gpt-6"), effort));
    expect(seen.map((r) => (r.body.reasoning as { effort: string }).effort)).toEqual(["low", "low", "medium", "high"]);
    reset();
    for (const effort of efforts) await anthropicAdapter.generate(request(target("anthropic", "claude-opus-5-5"), effort));
    expect(seen.map((r) => (r.body.output_config as { effort: string }).effort)).toEqual(["low", "low", "medium", "high"]);
    expect(seen.map((r) => r.body.thinking)).toEqual([undefined, { type: "adaptive" }, { type: "adaptive" }, { type: "adaptive" }]);
    reset();
    for (const effort of efforts) await geminiAdapter.generate(request(target("gemini", "gemini-3-pro"), effort));
    expect(seen.map((r) => (r.body.generationConfig as { thinkingConfig: { thinkingLevel: string } }).thinkingConfig.thinkingLevel)).toEqual(["LOW", "LOW", "MEDIUM", "HIGH"]);
    reset();
    for (const effort of efforts) await geminiAdapter.generate(request(target("gemini", "gemini-2.5-flash"), effort));
    expect(seen.map((r) => (r.body.generationConfig as { thinkingConfig: { thinkingBudget: number } }).thinkingConfig.thinkingBudget)).toEqual([0, 1_024, 8_192, 24_576]);
    // No setting on the slot: nothing is sent. An Anthropic-protocol gateway serving someone else's model takes no Claude settings.
    reset();
    await openAiAdapter.generate(request(target("openai", "gpt-6"), undefined));
    await anthropicAdapter.generate(request(target("anthropic", "claude-opus-5-5"), undefined));
    await anthropicAdapter.generate(request(target("anthropic", "kimi-k3"), "high"));
    expect(seen.map((r) => [r.body.reasoning_effort, r.body.output_config, r.body.thinking])).toEqual(Array(3).fill([undefined, undefined, undefined]));
  });

  test("Anthropic omits temperature only for adaptive thinking on variable-sampling models", async () => {
    reset();
    const claude = target("anthropic", "anthropic/claude-sonnet-4-6");
    await anthropicAdapter.generate(request(claude, "medium"));
    await anthropicAdapter.generate(request(claude, "off"));
    await anthropicAdapter.generate(request(claude, undefined));
    await anthropicAdapter.generate(request(target("anthropic", "kimi-k3"), "medium"));
    expect(seen.map(({ body }) => [body.thinking, body.output_config, body.temperature])).toEqual([
      [{ type: "adaptive" }, { effort: "medium" }, undefined],
      [undefined, { effort: "low" }, 0.5],
      [undefined, undefined, 0.5],
      [undefined, undefined, 0.5],
    ]);
  });

  test("a model that answers with fixed sampling is sent no temperature", async () => {
    reset();
    const fixed = { reasoning: false, fixedSampling: true, jsonSchema: false };
    const signal = AbortSignal.timeout(5_000);
    await anthropicAdapter.generate({ target: target("anthropic", "claude-opus-5-5"), sessionKey: "s", messages: user("hi"), caps: fixed, signal });
    await anthropicAdapter.generate({ target: target("anthropic", "claude-3-5-haiku"), sessionKey: "s", messages: user("hi"), caps: { ...fixed, fixedSampling: false }, signal });
    await openAiAdapter.generate({ target: target("openai", "some-reasoner"), sessionKey: "s", messages: user("hi"), caps: fixed, signal });
    expect(seen.map((r) => r.body.temperature)).toEqual([undefined, 0.5, undefined]);
  });

  test("the slot's effort travels with every request on it, the conversation's own model included", async () => {
    const repos = freshRepos();
    using _db = repos.db;
    repos.providers.upsert(provider("p"));
    repos.providers.assignSlot({ ...slot("p", "gpt-6-sol"), reasoningEffort: "high" });
    const registry = new LlmRegistry(repos, silentLog);
    reset();
    await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", messages: user("hi") });
    await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", messages: user("hi"), model: { providerId: "p", modelId: "gpt-6-luna" } });
    // A model without the setting is sent none, whatever the slot says.
    await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", messages: user("hi"), model: { providerId: "p", modelId: "my-own-model" } });
    expect(seen.map((r) => r.body.reasoning_effort)).toEqual(["high", "high", undefined]);
    // Saving the slot again without naming the effort keeps it; null clears it.
    repos.providers.assignSlot(slot("p", "gpt-6-sol"));
    expect(repos.providers.getSlot("chat")!.reasoningEffort).toBe("high");
    repos.providers.assignSlot({ ...slot("p", "gpt-6-sol"), reasoningEffort: null });
    expect(repos.providers.getSlot("chat")!.reasoningEffort).toBeNull();
  });

  test("a request's own effort replaces the slot's, for the conversation's own model too, and never reaches a model without one", async () => {
    const repos = freshRepos();
    using _db = repos.db;
    repos.providers.upsert(provider("p"));
    repos.providers.assignSlot({ ...slot("p", "gpt-6-sol"), reasoningEffort: "high" });
    const registry = new LlmRegistry(repos, silentLog);
    reset();
    await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", messages: user("hi"), reasoningEffort: "low" });
    await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", messages: user("hi"), reasoningEffort: "medium", model: { providerId: "p", modelId: "gpt-6-luna" } });
    await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", messages: user("hi"), reasoningEffort: "low", model: { providerId: "p", modelId: "my-own-model" } });
    // A slot without an effort still takes the request's.
    repos.providers.assignSlot({ ...slot("p", "gpt-6-sol"), reasoningEffort: null });
    await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", messages: user("hi"), reasoningEffort: "medium" });
    await registry.generate({ purpose: "chat", slot: "chat", sessionKey: "s", messages: user("hi") });
    expect(seen.map((r) => r.body.reasoning_effort)).toEqual(["low", "medium", undefined, "medium", undefined]);
  });
});
