import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { USER_AGENT } from "../src/config";
import type { Provider } from "../src/db/repo/providers";
import { anthropicAdapter } from "../src/llm/adapters/anthropic";
import { geminiAdapter } from "../src/llm/adapters/gemini";
import { cleanSchema, sessionHeaderValue } from "../src/llm/adapters/http";
import { openAiResponsesAdapter } from "../src/llm/adapters/openai-responses";
import { openAiAdapter } from "../src/llm/adapters/openai";
import { looksLikeUnperformedActionClaim, MAX_TOOL_ITERATIONS, runAgentLoop, type ToolRunner } from "../src/llm/agent-loop";
import { looksLikeOwnActionClaim } from "../src/llm/guards";
import { LlmRegistry } from "../src/llm/registry";
import type { AdapterRequest, LlmGenerateParams, LlmMessage, ResolvedTarget } from "../src/llm/types";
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
    const r = await runAgentLoop(llm, { purpose: "chat", slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "hi" }], tools: tools([]) });
    expect(r.text).toBe("你好");
    expect(r.llmCalls).toBe(1);
    expect(r.guardFired).toBe(false);
  });

  test("executes tool calls and feeds results back, errors included", async () => {
    const ran: string[] = [];
    const llm = new FakeLlm((_p, i) =>
      i === 0
        ? { toolCalls: [{ id: "a", name: "noop", argumentsJson: "{}" }, { id: "b", name: "boom", argumentsJson: "{}" }] }
        : { text: "done" },
    );
    const r = await runAgentLoop(llm, { purpose: "chat", slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "go" }], tools: tools(ran) });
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
    const r = await runAgentLoop(llm, { purpose: "chat", slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "loop" }], tools: tools(ran) });
    expect(ran.length).toBe(MAX_TOOL_ITERATIONS);
    expect(r.hitIterationLimit).toBe(true);
    expect(r.llmCalls).toBe(MAX_TOOL_ITERATIONS + 1);
    expect(llm.calls.at(-1)?.toolChoice).toBe("none");
    expect(r.text).toBe("总结");
  });

  test("catches unperformed action claims without tool calls and forces one corrective retry", async () => {
    expect(looksLikeUnperformedActionClaim("已经处理好了：广告号已被永久封禁，消息也一并删除了。")).toBe(true);
    expect(looksLikeUnperformedActionClaim("还没删除，我先帮你查一下。")).toBe(false);
    expect(looksLikeUnperformedActionClaim("好的，已经把他封禁了。")).toBe(true);
    expect(looksLikeUnperformedActionClaim("已把这条消息删除。")).toBe(true);
    expect(looksLikeUnperformedActionClaim("我还没把他封禁，先确认一下。")).toBe(false);
    // The guard is a table per language (src/llm/guards.ts).
    expect(looksLikeUnperformedActionClaim("Done. I've banned the spammer and the message has been deleted.")).toBe(true);
    expect(looksLikeUnperformedActionClaim("The rule is now pinned.")).toBe(true);
    expect(looksLikeUnperformedActionClaim("I have not deleted anything yet; let me check first.")).toBe(false);
    expect(looksLikeUnperformedActionClaim("I can't tell whether it has been deleted.")).toBe(false);
    expect(looksLikeUnperformedActionClaim("\u30E1\u30C3\u30BB\u30FC\u30B8\u3092\u524A\u9664\u3057\u307E\u3057\u305F\u3002")).toBe(true);
    expect(looksLikeUnperformedActionClaim("\u307E\u3060\u524A\u9664\u3057\u3066\u3044\u307E\u305B\u3093\u3002")).toBe(false);
    const ran: string[] = [];
    const llm = new FakeLlm((_p, i) => {
      if (i === 0) return { text: "已经处理好了：Christian 已被永久封禁，消息已删除，规矩也写进群规了。" };
      if (i === 1) return { toolCalls: [{ id: "c1", name: "noop", argumentsJson: "{}" }] };
      return { text: "这次真的封禁并写入全局记忆了。" };
    });
    const r = await runAgentLoop(llm, {
      purpose: "chat",
      slot: "chat",
      sessionKey: "s",
      messages: [{ role: "user", content: "这种是广告 碰见直接封禁 写入全局记忆" }],
      tools: tools(ran),
    });
    expect(ran).toEqual(["noop"]);
    expect(r.llmCalls).toBe(3);
    expect(r.text).toBe("这次真的封禁并写入全局记忆了。");
    // The result says so, for the turn's observers (the prompt evaluation reads it).
    expect(r.guardFired).toBe(true);
  });

  test("does not infinite-loop if the model refuses to call tools on the retry", async () => {
    const llm = new FakeLlm((_p, i) =>
      i === 0 ? { text: "已经处理好了，已删除。" } : { text: "抱歉，刚才没调工具，目前无法删除。" },
    );
    const r = await runAgentLoop(llm, {
      purpose: "chat",
      slot: "chat",
      sessionKey: "s",
      messages: [{ role: "user", content: "删掉" }],
      tools: tools([]),
    });
    expect(r.llmCalls).toBe(2);
    expect(r.text).toBe("抱歉，刚才没调工具，目前无法删除。");
    expect(r.guardFired).toBe(true);
  });

  test("after tools that only read, a claim about the bot's own act is checked once; a reported state is not", async () => {
    // The bot's own act, in the languages that name the actor.
    expect(looksLikeOwnActionClaim("Done. I've banned the spammer.")).toBe(true);
    expect(looksLikeOwnActionClaim("已经把他封禁了。")).toBe(true);
    expect(looksLikeOwnActionClaim("我已经删除了那条消息。")).toBe(true);
    // A state read from somewhere is a report, in any language.
    expect(looksLikeOwnActionClaim("The issue has been closed and the release is now published.")).toBe(false);
    expect(looksLikeOwnActionClaim("该仓库已更新，问题已被删除。")).toBe(false);
    expect(looksLikeOwnActionClaim("I have not deleted anything yet.")).toBe(false);
    expect(looksLikeOwnActionClaim("\u30E1\u30C3\u30BB\u30FC\u30B8\u3092\u524A\u9664\u3057\u307E\u3057\u305F\u3002")).toBe(false);

    const runner = (log: string[]): ToolRunner => ({
      definitions: () => [
        { name: "lookup", description: "reads", parameters: { type: "object", properties: {} } },
        { name: "ban", description: "acts", parameters: { type: "object", properties: {} } },
      ],
      run: async (c) => {
        log.push(c.name);
        return { content: '{"ok":true}', isError: false };
      },
      readOnly: (name) => name === "lookup",
    });
    const ask = async (script: Array<{ text?: string; call?: string }>) => {
      const ran: string[] = [];
      const llm = new FakeLlm((_p, i) => {
        const step = script[Math.min(i, script.length - 1)]!;
        return step.call ? { toolCalls: [{ id: `c${i}`, name: step.call, argumentsJson: "{}" }] } : { text: step.text! };
      });
      const r = await runAgentLoop(llm, { purpose: "chat", slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "ban the spammer" }], tools: runner(ran) });
      return { r, ran, llm };
    };

    // Looked the member up, then said it had banned them: asked once more, and this time the tool runs.
    const claimed = await ask([{ call: "lookup" }, { text: "Done. I've banned the spammer." }, { call: "ban" }, { text: "The spammer is banned now." }]);
    expect(claimed.ran).toEqual(["lookup", "ban"]);
    expect(claimed.r.llmCalls).toBe(4);
    const notice = claimed.llm.calls[2]!.messages.at(-1)!;
    expect(notice.role).toBe("user");
    expect(String(notice.content)).toContain("only read data");
    expect(claimed.r.guardFired).toBe(true);

    // A report of what the lookup found is an answer, not a claim.
    const reported = await ask([{ call: "lookup" }, { text: "The account has been banned since March, according to the log." }]);
    expect(reported.ran).toEqual(["lookup"]);
    expect(reported.r.llmCalls).toBe(2);
    expect(reported.r.text).toContain("since March");
    expect(reported.r.guardFired).toBe(false);

    // Once a tool that acts has run, the reply is taken at its word.
    const acted = await ask([{ call: "ban" }, { text: "Done. I've banned the spammer." }]);
    expect(acted.r.llmCalls).toBe(2);
    expect(acted.r.guardFired).toBe(false);

    // The check is made once per turn.
    const stubborn = await ask([{ call: "lookup" }, { text: "I've banned him." }, { text: "I've banned him, really." }]);
    expect(stubborn.r.llmCalls).toBe(3);
    expect(stubborn.r.text).toBe("I've banned him, really.");
    expect(stubborn.r.guardFired).toBe(true);
  });

  test("provider_models overrides protocol and auto-selects OpenCode Go protocol URL", () => {
    const repos = freshRepos();
    repos.providers.upsert({
      id: "opencode-go",
      protocol: "openai",
      baseUrl: "https://opencode.ai/inference/go/openai/v1",
      apiKey: "sk-test-key-123456",
      apiKeys: [],
      extraHeaders: {},
      enabled: true,
    });
    repos.providers.upsertModel({
      providerId: "opencode-go",
      modelId: "minimax-m2.5",
      displayName: "MiniMax M2.5",
      protocol: "anthropic",
      baseUrl: null,
      supportsVision: false,
      enabled: true,
    });
    repos.providers.assignSlot({
      slot: "chat",
      providerId: "opencode-go",
      modelId: "minimax-m2.5",
      temperature: 0.7,
      maxTokens: 4096,
      timeoutMs: 30_000,
    });
    const registry = new LlmRegistry(repos, silentLog);
    const resolved = registry.resolve("chat");
    expect(resolved.provider.protocol).toBe("anthropic");
    expect(resolved.provider.baseUrl).toBe("https://opencode.ai/inference/go/anthropic");
    repos.db.close();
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
      apiKeys: [],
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
  test("tool attachments follow the current model capability and provider echoes stay private", async () => {
    captured.length = 0;
    nextStatus = 200;
    const base64 = "iVBORw0KGgo=";
    nextResponse = { choices: [{ message: { content: "echo " + base64 } }] };
    const repos = freshRepos();
    try {
      const registry = new LlmRegistry(repos, silentLog);
      const dest = { ...target("openai", ""), modelId: "gpt-4o" };
      const params: LlmGenerateParams = {
        slot: "chat", purpose: "chat", sessionKey: "vision", messages: [{ role: "user", toolImages: true,
          content: [{ type: "image", mimeType: "image/png", base64 }] }],
      };
      expect(await registry.generateWith({ ...dest, modelId: "deepseek-chat" }, params)).toMatchObject({ text: "echo [image data]", imagesDropped: true });
      expect(JSON.stringify(captured[0]?.body)).not.toContain(base64);
      expect((await registry.generateWith(dest, params)).text).toBe("echo [image data]");
      expect(JSON.stringify(captured[1]?.body)).toContain(base64);
      nextStatus = 400;
      nextResponse = { error: { message: base64 } };
      await expect(registry.generateWith(dest, params)).rejects.toThrow("upstream HTTP 400: image request failed");
    } finally {
      repos.db.close();
      nextStatus = 200;
    }
  });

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

  test("OpenCode session header stays on the intended endpoints and honors overrides", async () => {
    captured.length = 0;
    nextStatus = 200;
    nextResponse = { choices: [{ message: { content: "ok" } }] };
    const ordinary = target("openai", "/v1");
    const named = { ...ordinary, provider: { ...ordinary.provider, id: "opencode-go" } };
    const overridden = target("openai", "/inference/go", { "X-OpenCode-Session": "custom" });
    for (const dest of [ordinary, named, overridden, target("openai", "/inference/gopher")]) {
      await openAiAdapter.generate(req(dest));
    }
    expect(captured.map((c) => c.headers["x-opencode-session"])).toEqual([undefined, "ses_0192abcd", "custom", undefined]);
  });

  test("Chat Completions uses reasoning-model token budgets and sampling rules", async () => {
    nextStatus = 200;
    nextResponse = { choices: [{ message: { content: "ok" } }] };
    for (const modelId of ["o1", "o3-mini", "o4.mini", "GPT-5.2", "openai/gpt-5/preview", "openai/o3pro", "gpt-4o", "o10"]) {
      captured.length = 0;
      await openAiAdapter.generate(req({ ...target("openai", "/v1"), modelId }));
      const { max_tokens, max_completion_tokens, temperature } = captured[0]!.body;
      if (modelId === "gpt-4o" || modelId === "o10") {
        expect([max_tokens, max_completion_tokens, temperature]).toEqual([100, undefined, 0.5]);
      } else {
        expect([max_tokens, max_completion_tokens, temperature]).toEqual([undefined, 100, undefined]);
      }
    }
  });

  test("Responses maps tools, JSON mode, usage, and reasoning round trips", async () => {
    captured.length = 0;
    nextStatus = 200;
    const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque" };
    nextResponse = {
      status: "completed",
      output: [
        reasoning,
        { type: "message", content: [{ type: "output_text", text: "one" }, { type: "output_text", text: " two" }] },
        { type: "function_call", id: "fc_1", call_id: "call_2", name: "lookup", arguments: '{"q":"y"}' },
      ],
      usage: { input_tokens: 12, output_tokens: 6, input_tokens_details: { cached_tokens: 5 } },
    };
    const dest = target("openai-responses", "/v1/");
    const result = await openAiResponsesAdapter.generate(req(dest, { jsonMode: true, toolChoice: "none" }));
    expect(captured[0]).toMatchObject({
      path: "/v1/responses",
      body: {
        instructions: "SYS", max_output_tokens: 100, tool_choice: "none", store: false,
        tools: [{ type: "function", name: "lookup", description: "d", parameters: { type: "object" } }],
        text: { format: { type: "json_object" } },
        input: [
          { role: "user", content: "hello" },
          { type: "function_call", call_id: "call_1", name: "lookup", arguments: '{"q":"x"}' },
          { type: "function_call_output", call_id: "call_1", output: '{"answer":42}' },
        ],
      },
    });
    expect(result).toMatchObject({
      text: "one two", providerData: { reasoningItems: [reasoning] },
      toolCalls: [{ id: "call_2", name: "lookup", argumentsJson: '{"q":"y"}' }],
      usage: { inputTokens: 12, outputTokens: 6, cachedTokens: 5 },
    });
    await openAiResponsesAdapter.generate(req(dest, {
      messages: [
        ...conversation,
        { role: "assistant", content: result.text, toolCalls: result.toolCalls, providerData: result.providerData },
        { role: "tool", toolCallId: "call_2", toolName: "lookup", content: "done" },
      ],
    }));
    expect(captured[1]?.body.tool_choice).toBe("auto");
    expect((captured[1]?.body.input as unknown[]).slice(-4)).toEqual([
      reasoning,
      { role: "assistant", content: "one two" },
      { type: "function_call", call_id: "call_2", name: "lookup", arguments: '{"q":"y"}' },
      { type: "function_call_output", call_id: "call_2", output: "done" },
    ]);
    expect(openAiResponsesAdapter.modelsUrl(dest.provider)).toEndWith("/v1/models");
    expect(openAiResponsesAdapter.modelsUrl(target("openai-responses", "/inference/go/openai/v1").provider)).toEndWith("/inference/go/v1/models");
    nextResponse = { status: "failed", output: [] };
    await expect(openAiResponsesAdapter.generate(req(dest))).rejects.toThrow("OpenAI Responses");
  });

  test("Anthropic thinking and redacted blocks survive the agent tool loop", async () => {
    captured.length = 0;
    nextStatus = 200;
    const thinking = { type: "thinking", thinking: "private reasoning", signature: "signature" };
    const redacted = { type: "redacted_thinking", data: "opaque" };
    const toolUse = { type: "tool_use", id: "toolu_1", name: "lookup", input: { q: "x" } };
    responseQueue.push({ content: [thinking, redacted, { type: "text", text: "Checking" }, toolUse] });
    nextResponse = { content: [{ type: "text", text: "Done" }] };
    const repos = freshRepos();
    const dest = target("anthropic", "");
    repos.providers.upsert(dest.provider);
    repos.providers.assignSlot({ ...dest, slot: "chat", providerId: dest.provider.id });
    const registry = new LlmRegistry(repos, silentLog);
    const result = await runAgentLoop(registry, {
      purpose: "chat",
      slot: "chat", sessionKey: "s", messages: [{ role: "user", content: "hello" }],
      tools: { definitions: () => req(dest).tools!, run: async () => ({ content: "found", isError: false }) },
    });
    expect(result.text).toBe("Done");
    expect(captured[1]?.body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "hello" }] },
      { role: "assistant", content: [thinking, redacted, { type: "text", text: "Checking" }, toolUse] },
      // The conversation so far is cached up to its last block while tools are offered.
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "found", cache_control: { type: "ephemeral" } }] },
    ]);
    await registry.generateWith(
      { ...dest, modelId: "backup" },
      { purpose: "chat", sessionKey: "s", messages: [
        { role: "user", content: "hello" },
        { role: "assistant", content: "Checking", providerTarget: "mock/test-model", providerBlocks: [thinking, redacted] },
      ] },
    );
    expect(captured[2]?.body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "hello" }] },
      { role: "assistant", content: [{ type: "text", text: "Checking" }] },
    ]);
    repos.db.close();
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
    expect(turns[2]?.content[0]).toEqual({ type: "tool_result", tool_use_id: "call_1", content: '{"answer":42}', cache_control: { type: "ephemeral" } });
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
      apiKeys: [],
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
