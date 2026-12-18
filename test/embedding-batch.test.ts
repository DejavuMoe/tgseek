import { afterEach, expect, test } from "bun:test";
import { SLOT_DEFAULTS } from "../src/config";
import { KbIndex } from "../src/kb/index";
import { BudgetService, type BudgetSubject } from "../src/llm/budget";
import { MultimodalClient } from "../src/llm/multimodal";
import { LlmRegistry } from "../src/llm/registry";
import { KnowledgeBase } from "../src/memory/kb";
import { MemoryIndexer, type MemoryEmbedder } from "../src/memory/search";
import { EmbeddingIndexer, SemanticIndex } from "../src/memory/semantic";
import { RuntimeSettings } from "../src/settings";
import { TaskTracker } from "../src/util/tasks";
import { freshRepos, groupScope, silentLog } from "./helpers";
import { storeEpisode } from "./learning-helpers";

test("a semantic record removed during another subject's request never leaves the indexer", async () => {
  const { deps, model, settle } = indexing();
  const items = [{ id: 1, scopeKey: A }, { id: 2, scopeKey: B }];
  const sent: string[] = [];
  model.embedBatch = async (texts) => {
    sent.push(...texts);
    items.pop();
    return texts.map(() => Float32Array.of(1));
  };
  new EmbeddingIndexer({
    ...deps, label: "lesson", pending: () => items, get: (id) => items[id - 1] ?? null,
    textOf: (item) => item.scopeKey, subjectOf: ({ scopeKey }) => ({ scopeKey }), save: () => true,
  }).sweep();
  await settle();
  expect(sent).toEqual([A]);
});
const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
const A = groupScope("a");
const B = groupScope("b");
const subject = { scopeKey: A, callerKey: "alpha:user:7" };

function database() {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  return repos;
}

function provider(reply: (input: string | string[]) => Response, protocol: "openai" | "gemini" = "openai") {
  const repos = database();
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const body = await req.json() as { input: string | string[] };
      calls.push({ path: new URL(req.url).pathname, body });
      return reply(body.input);
    },
  });
  cleanup.push(() => server.stop(true));
  repos.providers.upsert({ id: "mock", protocol, baseUrl: server.url.href, apiKey: "test", enabled: true, extraHeaders: {} });
  repos.providers.assignSlot({ slot: "embedding", providerId: "mock", modelId: "vectors", ...SLOT_DEFAULTS.embedding });
  const llm = new LlmRegistry(repos, silentLog);
  const client = new MultimodalClient(llm, repos);
  return { repos, client, calls, llm, embedder: client.memoryEmbedder()! };
}

function vectors(input: string | string[]) {
  const data = [input].flat().map((text, index) => ({ index, embedding: [Number(text[0])] })).reverse();
  return Response.json({ data, usage: { prompt_tokens: 9 } });
}

test("OpenAI batches preserve positions, reorder indices and charge each request once", async () => {
  const { calls, embedder, repos, client } = provider(vectors);
  expect(await client.embedBatch([])).toEqual([]);
  expect(await client.embedBatch([" ", "\n"])).toEqual([null, null]);
  expect(calls).toHaveLength(0);
  const texts = Array.from({ length: 18 }, (_, i) => String(i % 9));
  const items = ["", ...texts.slice(0, 3), " ", ...texts.slice(3)];
  const results = await embedder.embedBatch!(items, subject);
  expect(results.map((v) => v?.[0] ?? null)).toEqual(items.map((s) => s.trim() ? Number(s) : null));
  expect(calls).toEqual([texts.slice(0, 16), texts.slice(16)].map((input) => ({ path: "/embeddings", body: { model: "vectors", input } })));
  expect(repos.usage.summarize(0).bySlot[0]).toMatchObject({ calls: 2, inputTokens: 18, failures: 0 });
  expect(repos.db.query("SELECT scope_key, caller_key FROM usage_events").all()).toEqual(
    Array(2).fill({ scope_key: A, caller_key: subject.callerKey }));
  expect(await client.embedBatch([" ", "7"])).toEqual([null, Float32Array.of(7)]);
  expect(calls[2]!.body.input).toBe("7");
});

test("character boundary and oversized inputs leave siblings intact", async () => {
  const { calls, client } = provider(vectors);
  const long = "1".repeat(12_000);
  const huge = "2".repeat(24_001);
  const results = await client.embedBatch([long, long, "3", huge, "4", "5"]);
  expect(results.map((v) => v?.[0])).toEqual([1, 1, 3, 2, 4, 5]);
  expect(calls.map((c) => c.body.input)).toEqual([[long, long], "3", huge, ["4", "5"]]);
});

