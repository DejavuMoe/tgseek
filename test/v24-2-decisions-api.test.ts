import { describe, expect, test } from "bun:test";
import { createPromiseCheck } from "../src/agent/self-service-guide";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import { inspectUserProfile } from "../src/features/profile-inspect";
import { SpamReview } from "../src/features/spam-review";
import { setLlmEgress } from "../src/llm/adapters/http";
import { BudgetExhaustedError } from "../src/llm/budget";
import { endpointKey } from "../src/llm/endpoint-caps";
import { DecisionClient, type DecisionClientOptions, type DecisionRequest, type DecisionPort } from "../src/llm/decisions";
import { LlmRegistry } from "../src/llm/registry";
import { AutoExtractService, WRITE_DECISION_PROMPT } from "../src/memory/auto-extract";
import { scopeFromKey } from "../src/scope";
import { SELF_SERVICE_KINDS } from "../src/tools/groups";
import { TaskTracker } from "../src/util/tasks";
import { FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, inbound, INSTANCE, makePort, makeServices, PLATFORM, silentLog } from "./helpers";

function target(tail = "") {
  return {
    provider: {
      id: "relay", protocol: "openai-responses" as const, baseUrl: "https://relay.example/v1" + tail,
      enabled: true, updatedAt: 1, apiKey: "mock-key", apiKeys: [], extraHeaders: { "X-Test": "extra" },
    },
    modelId: "gpt-6-luna", timeoutMs: 5_000, priceIn: 2,
  };
}

const choices = [{ value: "low", description: "Routine" }, { value: "high", description: "Urgent" }];
const request: DecisionRequest = {
  input: { message: "Please help" }, purpose: "verify", subject: { scopeKey: GROUP_SCOPE, callerKey: "caller" },
  questions: [
    { type: "predicate", name: "help", instructions: "Does the sender need help?" },
    { type: "choice", name: "priority", instructions: "Choose a priority", choices },
    { type: "score", name: "urgency", instructions: "Rate urgency", levels: choices },
  ],
};
const answers = [
  { type: "predicate", name: "help", probability: 1 },
  { type: "choice", name: "priority", confidence: 0.99, choice: "low",
    probabilities: [{ value: "low", probability: 0.8 }, { value: "high", probability: 0.2 }] },
  { type: "score", name: "urgency", confidence: 0.81, score: 0.3,
    probabilities: [{ label: "low", value: 0, probability: 0.7 }, { label: "high", value: 1, probability: 0.3 }] },
];
const fallback = { help: { probability: 1 }, priority: { choice: "low", probability: 0.8 }, urgency: { score: 0.3, level: "low" } };
const unexpected = () => { throw new Error("Unexpected model call"); };

