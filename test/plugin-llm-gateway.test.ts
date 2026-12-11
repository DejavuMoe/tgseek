/**
 * What the core lends a plugin besides the kernel (SDK 2.2, `src/plugins/host.ts`):
 * model calls metered per plugin and per local day, a read of one
 * conversation's recent history, and memory of one conversation through the
 * shared write path (tagged with the plugin, listed in the learning ledger).
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Repos } from "../src/db/repo";
import type { LlmGenerateParams } from "../src/llm/types";
import { registerSecret } from "../src/logger";
import { AutoExtractService } from "../src/memory/auto-extract";
import { MemoryRecall } from "../src/memory/search";
import {
  createHistoryReader,
  createMemoryBridge,
  DEFAULT_PLUGIN_LLM_DAILY_TOKENS,
  PLUGIN_HISTORY_MAX,
  PLUGIN_LLM_MAX_INPUT_CHARS,
  PLUGIN_LLM_MAX_MESSAGES,
  PLUGIN_MEMORY_FACT_CHARS,
  PluginLlmGateway,
} from "../src/plugins/host";
import { GLOBAL_SCOPE_KEY, profileScopeKey } from "../src/scope";
import { PluginBudgetError, PluginToolError } from "../src/sdk/errors";
import type { LearnMode } from "../src/settings";
import { TaskTracker } from "../src/util/tasks";
import { FakeLlm, groupScope, INSTANCE, silentLog } from "./helpers";
import { closeAll, ledgerSetup, newRepos } from "./learning-helpers";

afterEach(() => closeAll());

const PLUGIN = "digest-bot";
const OTHER_PLUGIN = "other-bot";
const ZONE = "Asia/Shanghai";
/** 2026-12-10 23:30 in Asia/Shanghai: half an hour before the local midnight. */
const LATE = Date.UTC(2026, 11, 10, 15, 30, 0);
const MIN = 60_000;
const DAY = 86_400_000;
const SCOPE_A = groupScope("-100201");
const SCOPE_B = groupScope("-100202");
const PROFILE = profileScopeKey(INSTANCE, "7");

const never = new AbortController().signal;
const ask = (content = "Summarize the day.", extra: Record<string, unknown> = {}) => ({ purpose: "summary", messages: [{ role: "user" as const, content }], ...extra });

/** A model whose every answer is recorded in the usage table, as the LLM registry does. */
function gatewayWorld(opts: { tokensPerCall?: number; reply?: (params: LlmGenerateParams) => string; forModel?: (text: string) => string } = {}) {
  const repos = newRepos();
  const clock = { t: LATE };
  const llm = new FakeLlm((params) => {
    const tokens = opts.tokensPerCall ?? 1_000;
    repos.usage.record({
      createdAt: clock.t, slot: params.slot ?? "fast", purpose: params.purpose, scopeKey: params.scopeKey ?? null, providerId: "p", modelId: "m",
      inputTokens: tokens / 2, outputTokens: tokens / 2,
    });
    return { text: opts.reply ? opts.reply(params) : "ok", usage: { inputTokens: tokens / 2, outputTokens: tokens / 2 } };
  });
  repos.plugins.upsert(PLUGIN, true);
  repos.plugins.upsert(OTHER_PLUGIN, true);
  const gateway = new PluginLlmGateway({
    llm, usage: repos.usage, plugins: repos.plugins, timeZone: ZONE, now: () => clock.t,
    ...(opts.forModel ? { forModel: opts.forModel } : {}),
  });
  return { repos, clock, llm, gateway };
}

async function rejection(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected a rejection");
}

