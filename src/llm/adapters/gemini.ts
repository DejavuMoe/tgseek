import type { Provider } from "../../db/repo/providers";
import { mediaNote, LlmError, uniqueCitations, userPartsOf, type AdapterRequest, type LlmGenerateResult, type LlmMessage, type LlmToolCall, type ProtocolAdapter } from "../types";
import { baseHeaders, type MeteredRequest, responseItems, cleanSchema, eventJson, joinUrl, parseArgs, requestJson, requestStream, streamError } from "./http";
import { openAiAdapter } from "./openai";

type Part =
  | { text: string; thought?: boolean; thoughtSignature?: string }
  | { inlineData: { mimeType: string; data: string }; thoughtSignature?: string }
  | { fileData: { mimeType: string; fileUri: string } }
  | { functionCall: { name: string; args: Record<string, unknown>; id?: string }; thoughtSignature?: string }
  | { functionResponse: { name: string; response: Record<string, unknown>; id?: string } };

interface Content {
  role: "user" | "model";
  parts: Part[];
}

interface GeminiPart {
  inlineData?: { mimeType: string; data: string };
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { name?: string; args?: Record<string, unknown>; id?: string };
}

interface GeminiResponse {
  candidates?: Array<{
    content?: { parts?: GeminiPart[] };
    finishReason?: string;
    groundingMetadata?: {
      groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
      groundingSupports?: Array<{ segment?: { text?: string }; groundingChunkIndices?: number[] }>;
    };
  }>;
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; cachedContentTokenCount?: number };
  error?: unknown;
}

function toolResponseObject(content: string, isError: boolean | undefined): Record<string, unknown> {
  let value: unknown = content;
  try {
    value = JSON.parse(content);
  } catch {
    // keep plain text
  }
  return isError ? { error: value } : { result: value };
}

export function toGeminiPayload(messages: LlmMessage[]): { system: string; contents: Content[] } {
  const system: string[] = [];
  const contents: Content[] = [];
  const push = (role: Content["role"], parts: Part[]) => {
    if (parts.length === 0) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts: [...parts] });
  };
  for (const m of messages) {
    switch (m.role) {
      case "system":
        system.push(m.content);
        break;
      case "user": {
        const parts = userPartsOf(m.content || "(empty message)").map((part): Part => {
          if (part.type === "text") return { text: part.text };
          if (part.type === "video" && part.fileUri) return { fileData: { mimeType: part.mimeType, fileUri: part.fileUri } };
          if (!part.base64) return { text: part.type === "video" ? mediaNote(part).text : "(empty attachment)" };
          return { inlineData: { mimeType: part.mimeType, data: part.base64 } };
        });
        push("user", parts.length ? parts : [{ text: "(empty message)" }]);
        break;
      }
      case "assistant": {
        // A signature belongs to one exact part, including its position relative to tool calls.
        if (m.providerBlocks?.length) {
          push("model", m.providerBlocks as Part[]);
          break;
        }
        const parts: Part[] = [];
        if (m.content) parts.push({ text: m.content });
        for (const tc of m.toolCalls ?? []) {
          const sig = tc.providerData?.thoughtSignature;
          parts.push({
            functionCall: { name: tc.name, args: parseArgs(tc.argumentsJson), id: tc.id },
            ...(typeof sig === "string" ? { thoughtSignature: sig } : {}),
          });
        }
        push("model", parts.length ? parts : [{ text: "(no content)" }]);
        break;
      }
      case "tool":
        push("user", [
          {
            functionResponse: {
              name: m.toolName,
              id: m.toolCallId,
              response: toolResponseObject(m.content, m.isError),
            },
          },
        ]);
        break;
    }
  }
  if (contents[0]?.role === "model") contents.unshift({ role: "user", parts: [{ text: "(conversation start)" }] });
  return { system: system.join("\n\n"), contents };
}

/** Token budgets the 2.5 models take in place of a level. */
const THINKING_BUDGETS = { low: 1024, medium: 8192, high: 24_576 } as const;

/**
 * Gemini 3 and later take a thinking level; the 2.5 models a token budget,
 * where 0 switches thinking off (the Pro model cannot: it gets its smallest).
 */
