import { afterEach, expect, test } from "bun:test";
import { SLOT_DEFAULTS } from "../src/config";
import { anthropicAdapter } from "../src/llm/adapters/anthropic";
import { runAgentLoop, SKIPPED_FOR_TIME_NOTICE, type AgentLoopOptions, type ToolRunner } from "../src/llm/agent-loop";
import { MultimodalClient } from "../src/llm/multimodal";
import { Playground } from "../src/llm/playground";
import { LlmRegistry } from "../src/llm/registry";
import { FakeLlm, freshRepos, silentLog } from "./helpers";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function gateway(fetch: (req: Request) => Response, protocol: "anthropic" | "openai" = "anthropic") {
  const repos = freshRepos();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  cleanups.push(() => repos.db.close(), () => server.stop(true));
  repos.providers.upsert({ id: "mock", protocol, baseUrl: server.url.href, apiKey: "test", enabled: true, extraHeaders: {} });
  repos.providers.assignSlot({ slot: "chat", providerId: "mock", modelId: "model", ...SLOT_DEFAULTS.chat });
  const llm = new LlmRegistry(repos, silentLog);
  const request = { target: llm.resolve("chat"), messages: [], sessionKey: "test", signal: AbortSignal.timeout(2000) };
  return { llm, repos, request };
}

const options: AgentLoopOptions = { slot: "chat", purpose: "chat", sessionKey: "test", messages: [{ role: "user", content: "test" }] };
const call = { id: "one", name: "work", argumentsJson: "{}" };
const tools: ToolRunner = {
  definitions: () => [{ name: call.name, description: "work", parameters: { type: "object" } }],
  run: async () => ({ content: "done", isError: false }),
};

test("LM-02 Anthropic JSON normalizes a partial answer at max_tokens", async () => {
  const { request } = gateway(() => Response.json({ content: [{ type: "text", text: "part" }], stop_reason: "max_tokens" }));
  expect(await anthropicAdapter.generate(request)).toMatchObject({ text: "part", finishReason: "length" });
});

test("LM-02 Anthropic streams normalize max_tokens too", async () => {
  const { request } = gateway(() => new Response([
    { type: "message_start" }, { type: "message_delta", delta: { stop_reason: "max_tokens" } }, { type: "message_stop" },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } }));
  expect((await anthropicAdapter.stream(request, () => {})).finishReason).toBe("length");
});

test("LM-13 Anthropic message_stop completes without EOF or a stop reason", async () => {
  const { request } = gateway(() => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"type":"message_start"}\n\ndata: {"type":"message_stop"}\n\n'));
    },
  }), { headers: { "content-type": "text/event-stream" } }));
  expect((await anthropicAdapter.stream(request, () => {})).text).toBe("");
});

for (const withCall of [true, false]) {
  test(`LM-03 cancellation at model completion rejects before ${withCall ? "the first tool" : "returning text"}`, async () => {
    const stop = new AbortController();
    const llm = new FakeLlm(() => {
      stop.abort(new Error("stopped"));
      return { text: "answer", toolCalls: withCall ? [call] : [] };
    });
    let ran = 0;
    await expect(runAgentLoop(llm, { ...options, signal: stop.signal, tools: {
      ...tools, run: async () => { ran++; return tools.run(call); },
    } })).rejects.toThrow("stopped");
    expect(ran).toBe(0);
  });
}

test("LM-03 a stop during the first activity notification prevents dispatch", async () => {
  const stop = new AbortController();
  const llm = new FakeLlm(() => ({ toolCalls: [call] }));
  let ran = false;
  await expect(runAgentLoop(llm, {
    ...options, signal: stop.signal,
    stream: { text() {}, reset() {}, activity: () => stop.abort(new Error("stopped")) },
    tools: { ...tools, run: async () => { ran = true; return tools.run(call); } },
  })).rejects.toThrow("stopped");
  expect(ran).toBe(false);
});

test("LM-03 expiry during a later generation pairs all skipped calls before wrap-up", async () => {
  const deadline = new AbortController();
  const llm = new FakeLlm((_, i) => {
    if (!i) return { toolCalls: [call] };
    if (i === 1) {
      deadline.abort();
      return { toolCalls: [{ ...call, id: "two" }, { ...call, id: "three" }] };
    }
    return { text: "summary" };
  });
  const outcomes: string[] = [];
  const result = await runAgentLoop(llm, { ...options, tools, softDeadline: deadline,
    onToolRun: (_, outcome) => outcomes.push(outcome.refused ?? "ran"),
  });
  expect(result.softDeadlineHit).toBe(true);
  expect(outcomes).toEqual(["ran", "skipped", "skipped"]);
  expect(llm.calls[2]!.messages.filter(m => m.role === "tool").slice(1)).toEqual(["two", "three"].map(toolCallId => ({
    role: "tool", toolCallId, toolName: call.name, content: SKIPPED_FOR_TIME_NOTICE, isError: true,
  })));
});

