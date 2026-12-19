import type { Provider } from "../../db/repo/providers";
import { mediaNote, LlmError, uniqueCitations, userPartsOf, type AdapterRequest, type LlmCitation, type LlmGenerateResult, type LlmMessage, type LlmToolCall, type ProtocolAdapter } from "../types";
import { baseHeaders, cleanSchema, eventJson, joinUrl, parseArgs, requestJson, requestStream, strictJsonSchema, streamError } from "./http";
import { openAiAdapter } from "./openai";

const ANTHROPIC_VERSION = "2023-06-01";
/** The basic web search tool: served on every platform, without code execution (dynamic filtering). */
const WEB_SEARCH_TOOL = "web_search_20250305";
/** A paused search turn is continued this many times at most. */
const MAX_SEARCH_CONTINUATIONS = 2;

type Block =
  | { type: "text"; text: string; cache_control?: { type: "ephemeral" } }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

interface Turn {
  role: "user" | "assistant";
  content: unknown[];
}

interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

interface AnthropicBlock {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  thinking?: string;
  signature?: string;
  citations?: Array<{ type?: string; url?: string; title?: string; cited_text?: string }>;
  /** `web_search_tool_result`: the results, or one error object. */
  content?: unknown;
  [key: string]: unknown;
}

interface AnthropicResponse {
  content?: AnthropicBlock[];
  stop_reason?: string;
  usage?: AnthropicUsage;
}

interface AnthropicEvent {
  type?: string;
  index?: number;
  message?: { usage?: AnthropicUsage };
  content_block?: AnthropicBlock;
  delta?: { type?: string; text?: string; partial_json?: string; thinking?: string; signature?: string; stop_reason?: string };
  usage?: AnthropicUsage;
  error?: unknown;
}

const EPHEMERAL = { type: "ephemeral" } as const;
/** Kinds of block the API lets a cache breakpoint sit on. */
const CACHEABLE_BLOCKS = new Set(["text", "tool_result", "image", "document"]);

/**
 * The messages as the Messages API takes them, with its cache breakpoints
 * (at most four per request):
 *
 * - on every system message marked `cache`, the last two at most: the tools
 *   and the stable part of the prompt are read from the cache on the next turn;
 *   without a marked message the last system block is used, as before;
 * - with `cacheConversation`, on the last block of the conversation, so the
 *   next request of a tool loop reads everything sent so far.
 */
export function toAnthropicPayload(messages: LlmMessage[], cacheConversation = false, allowToolBlocks = true): { system: Block[]; turns: Turn[] } {
  const system: Block[] = [];
  const marked: Block[] = [];
  const turns: Turn[] = [];
  const push = (role: Turn["role"], blocks: unknown[]) => {
    if (blocks.length === 0) return;
    // A dynamic catalogue can disappear between a tool result and the next request.
    if (!allowToolBlocks) {
      blocks = blocks.map(raw => {
        const block = raw as AnthropicBlock | null;
        if (block?.type === "tool_use") return { type: "text", text: `[Tool call: ${block.name}]` };
        if (block?.type === "tool_result") return { type: "text", text: `[Tool result: ${block.content}]` };
        return raw;
      });
    }
    const last = turns[turns.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else turns.push({ role, content: [...blocks] });
  };

  for (const m of messages) {
    switch (m.role) {
      case "system":
        if (m.content) {
          const block: Block = { type: "text", text: m.content };
          system.push(block);
          if (m.cache) marked.push(block);
        }
        break;
      case "user": {
        const blocks = userPartsOf(m.content || "(empty message)").map((part) =>
          part.type === "audio" || part.type === "video" ? mediaNote(part) : part.type === "text" ? { type: "text", text: part.text } : {
            type: part.type,
            source: { type: "base64", media_type: part.mimeType, data: part.base64 },
          });
        push("user", blocks.length ? blocks : [{ type: "text", text: "(empty message)" }]);
        break;
      }
      case "assistant": {
        const blocks = [...(m.providerBlocks ?? [])];
        if (m.content) blocks.push({ type: "text", text: m.content });
        for (const tc of m.toolCalls ?? []) {
          blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: parseArgs(tc.argumentsJson) });
        }
        push("assistant", blocks.length ? blocks : [{ type: "text", text: "(no content)" }]);
        break;
      }
      case "tool":
        push("user", [
          { type: "tool_result", tool_use_id: m.toolCallId, content: m.content, ...(m.isError ? { is_error: true } : {}) },
        ]);
        break;
    }
  }
  if (turns[0]?.role === "assistant") turns.unshift({ role: "user", content: [{ type: "text", text: "(conversation start)" }] });
  const breakpoints = marked.length ? marked.slice(-2) : system.slice(-1);
  for (const block of breakpoints) if (block.type === "text") block.cache_control = EPHEMERAL;
  if (cacheConversation) {
    const turn = turns[turns.length - 1];
    const last = turn?.role === "user" ? (turn.content[turn.content.length - 1] as { type?: string; cache_control?: unknown } | undefined) : undefined;
    if (last && typeof last === "object" && CACHEABLE_BLOCKS.has(last.type ?? "")) last.cache_control = EPHEMERAL;
  }
  return { system, turns };
}