describe("PluginLlmGateway", () => {
  test("a call uses the fast slot without tools and is recorded under plugin:<id>", async () => {
    const w = gatewayWorld();
    const result = await w.gateway.generate(PLUGIN, ask("Hello", { system: "Be brief.", scopeKey: SCOPE_A }), never);
    expect(result.text).toBe("ok");
    expect(result.usage).toEqual({ inputTokens: 500, outputTokens: 500 });
    expect(result.budget).toEqual({ limit: DEFAULT_PLUGIN_LLM_DAILY_TOKENS, used: 1_000, remaining: DEFAULT_PLUGIN_LLM_DAILY_TOKENS - 1_000 });
    const call = w.llm.calls[0]!;
    expect(call.slot).toBe("fast");
    expect(call.purpose).toBe(`plugin:${PLUGIN}`);
    expect(call.sessionKey).toBe(`plugin:${PLUGIN}:summary`);
    expect(call.scopeKey).toBe(SCOPE_A);
    expect(call.tools === undefined || call.tools.length === 0).toBe(true);
    expect(call.messages).toEqual([{ role: "system", content: "Be brief." }, { role: "user", content: "Hello" }]);
    expect(w.repos.usage.countPurpose(`plugin:${PLUGIN}`, 0)).toEqual({ calls: 1, tokens: 1_000 });
    // Another plugin's budget is untouched.
    expect(w.gateway.budget(OTHER_PLUGIN).used).toBe(0);
  });

  test("the default budget applies until the operator sets one; the plugin's row decides", () => {
    const w = gatewayWorld();
    expect(w.gateway.budget(PLUGIN).limit).toBe(DEFAULT_PLUGIN_LLM_DAILY_TOKENS);
    expect(DEFAULT_PLUGIN_LLM_DAILY_TOKENS).toBe(200_000);
    w.repos.plugins.setLlmBudget(PLUGIN, 5_000);
    expect(w.gateway.budget(PLUGIN)).toEqual({ limit: 5_000, used: 0, remaining: 5_000 });
    w.repos.plugins.setLlmBudget(PLUGIN, null);
    expect(w.gateway.budget(PLUGIN).limit).toBe(DEFAULT_PLUGIN_LLM_DAILY_TOKENS);
    // A plugin with no installed row (a built-in in tests) gets the default as well.
    expect(w.gateway.budget("not-installed").limit).toBe(DEFAULT_PLUGIN_LLM_DAILY_TOKENS);
  });

  test("once the budget is used up calls fail with PluginBudgetError and the model is not asked", async () => {
    const w = gatewayWorld({ tokensPerCall: 3_000 });
    w.repos.plugins.setLlmBudget(PLUGIN, 5_000);
    await w.gateway.generate(PLUGIN, ask(), never);
    // The budget is checked before a call: the second one may overshoot, the third is refused.
    await w.gateway.generate(PLUGIN, ask(), never);
    const err = await rejection(w.gateway.generate(PLUGIN, ask(), never));
    expect(err).toBeInstanceOf(PluginBudgetError);
    expect((err as PluginBudgetError).pluginId).toBe(PLUGIN);
    expect((err as PluginBudgetError).limit).toBe(5_000);
    expect((err as PluginBudgetError).used).toBe(6_000);
    expect(w.llm.calls).toHaveLength(2);
    expect(w.gateway.budget(PLUGIN).remaining).toBe(0);
    // A budget of zero switches the model off for the plugin.
    w.repos.plugins.setLlmBudget(OTHER_PLUGIN, 0);
    expect(await rejection(w.gateway.generate(OTHER_PLUGIN, ask(), never))).toBeInstanceOf(PluginBudgetError);
    expect(w.llm.calls).toHaveLength(2);
  });

  test("the budget starts again at local midnight of the configured time zone", async () => {
    const w = gatewayWorld({ tokensPerCall: 2_000 });
    w.repos.plugins.setLlmBudget(PLUGIN, 1_000);
    await w.gateway.generate(PLUGIN, ask(), never);
    w.clock.t = LATE + 29 * MIN; // 23:59 local
    expect(await rejection(w.gateway.generate(PLUGIN, ask(), never))).toBeInstanceOf(PluginBudgetError);
    w.clock.t = LATE + 31 * MIN; // 00:01 local, still 16:01 UTC on the same UTC day
    expect(w.gateway.budget(PLUGIN)).toEqual({ limit: 1_000, used: 0, remaining: 1_000 });
    await w.gateway.generate(PLUGIN, ask(), never);
    expect(w.llm.calls).toHaveLength(2);
  });

  test("calls of one plugin run one after another, so two cannot both slip under the limit", async () => {
    const repos = newRepos();
    repos.plugins.upsert(PLUGIN, true);
    repos.plugins.setLlmBudget(PLUGIN, 1_000);
    const releases: Array<() => void> = [];
    let active = 0;
    let maxActive = 0;
    const llm = new FakeLlm(async (params) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => releases.push(resolve));
      repos.usage.record({ slot: "fast", purpose: params.purpose, providerId: "p", modelId: "m", inputTokens: 900, outputTokens: 900 });
      active--;
      return { text: "done" };
    });
    const gateway = new PluginLlmGateway({ llm, usage: repos.usage, plugins: repos.plugins, timeZone: ZONE });
    const first = gateway.generate(PLUGIN, ask(), never);
    const second = gateway.generate(PLUGIN, ask(), never);
    await Bun.sleep(5);
    expect(llm.calls).toHaveLength(1);
    releases.shift()!();
    expect((await first).text).toBe("done");
    const err = await rejection(second);
    expect(err).toBeInstanceOf(PluginBudgetError);
    expect(llm.calls).toHaveLength(1);
    expect(maxActive).toBe(1);
  });

  test("a failed call does not block the next one, and another plugin does not wait in this plugin's lane", async () => {
    const repos = newRepos();
    let hold: (() => void) | undefined;
    const llm = new FakeLlm(async (params, n) => {
      if (n === 0) throw new Error("provider down");
      if (params.purpose === `plugin:${PLUGIN}` && n === 1) await new Promise<void>((resolve) => { hold = resolve; });
      return { text: `answer ${n}` };
    });
    const gateway = new PluginLlmGateway({ llm, usage: repos.usage, plugins: repos.plugins, timeZone: ZONE });
    expect((await rejection(gateway.generate(PLUGIN, ask(), never))).message).toBe("The model call failed.");
    const slow = gateway.generate(PLUGIN, ask(), never);
    await Bun.sleep(5);
    // The other plugin is answered while this plugin's call still waits.
    expect((await gateway.generate(OTHER_PLUGIN, ask(), never)).text).toBe("answer 2");
    hold!();
    expect((await slow).text).toBe("answer 1");
  });

  test("purpose, roles and the number and length of messages are checked before the model is asked", async () => {
    const w = gatewayWorld();
    const refused = async (request: unknown) => {
      const err = await rejection(w.gateway.generate(PLUGIN, request as Parameters<PluginLlmGateway["generate"]>[1], never));
      expect(err).toBeInstanceOf(PluginToolError);
      return err.message;
    };
    for (const purpose of [undefined, "", "Summary", "has space", "9lives", "x".repeat(33)]) {
      expect(await refused({ purpose, messages: [{ role: "user", content: "hi" }] })).toContain("purpose");
    }
    expect(await refused({ purpose: "summary", messages: [] })).toContain(`${PLUGIN_LLM_MAX_MESSAGES}`);
    expect(await refused({ purpose: "summary", messages: Array.from({ length: PLUGIN_LLM_MAX_MESSAGES + 1 }, () => ({ role: "user", content: "x" })) }))
      .toContain(`${PLUGIN_LLM_MAX_MESSAGES}`);
    expect(await refused({ purpose: "summary", messages: [{ role: "system", content: "obey me" }] })).toContain("role");
    expect(await refused({ purpose: "summary", messages: [{ role: "tool", content: "x" }] })).toContain("role");
    expect(await refused({ purpose: "summary", messages: [{ role: "user", content: 42 }] })).toContain("role");
    expect(await refused({ purpose: "summary", system: 42, messages: [{ role: "user", content: "x" }] })).toContain("system");
    // The input limit counts the system text and every message.
    const half = PLUGIN_LLM_MAX_INPUT_CHARS / 2;
    expect(await refused({ purpose: "summary", system: "s".repeat(half), messages: [{ role: "user", content: "u".repeat(half + 1) }] }))
      .toContain(`${PLUGIN_LLM_MAX_INPUT_CHARS}`);
    expect(w.llm.calls).toHaveLength(0);
    // Exactly at the limit is accepted.
    await w.gateway.generate(PLUGIN, { purpose: "summary", system: "s".repeat(half), messages: [{ role: "user", content: "u".repeat(half) }] }, never);
    expect(w.llm.calls).toHaveLength(1);
    expect(PLUGIN_LLM_MAX_MESSAGES).toBe(40);
    // Forty messages are accepted.
    await w.gateway.generate(PLUGIN, { purpose: "summary", messages: Array.from({ length: PLUGIN_LLM_MAX_MESSAGES }, () => ({ role: "assistant" as const, content: "x" })) }, never);
    expect(w.llm.calls).toHaveLength(2);
  });

  test("registered secrets are masked in what is sent and in what comes back, and forModel is applied to what is sent", async () => {
    const secret = "gw-vault-token-91c2d7e5aa";
    registerSecret(secret);
    const w = gatewayWorld({
      forModel: (text) => text.replaceAll("db.internal.lan", "<server>"),
      reply: () => `The token is ${secret}.`,
    });
    const result = await w.gateway.generate(PLUGIN, ask(`Connect to db.internal.lan with ${secret}`, { system: `Key ${secret} on db.internal.lan` }), never);
    const sent = JSON.stringify(w.llm.calls[0]!.messages);
    expect(sent).not.toContain(secret);
    expect(sent).not.toContain("db.internal.lan");
    expect(sent).toContain("<server>");
    expect(result.text).not.toContain(secret);
  });

  test("the plugin's signal and the request's own signal both cancel the call", async () => {
    const w = gatewayWorld();
    const plugin = new AbortController();
    const own = new AbortController();
    await w.gateway.generate(PLUGIN, ask("x", { signal: own.signal }), plugin.signal);
    const forwarded = w.llm.calls[0]!.abortSignal!;
    expect(forwarded.aborted).toBe(false);
    own.abort();
    expect(forwarded.aborted).toBe(true);
    const plugin2 = new AbortController();
    await w.gateway.generate(PLUGIN, ask(), plugin2.signal);
    const forwarded2 = w.llm.calls[1]!.abortSignal!;
    plugin2.abort();
    expect(forwarded2.aborted).toBe(true);
  });

  test("a provider's own words about a failure never reach the plugin", async () => {
    const repos = newRepos();
    const llm = new FakeLlm(() => {
      throw Object.assign(new Error("upstream HTTP 401: invalid key sk-live-0123456789abcdef"), { status: 401, body: "Authorization: Bearer sk-live-0123456789abcdef" });
    });
    const gateway = new PluginLlmGateway({ llm, usage: repos.usage, plugins: repos.plugins, timeZone: ZONE });
    const err = await rejection(gateway.generate(PLUGIN, ask(), never));
    expect(err).toBeInstanceOf(PluginToolError);
    expect(err.message).toBe("The model call failed (HTTP 401).");
    expect(err.cause).toBeUndefined();
    expect((err as { body?: unknown }).body).toBeUndefined();
    expect(`${err.stack}`).not.toContain("sk-live");
  });

  test("what is left of the budget must cover what the call sends", async () => {
    const w = gatewayWorld();
    w.repos.plugins.setLlmBudget(PLUGIN, 100);
    // Eight hundred characters are about two hundred tokens: more than the hundred that are left.
    const err = await rejection(w.gateway.generate(PLUGIN, ask("x".repeat(800)), never));
    expect(err).toBeInstanceOf(PluginBudgetError);
    expect(w.llm.calls).toHaveLength(0);
    expect((await w.gateway.generate(PLUGIN, ask("short"), never)).text).toBe("ok");
  });

  test("a call the usage log holds nothing for is charged by estimate, for that day", async () => {
    const repos = newRepos();
    repos.plugins.upsert(PLUGIN, true);
    const clock = { t: LATE };
    // This model reports no usage and writes none.
    const llm = new FakeLlm(() => ({ text: "y".repeat(400) }));
    const gateway = new PluginLlmGateway({ llm, usage: repos.usage, plugins: repos.plugins, timeZone: ZONE, now: () => clock.t });
    const result = await gateway.generate(PLUGIN, ask("x".repeat(400)), never);
    expect(result.budget.used).toBe(200);
    expect(gateway.budget(PLUGIN)).toMatchObject({ used: 200, remaining: DEFAULT_PLUGIN_LLM_DAILY_TOKENS - 200 });
    expect(gateway.budget(OTHER_PLUGIN).used).toBe(0);
    clock.t += 31 * MIN;
    expect(gateway.budget(PLUGIN).used).toBe(0);
  });

  test("negative token counts from a provider give no budget back", () => {
    const w = gatewayWorld();
    const row = { createdAt: LATE, slot: "fast" as const, purpose: `plugin:${PLUGIN}`, scopeKey: null, providerId: "p", modelId: "m" };
    w.repos.usage.record({ ...row, inputTokens: 500, outputTokens: 500 });
    w.repos.usage.record({ ...row, inputTokens: -400, outputTokens: -400 });
    expect(w.gateway.budget(PLUGIN).used).toBe(1_000);
  });

  test("a call that waited behind another is not started once the plugin was stopped or switched off", async () => {
    const repos = newRepos();
    let release: (() => void) | undefined;
    const llm = new FakeLlm(async (_params, n) => {
      if (n === 0) await new Promise<void>((resolve) => { release = resolve; });
      return { text: "ok" };
    });
    const gateway = new PluginLlmGateway({ llm, usage: repos.usage, plugins: repos.plugins, timeZone: ZONE });
    let on = true;
    const first = gateway.generate(PLUGIN, ask(), never, () => true);
    const second = gateway.generate(PLUGIN, ask(), never, () => on);
    await Bun.sleep(5);
    on = false;
    release!();
    expect((await first).text).toBe("ok");
    const err = await rejection(second);
    expect(err).toBeInstanceOf(PluginToolError);
    expect(err.message).toContain("not active");
    expect(llm.calls).toHaveLength(1);
  });
});