test("Gemini sends one model per request and maps values in order", async () => {
  const { calls, client } = provider(() => Response.json({ embeddings: [{ values: [1] }, { values: [2] }] }), "gemini");
  expect(await client.embedBatch(["A", "", "B"])).toEqual([Float32Array.of(1), null, Float32Array.of(2)]);
  expect(calls).toEqual([{ path: "/models/vectors:batchEmbedContents", body: {
    requests: ["A", "B"].map((text) => ({ model: "models/vectors", content: { parts: [{ text }] } })),
  } }]);
});

for (const [reason, reject] of [
  ["400", () => new Response(null, { status: 400 })],
  ["wrong count", () => vectors("1")],
  ["duplicate index", () => Response.json({ data: Array(3).fill({ index: 0, embedding: [1] }) })],
  ["invalid vector", () => Response.json({ data: Array(3).fill({ embedding: [1e100] }) })],
  ["invalid JSON", () => new Response("invalid")],
] as const) {
  test(`${reason} falls back to singles, isolating an invalid item without cooling`, async () => {
    const { calls, client } = provider((input) => Array.isArray(input) ? reject()
      : input === "bad" ? new Response(null, { status: 422 }) : vectors(input));
    expect(await client.embedBatch(["1", "bad", "2"])).toEqual([Float32Array.of(1), null, Float32Array.of(2)]);
    expect(calls.map((c) => c.body.input)).toEqual([["1", "bad", "2"], "1", "bad", "2"]);
    expect(client.memoryEmbedder()).toBeDefined();
  });
}

for (const status of [401, 403, 429, 503, 408]) {
  test(`${status} rests without single request fan-out or subsequent batches`, async () => {
    const { calls, client } = provider(() => new Response(null, { status }));
    expect(await client.embedBatch(Array(18).fill("1"))).toEqual(Array(18).fill(null));
    expect(calls).toHaveLength(status === 503 || status === 408 ? 2 : 1);
    expect(client.memoryEmbedder()).toBeUndefined();
  });
}

test("a rate limit during fallback keeps the successful prefix and stops further requests", async () => {
  const { calls, client } = provider((input) => Array.isArray(input) ? new Response(null, { status: 413 })
    : input === "2" ? new Response(null, { status: 429 }) : vectors(input));
  const texts = ["1", "2", ...Array(16).fill("3")];
  expect(await client.embedBatch(texts)).toEqual([Float32Array.of(1), ...Array(17).fill(null)]);
  expect(calls).toHaveLength(3);
  expect(client.memoryEmbedder()).toBeUndefined();
});

test("an OpenAI proxy without indices uses positional order", async () => {
  const { calls, client } = provider(() => Response.json({ data: [{ embedding: [4] }, { embedding: [7] }] }));
  expect(await client.embedBatch(["4", "7"])).toEqual([Float32Array.of(4), Float32Array.of(7)]);
  expect(calls).toHaveLength(1);
});

test("abort and exhausted member budget stop without resting the model", async () => {
  const { calls, llm, repos, client, embedder } = provider(vectors);
  const settings = { ...new RuntimeSettings(repos.settings).values, budgetMemberDailyTokens: 1 };
  llm.budget = new BudgetService({ usage: repos.usage, settings: () => settings, timeZone: "UTC" });
  expect(await client.memoryEmbedder(AbortSignal.abort())!.embedBatch!(["1", "2"])).toEqual([null, null]);
  const result = await embedder.embedBatch!(Array(20).fill("1"), subject);
  expect(result.filter(Boolean)).toHaveLength(16);
  expect(calls).toHaveLength(1);
  expect(client.memoryEmbedder()).toBeDefined();
});

function indexing() {
  const repos = database();
  const tasks = new TaskTracker();
  const batches: Array<{ texts: readonly string[]; subject?: BudgetSubject }> = [];
  const singles: string[] = [];
  const model: MemoryEmbedder = {
    model: "test",
    embed: async (text) => { singles.push(text); return Float32Array.of(1); },
    embedBatch: async (texts, subject) => {
      batches.push({ texts, subject });
      return texts.map(() => Float32Array.of(1));
    },
  };
  const deps = { repos, tasks, embedder: () => model, scrub: (text: string) => text, signal: new AbortController().signal };
  return { deps, batches, singles, model, repos, settle: async () => expect(await tasks.idle(2000)).toBe(true) };
}

