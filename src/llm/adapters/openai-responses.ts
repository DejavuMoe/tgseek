import { withOpenAiVideo } from "../openai-files";
import { MAX_AUDIO_BYTES } from "../media";
import { mediaNote, documentFilename, type LlmAudioMime, LlmError, uniqueCitations, type AdapterRequest, type LlmCitation, type LlmGenerateResult, type LlmToolCall, type ProtocolAdapter } from "../types";
import { baseHeaders, type MeteredRequest, responseItems, cleanSchema, eventJson, joinUrl, requestJson, requestStream, strictJsonSchema, streamError } from "./http";
import { openAiAdapter } from "./openai";

interface ResponsesBody {
  status?: string;
  incomplete_details?: { reason?: string };
  output?: Array<{
    type: string;
    content?: Array<{ type: string; text?: string; annotations?: Array<{ type?: string; url?: string; title?: string }> }>;
    call_id?: string;
    name?: string;
    arguments?: string;
  }>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    input_tokens_details?: { cached_tokens?: number };
  };
}

interface ResponsesEvent {
  type?: string;
  delta?: string;
  item?: { type?: string; name?: string };
  response?: ResponsesBody & { error?: unknown };
  error?: unknown;
  message?: string;
}

export function responsesAudioFormat(mime: LlmAudioMime, baseUrl: string): string | undefined {
  const format = mime === "audio/mpeg" ? "mp3" : mime.slice(6);
  if (["wav", "mp3", "ogg"].includes(format)) return format;
  if (new URL(baseUrl).hostname === "api.openai.com" && (format === "mp4" || format === "webm")) return format;
}

function build({ target, caps, sessionKey, messages, tools, toolChoice, jsonMode, nativeSearch, reasoningEffort, jsonSchema, cacheKey }: AdapterRequest, fileId?: string): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  // OpenAI's hosted protocol uses data URLs and video references. Compatible gateways also use nested audio and input_file.
  const hosted = new URL(target.provider.baseUrl).hostname === "api.openai.com";
  const instructions: string[] = [];
  const input: unknown[] = [];
  for (const message of messages) {
    switch (message.role) {
      case "system":
        instructions.push(message.content);
        break;
      case "user":
        input.push({
          role: "user",
          content: typeof message.content === "string" ? message.content : message.content.map((part) => {
            if (part.type === "video") {
              if (!fileId || part.fileId !== fileId) return { type: "input_text", text: mediaNote(part).text };
              return hosted ? { type: "input_video_reference", execution: "server", file_id: fileId } : { type: "input_file", file_id: fileId };
            }
            if (part.type === "audio") {
              const format = responsesAudioFormat(part.mimeType, target.provider.baseUrl);
              if (!caps?.audioIn || !format || !part.base64 || Buffer.byteLength(part.base64, "base64") > MAX_AUDIO_BYTES) {
                return { type: "input_text", text: mediaNote(part).text };
              }
              return hosted ? { type: "input_audio", audio_url: `data:${part.mimeType};base64,${part.base64}` }
                : { type: "input_audio", input_audio: { data: part.base64, format } };
            }
            if (part.type === "text") return { type: "input_text", text: part.text };
            if (part.type === "document") return {
              type: "input_file", filename: documentFilename(part), file_data: `data:${part.mimeType};base64,${part.base64}`,
            };
            return { type: "input_image", image_url: `data:${part.mimeType};base64,${part.base64}` };
          }),
        });
        break;
      case "assistant":
        input.push(...(message.providerData?.reasoningItems ?? []));
        if (message.content) input.push({ role: "assistant", content: message.content });
        for (const call of message.toolCalls ?? []) {
          input.push({ type: "function_call", call_id: call.id, name: call.name, arguments: call.argumentsJson || "{}" });
        }
        break;
      case "tool":
        input.push({ type: "function_call_output", call_id: message.toolCallId, output: message.content });
        break;
    }
  }
  const body: Record<string, unknown> = {
    model: target.modelId,
    input,
    max_output_tokens: target.maxTokens,
    store: false,
    include: ["reasoning.encrypted_content"],
  };
  if (instructions.length) body.instructions = instructions.join("\n\n");
  if (tools?.length) {
    body.tools = tools.map(({ name, description, parameters }) => ({
      type: "function", name, description, parameters: cleanSchema(parameters, "standard"), strict: false,
    }));
    body.tool_choice = toolChoice ?? "auto";
  }
  if (nativeSearch) {
    body.tools = [
      ...((body.tools as unknown[] | undefined) ?? []),
      { type: "web_search", ...(nativeSearch.site ? { filters: { allowed_domains: [nativeSearch.site] } } : {}) },
    ];
    body.max_tool_calls = nativeSearch.maxUses;
    body.tool_choice ??= "auto";
  }
  if (fileId) body.tools = [...((body.tools as unknown[] | undefined) ?? []), { type: "video_read", execution: "server" }];
  const format = jsonSchema ? strictJsonSchema(jsonSchema.schema, true) : null;
  if (format) body.text = { format: { type: "json_schema", name: jsonSchema?.name ?? "answer", schema: format, strict: true } };
  else if (jsonMode) body.text = { format: { type: "json_object" } };
  if (reasoningEffort) body.reasoning = { effort: reasoningEffort === "off" ? "low" : reasoningEffort };
  if (cacheKey) body.prompt_cache_key = cacheKey;
  const headers = baseHeaders(target.provider, sessionKey, { authorization: `Bearer ${target.provider.apiKey}` });
  return { url: joinUrl(target.provider.baseUrl, "responses"), headers, body };
}