function thinkingConfig(modelId: string, effort: NonNullable<AdapterRequest["reasoningEffort"]>): Record<string, unknown> {
  const model = modelId.toLowerCase().split("/").at(-1) ?? "";
  if (/^gemini-2\.5/.test(model)) {
    return { thinkingBudget: effort === "off" ? (model.includes("pro") ? 128 : 0) : THINKING_BUDGETS[effort] };
  }
  return { thinkingLevel: effort === "off" ? "LOW" : effort.toUpperCase() };
}

function build(req: AdapterRequest, method: "generateContent" | "streamGenerateContent"): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const { target } = req;
  const { system, contents } = toGeminiPayload(req.messages);
  const generationConfig: Record<string, unknown> = {
    temperature: target.temperature,
    maxOutputTokens: target.maxTokens,
  };
  if (req.jsonMode) generationConfig.responseMimeType = "application/json";
  if (req.jsonSchema) generationConfig.responseJsonSchema = cleanSchema(req.jsonSchema.schema, "standard");
  if (req.reasoningEffort) generationConfig.thinkingConfig = thinkingConfig(target.modelId, req.reasoningEffort);
  const body: Record<string, unknown> = { contents, generationConfig };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (req.tools?.length) {
    body.tools = [
      {
        functionDeclarations: req.tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: cleanSchema(t.parameters, "gemini"),
        })),
      },
    ];
    body.toolConfig = { functionCallingConfig: { mode: req.toolChoice === "none" ? "NONE" : "AUTO" } };
  }
  // Grounding with Google Search has no per-request limit or domain filter; a site restriction goes into the query.
  if (req.nativeSearch) body.tools = [...((body.tools as unknown[] | undefined) ?? []), { googleSearch: {} }];

  const model = target.modelId.replace(/^models\//, "");
  const headers = baseHeaders(target.provider, req.sessionKey, { "x-goog-api-key": target.provider.apiKey });
  const url = joinUrl(target.provider.baseUrl, `models/${encodeURIComponent(model)}:${method}`) + (method === "streamGenerateContent" ? "?alt=sse" : "");
  return { url, headers, body };
}

function usageOf(usage: GeminiResponse["usageMetadata"]) {
  return usage ? {
    inputTokens: usage.promptTokenCount ?? 0,
    outputTokens: usage.candidatesTokenCount ?? 0,
    cachedTokens: usage.cachedContentTokenCount,
  } : undefined;
}

function parse(raw: GeminiResponse): Omit<LlmGenerateResult, "latencyMs"> {
  const candidate = responseItems(raw.candidates)[0];
  if (!candidate) {
    throw new LlmError(`Gemini returned no candidates (${raw.promptFeedback?.blockReason ?? "unknown reason"})`);
  }
  let text = "";
  const toolCalls: LlmToolCall[] = [];
  const blocks: Part[] = [];
  for (const part of responseItems(candidate.content?.parts)) {
    const signature = typeof part.thoughtSignature === "string" ? { thoughtSignature: part.thoughtSignature } : {};
    if (part.thought && !signature.thoughtSignature) continue;
    if (part.functionCall?.name) {
      toolCalls.push({
        id: part.functionCall.id || `fc_${toolCalls.length}_${Date.now().toString(36)}`,
        name: part.functionCall.name,
        argumentsJson: JSON.stringify(part.functionCall.args ?? {}),
        ...(part.thoughtSignature ? { providerData: { thoughtSignature: part.thoughtSignature } } : {}),
      });
      const call = toolCalls.at(-1)!;
      blocks.push({ functionCall: { name: call.name, args: part.functionCall.args ?? {}, id: call.id }, ...signature });
    } else if (typeof part.text === "string") {
      if (!part.thought) text += part.text;
      blocks.push({ text: part.text, ...(part.thought ? { thought: true } : {}), ...signature });
    } else if (part.inlineData && typeof part.inlineData.data === "string" && typeof part.inlineData.mimeType === "string") {
      blocks.push({ inlineData: { mimeType: part.inlineData.mimeType, data: part.inlineData.data }, ...signature });
    }
  }
  // The passage a source supports is the nearest thing to a snippet that grounding gives.
  const chunks = responseItems(candidate.groundingMetadata?.groundingChunks);
  const snippets = new Map<number, string>();
  for (const support of responseItems(candidate.groundingMetadata?.groundingSupports)) {
    if (support.groundingChunkIndices != null && !Array.isArray(support.groundingChunkIndices)) throw new LlmError("malformed Gemini grounding indices");
    for (const index of support.groundingChunkIndices ?? []) {
      if (support.segment?.text && !snippets.has(index)) snippets.set(index, support.segment.text);
    }
  }
  const citations = uniqueCitations(chunks.flatMap((chunk, index) =>
    chunk.web?.uri ? [{ url: chunk.web.uri, title: chunk.web.title ?? "", snippet: snippets.get(index) }] : []));
  return {
    text,
    toolCalls,
    ...(blocks.some(b => "inlineData" in b || ("text" in b && b.thoughtSignature)) ? { providerBlocks: blocks } : {}),
    finishReason: candidate.finishReason === "MAX_TOKENS" ? "length" : candidate.finishReason,
    ...(citations.length ? { citations } : {}),
    usage: usageOf(raw.usageMetadata),
  };
}

