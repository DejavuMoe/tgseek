import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { USER_AGENT } from "../src/config";
import type { Provider } from "../src/db/repo/providers";
import { anthropicAdapter } from "../src/llm/adapters/anthropic";
import { geminiAdapter } from "../src/llm/adapters/gemini";
import { cleanSchema, sessionHeaderValue } from "../src/llm/adapters/http";
import { openAiAdapter } from "../src/llm/adapters/openai";
import { MAX_TOOL_ITERATIONS, runAgentLoop, type ToolRunner } from "../src/llm/agent-loop";
import { LlmRegistry } from "../src/llm/registry";
import type { AdapterRequest, LlmMessage, ResolvedTarget } from "../src/llm/types";
import { FakeLlm, freshRepos, silentLog } from "./helpers";

// ---------------------------------------------------------------------------
// Agent loop

describe("agent loop (§5.3)", () => {
  const tools = (log: string[]): ToolRunner => ({
    definitions: () => [{ name: "noop", description: "noop", parameters: { type: "object", properties: {} } }],
    run: async (c) => {
      log.push(c.name);
      return c.name === "boom" ? { content: "炸了", isError: true } : { content: '{"ok":true}', isError: false };
    },
  });

  test("returns plain answers directly", async () => {
    const llm = new FakeLlm(() => ({ text: "你好" }));
    const r = await runAgentLoop(llm, { slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "hi" }], tools: tools([]) });
    expect(r.text).toBe("你好");
    expect(r.llmCalls).toBe(1);
  });

  test("executes tool calls and feeds results back, errors included", async () => {
    const ran: string[] = [];
    const llm = new FakeLlm((_p, i) =>
      i === 0
        ? { toolCalls: [{ id: "a", name: "noop", argumentsJson: "{}" }, { id: "b", name: "boom", argumentsJson: "{}" }] }
        : { text: "done" },
    );
    const r = await runAgentLoop(llm, { slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "go" }], tools: tools(ran) });
    expect(ran).toEqual(["noop", "boom"]);
    expect(r.text).toBe("done");
    const second = llm.calls[1]?.messages ?? [];
    const toolMsgs = second.filter((m) => m.role === "tool") as Extract<LlmMessage, { role: "tool" }>[];
    expect(toolMsgs.map((m) => [m.toolCallId, m.isError ?? false])).toEqual([
      ["a", false],
      ["b", true],
    ]);
  });

  test("caps tool rounds and forces a text-only wrap-up", async () => {
    const ran: string[] = [];
    const llm = new FakeLlm((p) =>
      p.toolChoice === "none" ? { text: "总结" } : { toolCalls: [{ id: "x", name: "noop", argumentsJson: "{}" }] },
    );
    const r = await runAgentLoop(llm, { slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "loop" }], tools: tools(ran) });
    expect(ran.length).toBe(MAX_TOOL_ITERATIONS);
    expect(r.hitIterationLimit).toBe(true);
    expect(r.llmCalls).toBe(MAX_TOOL_ITERATIONS + 1);
    expect(llm.calls.at(-1)?.toolChoice).toBe("none");
    expect(r.text).toBe("总结");
  });
});

// ---------------------------------------------------------------------------
// Protocol adapters against a local mock server

interface Captured {
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

let server: ReturnType<typeof Bun.serve>;
const captured: Captured[] = [];
let nextResponse: unknown = {};
let nextStatus = 200;
/** Responses served before falling back to `nextResponse`. */
const responseQueue: unknown[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === "POST" ? ((await req.json()) as Record<string, unknown>) : {};
      captured.push({ path: url.pathname, headers: Object.fromEntries(req.headers.entries()), body });
      const payload = responseQueue.length ? responseQueue.shift() : nextResponse;
      return Response.json(payload, { status: nextStatus });
    },
  });
});

afterAll(() => {
  server.stop(true);
});

function target(protocol: Provider["protocol"], basePath: string, extraHeaders: Record<string, string> = {}): ResolvedTarget {
  return {
    provider: {
      id: "mock",
      protocol,
      baseUrl: `http://localhost:${server.port}${basePath}`,
      apiKey: "sk-test-key-123456",
      extraHeaders,
      enabled: true,
      updatedAt: 0,
    },
    modelId: "test-model",
    temperature: 0.5,
    maxTokens: 100,
    timeoutMs: 5000,
  };
}

