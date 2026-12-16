/**
 * Streaming generation: the hand-written SSE parser, the stream
 * path of the four protocol adapters, and what the registry adds: the blocking
 * path for JSON mode and for models that refuse to stream, the silence
 * timeout, and failover that never mixes two answers in one preview.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Provider } from "../src/db/repo/providers";
import type { Repos } from "../src/db/repo";
import { anthropicAdapter } from "../src/llm/adapters/anthropic";
import { geminiAdapter } from "../src/llm/adapters/gemini";
import { openAiResponsesAdapter } from "../src/llm/adapters/openai-responses";
import { openAiAdapter } from "../src/llm/adapters/openai";
import { MAX_SSE_EVENT_BYTES, SseError, sseEvents, type SseEvent } from "../src/llm/adapters/sse";
import { FallbackManager } from "../src/llm/fallback";
import { LlmRegistry, STREAM_REFUSALS_KEY, STREAM_REFUSAL_TTL_MS } from "../src/llm/registry";
import { LlmError, type LlmDelta, type ProtocolAdapter, type ResolvedTarget } from "../src/llm/types";
import { freshRepos, silentLog } from "./helpers";

// ---------------------------------------------------------------------------
// SSE parser

function byteStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function collect(chunks: string[], onActivity?: () => void): Promise<SseEvent[]> {
  const events: SseEvent[] = [];
  for await (const event of sseEvents(byteStream(chunks), onActivity)) events.push(event);
  return events;
}

describe("SSE parser", () => {
  test("reads events, names and multi-line data", async () => {
    expect(await collect(["event: a\ndata: 1\n\ndata: x\ndata: y\n\n"])).toEqual([
      { event: "a", data: "1" },
      { event: "", data: "x\ny" },
    ]);
  });

  test("joins events split anywhere, CRLF included", async () => {
    let activity = 0;
    const events = await collect(["da", "ta: {\"a\"", ":1}\r", "\n\r\ndata: 2\r\n", "\r\n"], () => activity++);
    expect(events).toEqual([{ event: "", data: '{"a":1}' }, { event: "", data: "2" }]);
    expect(activity).toBe(5);
  });

  test("an event over the size limit is refused even when it arrives whole", async () => {
    const huge = `data: ${"x".repeat(MAX_SSE_EVENT_BYTES + 1)}\n\n`;
    await expect(collect([huge])).rejects.toBeInstanceOf(SseError);
    await expect(collect(["data: ok\n\n", huge.slice(0, 1_000_000), huge.slice(1_000_000)])).rejects.toBeInstanceOf(SseError);
  });

  test("skips comments and keeps a last event without a closing blank line", async () => {
    expect(await collect([": keep-alive\n\n", "data:no-space\n\n", "id: 7\nretry: 5\n\n", "data: last"])).toEqual([
      { event: "", data: "no-space" },
      { event: "", data: "last" },
    ]);
  });

  test("a multi-byte character split across chunks survives", async () => {
    const bytes = new TextEncoder().encode("data: 你好\n\n");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 8));
        controller.enqueue(bytes.slice(8));
        controller.close();
      },
    });
    const events: SseEvent[] = [];
    for await (const event of sseEvents(stream)) events.push(event);
    expect(events).toEqual([{ event: "", data: "你好" }]);
  });
});

// ---------------------------------------------------------------------------
// Scripted provider

type Step = string | { wait: number };

/** An SSE response that sends each step as its own chunk. */
function sse(steps: Step[], init: ResponseInit = {}): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const step of steps) {
        if (typeof step === "string") controller.enqueue(encoder.encode(step));
        else await Bun.sleep(step.wait);
      }
      controller.close();
    },
  });
  return new Response(body, { ...init, headers: { "content-type": "text/event-stream", ...init.headers } });
}

const data = (value: unknown) => `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`;
const named = (event: string, value: unknown) => `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`;

interface Captured {
  path: string;
  search: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

let server: ReturnType<typeof Bun.serve>;
const captured: Captured[] = [];
/** Answers by model id; a handler sees the request it answers. */
const handlers = new Map<string, (request: Captured) => Response | Promise<Response>>();

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    idleTimeout: 30,
    async fetch(req) {
      const url = new URL(req.url);
      const body = (await req.json()) as Record<string, unknown>;
      const request = { path: url.pathname, search: url.search, headers: Object.fromEntries(req.headers.entries()), body };
      captured.push(request);
      const model = typeof body.model === "string" ? body.model : decodeURIComponent(/models\/([^:]+):/.exec(url.pathname)?.[1] ?? "");
      const handler = handlers.get(model);
      return handler ? handler(request) : Response.json({ error: { message: `no script for ${model}` } }, { status: 404 });
    },
  });
});

