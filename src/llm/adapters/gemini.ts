import type { Provider } from "../../db/repo/providers";
import { LlmError, userPartsOf, type AdapterRequest, type LlmMessage, type LlmToolCall, type ProtocolAdapter } from "../types";
import { baseHeaders, cleanSchema, joinUrl, parseArgs, requestJson } from "./http";
import { openAiAdapter } from "./openai";

type Part =
  | { text: string; thought?: boolean; thoughtSignature?: string }
  | { inlineData: { mimeType: string; data: string } }
  | { functionCall: { name: string; args: Record<string, unknown>; id?: string }; thoughtSignature?: string }
  | { functionResponse: { name: string; response: Record<string, unknown>; id?: string } };

interface Content {
  role: "user" | "model";
  parts: Part[];
}

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
        thought?: boolean;
        thoughtSignature?: string;
        functionCall?: { name?: string; args?: Record<string, unknown>; id?: string };
      }>;
    };
    finishReason?: string;
  }>;
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; cachedContentTokenCount?: number };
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
        const parts = userPartsOf(m.content || "(empty message)").map((part) =>
          part.type === "text" ? { text: part.text } : {
            inlineData: { mimeType: part.mimeType, data: part.base64 },
          });
        push("user", parts.length ? parts : [{ text: "(empty message)" }]);
        break;
      }
      case "assistant": {
        const parts: Part[] = [];
        if (m.content) parts.push({ text: m.content });
        for (const tc of m.toolCalls ?? []) {
          const sig = tc.providerData?.thoughtSignature;
          parts.push({
            functionCall: { name: tc.name, args: parseArgs(tc.argumentsJson), id: tc.id },
            ...(typeof sig === "string" ? { thoughtSignature: sig } : {}),
          });
        }
        push("model", parts.length ? parts : [{ text: "(无内容)" }]);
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
  if (contents[0]?.role === "model") contents.unshift({ role: "user", parts: [{ text: "(对话开始)" }] });
  return { system: system.join("\n\n"), contents };
}

/** Google Gemini `generateContent`. */
export const geminiAdapter: ProtocolAdapter = {
  async generate(req: AdapterRequest) {
    const { target } = req;
    const { system, contents } = toGeminiPayload(req.messages);
    const generationConfig: Record<string, unknown> = {
      temperature: target.temperature,
      maxOutputTokens: target.maxTokens,
    };
    if (req.jsonMode) generationConfig.responseMimeType = "application/json";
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

    const model = target.modelId.replace(/^models\//, "");
    const headers = baseHeaders(target.provider, req.sessionKey, { "x-goog-api-key": target.provider.apiKey });
    const raw = (await requestJson(
      "POST",
      joinUrl(target.provider.baseUrl, `models/${encodeURIComponent(model)}:generateContent`),
      headers,
      body,
      req.signal,
      target.provider.id,
    )) as GeminiResponse;

    const candidate = raw.candidates?.[0];
    if (!candidate) {
      throw new LlmError(`Gemini returned no candidates (${raw.promptFeedback?.blockReason ?? "unknown reason"})`);
    }
    let text = "";
    const toolCalls: LlmToolCall[] = [];
    for (const part of candidate.content?.parts ?? []) {
      if (part.thought) continue;
      if (part.functionCall?.name) {
        toolCalls.push({
          id: part.functionCall.id || `fc_${toolCalls.length}_${Date.now().toString(36)}`,
          name: part.functionCall.name,
          argumentsJson: JSON.stringify(part.functionCall.args ?? {}),
          ...(part.thoughtSignature ? { providerData: { thoughtSignature: part.thoughtSignature } } : {}),
        });
      } else if (typeof part.text === "string") {
        text += part.text;
      }
    }
    return {
      text,
      toolCalls,
      finishReason: candidate.finishReason,
      usage: raw.usageMetadata
        ? {
            inputTokens: raw.usageMetadata.promptTokenCount ?? 0,
            outputTokens: raw.usageMetadata.candidatesTokenCount ?? 0,
            cachedTokens: raw.usageMetadata.cachedContentTokenCount,
          }
        : undefined,
    };
  },

  modelsUrl(provider: Provider): string {
    if (/\/inference\/go(\/|$)/.test(provider.baseUrl)) return openAiAdapter.modelsUrl(provider);
    return joinUrl(provider.baseUrl, "models");
  },
};
