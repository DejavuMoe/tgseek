import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MODEL_SLOTS, type ModelSlotName, TEXT_MODEL_SLOTS } from "../src/db/repo/providers";
import { LlmRegistry, SLOT_FALLBACKS } from "../src/llm/registry";
import type { LlmGenerateParams } from "../src/llm/types";
import { freshRepos, silentLog } from "./helpers";

let server: ReturnType<typeof Bun.serve>;
const bodies: Array<Record<string, unknown>> = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      bodies.push((await req.json()) as Record<string, unknown>);
      return Response.json({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 11, completion_tokens: 4 } });
    },
  });
});

afterAll(() => {
  server.stop(true);
});

/** A registry whose provider points at the local mock; `assign` gives a slot its own model and settings. */
function setup() {
  const repos = freshRepos();
  repos.providers.upsert({ id: "mock", protocol: "openai", baseUrl: `http://127.0.0.1:${server.port}`, apiKey: "sk-test-slots-0001", extraHeaders: {}, enabled: true });
  const registry = new LlmRegistry(repos, silentLog);
  const assign = (slot: ModelSlotName, temperature = 0.3, maxTokens = 777, timeoutMs = 9_000) =>
    repos.providers.assignSlot({ slot, providerId: "mock", modelId: `${slot}-model`, temperature, maxTokens, timeoutMs });
  return { repos, registry, assign };
}

describe("model slot fallbacks", () => {
  test("a slot whose provider is switched off is passed over like an empty one", () => {
    const { repos, registry, assign } = setup();
    try {
      repos.providers.upsert({ id: "spare", protocol: "openai", baseUrl: `http://127.0.0.1:${server.port}`, apiKey: "sk-test-slots-0002", extraHeaders: {}, enabled: true });
      assign("chat");
      repos.providers.assignSlot({ slot: "fast", providerId: "spare", modelId: "fast-model", temperature: 0.3, maxTokens: 777, timeoutMs: 9_000 });
      expect(registry.servingSlot("fast")).toBe("fast");
      expect(registry.resolveForRequest("fast").modelId).toBe("fast-model");

      repos.providers.upsert({ id: "spare", protocol: "openai", baseUrl: `http://127.0.0.1:${server.port}`, apiKey: "sk-test-slots-0002", extraHeaders: {}, enabled: false });
      expect(registry.servingSlot("fast")).toBe("chat");
      expect(registry.resolveForRequest("fast").modelId).toBe("chat-model");

      // When nothing in the chain works, the first assigned slot is named, so the error says what to repair.
      repos.providers.upsert({ id: "mock", protocol: "openai", baseUrl: `http://127.0.0.1:${server.port}`, apiKey: "sk-test-slots-0001", extraHeaders: {}, enabled: false });
      expect(registry.servingSlot("fast")).toBe("fast");
      expect(() => registry.resolveForRequest("fast")).toThrow();
    } finally {
      repos.db.close();
    }
  });

  test("the fallback table: fast → digest → guard → chat, agent → planner → chat, digest/planner → chat, the rest none", () => {
    expect(SLOT_FALLBACKS).toEqual({
      chat: [], guard: [], digest: ["chat"], planner: ["chat"], fast: ["digest", "guard", "chat"], agent: ["planner", "chat"],
      decision: [], stt: [], tts: [], image: [], music: [], video: [], embedding: [],
    });
    expect(TEXT_MODEL_SLOTS).toEqual(["chat", "guard", "digest", "planner", "fast", "agent"]);
    // A stand-in is always a text slot, and no chain reaches a multimodal model.
    for (const slot of MODEL_SLOTS) {
      for (const next of SLOT_FALLBACKS[slot]) expect(TEXT_MODEL_SLOTS as readonly string[]).toContain(next);
    }
  });

  test("servingSlot and usable walk each chain in order", () => {
    const { repos, registry, assign } = setup();
    try {
      for (const slot of MODEL_SLOTS) {
        expect(registry.servingSlot(slot)).toBeNull();
        expect(registry.usable(slot)).toBe(false);
      }
      assign("chat");
      expect(MODEL_SLOTS.filter((slot) => registry.usable(slot))).toEqual(["chat", "digest", "planner", "fast", "agent"]);
      expect(registry.servingSlot("fast")).toBe("chat");
      expect(registry.servingSlot("agent")).toBe("chat");
      // `guard` has no stand-in: join verification falls back to its built-in questions.
      expect(registry.servingSlot("guard")).toBeNull();
      expect(registry.usable("embedding")).toBe(false);

      assign("guard");
      expect(registry.servingSlot("fast")).toBe("guard");
      expect(registry.servingSlot("digest")).toBe("chat"); // digest never borrows guard
      assign("digest");
      expect(registry.servingSlot("fast")).toBe("digest");
      assign("fast");
      expect(registry.servingSlot("fast")).toBe("fast");

      expect(registry.servingSlot("agent")).toBe("chat");
      assign("planner");
      expect(registry.servingSlot("agent")).toBe("planner");
      assign("agent");
      expect(registry.servingSlot("agent")).toBe("agent");

      // A stand-in alone (without chat) still serves.
      const solo = setup();
      solo.assign("guard");
      expect(solo.registry.servingSlot("fast")).toBe("guard");
      expect(solo.registry.usable("agent")).toBe(false);
      expect(solo.registry.usable("digest")).toBe(false);
      solo.repos.db.close();
    } finally {
      repos.db.close();
    }
  });

  test("a stand-in runs with its own slot's model and settings; resolve and describeSlot stay strict", async () => {
    const { repos, registry, assign } = setup();
    try {
      assign("chat", 0.9, 4096, 30_000);
      assign("digest", 0.1, 321, 7_000);
      expect(registry.resolveForRequest("fast")).toMatchObject({ modelId: "digest-model", temperature: 0.1, maxTokens: 321, timeoutMs: 7_000 });
      expect(registry.resolveForRequest("agent")).toMatchObject({ modelId: "chat-model", temperature: 0.9, maxTokens: 4096 });
      expect(() => registry.resolve("fast")).toThrow('model slot "fast" is not configured');
      expect(registry.describeSlot("fast")).toBeNull();

      bodies.length = 0;
      const out = await registry.generate({ slot: "fast", purpose: "extract", scopeKey: "main:chat:-100123", sessionKey: "s", messages: [{ role: "user", content: "hi" }] });
      expect(out.text).toBe("ok");
      expect(bodies[0]).toMatchObject({ model: "digest-model", temperature: 0.1, max_tokens: 321 });
      // Usage is booked under the slot that was asked for, with the model that answered.
      const row = repos.db
        .query<{ slot: string; model_id: string; purpose: string; scope_key: string | null }, []>("SELECT slot, model_id, purpose, scope_key FROM usage_events")
        .get();
      expect(row).toEqual({ slot: "fast", model_id: "digest-model", purpose: "extract", scope_key: "main:chat:-100123" });

      // Once the slot has a model of its own, that model answers.
      assign("fast", 0.5, 111, 5_000);
      bodies.length = 0;
      await registry.generate({ purpose: "chat", slot: "fast", sessionKey: "s", messages: [{ role: "user", content: "hi" }] });
      expect(bodies[0]).toMatchObject({ model: "fast-model", temperature: 0.5, max_tokens: 111 });
    } finally {
      repos.db.close();
    }
  });
});