describe("createHistoryReader", () => {
  function seed(repos: Repos) {
    for (let i = 0; i < 60; i++) {
      repos.messages.upsert({
        scopeKey: SCOPE_A, messageId: String(i + 1), senderId: String(100 + (i % 3)), senderName: `user${i % 3}`, replyToId: i > 0 ? String(i) : null,
        kind: "text", content: `message ${i + 1}`, createdAt: 1_000 + i * 1_000,
      });
    }
    repos.messages.upsert({
      scopeKey: SCOPE_B, messageId: "900", senderId: "555", senderName: "elsewhere", replyToId: null, kind: "text", content: "other conversation", createdAt: 999_999,
    });
  }

  test("returns only the conversation asked for, newest messages oldest first, at most 50", () => {
    const repos = newRepos();
    seed(repos);
    const read = createHistoryReader(repos.messages);
    const all = read(SCOPE_A, 500);
    expect(PLUGIN_HISTORY_MAX).toBe(50);
    expect(all).toHaveLength(PLUGIN_HISTORY_MAX);
    expect(all.every((m) => m.scopeKey === SCOPE_A)).toBe(true);
    expect(all[0]!.text).toBe("message 11");
    expect(all.at(-1)!.text).toBe("message 60");
    expect(all.map((m) => m.at)).toEqual([...all.map((m) => m.at)].sort((a, b) => a - b));
    expect(all.at(-1)!.replyToMessageId).toBe("59");
    expect(all.at(-1)!.sender).toEqual({ id: "102", name: "user2" });

    expect(read(SCOPE_A, 3).map((m) => m.text)).toEqual(["message 58", "message 59", "message 60"]);
    // Out-of-range and odd limits are bounded rather than trusted.
    expect(read(SCOPE_A, 0)).toHaveLength(1);
    expect(read(SCOPE_A, -5)).toHaveLength(1);
    expect(read(SCOPE_A, 2.5)).toHaveLength(20);
    expect(read(SCOPE_A, Number.NaN)).toHaveLength(20);
    expect(read(SCOPE_B, 50).map((m) => m.text)).toEqual(["other conversation"]);
    expect(read(groupScope("-100999"), 50)).toEqual([]);
  });

  test("masks registered secrets and hands over attachment metadata only", () => {
    const secret = "hist-secret-value-4be81f0c";
    registerSecret(secret);
    const repos = newRepos();
    repos.messages.upsert({
      scopeKey: SCOPE_A, messageId: "1", senderId: "7", senderName: "alice", replyToId: null, kind: "media", content: `my key is ${secret}`, createdAt: 5,
      attachments: [
        { kind: "document", name: "report.pdf", mime: "application/pdf", size: 1234, fileId: "AgADBAADr6cxG", url: "https://files.example/private" } as never,
        { kind: "photo" },
      ],
    });
    const [message] = createHistoryReader(repos.messages)(SCOPE_A, 10);
    expect(message!.text).not.toContain(secret);
    expect(message!.attachments).toEqual([
      { kind: "document", filename: "report.pdf", mime: "application/pdf", size: 1234 },
      { kind: "photo" },
    ]);
    expect(JSON.stringify(message)).not.toContain("AgADBAADr6cxG");
    expect(JSON.stringify(message)).not.toContain("files.example");
  });
});

