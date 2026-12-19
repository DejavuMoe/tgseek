import type { Provider } from "../../db/repo/providers";
import { applyChatSearch, chatSearchCitations, guessChatSearchDialects, isChatSearchDialect } from "../search-dialects";
import { mediaNote, documentFilename, LlmError, uniqueCitations, type AdapterRequest, type LlmGenerateResult, type LlmMessage, type LlmToolCall, type ProtocolAdapter } from "../types";
import { baseHeaders, type MeteredRequest, responseItems, cleanSchema, eventJson, joinUrl, requestJson, requestStream, strictJsonSchema, streamError } from "./http";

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
            part.type === "audio" || part.type === "video" ? mediaNote(part) : part.type === "text" ? part : part.type === "document" ? {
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
  return responseItems(content)
    .filter((p) => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("");
}

interface OpenAiChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: OpenAiResponse["usage"] | null;
  error?: unknown;
}

function build(req: AdapterRequest): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const { target } = req;
  const reasoningModel = /^(?:o[134]|gpt-[5-9])(?:[-./]|$)/i.test(target.modelId) ||
    /^openai\/(?:o[134]|gpt-[5-9])/i.test(target.modelId);
  const body: Record<string, unknown> = {
    model: target.modelId,
    messages: toOpenAiMessages(req.messages),
    ...(reasoningModel ? { max_completion_tokens: target.maxTokens } : { max_tokens: target.maxTokens }),
    // Reasoning models answer with fixed sampling.
    ...(reasoningModel || req.caps?.fixedSampling ? {} : { temperature: target.temperature }),
  };
  // No protocol-wide way to ask for no reasoning at all: the lowest effort every model takes is used.
  if (req.reasoningEffort) body.reasoning_effort = req.reasoningEffort === "off" ? "low" : req.reasoningEffort;
  if (req.cacheKey) body.prompt_cache_key = req.cacheKey;
  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: cleanSchema(t.parameters, "standard") },
    }));
    body.tool_choice = req.toolChoice ?? "auto";
  }
  // The provider's own search, in the way this provider takes it.
  if (req.nativeSearch) {
    const dialect = isChatSearchDialect(req.nativeSearch.dialect) ? req.nativeSearch.dialect : guessChatSearchDialects(target.provider.baseUrl, target.modelId)[0]!;
    applyChatSearch(body, dialect, req.nativeSearch.maxUses);
  }
  const format = req.jsonSchema ? strictJsonSchema(req.jsonSchema.schema, true) : null;
  if (format) body.response_format = { type: "json_schema", json_schema: { name: req.jsonSchema?.name ?? "answer", schema: format, strict: true } };
  else if (req.jsonMode) body.response_format = { type: "json_object" };

  const headers = baseHeaders(target.provider, req.sessionKey, {
    authorization: `Bearer ${target.provider.apiKey}`,
  });
  return { url: joinUrl(target.provider.baseUrl, "chat/completions"), headers, body };
}

function usageOf(usage: OpenAiResponse["usage"]) {
  return usage ? {
    inputTokens: usage.prompt_tokens ?? 0,
    outputTokens: usage.completion_tokens ?? 0,
    cachedTokens: usage.prompt_tokens_details?.cached_tokens,
  } : undefined;
}

function parse(raw: OpenAiResponse, searched = false): Omit<LlmGenerateResult, "latencyMs"> {
  const choice = responseItems(raw.choices)[0];
  const citations = searched ? uniqueCitations(chatSearchCitations(raw)) : [];
  if (!choice?.message || typeof choice.message !== "object" || Array.isArray(choice.message)) throw new LlmError("OpenAI response has no choices[0].message");
  const toolCalls: LlmToolCall[] = responseItems(choice.message.tool_calls)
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
    usage: usageOf(raw.usage),
    ...(citations.length ? { citations } : {}),
  };
}

/** OpenAI Chat Completions; also the default wire format for OpenCode Go. */
export const openAiAdapter: ProtocolAdapter = {
  async generate(req: AdapterRequest) {
    const { url, headers, body } = build(req);
    return parse((await requestJson("POST", url, headers, body, req.signal, req.target.provider.id)) as OpenAiResponse, !!req.nativeSearch);
  },

  async stream(req: MeteredRequest, onDelta) {
    const { url, headers, body } = build(req);
    const response = await requestStream(
      url,
      headers,
      { ...body, stream: true, stream_options: { include_usage: true } },
      req.signal,
      req.target.provider.id,
      req.onActivity,
    );
    if ("json" in response) return parse(response.json as OpenAiResponse);

    let text = "";
    let reasoning = "";
    let finishReason: string | undefined;
    let usage: OpenAiResponse["usage"];
    let seen = false;
    let done = false;
    const calls = new Map<number, { id: string; name: string; args: string }>();
    for await (const event of response.events) {
      if (event.data === "[DONE]") {
        done = true;
        break;
      }
      const chunk = eventJson<OpenAiChunk>(event);
      if (!chunk) continue;
      if (chunk.usage) {
        usage = chunk.usage;
        req.onUsage?.(usageOf(usage)!);
      }
      if (chunk.error) throw streamError(chunk.error);
      const choice = responseItems(chunk.choices)[0];
      if (!choice) continue;
      seen = true;
      const delta = choice.delta ?? {};
      const thought = delta.reasoning_content ?? delta.reasoning;
      if (thought) {
        reasoning += thought;
        onDelta({ type: "reasoning", text: thought });
      }
      if (delta.content) {
        text += delta.content;
        onDelta({ type: "text", text: delta.content });
      }
      for (const part of responseItems(delta.tool_calls)) {
        let index = part.index;
        if (index === undefined && part.id) index = [...calls].find(([, call]) => call.id === part.id)?.[0];
        if (index === undefined) {
          if (part.function?.name) {
            index = calls.size;
            while (calls.has(index)) index++;
          } else {
            if (part.id || calls.size !== 1) throw new LlmError("stream interrupted: ambiguous tool call");
            index = calls.keys().next().value!;
          }
        }
        let call = calls.get(index);
        if (!call) {
          call = { id: "", name: "", args: "" };
          calls.set(index, call);
        }
        if (part.id) call.id = part.id;
        if (part.function?.name) {
          const started = !call.name;
          call.name += part.function.name;
          if (started) onDelta({ type: "tool_call", name: call.name });
        }
        if (part.function?.arguments) call.args += part.function.arguments;
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    }
    if ([...calls.values()].some(call => !call.name)) throw new LlmError("stream interrupted: unnamed tool call");
    if (!seen) throw new LlmError("OpenAI stream ended without a choice");
    // A stream that just stops is a cut connection, not a short answer.
    if (!done && !finishReason) throw new LlmError("stream interrupted: the OpenAI answer never finished");
    return parse({
      choices: [{
        message: {
          content: text,
          reasoning_content: reasoning || undefined,
          tool_calls: [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => ({
            id: call.id || undefined,
            type: "function",
            function: { name: call.name, arguments: call.args || "{}" },
          })),
        },
        finish_reason: finishReason,
      }],
      usage,
    });
  },

  modelsUrl(provider: Provider): string {
    // OpenCode Go lists models at <origin>/inference/go/v1/models regardless of protocol.
    const go = provider.baseUrl.match(/^(.*\/inference\/go)(?:\/|$)/);
    if (go?.[1]) return `${go[1]}/v1/models`;
    return joinUrl(provider.baseUrl, "models");
  },
};
