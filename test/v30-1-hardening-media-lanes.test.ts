import { afterEach, expect, test } from "bun:test";
import { MediaJobManager } from "../src/agent/media-jobs";
import { createRepos } from "../src/db/repo";
import { openDatabase } from "../src/db/client";
import { migrate } from "../src/db/migrations";
import { DecisionClient } from "../src/llm/decisions";
import { withOpenAiVideo } from "../src/llm/openai-files";
import { MultimodalClient } from "../src/llm/multimodal";
import { PluginMediaProviders } from "../src/llm/plugin-media";
import type { AdapterRequest } from "../src/llm/types";
import { LlmRegistry } from "../src/llm/registry";
import { GROUP_SCOPE, OWNER_DM, freshRepos, makePort, makeServices, silentLog, toolCtx } from "./helpers";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

test("media status cleanup cannot replace delivery, and live cancellation fences delivery", async () => {
  const repos = freshRepos();
  cleanups.push(() => repos.db.close());
  const { port, fake } = makePort(repos);
  fake.handlers.edit = async () => { throw new Error("edit failed"); };
  fake.handlers.deleteMessage = async () => { throw new Error("delete failed"); };
  const services = makeServices(repos, port);
  const jobs = new MediaJobManager({ concurrency: 2 });
  const ctx = toolCtx(services, { scopeKey: GROUP_SCOPE, callerId: "7" });
  expect(await jobs.run(ctx, "image", async () => 1, async () => "delivered")).toBe("delivered");

  const gate = Promise.withResolvers<number>();
  const pending = jobs.run(ctx, "image", () => gate.promise, async (value) => value);
  await Bun.sleep(0);
  const id = repos.durableTasks.list({ kind: "media_job" }).find((task) => task.status === "queued" || task.status === "running")!.id;
  expect(jobs.hasLive(id)).toBe(true);
  expect(jobs.cancelById(id)).toBe(true);
  expect(jobs.hasLive(id)).toBe(false);
  expect(jobs.cancelById(id)).toBe(false);
  gate.resolve(2);
  await expect(pending).rejects.toThrow("cancelled");
  expect(jobs.hasLive(id)).toBe(false);
});

test("native decisions reject duplicate answer names instead of returning partial answers", async () => {
  const llm = { generate: async () => ({ text: JSON.stringify({ a: { probability: 1 }, b: { probability: 1 } }) }) };
  const client = new DecisionClient({
    llm: llm as never,
    resolveTarget: () => ({ provider: {
      id: "relay", protocol: "openai-responses", baseUrl: "https://relay.example/v1", apiKey: "test", apiKeys: [],
      extraHeaders: {}, enabled: true, updatedAt: 0, endpointCaps: { decisions: true },
    }, modelId: "classifier", timeoutMs: 1_000 }) as never,
    fetch: async () => Response.json({ answers: [
      { type: "predicate", name: "a", probability: 1 },
      { type: "predicate", name: "a", probability: 1 },
    ] }),
  });
  const request = { input: "x", questions: [
    { type: "predicate", name: "a", instructions: "a" },
    { type: "predicate", name: "b", instructions: "b" },
  ], purpose: "verify" } as const;
  await expect(client.decide(request)).rejects.toThrow("Decision unavailable");
});

test("malformed OpenAI Files acknowledgment recovers the uniquely named recent orphan", async () => {
  const calls: string[] = [];
  let filename = "";
  const original = globalThis.fetch;
  cleanups.push(() => { globalThis.fetch = original; });
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
    if (init?.method === "POST") {
      filename = ((await (init.body as FormData).get("file")) as File).name;
      return new Response("{malformed", { status: 200 });
    }
    if (init?.method === "GET") {
      return Response.json({ data: [{ id: "orphan", filename, created_at: Math.floor(Date.now() / 1000) }] });
    }
    return Response.json({ deleted: true });
  }) as typeof fetch;
  const video = Buffer.from("\0\0\0\x18ftypisom").toString("base64");
  const req = {
    target: { provider: { id: "av", protocol: "openai-responses", baseUrl: "https://relay.example/v1", apiKey: "secret", apiKeys: [], extraHeaders: {}, enabled: true, updatedAt: 0 }, modelId: "vision", temperature: 0, maxTokens: 20, timeoutMs: 1_000 },
    caps: { audioIn: false, videoIn: true, vision: true, fixedSampling: false, reasoning: false, jsonSchema: false },
    sessionKey: "test", signal: new AbortController().signal,
    messages: [{ role: "user", content: [{ type: "video", mimeType: "video/mp4", base64: video }] }],
  } as AdapterRequest;
  await withOpenAiVideo(req, async () => ({ text: "ok", toolCalls: [], providerBlocks: [] }));
  expect(calls[0]).toBe("POST /v1/files");
  expect(calls.some((call) => call.startsWith("GET /v1/files?purpose=user_data&limit=20"))).toBe(true);
  expect(filename).toMatch(/^tgseek-vid-[0-9a-f-]+\.mp4$/);
  expect(calls).toContain("DELETE /v1/files/orphan");
});

test("an ignored plugin call times out without backups and stays fenced until it settles", async () => {
  const repos = freshRepos();
  cleanups.push(() => repos.db.close());
  const providers = new PluginMediaProviders();
  const gate = Promise.withResolvers<unknown>();
  let calls = 0;
  providers.register("stt", "slow", { id: "slow", name: "Slow", call: async () => { calls++; return gate.promise; } });
  const client = new MultimodalClient(new LlmRegistry(repos, silentLog), repos, silentLog, {
    plugins: providers, pluginFor: () => "slow",
  });
  const originalTimeout = AbortSignal.timeout;
  Object.defineProperty(AbortSignal, "timeout", { configurable: true, value: () => originalTimeout(5) });
  cleanups.push(() => Object.defineProperty(AbortSignal, "timeout", { configurable: true, value: originalTimeout }));
  await expect(client.transcribe(new Uint8Array([1]), { subject: { scopeKey: GROUP_SCOPE, callerKey: "user:7" } })).rejects.toThrow();
  await expect(client.transcribe(new Uint8Array([1]), { subject: { scopeKey: GROUP_SCOPE, callerKey: "user:7" } })).rejects.toThrow();
  expect(calls).toBe(1);
  gate.resolve({ text: "done" });
  await Bun.sleep(0);
});

test("message search isolates DM main and explicit topics while group main spans topics", () => {
  const db = openDatabase(":memory:");
  migrate(db);
  cleanups.push(() => db.close());
  const repos = createRepos(db);
  const put = (scopeKey: string, id: string, content: string, threadId?: string) => repos.messages.upsert({
    scopeKey, messageId: id, threadId, senderId: "7", senderName: "u7", replyToId: null, kind: "text", content, createdAt: Date.now(),
  });
  put(OWNER_DM, "main", "main-only");
  put(OWNER_DM, "topic", "topic-secret", "topic");
  put(GROUP_SCOPE, "g1", "group-topic-one", "one");
  put(GROUP_SCOPE, "g2", "group-topic-two", "two");
  expect(repos.messages.searchText({ scopeKey: OWNER_DM, text: "topic-secret", limit: 10 }).map((hit) => hit.message.messageId)).toEqual([]);
  expect(repos.messages.searchText({ scopeKey: OWNER_DM, text: "topic-secret", threadId: "topic", limit: 10 }).map((hit) => hit.message.messageId)).toEqual(["topic"]);
  expect(repos.messages.searchText({ scopeKey: GROUP_SCOPE, text: "group-topic", limit: 10 }).map((hit) => hit.message.messageId).sort()).toEqual(["g1", "g2"]);
});
