import { afterEach, expect, test } from "bun:test";
import { InboundPipeline } from "../src/agent/inbound";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import { SLOT_DEFAULTS } from "../src/config";
import { anthropicAdapter } from "../src/llm/adapters/anthropic";
import { looksLikeUnperformedActionClaim } from "../src/llm/guards";
import { MultimodalClient } from "../src/llm/multimodal";
import { LlmRegistry } from "../src/llm/registry";
import { SnapshotError } from "../src/sandbox/snapshots";
import { createToolExecutor } from "../src/tools";
import { TaskTracker } from "../src/util/tasks";
import { handleAdminApi, type WebAdminDeps } from "../src/web-admin/routes";
import { FakeLlm, freshRepos, inbound, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, silentLog as log } from "./helpers";

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function database() {
  const repos = freshRepos();
  cleanup.push(() => repos.db.close());
  return repos;
}

test("an unknown snapshot error reaches the internal error handler instead of a route 404", async () => {
  const url = new URL("http://localhost/api/sandbox/snapshots/foo");
  const deps = { repos: database(), sandbox: { snapshots: {
    delete: async () => { throw new SnapshotError("unexpected", "future" as never); },
  } } } as unknown as WebAdminDeps;
  const response = await handleAdminApi(new Request(url, { method: "DELETE" }), url, deps);
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({ code: "INTERNAL" });
});

test("LM-31 Anthropic replays tool history as text only when tools disappear", async () => {
  const sent: Array<{ messages: Array<{ content: unknown[] }> }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      sent.push(await req.json() as typeof sent[number]);
      return Response.json({ content: [{ type: "text", text: "ok" }] });
    },
  });
  cleanup.push(() => server.stop(true));
  const provider = database().providers.upsert({ id: "p", protocol: "anthropic", baseUrl: server.url.href, apiKey: "test", enabled: true, extraHeaders: {} });
  const prior = { type: "tool_use", id: "a", name: "lookup", input: {} };
  for (const tools of [undefined, [], [{ name: "read", description: "Read", parameters: {} }]]) {
    await anthropicAdapter.generate({
      target: { provider, modelId: "claude-test", temperature: 0, maxTokens: 100, timeoutMs: 5000 },
      sessionKey: "test", signal: AbortSignal.timeout(5000), tools,
      messages: [
        { role: "user", content: "question" },
        { role: "assistant", content: "", providerBlocks: [prior], toolCalls: [{ id: "b", name: "read", argumentsJson: "{}" }] },
        { role: "tool", toolCallId: "a", toolName: "lookup", content: "first" },
        { role: "tool", toolCallId: "b", toolName: "read", content: "second", isError: true },
      ],
    });
  }
  const blocks = sent.map(body => body.messages.slice(1).flatMap(m => m.content));
  for (const history of blocks.slice(0, 2)) {
    expect(history).toEqual(["[Tool call: lookup]", "[Tool call: read]", "[Tool result: first]", "[Tool result: second]"]
      .map(text => ({ type: "text", text })));
  }
  expect(blocks[2]).toEqual([prior, { ...prior, id: "b", name: "read" },
    { type: "tool_result", tool_use_id: "a", content: "first" },
    { type: "tool_result", tool_use_id: "b", content: "second", is_error: true, cache_control: { type: "ephemeral" } }]);
});

for (const bad of [true, false]) test(`DU-37 batch refusal is remembered only after complete single success, bad input=${bad}`, async () => {
  const repos = database();
  const calls: Array<string | string[]> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const { input } = await req.json() as { input: string | string[] };
      calls.push(input);
      if (calls.length === 1 || input === "bad") return new Response(null, { status: 400 });
      return Response.json({ data: [input].flat().map((_, index) => ({ index, embedding: [1] })) });
    },
  });
  cleanup.push(() => server.stop(true));
  repos.providers.upsert({ id: "p", protocol: "openai", baseUrl: server.url.href, apiKey: "test", enabled: true, extraHeaders: {} });
  repos.providers.assignSlot({ slot: "embedding", providerId: "p", modelId: "vectors", ...SLOT_DEFAULTS.embedding });
  const client = new MultimodalClient(new LlmRegistry(repos, log), repos);
  const first = ["one", bad ? "bad" : "two"];
  expect((await client.embedBatch(first)).map(Boolean)).toEqual([true, !bad]);
  await client.embedBatch(["three", "four"]);
  expect(calls).toEqual([first, ...first, ...(bad ? [["three", "four"]] : ["three", "four"])]);
});

test("AL-06 pending delivery is set and cleared on the replacement payload", () => {
  const tasks = database().durableTasks;
  tasks.insert({ id: "t", kind: "background", scopeKey: OWNER_DM, instanceId: INSTANCE, chatId: OWNER_ID,
    title: "test", payload: { old: true }, caller: { id: OWNER_ID, name: "owner", isOwner: true, caps: [] } });
  tasks.update("t", { payload: { value: 1 }, pendingDelivery: "reply" });
  expect(tasks.get("t")?.payload).toEqual({ value: 1, pendingDelivery: "reply" });
  tasks.update("t", { payload: { value: 2, pendingDelivery: "stale" }, pendingDelivery: null });
  expect(tasks.get("t")?.payload).toEqual({ value: 2 });
});

test("AL-01 a lane note purged during recall disappears before the model call", async () => {
  const repos = database();
  const { port, channels } = makePort(repos);
  const admins = new AdminCache(channels, log);
  const auth = new AuthService(repos.acl, admins, new OwnerDirectory(repos.owners));
  const executor = createToolExecutor(log);
  const services = makeServices(repos, port, { channels, admins, auth, tools: executor });
  const tasks = new TaskTracker();
  const llm = new FakeLlm(() => ({ text: "ok" }));
  const pipeline = new InboundPipeline({
    timeZone: "UTC", repos, port, llm, auth, admins, executor, services, tasks, log,
    shutdown: new AbortController().signal, rateLimiter: null,
    verification: {
      startMemberVerification: async () => undefined, startJoinRequestVerification: async () => undefined,
      cancelOnLeave: async () => undefined, handleAnswer: async () => undefined,
    },
  });
  repos.sessionEvents.append({ scopeKey: OWNER_DM, laneKey: OWNER_DM, turnId: "old", callerId: OWNER_ID,
    seq: 0, kind: "compaction", content: "OLD-LANE-NOTE", meta: { throughId: 0, auth: { owner: true, caps: [] } }, createdAt: 1 });
  const ask = async () => {
    await pipeline.handle({ type: "message", message: inbound({ text: "question" }) });
    expect(await tasks.idle(3000)).toBe(true);
    return JSON.stringify(llm.calls.at(-1)!.messages);
  };
  expect(await ask()).toContain("OLD-LANE-NOTE");
  services.memoryRecall = { recall: async () => { repos.sessionEvents.purgeOlderThan(2); return []; } };
  expect(await ask()).not.toContain("OLD-LANE-NOTE");
  expect(llm.calls).toHaveLength(2);
});

test("LM-25 device mute states are distinct from member actions", () => {
  for (const text of ["The microphone is now muted.", "The speaker is now muted.", "The speakers are now muted."]) {
    expect(looksLikeUnperformedActionClaim(text)).toBe(false);
  }
  for (const text of ["Alice is now muted.", "I've muted Alice.", "The device is now configured."]) {
    expect(looksLikeUnperformedActionClaim(text)).toBe(true);
  }
});