describe("usage purposes", () => {
  test("every call records its purpose and conversation; a probe is `probe`; an untyped caller without one is `other`", async () => {
    const { repos, registry, assign } = setup();
    try {
      assign("chat");
      await registry.generate({ slot: "chat", purpose: "chat", scopeKey: "main:dm:7", sessionKey: "s", messages: [{ role: "user", content: "a" }] });
      // Only code outside the type checker (a plugin bundle's own object) can leave the purpose out.
      await registry.generate({ slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "b" }] } as unknown as LlmGenerateParams);
      await registry.generateWith(registry.resolve("chat"), { purpose: "probe", sessionKey: "probe", messages: [{ role: "user", content: "c" }] });
      const rows = repos.db
        .query<{ slot: string; purpose: string; scope_key: string | null; input_tokens: number }, []>(
          "SELECT slot, purpose, scope_key, input_tokens FROM usage_events ORDER BY id",
        )
        .all();
      expect(rows).toEqual([
        { slot: "chat", purpose: "chat", scope_key: "main:dm:7", input_tokens: 11 },
        { slot: "chat", purpose: "other", scope_key: null, input_tokens: 11 },
        { slot: "probe", purpose: "probe", scope_key: null, input_tokens: 11 },
      ]);
    } finally {
      repos.db.close();
    }
  });

  test("summarize groups by purpose (rows from before v7 count as other); countPurpose counts calls and tokens, optionally per conversation", () => {
    const repos = freshRepos();
    try {
      const { usage } = repos;
      const base = { slot: "fast", providerId: "p", modelId: "m", createdAt: 1_000 };
      usage.record({ ...base, purpose: "extract", scopeKey: "main:chat:-1", inputTokens: 100, outputTokens: 10 });
      usage.record({ ...base, purpose: "extract", scopeKey: "main:chat:-2", inputTokens: 50, outputTokens: 5, ok: false });
      usage.record({ ...base, slot: "agent", purpose: "goal", scopeKey: "main:chat:-1", inputTokens: 7, outputTokens: 3, isFallback: true });
      usage.record({ ...base, slot: "chat" }); // no purpose: `other`
      // A row written before purposes existed.
      repos.db.run("INSERT INTO usage_events (created_at, slot, provider_id, model_id, purpose) VALUES (1000, 'chat', 'p', 'm', '')");
      usage.record({ ...base, purpose: "extract", createdAt: 10 }); // too old for the window below

      const summary = usage.summarize(500);
      expect(summary.calls).toBe(5);
      expect(summary.byPurpose).toEqual([
        expect.objectContaining({ purpose: "extract", calls: 2, failures: 1, inputTokens: 150, outputTokens: 15 }),
        expect.objectContaining({ purpose: "other", calls: 2 }),
        expect.objectContaining({ purpose: "goal", calls: 1, fallbackCalls: 1 }),
      ]);
      expect(summary.byPurpose.map((row) => row.purpose)).not.toContain("");
      expect(summary.bySlot.map((row) => row.slot)).toEqual(["agent", "chat", "fast"]);

      expect(usage.countPurpose("extract", 500)).toEqual({ calls: 2, tokens: 165 });
      expect(usage.countPurpose("extract", 0)).toEqual({ calls: 3, tokens: 165 });
      expect(usage.countPurpose("extract", 500, "main:chat:-1")).toEqual({ calls: 1, tokens: 110 });
      expect(usage.countPurpose("goal", 500, "main:chat:-2")).toEqual({ calls: 0, tokens: 0 });
      expect(usage.countPurpose("background", 0)).toEqual({ calls: 0, tokens: 0 });
    } finally {
      repos.db.close();
    }
  });
});