afterAll(() => {
  server.stop(true);
});

function target(protocol: Provider["protocol"], modelId: string, timeoutMs = 5_000): ResolvedTarget {
  return {
    provider: { id: "mock", protocol, baseUrl: `http://localhost:${server.port}/v1`, apiKey: "sk-test-key-123456", apiKeys: [], extraHeaders: {}, enabled: true, updatedAt: 0 },
    modelId,
    temperature: 0.5,
    maxTokens: 100,
    timeoutMs,
  };
}

async function streamWith(adapter: ProtocolAdapter, protocol: Provider["protocol"], modelId: string) {
  const deltas: LlmDelta[] = [];
  captured.length = 0;
  const result = await adapter.stream(
    {
      target: target(protocol, modelId),
      sessionKey: "s",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "lookup", description: "look something up", parameters: { type: "object", properties: { q: { type: "string" } } } }],
      signal: AbortSignal.timeout(5_000),
    },
    (delta) => deltas.push(delta),
  );
  return { result, deltas, request: captured[0]! };
}

const OPENAI_STEPS = [
  data({ choices: [{ delta: { role: "assistant", reasoning_content: "let me " } }] }),
  data({ choices: [{ delta: { reasoning_content: "think" } }] }),
  data({ choices: [{ delta: { content: "Hel" } }] }),
  ": ping\n\n",
  data({ choices: [{ delta: { content: "lo" } }] }),
  data({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "lookup", arguments: "" } }] } }] }),
  data({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"q":' } }] } }] }),
  data({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }, { index: 1, id: "call_2", function: { name: "lookup", arguments: "{}" } }] } }] }),
  data({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
  data({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 3 } } }),
  data("[DONE]"),
];