for (const legacy of [false, true]) {
  test(`memory and episode sweeps group interleaved scopes (legacy=${legacy})`, async () => {
    const { deps, model, batches, singles, repos, settle } = indexing();
    if (legacy) delete model.embedBatch;
    for (let i = 0; i < 16; i++) {
      const scopeKey = i % 2 ? A : B;
      const fact = `${scopeKey} fact ${i}`;
      repos.memories.save({ scopeKey, fact, createdBy: "7", targetUserId: null });
      storeEpisode(repos, { scopeKey, title: fact, firstEventId: i * 5 + 1, lastEventId: i * 5 + 4 });
    }
    new MemoryIndexer(deps).sweep();
    new SemanticIndex(deps).episodes.sweep();
    await settle();
    expect(singles).toHaveLength(legacy ? 32 : 0);
    expect(batches).toHaveLength(legacy ? 0 : 4);
    for (const { texts, subject } of batches) {
      expect(texts).toHaveLength(8);
      expect(texts.every((text) => text.startsWith(subject!.scopeKey!))).toBe(true);
    }
    expect(repos.memories.pendingEmbeddings(model.model, 0, 100)).toHaveLength(0);
    expect(repos.episodes.pendingEmbeddings(model.model, 0, 100)).toHaveLength(0);
  });
}

test("semantic index separates callers within a conversation", async () => {
  const { deps, batches, settle } = indexing();
  const items = Array.from({ length: 12 }, (_, id) => ({ id: id + 1, callerKey: `alpha:user:${id % 2}` }));
  new EmbeddingIndexer({
    ...deps, label: "episode", pending: () => items, get: (id) => items[id - 1]!,
    textOf: (item) => item.callerKey, subjectOf: ({ callerKey }) => ({ scopeKey: A, callerKey }), save: () => true,
  }).sweep();
  await settle();
  expect(batches).toHaveLength(2);
  for (const { texts, subject } of batches) expect(texts).toEqual(Array(6).fill(subject!.callerKey));
});

test("episode backfill keeps callers apart without charging them for historical work", async () => {
  const { deps, repos, batches, settle } = indexing();
  for (let i = 0; i < 8; i++) {
    const callerId = String(i % 2);
    storeEpisode(repos, { scopeKey: A, callerId, title: callerId, firstEventId: i * 5 + 1, lastEventId: i * 5 + 4 });
  }
  new SemanticIndex(deps).episodes.sweep();
  await settle();
  expect(batches).toHaveLength(2);
  for (const { texts, subject } of batches) {
    expect(subject).toEqual({ scopeKey: A });
    expect(texts).toHaveLength(4);
    expect(new Set(texts.map((text) => text[0])).size).toBe(1);
  }
});

test("KB batches only chunks of one member document", async () => {
  const { deps, repos, model, batches, settle } = indexing();
  const index = new KbIndex({ ...deps, files: new KnowledgeBase("."), maxChunks: () => 1000, log: silentLog });
  const writers = [{ scopeKey: A, callerKey: "alpha:user:7" }, { scopeKey: A, callerKey: "alpha:user:8" }, { scopeKey: B, callerKey: "alpha:user:7" }];
  for (const { scopeKey, callerKey } of writers) {
    const content = Array.from({ length: 4 }, (_, i) => `# ${scopeKey} ${callerKey} ${i}\n\n${"word ".repeat(200)}`).join("\n\n");
    index.indexContent(scopeKey, `${callerKey.slice(-1)}.md`, content, { charge: { callerKey } });
  }
  await settle();
  expect(batches.map((batch) => batch.subject)).toEqual(writers);
  for (const { texts, subject } of batches) {
    expect(texts.length).toBeGreaterThan(1);
    expect(texts.every((text) => text.includes(`${subject!.scopeKey} ${subject!.callerKey}`))).toBe(true);
  }
  expect(repos.kb.pendingEmbeddings(model.model, 100)).toHaveLength(0);
});

test("KB saves valid siblings without looping on one missing vector", async () => {
  const { deps, model, repos, settle } = indexing();
  let calls = 0;
  model.embedBatch = async (texts) => {
    calls++;
    return texts.map((_, i) => i === 0 ? null : Float32Array.of(1));
  };
  const index = new KbIndex({ ...deps, files: new KnowledgeBase(".") });
  const doc = index.indexContent(A, "partial.md", "word ".repeat(1000));
  expect(doc!.chunkCount).toBeGreaterThan(1);
  await settle();
  expect(calls).toBe(1);
  expect(repos.kb.pendingEmbeddings(model.model, 100)).toHaveLength(1);
});
