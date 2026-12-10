import { documentFilename, LlmError, type LlmToolCall, type ProtocolAdapter } from "../types";
import { baseHeaders, cleanSchema, joinUrl, requestJson } from "./http";
import { openAiAdapter } from "./openai";

interface ResponsesBody {
  status?: string;
  output?: Array<{
    type: string;
    content?: Array<{ type: string; text?: string }>;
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

export const openAiResponsesAdapter: ProtocolAdapter = {
  async generate({ target, sessionKey, messages, tools, toolChoice, jsonMode, signal }) {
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
            content: typeof message.content === "string" ? message.content : message.content.map((part) =>
              part.type === "text" ? { type: "input_text", text: part.text } : part.type === "document" ? {
                type: "input_file", filename: documentFilename(part), file_data: `data:${part.mimeType};base64,${part.base64}`,
              } : {
                type: "input_image", image_url: `data:${part.mimeType};base64,${part.base64}`,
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
    if (jsonMode) body.text = { format: { type: "json_object" } };
    const headers = baseHeaders(target.provider, sessionKey, { authorization: `Bearer ${target.provider.apiKey}` });
    const raw = await requestJson("POST", joinUrl(target.provider.baseUrl, "responses"), headers, body, signal, target.provider.id) as ResponsesBody;
    if (raw?.status === "failed" || !Array.isArray(raw?.output)) {
      throw new LlmError("OpenAI Responses request failed or returned no output array");
    }

    let text = "";
    const toolCalls: LlmToolCall[] = [];
    const reasoningItems: unknown[] = [];
    for (const item of raw.output) {
      if (item.type === "message") {
        for (const part of item.content ?? []) {
          if (part.type === "output_text" && typeof part.text === "string") text += part.text;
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
      finishReason: raw.status,
      usage: raw.usage ? {
        inputTokens: raw.usage.input_tokens ?? 0,
        outputTokens: raw.usage.output_tokens ?? 0,
        cachedTokens: raw.usage.input_tokens_details?.cached_tokens,
      } : undefined,
    };
  },
  modelsUrl: openAiAdapter.modelsUrl,
};