describe("DecisionClient", () => {
  test("zero temperature reaches Chat Completions for classification and fallback, except with fixed sampling", async () => {
    const repos = freshRepos();
    const bodies: unknown[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(req) {
        bodies.push(await req.json());
        return Response.json({ choices: [{ message: { content: JSON.stringify(fallback) } }] });
      },
    });
    try {
      repos.providers.upsert({ ...target().provider, protocol: "openai", baseUrl: `http://127.0.0.1:${server.port}/v1` });
      const llm = new LlmRegistry(repos, silentLog);
      const slot = { slot: "fast" as const, providerId: "relay", modelId: "gpt-4o", temperature: 0.7, maxTokens: 500, timeoutMs: 5_000 };
      repos.providers.assignSlot(slot);
      const params = { slot: slot.slot, purpose: request.purpose, sessionKey: "test", messages: [{ role: "user" as const, content: "hi" }] };
      await llm.generate({ ...params, temperature: 0 });
      await new DecisionClient({ llm }).decide(request);
      await llm.generate(params);
      expect(bodies).toMatchObject([{ temperature: 0 }, { temperature: 0 }, { temperature: 0.7 }]);

      repos.providers.assignSlot({ ...slot, modelId: "o3" });
      await llm.generate({ ...params, temperature: 0 });
      expect(bodies[3]).toMatchObject({ model: "o3" });
      expect(bodies[3]).not.toHaveProperty("temperature");
    } finally {
      server.stop(true);
      repos.db.close();
    }
  });

  test("the live decision slot honors model overrides and switches and meters fresh and cached input", async () => {
    const repos = freshRepos();
    try {
      const llm = new LlmRegistry(repos, silentLog);
      let endpoint = "";
      const client = new DecisionClient({
        llm, resolveTarget: () => llm.resolveDecisionTarget(), recordUsage: (ev) => repos.usage.record(ev),
        fetch: async (url) => {
          endpoint = String(url);
          return Response.json({ answers, usage: { input_tokens: 20, input_tokens_details: { cached_tokens: 4 } } });
        },
      });
      expect(client.hasNative()).toBe(false);
      const provider = { ...target().provider, protocol: "openai" as const };
      repos.providers.upsert(provider);
      const model = { providerId: provider.id, modelId: "classifier", displayName: "", protocol: "openai-responses" as const,
        baseUrl: "https://classifier.example/v1",
        supportsVision: null, enabled: true, priceIn: 3, priceCached: 0.5 };
      repos.providers.assignSlot({ slot: "decision", providerId: provider.id, modelId: model.modelId,
        temperature: 0, maxTokens: 500, timeoutMs: 7_000 });
      expect(client.hasNative()).toBe(true);
      repos.providers.upsertModel(model);
      expect(llm.resolveDecisionTarget()).toMatchObject({
        provider: { protocol: model.protocol }, timeoutMs: 7_000, priceIn: 3, priceCached: 0.5,
      });
      expect((await client.decide(request)).engine).toBe("decisions_api");
      expect(endpoint).toBe("https://classifier.example/v1/decisions");
      expect(repos.db.query("SELECT slot, provider_id, model_id, cost_micro_usd FROM usage_events").all()).toEqual([
        { slot: "decision", provider_id: provider.id, model_id: model.modelId, cost_micro_usd: 50 },
      ]);
      repos.providers.upsertModel({ ...model, enabled: false });
      expect(client.hasNative()).toBe(false);
      repos.providers.upsertModel(model);
      expect(client.hasNative()).toBe(true);
      repos.providers.upsert({ ...provider, enabled: false });
      expect(client.hasNative()).toBe(false);
    } finally {
      repos.db.close();
    }
  });

  test("native wire format, provider routing and input-only usage", async () => {
    const routes: (string | undefined)[] = [];
    setLlmEgress((id) => { routes.push(id); return { proxy: "http://localhost:8888" }; });
    try {
      for (const tail of ["", "/responses", "/chat/completions/"]) {
        const calls: { url: string; init: RequestInit }[] = [];
        const usage: Parameters<NonNullable<DecisionClientOptions["recordUsage"]>>[0][] = [];
        const client = new DecisionClient({
          llm: new FakeLlm(unexpected), resolveTarget: () => target(tail), recordUsage: (event) => usage.push(event),
          fetch: async (url, init) => {
            calls.push({ url, init });
            return Response.json({ answers, usage: { input_tokens: 27, output_tokens: 12 } });
          },
        });
        const result = await client.decide(request);
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({
          url: "https://relay.example/v1/decisions",
          init: { method: "POST", redirect: "error", proxy: "http://localhost:8888",
            headers: { authorization: "Bearer mock-key", "x-test": "extra" } },
        });
        expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
          model: "gpt-6-luna", input: [{ role: "user", content: [{ type: "input_json", data: request.input }] }],
          questions: [request.questions[0], request.questions[1], { ...request.questions[2],
            levels: choices.map(({ value, description }) => ({ label: value, description })) }],
        });
        expect(result).toMatchObject({ engine: "decisions_api", answers: {
          help: { type: "predicate", name: "help", probability: 1 },
          priority: { type: "choice", choice: "low", probability: 0.8, probabilities: { low: 0.8, high: 0.2 } },
          urgency: { type: "score", score: 0.3, probabilities: { low: 0.7, high: 0.3 } },
        } });
        expect(usage).toMatchObject([{ slot: "decision", purpose: "verify", ...request.subject, inputTokens: 27,
          outputTokens: 0, costMicroUsd: 54, ok: true, latencyMs: expect.any(Number) }]);
      }
      expect(routes).toEqual(["relay", "relay", "relay"]);
    } finally {
      setLlmEgress(null);
    }
  });

  for (const status of [404, 405, 501]) {
    test(`HTTP ${status} falls back immediately, then skips only this provider`, async () => {
      let calls = 0;
      const active = target();
      const llm = new FakeLlm(() => ({ text: JSON.stringify(fallback) }));
      const client = new DecisionClient({
        llm, resolveTarget: () => active,
        fetch: async () => { calls++; return new Response("unsupported", { status }); },
      });
      for (let i = 0; i < 2; i++) {
        expect(await client.decide({ ...request, fallbackSlot: "guard" })).toMatchObject({
          engine: "structured_fallback", answers: { ...fallback, priority: { ...fallback.priority, name: "priority", type: "choice" } },
        });
        expect(client.hasNative()).toBe(false);
        expect(llm.calls[i]).toMatchObject({ slot: "guard", temperature: 0, jsonMode: true, jsonSchema: { name: "answer" }, ...request.subject });
      }
      expect(calls).toBe(1);
      expect(llm.calls).toHaveLength(2);
      active.provider.id = "another";
      expect(client.hasNative()).toBe(true);
    });
  }

  test("unsupported providers expire on lookup and insertion, and only the newest 200 remain", async () => {
    const active = target();
    const client = new DecisionClient({
      llm: new FakeLlm(() => ({ text: JSON.stringify(fallback) })), resolveTarget: () => active,
      fetch: async () => {
        cache.set("expired-during-fetch", Date.now() - 1);
        return new Response(null, { status: 404 });
      },
    });
    const cache = client["unsupportedUntil"];
    cache.set("expired", Date.now() - 1);
    expect(client.hasNative()).toBe(true);
    expect(cache.size).toBe(0);
    await client.decide(request);
    const key = (id: string) => endpointKey({ ...active.provider, id }, "decisions");
    expect([...cache.keys()]).toEqual([key("relay")]);
    for (let i = 0; i < 200; i++) {
      active.provider.id = `relay-${i}`;
      await client.decide(request);
    }
    expect(cache.size).toBe(200);
    expect(cache.has(key("relay"))).toBe(false);
    expect(cache.has(key("relay-0"))).toBe(true);
    expect(client.hasNative()).toBe(false);
  });

  test("transport errors fall back without cooling and validation rejects invalid choices and scores", async () => {
    const llm = new FakeLlm(() => ({ text: JSON.stringify(fallback) }));
    const client = new DecisionClient({ llm, resolveTarget: target, fetch: async () => { throw new TypeError("offline"); } });
    expect((await client.decide(request)).engine).toBe("structured_fallback");
    expect(client.hasNative()).toBe(true);
    expect(llm.calls[0]).toMatchObject({ slot: "fast", temperature: 0 });
    for (const invalid of [{ priority: { choice: "other", probability: 0.9 } }, { urgency: { score: 2, level: "high" } }, { help: { probability: -1 } }]) {
      const bad = new DecisionClient({ llm: new FakeLlm(() => ({ text: JSON.stringify({ ...fallback, ...invalid }) })) });
      await expect(bad.decide(request)).rejects.toThrow("Decision unavailable");
    }
  });

  test("rounded native distributions allow a near tie and a score at the tolerance boundary", async () => {
    const client = new DecisionClient({
      llm: new FakeLlm(unexpected), resolveTarget: target,
      fetch: async () => Response.json({ answers: [
        answers[0],
        { ...answers[1], probabilities: { low: 0.49, high: 0.491 } },
        { ...answers[2], score: 0.95, probabilities: { low: 0, high: 0.98 } },
      ] }),
    });
    expect((await client.decide(request)).engine).toBe("decisions_api");
  });

  test("missing, duplicate or mismatched native answers never escape as decisions", async () => {
    const llm = new FakeLlm(unexpected);
    for (const bad of [
      answers.slice(1), [answers[1], answers[1], answers[2]], [answers[0], { ...answers[1], choice: "unknown" }, answers[2]],
      ...[1.5, -0.1].map((probability) => [{ ...answers[0], probability }, answers[1], answers[2]]),
      [answers[0], answers[1], { ...answers[2], score: 0.36 }],
      [answers[0], answers[1], { ...answers[2], probabilities: { low: 0.6, high: 0.3 } }],
    ]) {
      const client = new DecisionClient({ llm, resolveTarget: target, fetch: async () => Response.json({ answers: bad }) });
      await expect(client.decide(request)).rejects.toThrow("Decision unavailable");
    }
    expect(llm.calls).toHaveLength(0);
  });

  test("raw audio and cancellation never reach either model or usage accounting", async () => {
    const llm = new FakeLlm(unexpected);
    let calls = 0;
    const usage: unknown[] = [];
    const client = new DecisionClient({
      llm, resolveTarget: target, recordUsage: (event) => usage.push(event),
      fetch: async () => { calls++; return Response.json({ answers }); },
    });
    for (const input of [{ input_audio: { data: "bytes" } }, [{ role: "user", content: [{ type: "input_audio", data: "bytes" }] }],
      [{ role: "user", content: [{ type: "input_image", image_url: "data:audio/wav;base64,AAAA" }] }]]) {
      await expect(client.decide({ ...request, input: input as DecisionRequest["input"] })).rejects.toThrow();
    }
    await expect(client.decide({ ...request, signal: AbortSignal.abort() })).rejects.toThrow();
    expect(calls).toBe(0);
    expect(llm.calls).toHaveLength(0);
    expect(usage).toHaveLength(0);
  });

  test("no retry on budget stop, no provider or fallback secrets in errors or accounting", async () => {
    const subjects: unknown[] = [];
    const usage: unknown[] = [];
    let calls = 0;
    const llm = new FakeLlm(() => { throw new Error("mock-fallback-secret"); });
    const opts: DecisionClientOptions = {
      llm, resolveTarget: target, recordUsage: (event) => usage.push(event),
      fetch: async () => { calls++; return new Response("mock-upstream-secret", { status: 404 }); },
    };
    const blocked = new DecisionClient({ ...opts, budget: { assert(subject) {
      subjects.push(subject);
      throw new BudgetExhaustedError({ kind: "global", subject: null, limit: { tokens: 1, usd: 0 }, spent: { tokens: 1, costMicroUsd: 0 } });
    } } });
    await expect(blocked.decide(request)).rejects.toBeInstanceOf(BudgetExhaustedError);
    expect(subjects).toEqual([request.subject]);
    expect(calls).toBe(0);
    expect(llm.calls).toHaveLength(0);
    await expect(new DecisionClient(opts).decide(request)).rejects.toThrow(/^Decision unavailable$/);
    expect(usage).toMatchObject([{ ok: false, errorClass: "not-found" }]);
    expect(JSON.stringify(usage)).not.toContain("secret");
  });
});