function build(req: AdapterRequest): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const { target } = req;
  // A conversation with tools is usually sent again within the minute, with one more round at its end.
  const hasTools = Boolean(req.tools?.length);
  const { system, turns } = toAnthropicPayload(req.messages, hasTools, hasTools);
  const format = req.jsonSchema ? strictJsonSchema(req.jsonSchema.schema, false) : null;
  if (req.jsonMode && !format) {
    system.push({ type: "text", text: "Output exactly one valid JSON object and nothing else." });
  }
  // Effort is Claude's own parameter; other models served over this protocol are left alone.
  const effort = /(?:^|\/)claude-/i.test(target.modelId) ? req.reasoningEffort : undefined;
  const enableThinking = Boolean(effort && effort !== "off");
  const body: Record<string, unknown> = {
    model: target.modelId,
    max_tokens: target.maxTokens,
    ...(req.caps?.fixedSampling || enableThinking ? {} : { temperature: Math.min(target.temperature, 1) }),
    messages: turns,
  };
  const outputConfig: Record<string, unknown> = {};
  if (effort) {
    // Thinking cannot be switched off on the current models: the lowest effort is the nearest thing.
    outputConfig.effort = effort === "off" ? "low" : effort;
    if (enableThinking) body.thinking = { type: "adaptive" };
  }
  if (format) outputConfig.format = { type: "json_schema", schema: format };
  if (Object.keys(outputConfig).length) body.output_config = outputConfig;
  if (system.length) body.system = system;
  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: cleanSchema(t.parameters, "standard"),
    }));
    body.tool_choice = { type: req.toolChoice === "none" ? "none" : "auto" };
  }
  if (req.nativeSearch) {
    body.tools = [
      ...((body.tools as unknown[] | undefined) ?? []),
      {
        type: WEB_SEARCH_TOOL,
        name: "web_search",
        max_uses: req.nativeSearch.maxUses,
        ...(req.nativeSearch.site ? { allowed_domains: [req.nativeSearch.site] } : {}),
      },
    ];
  }

  const headers = baseHeaders(target.provider, req.sessionKey, {
    "x-api-key": target.provider.apiKey,
    "anthropic-version": ANTHROPIC_VERSION,
  });
  return { url: joinUrl(target.provider.baseUrl, "v1/messages"), headers, body };
}

function parse(raw: AnthropicResponse): Omit<LlmGenerateResult, "latencyMs"> {
  if (!Array.isArray(raw.content)) throw new LlmError("Anthropic response has no content array");

  let text = "";
  const toolCalls: LlmToolCall[] = [];
  const cited: LlmCitation[] = [];
  const found: LlmCitation[] = [];
  for (const block of raw.content) {
    if (block.type === "text" && typeof block.text === "string") {
      text += block.text;
      for (const c of block.citations ?? []) {
        if (c.type === "web_search_result_location" && c.url) cited.push({ url: c.url, title: c.title ?? "", snippet: c.cited_text });
      }
    } else if (block.type === "web_search_tool_result" && Array.isArray(block.content)) {
      for (const item of block.content as Array<{ type?: string; url?: string; title?: string; page_age?: string }>) {
        if (item?.type === "web_search_result" && item.url) found.push({ url: item.url, title: item.title ?? "", publishedAt: item.page_age ?? undefined });
      }
    } else if (block.type === "tool_use" && block.name) {
      toolCalls.push({
        id: block.id ?? `toolu_${toolCalls.length}`,
        name: block.name,
        argumentsJson: JSON.stringify(block.input ?? {}),
      });
    }
  }
  return {
    text,
    toolCalls,
    providerBlocks: raw.content.filter((block) => block.type === "thinking" || block.type === "redacted_thinking"),
    finishReason: raw.stop_reason === "max_tokens" ? "length" : raw.stop_reason,
    // What the answer cites comes first; the other pages the search returned follow.
    ...(cited.length || found.length ? { citations: uniqueCitations([...cited, ...found]) } : {}),
    usage: raw.usage
      ? {
          inputTokens: raw.usage.input_tokens ?? 0,
          outputTokens: raw.usage.output_tokens ?? 0,
          cachedTokens: raw.usage.cache_read_input_tokens,
          cacheWriteTokens: raw.usage.cache_creation_input_tokens,
          // `input_tokens` leaves out what was read from or written to the prompt cache.
          promptTokens:
            (raw.usage.input_tokens ?? 0) + (raw.usage.cache_read_input_tokens ?? 0) + (raw.usage.cache_creation_input_tokens ?? 0),
        }
      : undefined,
  };
}

