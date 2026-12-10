import type { Provider } from "../../db/repo/providers";
import { documentFilename, LlmError, type AdapterRequest, type LlmMessage, type LlmToolCall, type ProtocolAdapter } from "../types";
import { baseHeaders, cleanSchema, joinUrl, requestJson } from "./http";

interface OpenAiToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAiResponse {
  choices?: Array<{
    message?: {
      content?: string | Array<{ type?: string; text?: string }> | null;
      tool_calls?: OpenAiToolCall[];
      reasoning_content?: string;
      reasoning?: string;
    };
    finish_reason?: string;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

function toOpenAiMessages(messages: LlmMessage[]): unknown[] {
  return messages.map((m) => {
    switch (m.role) {
      case "system":
        return { role: m.role, content: m.content };
      case "user":
        return {
          role: "user",
          content: typeof m.content === "string" ? m.content : m.content.map((part) =>
            part.type === "text" ? part : part.type === "document" ? {
              type: "file", file: { filename: documentFilename(part), file_data: `data:${part.mimeType};base64,${part.base64}` },
            } : {
              type: "image_url", image_url: { url: `data:${part.mimeType};base64,${part.base64}` },
            }),
        };
      case "assistant": {
        const msg: Record<string, unknown> = { role: "assistant", content: m.content || null };
        if (m.toolCalls?.length) {
          msg.tool_calls = m.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: tc.argumentsJson || "{}" },
          }));
        }
        // Thinking models (Kimi, DeepSeek, GLM...) reject tool-loop turns without their reasoning.
        if (m.reasoning) msg.reasoning_content = m.reasoning;
        return msg;
      }
      case "tool":
        return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
    }
  });
}

function textOf(content: string | Array<{ type?: string; text?: string }> | null | undefined): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  return content
    .filter((p) => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("");
}

/** OpenAI Chat Completions; also the default wire format for OpenCode Go. */
export const openAiAdapter: ProtocolAdapter = {
  async generate(req: AdapterRequest) {
    const { target } = req;
    const reasoningModel = /^(o1|o3|o4|gpt-5)([-./]|$)/i.test(target.modelId) ||
      /^openai\/(o1|o3|o4|gpt-5)/i.test(target.modelId);
    const body: Record<string, unknown> = {
      model: target.modelId,
      messages: toOpenAiMessages(req.messages),
      ...(reasoningModel
        ? { max_completion_tokens: target.maxTokens }
        : { max_tokens: target.maxTokens, temperature: target.temperature }),
    };
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: cleanSchema(t.parameters, "standard") },
      }));
      body.tool_choice = req.toolChoice ?? "auto";
    }
    if (req.jsonMode) body.response_format = { type: "json_object" };

    const headers = baseHeaders(target.provider, req.sessionKey, {
      authorization: `Bearer ${target.provider.apiKey}`,
    });
    const raw = (await requestJson(
      "POST",
      joinUrl(target.provider.baseUrl, "chat/completions"),
      headers,
      body,
      req.signal,
      target.provider.id,
    )) as OpenAiResponse;

    const choice = raw.choices?.[0];
    if (!choice?.message) throw new LlmError("OpenAI response has no choices[0].message");
    const toolCalls: LlmToolCall[] = (choice.message.tool_calls ?? [])
      .filter((tc) => tc.function?.name)
      .map((tc, i) => ({
        id: tc.id || `call_${i}_${Date.now().toString(36)}`,
        name: tc.function?.name ?? "",
        argumentsJson: tc.function?.arguments ?? "{}",
      }));
    const reasoning = choice.message.reasoning_content ?? choice.message.reasoning;
    return {
      text: textOf(choice.message.content),
      toolCalls,
      reasoning: reasoning || undefined,
      finishReason: choice.finish_reason,
      usage: raw.usage
        ? {
            inputTokens: raw.usage.prompt_tokens ?? 0,
            outputTokens: raw.usage.completion_tokens ?? 0,
            cachedTokens: raw.usage.prompt_tokens_details?.cached_tokens,
          }
        : undefined,
    };
  },

  modelsUrl(provider: Provider): string {
    // OpenCode Go lists models at <origin>/inference/go/v1/models regardless of protocol.
    const go = provider.baseUrl.match(/^(.*\/inference\/go)(?:\/|$)/);
    if (go?.[1]) return `${go[1]}/v1/models`;
    return joinUrl(provider.baseUrl, "models");
  },
};