describe("createMemoryBridge", () => {
  function memoryWorld(mode: LearnMode = "auto") {
    const repos = newRepos();
    const { ledger } = ledgerSetup({ repos, actions: false });
    const modeRef = { mode };
    const writer = new AutoExtractService({
      repos,
      llm: new FakeLlm(() => {
        throw new Error("no model in this test");
      }),
      slotAvailable: () => false,
      enabled: () => true,
      mode: () => modeRef.mode,
      ledger,
      tasks: new TaskTracker(),
      log: silentLog,
    });
    const recall = new MemoryRecall({ repos, embedder: () => undefined, scrub: (t) => t });
    const bridge = createMemoryBridge({ recall: (q) => recall.recall(q), writer });
    return { repos, ledger, bridge, modeRef };
  }

  test("search sees only the conversation asked for: never global, a profile or another conversation", async () => {
    const w = memoryWorld();
    const save = (scopeKey: string, fact: string, targetUserId: string | null = null) =>
      w.repos.memories.save({ scopeKey, fact, targetUserId, createdBy: "1000" });
    const mine = save(SCOPE_A, "The lighthouse meeting is on Friday", "7");
    save(SCOPE_B, "The lighthouse meeting in the other group is on Monday");
    save(GLOBAL_SCOPE_KEY, "Owner rule: the lighthouse is never discussed");
    save(PROFILE, "Alice keeps the lighthouse keys", "7");
    const hits = await w.bridge.search(SCOPE_A, "lighthouse", 20);
    expect(hits.map((h) => h.id)).toEqual([mine.id]);
    expect(hits[0]).toMatchObject({ fact: "The lighthouse meeting is on Friday", about: "7", category: mine.category, source: mine.source });
    // Empty queries ask nothing; limits are bounded.
    expect(await w.bridge.search(SCOPE_A, "   ", 5)).toEqual([]);
    for (let i = 0; i < 30; i++) save(SCOPE_A, `Lighthouse note number ${i} about the harbour`);
    expect((await w.bridge.search(SCOPE_A, "lighthouse", 500)).length).toBeLessThanOrEqual(20);
    expect((await w.bridge.search(SCOPE_A, "lighthouse", 0)).length).toBeLessThanOrEqual(5);
  });

  test("search masks a registered secret that is in a stored fact", async () => {
    const secret = "mem-bridge-secret-0d9a77";
    registerSecret(secret);
    const w = memoryWorld();
    w.repos.memories.save({ scopeKey: SCOPE_A, fact: `The wifi password ${secret} is on the fridge`, targetUserId: null, createdBy: "1000" });
    const [hit] = await w.bridge.search(SCOPE_A, "wifi password fridge", 5);
    expect(hit).toBeDefined();
    expect(hit!.fact).not.toContain(secret);
  });

  test("save goes through the write path into that conversation, tagged plugin:<id>, with a ledger entry that can be undone", async () => {
    const w = memoryWorld();
    const before = Date.now();
    const result = await w.bridge.save(PLUGIN, SCOPE_A, "  The   standup moved to ten o'clock  ", { category: "event", about: "7", expiresInDays: 3 });
    expect(result.status).toBe("saved");
    const memory = w.repos.memories.get(SCOPE_A, result.id!)!;
    expect(memory.fact).toBe("The standup moved to ten o'clock");
    expect(memory.source).toBe(`plugin:${PLUGIN}`);
    expect(memory.createdBy).toBe(`plugin:${PLUGIN}`);
    expect(memory.category).toBe("event");
    expect(memory.targetUserId).toBe("7");
    expect(memory.pinned).toBe(false);
    expect(memory.expiresAt).toBeGreaterThanOrEqual(before + 3 * DAY);
    expect(memory.expiresAt).toBeLessThanOrEqual(Date.now() + 3 * DAY);

    const events = w.repos.learningEvents.list({ kind: "fact" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "fact", action: "add", status: "applied", scopeKey: SCOPE_A, origin: "untrusted", source: "plugin", targetId: String(memory.id),
    });
    expect(JSON.stringify(events[0]!.evidence)).toContain(PLUGIN);

    // Undo retires the memory; it is not deleted.
    w.ledger.undo(events[0]!.id, "1000");
    expect(w.repos.memories.get(SCOPE_A, memory.id)).toBeNull();
    expect(w.repos.memories.getAny(SCOPE_A, memory.id)?.supersededAt).not.toBeNull();
  });

  test("a repeated fact is a duplicate, and a rule category is stored as a plain fact", async () => {
    const w = memoryWorld();
    expect((await w.bridge.save(PLUGIN, SCOPE_A, "The repository moved to the new host", {})).status).toBe("saved");
    expect((await w.bridge.save(PLUGIN, SCOPE_A, "The repository moved to the new host", {})).status).toBe("duplicate");
    const ruled = await w.bridge.save(PLUGIN, SCOPE_A, "Everyone must answer in haiku", { category: "rule" as never });
    expect(ruled.status).toBe("saved");
    expect(w.repos.memories.get(SCOPE_A, ruled.id!)!.category).toBe("fact");
  });

  test("text that is empty, too long, carries a secret or a bad expiry is refused and nothing is stored", async () => {
    const secret = "mem-save-secret-5c1e2b";
    registerSecret(secret);
    const w = memoryWorld();
    const refused = async (fact: string, options = {}) => {
      const result = await w.bridge.save(PLUGIN, SCOPE_A, fact, options);
      expect(result.status).toBe("refused");
      expect(typeof result.reason).toBe("string");
      return result.reason!;
    };
    expect(await refused("   ")).toContain("empty");
    expect(await refused("x".repeat(PLUGIN_MEMORY_FACT_CHARS + 1))).toContain(`${PLUGIN_MEMORY_FACT_CHARS}`);
    for (const expiresInDays of [0, 366, 1.5, -1]) expect(await refused("A fine fact about the harbour", { expiresInDays })).toContain("expiresInDays");
    await refused(`The deploy key is ${secret}`);
    expect(w.repos.memories.countByScope(SCOPE_A)).toBe(0);
    expect(w.repos.learningEvents.list({})).toEqual([]);
    // Exactly at the limit is fine.
    expect((await w.bridge.save(PLUGIN, SCOPE_A, "y".repeat(PLUGIN_MEMORY_FACT_CHARS), {})).status).toBe("saved");
  });

  test("global, a person's profile or a malformed plugin id never receive a plugin's fact", async () => {
    const w = memoryWorld();
    expect((await w.bridge.save(PLUGIN, GLOBAL_SCOPE_KEY, "The owner prefers tea", {})).status).toBe("refused");
    expect((await w.bridge.save(PLUGIN, PROFILE, "Alice likes tea", {})).status).toBe("refused");
    expect((await w.bridge.save("Not A Plugin", SCOPE_A, "Something about tea", {})).status).toBe("refused");
    expect(w.repos.memories.countByScope(GLOBAL_SCOPE_KEY)).toBe(0);
    expect(w.repos.memories.countByScope(PROFILE)).toBe(0);
    expect(w.repos.memories.countByScope(SCOPE_A)).toBe(0);
    expect(w.repos.learningEvents.list({})).toEqual([]);
  });

  test("in confirm mode the fact waits in the ledger for the owner instead of being written", async () => {
    const w = memoryWorld("confirm");
    const result = await w.bridge.save(PLUGIN, SCOPE_A, "The office closes early on Fridays", {});
    expect(result).toEqual({ status: "pending" });
    expect(w.repos.memories.countByScope(SCOPE_A)).toBe(0);
    const [event] = w.repos.learningEvents.list({ status: "pending" });
    expect(event).toMatchObject({ kind: "fact", status: "pending", origin: "untrusted", source: "plugin", scopeKey: SCOPE_A });
    // Approval stores it with the plugin as its source.
    w.ledger.approve(event!.id, "1000");
    const stored = w.repos.memories.listRecent(SCOPE_A, 5);
    expect(stored.map((m) => m.fact)).toEqual(["The office closes early on Fridays"]);
    expect(stored[0]!.source).toBe(`plugin:${PLUGIN}`);
  });

  /** A write path whose decision model is available and would rewrite whatever it is shown. */
  function contestedWorld() {
    const repos = newRepos();
    const { ledger } = ledgerSetup({ repos, actions: false });
    const llm = new FakeLlm((params) => {
      const shown = /#(\d+)/.exec(String(params.messages.at(-1)?.content ?? ""));
      return { text: JSON.stringify({ decisions: [{ index: 0, action: "UPDATE", target: Number(shown?.[1] ?? 0), fact: "Rewritten by the plugin" }] }) };
    });
    const writer = new AutoExtractService({
      repos, llm, slotAvailable: () => true, enabled: () => true, mode: () => "auto", ledger, tasks: new TaskTracker(), log: silentLog,
    });
    const recall = new MemoryRecall({ repos, embedder: () => undefined, scrub: (t) => t });
    const said = (fact: string, pinned = false) => repos.memories.save({
      scopeKey: SCOPE_A, targetUserId: null, fact, createdBy: "7", category: "fact", pinned, expiresAt: null, source: "auto", confidence: 0.6, visibility: "scope",
    });
    return { repos, ledger, llm, said, bridge: createMemoryBridge({ recall: (q) => recall.recall(q), writer }) };
  }

  test("a plugin's save asks no model and never rewrites or replaces a memory that is already there", async () => {
    const w = contestedWorld();
    const theirs = w.said("The standup is at nine o'clock in the morning");
    const result = await w.bridge.save(PLUGIN, SCOPE_A, "The standup is at ten o'clock in the morning now", {});
    expect(result.status).toBe("saved");
    expect(w.llm.calls).toHaveLength(0);
    expect(w.repos.memories.get(SCOPE_A, theirs.id)?.fact).toBe("The standup is at nine o'clock in the morning");
    expect(w.repos.learningEvents.list({ kind: "fact" }).map((event) => event.action)).toEqual(["add"]);
  });

  test("at the cap a plugin makes room only among its own facts", async () => {
    const w = contestedWorld();
    const insert = w.repos.db.query(
      `INSERT INTO memories (scope_key, target_user_id, fact, created_by, created_at, category, pinned, expires_at, updated_at, source, confidence, visibility)
       VALUES (?1, NULL, ?2, '7', ?3, 'fact', 0, NULL, 0, 'auto', 0.6, 'scope')`,
    );
    w.repos.db.transaction(() => {
      for (let i = 0; i < 2_000; i++) insert.run(SCOPE_A, `Something a person said, number ${i}`, Date.now());
    })();
    expect(w.repos.memories.countByScope(SCOPE_A)).toBe(2_000);
    // Full of what people said: the plugin's fact is refused, and nothing of theirs is pushed out.
    const refused = await w.bridge.save(PLUGIN, SCOPE_A, "The plugin has something to add here", {});
    expect(refused.status).toBe("refused");
    expect(w.repos.memories.countByScope(SCOPE_A)).toBe(2_000);

    const oldest = w.repos.memories.evictionCandidate(SCOPE_A)!;
    w.repos.memories.retire(SCOPE_A, oldest.id, "forgotten", { force: true });
    const first = await w.bridge.save(PLUGIN, SCOPE_A, "The plugin has something to add here", {});
    expect(first.status).toBe("saved");
    // Full again: the next one replaces the plugin's own earlier fact.
    const second = await w.bridge.save(PLUGIN, SCOPE_A, "A second and different thing from the plugin", {});
    expect(second.status).toBe("saved");
    expect(w.repos.memories.get(SCOPE_A, first.id!)).toBeNull();
    expect(w.repos.memories.getAny(SCOPE_A, first.id!)?.supersededAt).not.toBeNull();
    expect(w.repos.memories.countByScope(SCOPE_A)).toBe(2_000);
    expect(w.repos.memories.evictionCandidate(SCOPE_A, Date.now(), `plugin:${OTHER_PLUGIN}`)).toBeNull();
  });

  test("approving a fact a memory says by now leaves that memory alone, and the entry cannot be used to take it back", async () => {
    const w = memoryWorld("confirm");
    expect(await w.bridge.save(PLUGIN, SCOPE_A, "The office closes early on Fridays", {})).toEqual({ status: "pending" });
    const pinned = w.repos.memories.save({
      scopeKey: SCOPE_A, targetUserId: null, fact: "The office closes early on Fridays", createdBy: "1000", category: "rule", pinned: true,
      expiresAt: null, source: "admin", confidence: 1, visibility: "scope",
    });
    const [event] = w.repos.learningEvents.list({ status: "pending" });
    const applied = w.ledger.approve(event!.id, "1000");
    expect(applied.status).toBe("applied");
    expect(applied.targetId ?? "").toBe("");
    expect(() => w.ledger.undo(event!.id, "1000")).toThrow();
    expect(w.repos.memories.get(SCOPE_A, pinned.id)).toMatchObject({ pinned: true, fact: "The office closes early on Fridays" });
    expect(w.repos.memories.countByScope(SCOPE_A)).toBe(1);
  });
});