/** Google Gemini `generateContent`. */
export const geminiAdapter: ProtocolAdapter = {
  async generate(req: AdapterRequest) {
    const { url, headers, body } = build(req, "generateContent");
    return parse((await requestJson("POST", url, headers, body, req.signal, req.target.provider.id)) as GeminiResponse);
  },

  async stream(req: MeteredRequest, onDelta) {
    const { url, headers, body } = build(req, "streamGenerateContent");
    const response = await requestStream(url, headers, body, req.signal, req.target.provider.id, req.onActivity);
    if ("json" in response) {
      // Without `alt=sse` support a gateway answers with the array form of the stream.
      const json = response.json;
      return parse(Array.isArray(json) ? merge(json as GeminiResponse[]) : (json as GeminiResponse));
    }
    const chunks: GeminiResponse[] = [];
    for await (const event of response.events) {
      const chunk = eventJson<GeminiResponse>(event);
      if (!chunk) continue;
      if (chunk.usageMetadata) req.onUsage?.(usageOf(chunk.usageMetadata)!);
      if (chunk.error) throw streamError(chunk.error);
      chunks.push(chunk);
      for (const part of responseItems(responseItems(chunk.candidates)[0]?.content?.parts)) {
        if (part.functionCall?.name) onDelta({ type: "tool_call", name: part.functionCall.name });
        else if (typeof part.text === "string" && part.text) onDelta({ type: part.thought ? "reasoning" : "text", text: part.text });
      }
    }
    if (chunks.length === 0) throw new LlmError("Gemini stream ended without a chunk");
    const merged = merge(chunks);
    if (merged.candidates?.length && !merged.candidates[0]?.finishReason) throw new LlmError("stream interrupted: the Gemini answer never finished");
    return parse(merged);
  },

  modelsUrl(provider: Provider): string {
    if (/\/inference\/go(\/|$)/.test(provider.baseUrl)) return openAiAdapter.modelsUrl(provider);
    return joinUrl(provider.baseUrl, "models?pageSize=1000");
  },
};

/** One response from the chunks of a stream: parts in order, the last finish reason and usage. */
function merge(chunks: GeminiResponse[]): GeminiResponse {
  const parts: GeminiPart[] = [];
  let finishReason: string | undefined;
  let usageMetadata: GeminiResponse["usageMetadata"];
  let promptFeedback: GeminiResponse["promptFeedback"];
  let sawCandidate = false;
  for (const chunk of chunks) {
    if (chunk.usageMetadata) usageMetadata = chunk.usageMetadata;
    if (chunk.promptFeedback) promptFeedback = chunk.promptFeedback;
    const candidate = chunk.candidates?.[0];
    if (!candidate) continue;
    sawCandidate = true;
    if (candidate.finishReason) finishReason = candidate.finishReason;
    for (const part of responseItems(candidate.content?.parts)) parts.push(part);
  }
  return {
    candidates: sawCandidate ? [{ content: { parts }, finishReason }] : undefined,
    promptFeedback,
    usageMetadata,
  };
}
