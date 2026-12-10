import type { Provider } from "../../db/repo/providers";
import { LlmError, userPartsOf, type AdapterRequest, type LlmMessage, type LlmToolCall, type ProtocolAdapter } from "../types";
import { baseHeaders, cleanSchema, joinUrl, parseArgs, requestJson } from "./http";
import { openAiAdapter } from "./openai";

const ANTHROPIC_VERSION = "2023-06-01";

type Block =
  | { type: "text"; text: string; cache_control?: { type: "ephemeral" } }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

interface Turn {
  role: "user" | "assistant";
  content: unknown[];
}

interface AnthropicResponse {
  content?: Array<{ type?: string; text?: string; id?: string; name?: string; input?: unknown }>;
  stop_reason?: string;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
}

export function toAnthropicPayload(messages: LlmMessage[]): { system: Block[]; turns: Turn[] } {
  const system: Block[] = [];
  const turns: Turn[] = [];
  const push = (role: Turn["role"], blocks: unknown[]) => {
    if (blocks.length === 0) return;
    const last = turns[turns.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else turns.push({ role, content: [...blocks] });
  };

  for (const m of messages) {
    switch (m.role) {
      case "system":
        if (m.content) system.push({ type: "text", text: m.content });
        break;
      case "user": {
        const blocks = userPartsOf(m.content || "(empty message)").map((part) =>
          part.type === "text" ? part : {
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
        push("assistant", blocks.length ? blocks : [{ type: "text", text: "(无内容)" }]);
        break;
      }
      case "tool":
        push("user", [
          { type: "tool_result", tool_use_id: m.toolCallId, content: m.content, ...(m.isError ? { is_error: true } : {}) },
        ]);
        break;
    }
  }
  if (turns[0]?.role === "assistant") turns.unshift({ role: "user", content: [{ type: "text", text: "(对话开始)" }] });
  // Cache the stable system prefix when talking to Anthropic directly.
  const lastSystem = system[system.length - 1];
  if (lastSystem && lastSystem.type === "text") lastSystem.cache_control = { type: "ephemeral" };
  return { system, turns };
}

/** Anthropic Messages API (`/v1/messages`). */
export const anthropicAdapter: ProtocolAdapter = {
  async generate(req: AdapterRequest) {
    const { target } = req;
    const { system, turns } = toAnthropicPayload(req.messages);
    if (req.jsonMode) {
      system.push({ type: "text", text: "只输出一个合法 JSON 对象，不要输出任何其他内容。" });
    }
    const body: Record<string, unknown> = {
      model: target.modelId,
      max_tokens: target.maxTokens,
      temperature: Math.min(target.temperature, 1),
      messages: turns,
    };
    if (system.length) body.system = system;
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: cleanSchema(t.parameters, "standard"),
      }));
      body.tool_choice = { type: req.toolChoice === "none" ? "none" : "auto" };
    }

    const headers = baseHeaders(target.provider, req.sessionKey, {
      "x-api-key": target.provider.apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
    });
    const raw = (await requestJson(
      "POST",
      joinUrl(target.provider.baseUrl, "v1/messages"),
      headers,
      body,
      req.signal,
      target.provider.id,
    )) as AnthropicResponse;
    if (!Array.isArray(raw.content)) throw new LlmError("Anthropic response has no content array");

    let text = "";
    const toolCalls: LlmToolCall[] = [];
    for (const block of raw.content) {
      if (block.type === "text" && typeof block.text === "string") text += block.text;
      else if (block.type === "tool_use" && block.name) {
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
      finishReason: raw.stop_reason,
      usage: raw.usage
        ? {
            inputTokens: raw.usage.input_tokens ?? 0,
            outputTokens: raw.usage.output_tokens ?? 0,
            cachedTokens: raw.usage.cache_read_input_tokens,
            // `input_tokens` leaves out what was read from or written to the prompt cache.
            promptTokens:
              (raw.usage.input_tokens ?? 0) + (raw.usage.cache_read_input_tokens ?? 0) + (raw.usage.cache_creation_input_tokens ?? 0),
          }
        : undefined,
    };
  },

  modelsUrl(provider: Provider): string {
    if (/\/inference\/go(\/|$)/.test(provider.baseUrl)) return openAiAdapter.modelsUrl(provider);
    return joinUrl(provider.baseUrl, "v1/models");
  },
};