function group() {
  const repos = freshRepos();
  repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "Group" });
  return repos;
}

describe("optional native decisions", () => {
  test("malformed native distributions never trigger a second opinion, deletion or ban", async () => {
    const repos = group();
    const { port, fake, channels } = makePort(repos);
    const auth = new AuthService(repos.acl, new AdminCache(channels, silentLog), new OwnerDirectory(repos.owners));
    repos.settings.updateChatConfig(GROUP_SCOPE, { spamReview: "ban" });
    const direct = { type: "choice", name: "kind", choice: "direct", probabilities: { direct: 0.97, none: 0.03, funnel: 0 } };
    const strong = { type: "score", name: "evidence", score: 1, probabilities: { weak: 0, strong: 1 } };
    const malformed = [
      [{ ...direct, probabilities: { direct: 1.5, none: 0, funnel: 0 } }, strong],
      [{ ...direct, probabilities: { direct: 1, none: -0.1, funnel: 0.1 } }, strong],
      [{ ...direct, probabilities: { direct: 0.97, none: 0.99, funnel: 0 } }, strong],
      [{ ...direct, probabilities: { direct: 0.1, none: 0.9, funnel: 0 } }, strong],
      [{ ...direct, probability: 0.97, probabilities: undefined }, strong],
      [{ ...direct, probabilities: { direct: 0.97, none: 0.03 } }, strong],
      [direct, { ...strong, probabilities: undefined }],
      [direct, { ...strong, probabilities: { strong: 1 } }],
      [direct, { ...strong, score: 0.9 }],
    ];
    const llm = new FakeLlm(unexpected);
    const usage: unknown[] = [];
    let verdict: unknown;
    const decisions = new DecisionClient({
      llm, resolveTarget: target, recordUsage: (event) => usage.push(event),
      fetch: async () => Response.json({ answers: verdict }),
    });
    const review = new SpamReview({ repos, port, auth, llm, decisions, services: makeServices(repos, port),
      log: silentLog, shutdown: new AbortController().signal });
    const scope = scopeFromKey(GROUP_SCOPE);
    const post = async (answers: unknown) => {
      verdict = answers;
      const msg = inbound({ chatId: GROUP_ID, text: "Join my sales group", from: String(100 + usage.length) });
      await review.run(scope, msg, review.claim(scope, msg)!);
    };
    for (const bad of malformed) await post(bad);
    expect(usage).toMatchObject(malformed.map(() => ({ ok: false })));
    expect(llm.calls).toHaveLength(0);
    expect(fake.callsOf("deleteMessage")).toHaveLength(0);
    expect(fake.callsOf("ban")).toHaveLength(0);
    await post([direct, strong]);
    expect(fake.callsOf("deleteMessage")).toHaveLength(1);
    expect(fake.callsOf("ban")).toHaveLength(1);
  });

  test("first posts keep the action threshold and pass zero temperature on the legacy path", async () => {
    for (const p of [0.97, 0.90, null]) {
      const repos = group();
      const { port, fake, channels } = makePort(repos);
      const auth = new AuthService(repos.acl, new AdminCache(channels, silentLog), new OwnerDirectory(repos.owners));
      repos.settings.updateChatConfig(GROUP_SCOPE, { spamReview: "delete" });
      const msg = inbound({ chatId: GROUP_ID, text: "Join my sales group", from: "7" });
      const llm = new FakeLlm(() => ({ text: '{"kind":"none","confidence":1}' }));
      const calls: DecisionRequest[] = [];
      const decisions: DecisionPort | undefined = p === null ? undefined : {
        hasNative: () => true,
        async decide(req) {
          calls.push(req);
          return { engine: "decisions_api", latencyMs: 1, answers: {
            kind: { name: "kind", type: "choice", choice: "direct", probability: p },
            evidence: { type: "score", name: "evidence", score: 1 },
          } };
        },
      };
      const review = new SpamReview({ repos, port, auth, llm, decisions, services: makeServices(repos, port),
        log: silentLog, shutdown: new AbortController().signal });
      const scope = scopeFromKey(GROUP_SCOPE);
      await review.run(scope, msg, review.claim(scope, msg)!);
      expect(fake.callsOf("deleteMessage")).toHaveLength(p === 0.97 ? 1 : 0);
      if (p === null) expect(llm.calls[0]).toMatchObject({ temperature: 0 });
      else {
        expect(calls[0]?.questions.map((q) => q.type)).toEqual(["choice", "score"]);
        expect(llm.calls).toHaveLength(0);
      }
    }
  });

  test("profile predicate includes the avatar and falls back to the legacy guard on failure", async () => {
    const llm = new FakeLlm(() => ({ text: '{"spam":false,"confidence":0.8}' }));
    const port = { directory: { getUserProfile: async () => ({ userId: "7", bio: "example",
      avatar: { mime: "image/jpeg", load: async () => new Uint8Array([0xff, 0xd8, 0xff]) } }) } };
    const calls: DecisionRequest[] = [];
    for (const p of [0.92, 0.50, null]) {
      const decisions: DecisionPort = { hasNative: () => true, async decide(req) {
        calls.push(req);
        if (p === null) throw new Error("offline");
        return { engine: "decisions_api", latencyMs: 1, answers: { is_spam: { type: "predicate", name: "is_spam", probability: p } } };
      } };
      const result = await inspectUserProfile({ llm, decisions, slotSupportsVision: () => false }, port, "7");
      expect(result).toMatchObject({ assessment: { spam: p === 0.92, confidence: p ?? 0.8 }, avatarInspected: p !== null });
    }
    expect(JSON.stringify(calls[0]?.input)).toContain("data:image/jpeg;base64,");
    expect(llm.calls).toHaveLength(1);
    expect(JSON.stringify(llm.calls)).not.toContain("base64");
  });

  test("one promise check covers all four kinds and only warns at 0.75 or above", async () => {
    const { settings } = group();
    const llm = new FakeLlm(unexpected);
    const calls: DecisionRequest[] = [];
    const check = createPromiseCheck({
      settings, llm, allow: () => true, available: () => false, scrub: (text) => text,
      decisions: { hasNative: () => true, async decide(req) {
        calls.push(req);
        return { engine: "decisions_api", latencyMs: 1, answers: Object.fromEntries(req.questions.map(({ name }) =>
          [name, { name, type: "predicate", probability: name === "self_mute" ? 0.75 : 0.74 }])) };
      } },
    });
    const note = await check({ text: "You may ask to be muted.", scopes: ["global"], scopeKey: GROUP_SCOPE });
    expect(note).toContain("muting");
    expect(note).not.toContain("removing");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.questions.map((q) => q.name)).toEqual([...SELF_SERVICE_KINDS]);
    expect(llm.calls).toHaveLength(0);
  });

  test("write gate batches NOOP and ADD, asks fast for UPDATE and protects pinned memories", async () => {
    const repos = group();
    const old = repos.memories.save({ scopeKey: GROUP_SCOPE, targetUserId: null, fact: "The team meets on Fridays", createdBy: "1", pinned: true });
    const facts = ["Friday team meetings", "Bring a notebook", "Meetings are now on Mondays", "Meet at noon on Fridays"];
    const llm = new FakeLlm((params) => ({ text: JSON.stringify(params.messages[0]?.content === WRITE_DECISION_PROMPT
      ? { decisions: [{ index: 3, action: "UPDATE", target: old.id, fact: "Changed pinned text" }] }
      : { facts: facts.map((fact) => ({ fact, category: "fact" })), correction: null }) }));
    const calls: DecisionRequest[] = [];
    const writer = new AutoExtractService({
      repos, llm, enabled: () => true, slotAvailable: () => true, tasks: new TaskTracker(),
      recall: async () => [{ memory: old, score: 1, lexical: true }],
      decisions: { hasNative: () => true, async decide(req) {
        calls.push(req);
        return { engine: "decisions_api", latencyMs: 1, answers: Object.fromEntries(req.questions.map(({ name }, i) =>
          [name, { name, type: "choice", choice: ["NOOP", "ADD", "SUPERSEDE", "UPDATE"][i]!, probability: 1 }])) };
      } },
    });
    const result = await writer.extract({ callerId: "7", callerIsOwner: false, isOwnerDm: false, scopeKey: GROUP_SCOPE,
      userText: "Please remember the team meeting time", wake: "mention", reply: "Understood" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.questions).toHaveLength(4);
    expect(result.duplicates).toBe(1);
    expect(result.saved.map((m) => m.fact)).toEqual(facts.slice(1));
    expect(result.superseded).toBe(0);
    expect(result.updated).toEqual([]);
    expect(repos.memories.getUnchanged(GROUP_SCOPE, old)).toBeTruthy();
    expect(llm.calls).toHaveLength(2);
    expect(llm.calls[1]?.slot).toBe("fast");
    expect(String(llm.calls[1]?.messages[1]?.content)).not.toContain(facts[1]!);
  });
});