describe("adapter streams", () => {
  test("OpenAI Chat Completions", async () => {
    handlers.set("oa", () => sse(OPENAI_STEPS));
    const { result, deltas, request } = await streamWith(openAiAdapter, "openai", "oa");
    expect(request.path).toBe("/v1/chat/completions");
    expect(request.body.stream).toBe(true);
    expect(request.body.stream_options).toEqual({ include_usage: true });
    expect(request.headers.accept).toBe("text/event-stream");
    expect(deltas).toEqual([
      { type: "reasoning", text: "let me " },
      { type: "reasoning", text: "think" },
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
      { type: "tool_call", name: "lookup" },
      { type: "tool_call", name: "lookup" },
    ]);
    expect(result).toEqual({
      text: "Hello",
      toolCalls: [
        { id: "call_1", name: "lookup", argumentsJson: '{"q":"x"}' },
        { id: "call_2", name: "lookup", argumentsJson: "{}" },
      ],
      reasoning: "let me think",
      finishReason: "tool_calls",
      usage: { inputTokens: 12, outputTokens: 5, cachedTokens: 3 },
    });
  });

  test("OpenAI: an error inside the stream and a cut stream are failures", async () => {
    handlers.set("oa-error", () => sse([data({ choices: [{ delta: { content: "a" } }] }), data({ error: { message: "overloaded" } })]));
    await expect(streamWith(openAiAdapter, "openai", "oa-error")).rejects.toThrow("upstream stream error: overloaded");
    handlers.set("oa-cut", () => sse([data({ choices: [{ delta: { content: "half an ans" } }] })]));
    await expect(streamWith(openAiAdapter, "openai", "oa-cut")).rejects.toThrow("stream interrupted");
  });

  test("Anthropic Messages, with a signed thinking block and a tool call", async () => {
    handlers.set("an", () =>
      sse([
        named("message_start", { type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 4, cache_creation_input_tokens: 2, output_tokens: 1 } } }),
        named("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }),
        named("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } }),
        named("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig==" } }),
        named("content_block_stop", { type: "content_block_stop", index: 0 }),
        named("ping", { type: "ping" }),
        named("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }),
        named("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hi " } }),
        named("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "there" } }),
        named("content_block_stop", { type: "content_block_stop", index: 1 }),
        named("content_block_start", { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_1", name: "lookup", input: {} } }),
        named("content_block_delta", { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"q": "' } }),
        named("content_block_delta", { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: 'x"}' } }),
        named("content_block_stop", { type: "content_block_stop", index: 2 }),
        named("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } }),
        named("message_stop", { type: "message_stop" }),
      ]));
    const { result, deltas, request } = await streamWith(anthropicAdapter, "anthropic", "an");
    expect(request.path).toBe("/v1/messages");
    expect(request.body.stream).toBe(true);
    expect(deltas).toEqual([
      { type: "reasoning", text: "hmm" },
      { type: "text", text: "Hi " },
      { type: "text", text: "there" },
      { type: "tool_call", name: "lookup" },
    ]);
    expect(result.text).toBe("Hi there");
    expect(result.toolCalls).toEqual([{ id: "toolu_1", name: "lookup", argumentsJson: '{"q":"x"}' }]);
    expect(result.providerBlocks).toEqual([{ type: "thinking", thinking: "hmm", signature: "sig==" }]);
    expect(result.finishReason).toBe("tool_use");
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 9, cachedTokens: 4, cacheWriteTokens: 2, promptTokens: 16 });
  });

  test("Anthropic: an error event and a stream that never finishes are failures", async () => {
    handlers.set("an-error", () =>
      sse([
        named("message_start", { type: "message_start", message: { usage: {} } }),
        named("error", { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }),
      ]));
    await expect(streamWith(anthropicAdapter, "anthropic", "an-error")).rejects.toThrow("upstream stream error: Overloaded");
    handlers.set("an-cut", () =>
      sse([
        named("message_start", { type: "message_start", message: { usage: {} } }),
        named("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
        named("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "half" } }),
      ]));
    await expect(streamWith(anthropicAdapter, "anthropic", "an-cut")).rejects.toThrow("stream interrupted");
  });

  test("Gemini streamGenerateContent", async () => {
    handlers.set("ge", () =>
      sse([
        data({ candidates: [{ content: { parts: [{ text: "thinking…", thought: true }] } }] }),
        data({ candidates: [{ content: { parts: [{ text: "Hel" }] } }] }),
        data({ candidates: [{ content: { parts: [{ text: "lo" }] } }] }),
        data({
          candidates: [{ content: { parts: [{ functionCall: { name: "lookup", args: { q: "x" }, id: "fc1" }, thoughtSignature: "ts" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, cachedContentTokenCount: 1 },
        }),
      ]));
    const { result, deltas, request } = await streamWith(geminiAdapter, "gemini", "ge");
    expect(request.path).toBe("/v1/models/ge:streamGenerateContent");
    expect(request.search).toBe("?alt=sse");
    expect(deltas).toEqual([
      { type: "reasoning", text: "thinking…" },
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
      { type: "tool_call", name: "lookup" },
    ]);
    expect(result).toEqual({
      text: "Hello",
      toolCalls: [{ id: "fc1", name: "lookup", argumentsJson: '{"q":"x"}', providerData: { thoughtSignature: "ts" } }],
      finishReason: "STOP",
      usage: { inputTokens: 7, outputTokens: 3, cachedTokens: 1 },
    });
    handlers.set("ge-cut", () => sse([data({ candidates: [{ content: { parts: [{ text: "half" }] } }] })]));
    await expect(streamWith(geminiAdapter, "gemini", "ge-cut")).rejects.toThrow("stream interrupted");
  });

  test("OpenAI Responses: deltas feed the preview, the closing event is the result", async () => {
    const response = {
      status: "completed",
      output: [
        { type: "reasoning", id: "rs_1", encrypted_content: "enc" },
        { type: "message", content: [{ type: "output_text", text: "Hello" }] },
        { type: "function_call", call_id: "call_9", name: "lookup", arguments: '{"q":"x"}' },
      ],
      usage: { input_tokens: 20, output_tokens: 6, input_tokens_details: { cached_tokens: 8 } },
    };
    handlers.set("rs", () =>
      sse([
        named("response.created", { type: "response.created", response: { status: "in_progress" } }),
        named("response.reasoning_summary_text.delta", { type: "response.reasoning_summary_text.delta", delta: "plan" }),
        named("response.output_text.delta", { type: "response.output_text.delta", delta: "Hel" }),
        named("response.output_text.delta", { type: "response.output_text.delta", delta: "lo" }),
        named("response.output_item.added", { type: "response.output_item.added", item: { type: "function_call", name: "lookup", call_id: "call_9" } }),
        named("response.function_call_arguments.delta", { type: "response.function_call_arguments.delta", delta: '{"q":"x"}' }),
        named("response.completed", { type: "response.completed", response }),
      ]));
    const { result, deltas, request } = await streamWith(openAiResponsesAdapter, "openai-responses", "rs");
    expect(request.path).toBe("/v1/responses");
    expect(request.body.stream).toBe(true);
    expect(deltas).toEqual([
      { type: "reasoning", text: "plan" },
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
      { type: "tool_call", name: "lookup" },
    ]);
    expect(result).toEqual({
      text: "Hello",
      toolCalls: [{ id: "call_9", name: "lookup", argumentsJson: '{"q":"x"}' }],
      providerData: { reasoningItems: [{ type: "reasoning", id: "rs_1", encrypted_content: "enc" }] },
      finishReason: "completed",
      usage: { inputTokens: 20, outputTokens: 6, cachedTokens: 8 },
    });
    handlers.set("rs-failed", () => sse([named("response.failed", { type: "response.failed", response: { status: "failed", error: { message: "bad" } } })]));
    await expect(streamWith(openAiResponsesAdapter, "openai-responses", "rs-failed")).rejects.toThrow("upstream stream error: bad");
    handlers.set("rs-cut", () => sse([named("response.output_text.delta", { type: "response.output_text.delta", delta: "half" })]));
    await expect(streamWith(openAiResponsesAdapter, "openai-responses", "rs-cut")).rejects.toThrow("stream interrupted");
  });

  test("a provider that ignores `stream` and answers with JSON still answers", async () => {
    handlers.set("oa-json", () => Response.json({ choices: [{ message: { content: "whole" }, finish_reason: "stop" }] }));
    const { result, deltas } = await streamWith(openAiAdapter, "openai", "oa-json");
    expect(result.text).toBe("whole");
    expect(deltas).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Registry

const textStream = (parts: string[], gapMs = 0) =>
  sse([
    ...parts.flatMap((part): Step[] => [data({ choices: [{ delta: { content: part } }] }), ...(gapMs ? [{ wait: gapMs }] : [])]),
    data({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: parts.length } }),
    data("[DONE]"),
  ]);
const whole = (text: string) => Response.json({ choices: [{ message: { content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1 } });

function addProvider(repos: Repos, id: string): Provider {
  return repos.providers.upsert({ id, protocol: "openai", baseUrl: `http://localhost:${server.port}/v1`, apiKey: `sk-${id}-key-123456`, extraHeaders: {}, enabled: true });
}

function setup(modelId: string, timeoutMs = 5_000) {
  const repos = freshRepos();
  addProvider(repos, "main");
  repos.providers.assignSlot({ slot: "chat", providerId: "main", modelId, temperature: 0.5, maxTokens: 100, timeoutMs });
  const clock = { t: 5_000_000 };
  const registry = new LlmRegistry(repos, silentLog, () => clock.t);
  const ask = async (extra: { stream?: boolean; jsonMode?: boolean; signal?: AbortSignal } = {}) => {
    const deltas: LlmDelta[] = [];
    captured.length = 0;
    const result = await registry.generate({
      purpose: "chat",
      slot: "chat",
      sessionKey: "s",
      messages: [{ role: "user", content: "hi" }],
      jsonMode: extra.jsonMode,
      abortSignal: extra.signal,
      ...(extra.stream === false ? {} : { onDelta: (delta: LlmDelta) => void deltas.push(delta) }),
    });
    return { result, deltas, requests: [...captured] };
  };
  return { repos, registry, clock, ask };
}

describe("registry streaming", () => {
  test("streams only when asked and never in JSON mode", async () => {
    handlers.set("plain", (request) => (request.body.stream ? textStream(["a", "b", "c"]) : whole("abc")));
    const { ask, repos } = setup("plain");

    const streamed = await ask();
    expect(streamed.result.text).toBe("abc");
    expect(streamed.deltas).toEqual([{ type: "text", text: "a" }, { type: "text", text: "b" }, { type: "text", text: "c" }]);
    expect(streamed.result.usage).toEqual({ inputTokens: 3, outputTokens: 3, cachedTokens: undefined });
    expect(streamed.result.providerTarget).toBe("main/plain");

    const blocking = await ask({ stream: false });
    expect(blocking.result.text).toBe("abc");
    expect(blocking.requests[0]!.body.stream).toBeUndefined();

    const json = await ask({ jsonMode: true });
    expect(json.requests[0]!.body.stream).toBeUndefined();
    expect(json.deltas).toEqual([]);
    // Each call is recorded once, streamed or not.
    expect(repos.usage.summarize(0).calls).toBe(3);
  });

  test("a model that refuses to stream answers in one piece, and that is remembered", async () => {
    handlers.set("nostream", (request) =>
      request.body.stream ? Response.json({ error: { message: "stream is not supported for this model" } }, { status: 400 }) : whole("in one piece"));
    const { ask, repos, registry, clock } = setup("nostream");

    const first = await ask();
    expect(first.result.text).toBe("in one piece");
    expect(first.deltas).toEqual([]);
    expect(first.requests.map((r) => r.body.stream ?? false)).toEqual([true, false]);
    expect(registry.streamRefused("main/nostream")).toBe(true);
    expect(JSON.parse(repos.settings.get(STREAM_REFUSALS_KEY)!)).toEqual({ "main/nostream": clock.t + STREAM_REFUSAL_TTL_MS });

    // The next request does not try again, in this process or the next.
    const second = await ask();
    expect(second.requests.map((r) => r.body.stream ?? false)).toEqual([false]);
    expect(new LlmRegistry(repos, silentLog, () => clock.t).streamRefused("main/nostream")).toBe(true);

    // After a week streaming gets another chance.
    clock.t += STREAM_REFUSAL_TTL_MS + 1;
    const later = await ask();
    expect(later.requests.map((r) => r.body.stream ?? false)).toEqual([true, false]);

    registry.forgetStreamRefusal("main");
    expect(registry.streamRefused("main/nostream")).toBe(false);
    expect(repos.settings.get(STREAM_REFUSALS_KEY)).toBe("{}");
  });

  test("a request the provider rejects either way is an error, not a refusal to stream", async () => {
    handlers.set("bad", () => Response.json({ error: { message: "invalid tool schema" } }, { status: 400 }));
    const { ask, registry } = setup("bad");
    await expect(ask()).rejects.toThrow("invalid tool schema");
    expect(registry.streamRefused("main/bad")).toBe(false);

    // A request that is too large is not retried in one piece: the caller shrinks it.
    handlers.set("overflow", () => Response.json({ error: { message: "This model's maximum context length is 8192 tokens" } }, { status: 400 }));
    const big = setup("overflow");
    await expect(big.ask()).rejects.toThrow("maximum context length");
    expect(captured.length).toBe(1);
  });

  test("the slot timeout is the longest silence, not the length of the answer", async () => {
    // Four chunks 80 ms apart: 320 ms in all, well past the 200 ms timeout, yet never silent that long.
    handlers.set("slow", (request) => (request.body.stream ? textStream(["a", "b", "c", "d"], 80) : whole("x")));
    const steady = setup("slow", 200);
    const started = performance.now();
    expect((await steady.ask()).result.text).toBe("abcd");
    expect(performance.now() - started).toBeGreaterThan(250);

    handlers.set("silent", () => sse([data({ choices: [{ delta: { content: "a" } }] }), { wait: 600 }, data("[DONE]")]));
    const silent = setup("silent", 150);
    await expect(silent.ask()).rejects.toThrow(/timed out|aborted/);

    // Without streaming the same timeout is the deadline of the whole request.
    handlers.set("late", async () => {
      await Bun.sleep(400);
      return whole("late");
    });
    const late = setup("late", 150);
    await expect(late.ask({ stream: false })).rejects.toThrow(/timed out|aborted/);
  });

  test("the caller's signal stops a stream", async () => {
    handlers.set("endless", () => sse([data({ choices: [{ delta: { content: "a" } }] }), { wait: 2_000 }, data("[DONE]")]));
    const { ask } = setup("endless");
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("stopped by the user")), 80);
    const started = performance.now();
    await expect(ask({ signal: controller.signal })).rejects.toBeInstanceOf(LlmError);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("a consumer that throws does not cost the answer", async () => {
    handlers.set("plain2", () => textStream(["a", "b"]));
    const { registry } = setup("plain2");
    const result = await registry.generate({
      purpose: "chat",
      slot: "chat",
      sessionKey: "s",
      messages: [{ role: "user", content: "hi" }],
      onDelta: () => {
        throw new Error("the preview broke");
      },
    });
    expect(result.text).toBe("ab");
  });
});

describe("registry streaming failover", () => {
  async function withFallback(primaryModel: string) {
    const env = setup(primaryModel);
    addProvider(env.repos, "free");
    const manager = new FallbackManager({ repos: env.repos, llm: env.registry, preferredProviderId: "main", log: silentLog, notifyOwner: async () => {}, now: () => env.clock.t });
    await manager.pin("free", "backup", { skipProbe: true });
    handlers.set("backup", (request) => (request.body.stream ? textStream(["from ", "backup"]) : whole("from backup")));
    return env;
  }

  test("before any text the switch is silent", async () => {
    handlers.set("quota", () => Response.json({ error: { message: "quota exceeded" } }, { status: 429 }));
    const { ask } = await withFallback("quota");
    const { result, deltas } = await ask();
    expect(result.text).toBe("from backup");
    expect(result.providerTarget).toBe("free/backup");
    expect(deltas).toEqual([{ type: "text", text: "from " }, { type: "text", text: "backup" }]);
  });

  test("after text was sent the preview is reset before the other model answers", async () => {
    handlers.set("breaks", () => sse([data({ choices: [{ delta: { content: "half an " } }] }), { wait: 20 }]));
    const { ask } = await withFallback("breaks");
    const { result, deltas } = await ask();
    expect(result.text).toBe("from backup");
    expect(deltas).toEqual([
      { type: "text", text: "half an " },
      { type: "reset" },
      { type: "text", text: "from " },
      { type: "text", text: "backup" },
    ]);
  });

  test("without a fallback the failure reaches the caller", async () => {
    handlers.set("breaks2", () => sse([data({ choices: [{ delta: { content: "half" } }] }), { wait: 20 }]));
    const { ask } = setup("breaks2");
    await expect(ask()).rejects.toThrow("stream interrupted");
  });
});

// ---------------------------------------------------------------------------
// Agent loop

describe("agent loop stream", () => {
  test("text, tool activity and resets reach the observer in order", async () => {
    const { runAgentLoop } = await import("../src/llm/agent-loop");
    const seen: string[] = [];
    let call = 0;
    const llm = {
      async generate(params: { onDelta?: (delta: LlmDelta) => void }) {
        const round = call++;
        if (round === 0) {
          params.onDelta?.({ type: "text", text: "Let me check. " });
          params.onDelta?.({ type: "tool_call", name: "lookup" });
          return { text: "Let me check. ", toolCalls: [{ id: "a", name: "lookup", argumentsJson: "{}" }, { id: "b", name: "lookup", argumentsJson: "{}" }], latencyMs: 1 };
        }
        if (round === 1) {
          // Claims an action without having done it: the loop sends the model back once.
          params.onDelta?.({ type: "text", text: "I have deleted the message." });
          return { text: "I have deleted the message.", toolCalls: [], latencyMs: 1 };
        }
        params.onDelta?.({ type: "text", text: "It " });
        params.onDelta?.({ type: "reset" });
        params.onDelta?.({ type: "text", text: "Found it." });
        return { text: "Found it.", toolCalls: [], latencyMs: 1 };
      },
    };
    const result = await runAgentLoop(llm, {
      purpose: "chat",
      slot: "chat",
      sessionKey: "s",
      messages: [{ role: "user", content: "find and delete it" }],
      tools: {
        definitions: () => [{ name: "lookup", description: "look up", parameters: { type: "object", properties: {} } }],
        run: async () => ({ content: "{}", isError: false }),
        readOnly: () => true,
      },
      stream: {
        text: (delta) => seen.push(`text:${delta}`),
        activity: (names) => seen.push(`activity:${names.join(",")}`),
        reset: () => seen.push("reset"),
      },
    });
    expect(result.text).toBe("Found it.");
    expect(result.guardFired).toBe(true);
    expect(seen).toEqual([
      "text:Let me check. ",
      "activity:lookup",
      "activity:lookup,lookup",
      "text:I have deleted the message.",
      "reset",
      "text:It ",
      "reset",
      "text:Found it.",
    ]);
  });

  test("without an observer the model is not asked to stream", async () => {
    const { runAgentLoop } = await import("../src/llm/agent-loop");
    const asked: boolean[] = [];
    const llm = {
      async generate(params: { onDelta?: unknown }) {
        asked.push(params.onDelta !== undefined);
        return { text: "ok", toolCalls: [], latencyMs: 1 };
      },
    };
    await runAgentLoop(llm, { purpose: "chat", slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "hi" }] });
    expect(asked).toEqual([false]);
  });
});