/** Anthropic Messages API (`/v1/messages`). */
export const anthropicAdapter: ProtocolAdapter = {
  async generate(req: AdapterRequest) {
    const { url, headers, body } = build(req);
    let raw = (await requestJson("POST", url, headers, body, req.signal, req.target.provider.id)) as AnthropicResponse;
    // A long search turn is returned paused: the assistant message goes back unchanged and the API carries on.
    for (let i = 0; req.nativeSearch && raw.stop_reason === "pause_turn" && Array.isArray(raw.content) && i < MAX_SEARCH_CONTINUATIONS; i++) {
      const spent = parse(raw).usage;
      if (spent) req.beforeContinuation?.(spent);
      const paused = raw.content;
      const messages = [...(body.messages as unknown[]), { role: "assistant", content: paused }];
      const next = (await requestJson("POST", url, headers, { ...body, messages }, req.signal, req.target.provider.id)) as AnthropicResponse;
      const usage = { ...raw.usage };
      for (const key of ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"] as const) {
        const count = next.usage?.[key];
        if (count !== undefined) usage[key] = (usage[key] ?? 0) + count;
      }
      raw = { ...next, usage, content: [...paused, ...(Array.isArray(next.content) ? next.content : [])] };
    }
    return parse(raw);
  },

  async stream(req, onDelta) {
    const { url, headers, body } = build(req);
    const response = await requestStream(url, headers, { ...body, stream: true }, req.signal, req.target.provider.id, req.onActivity);
    if ("json" in response) return parse(response.json as AnthropicResponse);

    // The blocks are rebuilt as the non-streaming API returns them, signed thinking blocks included.
    const blocks: AnthropicBlock[] = [];
    const partialInput = new Map<number, string>();
    const usage: AnthropicUsage = {};
    let stopReason: string | undefined;
    let started = false;
    let stopped = false;
    events: for await (const event of response.events) {
      const data = eventJson<AnthropicEvent>(event);
      if (!data) continue;
      const index = data.index ?? 0;
      switch (data.type) {
        case "message_start":
          started = true;
          Object.assign(usage, data.message?.usage);
          break;
        case "content_block_start": {
          const block: AnthropicBlock = { ...data.content_block };
          blocks[index] = block;
          if (block.type === "tool_use" && block.name) onDelta({ type: "tool_call", name: block.name });
          if (block.type === "text" && block.text) onDelta({ type: "text", text: block.text });
          break;
        }
        case "content_block_delta": {
          const block = blocks[index];
          const delta = data.delta;
          if (!block || !delta) break;
          if (delta.type === "text_delta" && delta.text) {
            block.text = (block.text ?? "") + delta.text;
            onDelta({ type: "text", text: delta.text });
          } else if (delta.type === "thinking_delta" && delta.thinking) {
            block.thinking = (block.thinking ?? "") + delta.thinking;
            onDelta({ type: "reasoning", text: delta.thinking });
          } else if (delta.type === "signature_delta" && delta.signature) {
            block.signature = (block.signature ?? "") + delta.signature;
          } else if (delta.type === "input_json_delta" && delta.partial_json) {
            partialInput.set(index, (partialInput.get(index) ?? "") + delta.partial_json);
          }
          break;
        }
        case "content_block_stop": {
          const block = blocks[index];
          const json = partialInput.get(index);
          if (block?.type === "tool_use" && json !== undefined) block.input = parseArgs(json);
          break;
        }
        case "message_delta":
          if (data.delta?.stop_reason) stopReason = data.delta.stop_reason;
          Object.assign(usage, data.usage);
          break;
        case "message_stop":
          stopped = true;
          break events;
        case "error":
          throw streamError(data.error);
      }
    }
    if (!started) throw new LlmError("Anthropic stream ended before the message started");
    if (!stopped && !stopReason) throw new LlmError("stream interrupted: the Anthropic message never finished");
    return parse({ content: blocks.filter(Boolean), stop_reason: stopReason, usage: Object.keys(usage).length ? usage : undefined });
  },

  modelsUrl(provider: Provider): string {
    if (/\/inference\/go(\/|$)/.test(provider.baseUrl)) return openAiAdapter.modelsUrl(provider);
    return joinUrl(provider.baseUrl, "v1/models?limit=1000");
  },
};