const conversation: LlmMessage[] = [
  { role: "system", content: "SYS" },
  { role: "user", content: "hello" },
  { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "lookup", argumentsJson: '{"q":"x"}', providerData: { thoughtSignature: "sig-1" } }], reasoning: "thinking" },
  { role: "tool", toolCallId: "call_1", toolName: "lookup", content: '{"answer":42}' },
];

function req(t: ResolvedTarget, extra: Partial<AdapterRequest> = {}): AdapterRequest {
  return {
    target: t,
    sessionKey: "0192-abcd",
    messages: conversation,
    tools: [{ name: "lookup", description: "d", parameters: { $schema: "x", type: "object", properties: { q: { type: "string" } }, required: ["q"] } }],
    signal: AbortSignal.timeout(5000),
    ...extra,
  };
}

describe("protocol adapters (§5.1)", () => {
  test("session header uses the ses_ prefix", () => {
    expect(sessionHeaderValue("0192-ab-cd")).toBe("ses_0192abcd");
    expect(sessionHeaderValue("ses_x")).toBe("ses_x");
  });

  test("openai: request shape, headers and tool call parsing", async () => {
    captured.length = 0;
    nextStatus = 200;
    nextResponse = {
      choices: [
        {
          message: {
            content: null,
            reasoning_content: "hmm",
            tool_calls: [{ id: "t9", type: "function", function: { name: "lookup", arguments: '{"q":"y"}' } }],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 8 } },
    };
    const r = await openAiAdapter.generate(req(target("openai", "/inference/go/openai/v1")));
    const c = captured[0]!;
    expect(c.path).toBe("/inference/go/openai/v1/chat/completions");
    expect(c.headers.authorization).toBe("Bearer sk-test-key-123456");
    expect(c.headers["user-agent"]).toBe(USER_AGENT);
    expect(c.headers["x-opencode-session"]).toBe("ses_0192abcd");
    const msgs = c.body.messages as Array<Record<string, unknown>>;
    expect(msgs[2]?.tool_calls).toEqual([{ id: "call_1", type: "function", function: { name: "lookup", arguments: '{"q":"x"}' } }]);
    expect(msgs[2]?.reasoning_content).toBe("thinking");
    expect(msgs[3]).toEqual({ role: "tool", tool_call_id: "call_1", content: '{"answer":42}' });
    const tool = (c.body.tools as Array<{ function: { parameters: Record<string, unknown> } }>)[0]!;
    expect(tool.function.parameters.$schema).toBeUndefined();
    expect(r.toolCalls).toEqual([{ id: "t9", name: "lookup", argumentsJson: '{"q":"y"}' }]);
    expect(r.reasoning).toBe("hmm");
    expect(r.usage).toEqual({ inputTokens: 10, outputTokens: 5, cachedTokens: 8 });
  });

  test("extra headers override defaults", async () => {
    captured.length = 0;
    nextResponse = { choices: [{ message: { content: "ok" } }] };
    await openAiAdapter.generate(req(target("openai", "/v1", { "User-Agent": "custom/1.0" })));
    expect(captured[0]?.headers["user-agent"]).toBe("custom/1.0");
  });

  test("anthropic: system blocks, tool_use/tool_result mapping", async () => {
    captured.length = 0;
    nextResponse = {
      content: [
        { type: "text", text: "让我查一下" },
        { type: "tool_use", id: "toolu_1", name: "lookup", input: { q: "z" } },
      ],
      stop_reason: "tool_use",
      usage: { input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 2 },
    };
    const r = await anthropicAdapter.generate(req(target("anthropic", "/inference/go/anthropic"), { toolChoice: "none" }));
    const c = captured[0]!;
    expect(c.path).toBe("/inference/go/anthropic/v1/messages");
    expect(c.headers["x-api-key"]).toBe("sk-test-key-123456");
    expect(c.headers["anthropic-version"]).toBe("2023-06-01");
    expect(c.headers.authorization).toBeUndefined();
    expect((c.body.system as Array<{ text: string }>)[0]?.text).toBe("SYS");
    const turns = c.body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(turns.map((t) => t.role)).toEqual(["user", "assistant", "user"]);
    expect(turns[1]?.content[0]).toEqual({ type: "tool_use", id: "call_1", name: "lookup", input: { q: "x" } });
    expect(turns[2]?.content[0]).toEqual({ type: "tool_result", tool_use_id: "call_1", content: '{"answer":42}' });
    expect(c.body.tool_choice).toEqual({ type: "none" });
    expect(r.text).toBe("让我查一下");
    expect(r.toolCalls[0]).toEqual({ id: "toolu_1", name: "lookup", argumentsJson: '{"q":"z"}' });
  });

  test("gemini: contents mapping, thought signatures and schema cleanup", async () => {
    captured.length = 0;
    nextResponse = {
      candidates: [
        {
          content: {
            parts: [
              { text: "思考中", thought: true },
              { functionCall: { name: "lookup", args: { q: "w" } }, thoughtSignature: "sig-2" },
            ],
          },
          finishReason: "STOP",
        },
      ],
      usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 1 },
    };
    const r = await geminiAdapter.generate(req(target("gemini", "/inference/go/google/v1beta"), { jsonMode: true }));
    const c = captured[0]!;
    expect(c.path).toBe("/inference/go/google/v1beta/models/test-model:generateContent");
    expect(c.headers["x-goog-api-key"]).toBe("sk-test-key-123456");
    const contents = c.body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(contents.map((x) => x.role)).toEqual(["user", "model", "user"]);
    expect(contents[1]?.parts[0]).toEqual({
      functionCall: { name: "lookup", args: { q: "x" }, id: "call_1" },
      thoughtSignature: "sig-1",
    });
    expect(contents[2]?.parts[0]).toEqual({ functionResponse: { name: "lookup", id: "call_1", response: { result: { answer: 42 } } } });
    expect((c.body.generationConfig as Record<string, unknown>).responseMimeType).toBe("application/json");
    expect(r.text).toBe("");
    expect(r.toolCalls[0]?.providerData).toEqual({ thoughtSignature: "sig-2" });
  });

  test("upstream errors surface status and message", async () => {
    nextStatus = 401;
    nextResponse = { error: { message: "invalid key" } };
    await expect(openAiAdapter.generate(req(target("openai", "/v1")))).rejects.toThrow("upstream HTTP 401: invalid key");
    nextStatus = 200;
  });

  test("cleanSchema reduces to the Gemini subset", () => {
    const cleaned = cleanSchema(
      {
        $schema: "x",
        type: "object",
        additionalProperties: false,
        properties: {
          n: { type: "integer", exclusiveMinimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 3 },
          s: { type: ["string", "null"] },
        },
        required: ["n"],
      },
      "gemini",
    );
    expect(cleaned).toEqual({
      type: "object",
      properties: { n: { type: "integer", minimum: 1 }, s: { type: "string", nullable: true } },
      required: ["n"],
    });
  });

  test("models endpoint for OpenCode Go is shared across protocols", () => {
    const p = target("anthropic", "/inference/go/anthropic").provider;
    expect(anthropicAdapter.modelsUrl(p)).toBe(`http://localhost:${server.port}/inference/go/v1/models`);
    expect(openAiAdapter.modelsUrl({ ...p, baseUrl: "https://api.example.com/v1" })).toBe("https://api.example.com/v1/models");
  });
});

describe("registry probe (§5.4)", () => {
  test("reports both probe steps", async () => {
    const repos = freshRepos();
    repos.providers.upsert({
      id: "mock",
      protocol: "openai",
      baseUrl: `http://localhost:${server.port}/v1`,
      apiKey: "sk-test-key-123456",
      extraHeaders: {},
      enabled: true,
    });
    const registry = new LlmRegistry(repos, silentLog);
    nextStatus = 200;
    responseQueue.push(
      { choices: [{ message: { content: "PONG" } }] },
      { choices: [{ message: { content: null, tool_calls: [{ id: "p1", function: { name: "ping_probe", arguments: "" } }] } }] },
      { choices: [{ message: { content: "DONE" } }] },
    );
    const report = await registry.probe("mock", "m1");
    expect(report.steps.map((s) => [s.name, s.ok])).toEqual([
      ["basic_inference", true],
      ["tool_calling", true],
    ]);
    expect(report.ok).toBe(true);
    expect(report.steps[1]?.detail).toContain("nonce mismatched");
  });
});