for (const [slot, status, expected] of [
  ["stt", 429, "rate-limit"], ["tts", 503, "server"], ["image", 403, "auth"], ["embedding", 404, "not-found"],
] as const) {
  test(`LM-17 ${slot} records HTTP ${status} as ${expected}`, async () => {
    const { llm, repos } = gateway(() => new Response(null, { status }), "openai");
    repos.providers.assignSlot({ slot, providerId: "mock", modelId: slot, ...SLOT_DEFAULTS[slot] });
    const media = new MultimodalClient(llm, repos);
    switch (slot) {
      case "stt": await expect(media.transcribe(new Uint8Array([1]), {})).rejects.toThrow(); break;
      case "tts": await expect(media.synthesize("test")).rejects.toThrow(); break;
      case "image": await expect(media.generateImage("test")).rejects.toThrow(); break;
      case "embedding": expect(await media.embed("test")).toBeNull(); break;
    }
    expect(repos.db.query("SELECT DISTINCT error_class FROM usage_events WHERE slot = ?").all(slot)).toEqual([{ error_class: expected }]);
  });
}

test("LM-17 media records caller cancellation and its own timeout separately", async () => {
  const { llm, repos, request } = gateway(() => new Response(new ReadableStream()), "openai");
  const media = new MultimodalClient(llm, repos);
  const target = { ...request.target, timeoutMs: 50 };
  const audio = new Uint8Array([1]);
  await expect(media.transcribe(audio, { target, signal: AbortSignal.abort(new Error("caller")) })).rejects.toThrow();
  await expect(media.transcribe(audio, { target })).rejects.toThrow();
  expect(repos.db.query("SELECT error_class FROM usage_events ORDER BY id").all()).toEqual([
    { error_class: "cancelled" }, { error_class: "timeout" },
  ]);
});

for (const end of ["normal", "limit", "deadline"]) {
  test(`LM-29 ${end} applies the empty-length flag and member guard`, async () => {
    const deadline = new AbortController();
    if (end === "deadline") deadline.abort();
    for (const text of ["  ", "You are now muted."]) {
      const llm = new FakeLlm((_, i) => !i && end !== "normal" ? { toolCalls: [call] } : { text, finishReason: "length" });
      const result = await runAgentLoop(llm, { ...options, tools, noMemberActions: true, maxIterations: end === "deadline" ? 2 : 1, softDeadline: deadline });
      expect(result.hitIterationLimit).toBe(end === "limit");
      expect(!!result.softDeadlineHit).toBe(end === "deadline");
      expect(!!result.truncatedByLength).toBe(!text.trim());
      if (text.trim()) expect(result).toMatchObject({ text: "", guardFired: true, memberActionRefused: true });
    }
  });
}

for (const path of ["agent", "playground"]) {
  test(`LM-30 ${path} counts Anthropic fresh, read and write tokens once`, async () => {
    const { llm, repos } = gateway(() => Response.json({
      content: [{ type: "text", text: "done" }], stop_reason: "end_turn",
      usage: { input_tokens: 10, cache_read_input_tokens: 50, cache_creation_input_tokens: 30, output_tokens: 2 },
    }));
    const result = path === "agent" ? await runAgentLoop(llm, options) : await new Playground({ llm, repos }).run({ message: "test", persona: false });
    expect(result.usage).toEqual({ inputTokens: 90, cachedTokens: 50, outputTokens: 2 });
    expect(repos.db.query("SELECT input_tokens FROM usage_events").get()).toEqual({ input_tokens: 90 });
  });
}

for (const path of ["tool", "correction", "limit", "deadline"]) {
  test(`LM-31 withdrawing the last tool after ${path} clears schemas and choice`, async () => {
    const deadline = new AbortController();
    if (path === "deadline") deadline.abort();
    const llm = new FakeLlm((_, i) => i ? { text: "done" } : path === "correction" ? { text: "missing" } : { toolCalls: [call] });
    let visible = true;
    await runAgentLoop(llm, { ...options, maxIterations: path === "limit" ? 1 : 3, softDeadline: deadline, tools: {
      definitions: () => visible ? tools.definitions() : [],
      run: async () => { visible = false; return tools.run(call); },
      correctDenial: () => { visible = false; return { groups: [], tools: [], notice: "retry" }; },
    } });
    expect(llm.calls.map(p => [p.tools?.length, p.toolChoice])).toEqual([[1, "auto"], [undefined, undefined]]);
  });
}