function usageOf(usage: ResponsesBody["usage"]) {
  return usage ? {
    inputTokens: usage.input_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
    cachedTokens: usage.input_tokens_details?.cached_tokens,
  } : undefined;
}

function parse(raw: ResponsesBody | null | undefined): Omit<LlmGenerateResult, "latencyMs"> {
  if (raw?.status === "failed" || !Array.isArray(raw?.output)) {
    throw new LlmError("OpenAI Responses request failed or returned no output array");
  }

  let text = "";
  const toolCalls: LlmToolCall[] = [];
  const reasoningItems: unknown[] = [];
  const citations: LlmCitation[] = [];
  for (const item of responseItems(raw.output)) {
    if (item.type === "message") {
      for (const part of responseItems(item.content)) {
        if (part.type !== "output_text" || typeof part.text !== "string") continue;
        text += part.text;
        for (const a of responseItems(part.annotations)) {
          if (a.type === "url_citation" && a.url) citations.push({ url: a.url, title: a.title ?? "" });
        }
      }
    } else if (item.type === "function_call" && item.call_id && item.name) {
      toolCalls.push({ id: item.call_id, name: item.name, argumentsJson: item.arguments ?? "{}" });
    } else if (item.type === "reasoning") {
      reasoningItems.push(item);
    }
  }
  return {
    text,
    toolCalls,
    providerData: reasoningItems.length ? { reasoningItems } : undefined,
    finishReason: raw.status === "incomplete" && raw.incomplete_details?.reason === "max_output_tokens" ? "length" : raw.status,
    ...(citations.length ? { citations: uniqueCitations(citations) } : {}),
    usage: usageOf(raw.usage),
  };
}

/** OpenAI Responses API (`/responses`). */
export const openAiResponsesAdapter: ProtocolAdapter = {
  async generate(req) {
    return withOpenAiVideo(req, async (prepared, id) => {
      const { url, headers, body } = build(prepared, id);
      return parse(await requestJson("POST", url, headers, body, req.signal, req.target.provider.id) as ResponsesBody);
    });
  },

  async stream(req: MeteredRequest, onDelta) {
    return withOpenAiVideo(req, (prepared, id) => streamResponse(req, onDelta, build(prepared, id)));
  },

  modelsUrl: openAiAdapter.modelsUrl,
};

async function streamResponse(req: MeteredRequest, onDelta: Parameters<ProtocolAdapter["stream"]>[1], { url, headers, body }: ReturnType<typeof build>) {
  const response = await requestStream(url, headers, { ...body, stream: true }, req.signal, req.target.provider.id, req.onActivity);
  if ("json" in response) return parse(response.json as ResponsesBody);

  // The closing event carries the whole response, so the deltas only feed the preview.
  let final: ResponsesBody | undefined;
  for await (const event of response.events) {
    const data = eventJson<ResponsesEvent>(event);
    if (!data) continue;
    if (data.response?.usage) req.onUsage?.(usageOf(data.response.usage)!);
    const type = data.type ?? event.event;
    if (type === "response.output_text.delta" && data.delta) onDelta({ type: "text", text: data.delta });
    else if ((type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") && data.delta) {
      onDelta({ type: "reasoning", text: data.delta });
    } else if (type === "response.output_item.added" && data.item?.type === "function_call" && data.item.name) {
      onDelta({ type: "tool_call", name: data.item.name });
    } else if (type === "response.completed" || type === "response.incomplete") {
      final = data.response;
      break;
    } else if (type === "response.failed") {
      throw streamError(data.response?.error ?? "the response failed");
    } else if (type === "error") {
      throw streamError(data.error ?? data.message ?? data);
    }
  }
  if (!final) throw new LlmError("stream interrupted: the OpenAI response never completed");
  return parse(final);
}
