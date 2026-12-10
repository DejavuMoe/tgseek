import type { ModelSlot, ModelSlotName, Provider } from "../db/repo/providers";

export type { ModelSlotName, MultimodalSlotName } from "../db/repo/providers";

export interface LlmToolCall {
  id: string;
  name: string;
  argumentsJson: string;
  /**
   * Opaque provider data that must be echoed back on the next turn
   * (e.g. Gemini `thoughtSignature`). Never shown to users.
   */
  providerData?: Record<string, unknown>;
}

export type LlmImageMime = "image/jpeg" | "image/png" | "image/webp" | "image/gif";
export type LlmTextPart = { type: "text"; text: string };
export type LlmImagePart = { type: "image"; mimeType: LlmImageMime; base64: string };
export type LlmContentPart = LlmTextPart | LlmImagePart;

export function userPartsOf(content: string | LlmContentPart[]): LlmContentPart[] {
  return typeof content === "string" ? [{ type: "text", text: content }] : content;
}

export function messageTextOf(content: string | LlmContentPart[]): string {
  if (typeof content === "string") return content;
  return content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
}

export type LlmMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | LlmContentPart[]; toolImages?: true }
  | {
      role: "assistant";
      content: string;
      toolCalls?: LlmToolCall[];
      /** Reasoning text some OpenAI-compatible models require to be replayed during tool loops. */
      reasoning?: string;
      providerTarget?: string;
      providerBlocks?: unknown[];
      providerData?: { reasoningItems: unknown[] };
    }
  | { role: "tool"; toolCallId: string; toolName: string; content: string; isError?: boolean };

export interface JsonSchemaTool {
  name: string;
  description: string;
  /** JSON Schema (draft-07 subset) describing the arguments object. */
  parameters: Record<string, unknown>;
}

export type ToolChoice = "auto" | "none";

export interface LlmGenerateParams {
  slot: ModelSlotName;
  /** Stable conversation key, sent as `x-opencode-session` for prompt-cache affinity. */
  sessionKey: string;
  messages: LlmMessage[];
  tools?: JsonSchemaTool[];
  toolChoice?: ToolChoice;
  /** Ask for a single JSON object (guard slot question generation). */
  jsonMode?: boolean;
  abortSignal?: AbortSignal;
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  /**
   * Tokens of the whole prompt, set by adapters whose `inputTokens` leaves
   * cached parts out (Anthropic). Absent means `inputTokens` is the whole prompt.
   */
  promptTokens?: number;
}

export interface LlmGenerateResult {
  text: string;
  toolCalls: LlmToolCall[];
  reasoning?: string;
  providerTarget?: string;
  providerBlocks?: unknown[];
  providerData?: { reasoningItems: unknown[] };
  usage?: LlmUsage;
  latencyMs: number;
  finishReason?: string;
}

/** Everything an adapter needs for one request, resolved from a slot (or an ad-hoc probe). */
export interface ResolvedTarget {
  provider: Provider;
  modelId: string;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
}

export interface AdapterRequest {
  target: ResolvedTarget;
  sessionKey: string;
  messages: LlmMessage[];
  tools?: JsonSchemaTool[];
  toolChoice?: ToolChoice;
  jsonMode?: boolean;
  signal: AbortSignal;
}

export interface ProtocolAdapter {
  generate(req: AdapterRequest): Promise<Omit<LlmGenerateResult, "latencyMs">>;
  /** URL of the provider's model listing endpoint. */
  modelsUrl(provider: Provider): string;
}

/** Minimal interface the agent loop and services depend on (mockable in tests). */
export interface LlmClient {
  generate(params: LlmGenerateParams): Promise<LlmGenerateResult>;
}

export function slotToTarget(provider: Provider, slot: ModelSlot): ResolvedTarget {
  return {
    provider,
    modelId: slot.modelId,
    temperature: slot.temperature,
    maxTokens: slot.maxTokens,
    timeoutMs: slot.timeoutMs,
  };
}

export class LlmError extends Error {
  override name = "LlmError";
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: string,
  ) {
    super(message);
  }
}
