import type { ModelRef, ModelSlot, ModelSlotName, Provider, ReasoningEffort } from "../db/repo/providers";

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
/** A whole PDF sent to a model that reads documents natively. Never stored in history. */
export type LlmDocumentPart = {
  type: "document"; mimeType: "application/pdf"; base64: string; filename?: string;
  /** What a model that cannot read documents is given in its place (an excerpt); never sent beside the document. */
  fallbackText?: string;
};
export type LlmAudioMime = "audio/mpeg" | "audio/wav" | "audio/ogg" | "audio/mp4" | "audio/flac" | "audio/webm";
export type LlmVideoMime = "video/mp4" | "video/webm" | "video/quicktime" | "video/x-matroska";
export type LlmAudioPart = {
  type: "audio"; mimeType: LlmAudioMime; base64: string; filename?: string; durationSec?: number;
};
export type LlmVideoPart = {
  type: "video"; mimeType: LlmVideoMime; base64?: string; fileId?: string; fileUri?: string;
  filename?: string; durationSec?: number; fallbackText?: string;
  /** Lazy, authorized sandbox preview. Only attached to the model's copy for this turn. */
  preview?: () => Promise<(LlmImagePart | LlmAudioPart)[]>;
};
export type LlmContentPart = LlmTextPart | LlmImagePart | LlmDocumentPart | LlmAudioPart | LlmVideoPart;

export function mediaNote(part: LlmAudioPart | LlmVideoPart): LlmTextPart {
  return { type: "text", text: (part.type === "video" && part.fallbackText) || `[note: the attached ${part.type} cannot be read directly by this model]` };
}

/** Safe `.pdf` file name for a provider request: no separators, control characters or quotes; at most 100 characters. */
export function documentFilename(part: Pick<LlmDocumentPart, "filename">): string {
  const base = (part.filename ?? "").replace(/[\u0000-\u001f\u007f\\/"'`]/g, "").trim().replace(/\.pdf$/i, "").trim().slice(0, 96).trim();
  return `${base || "document"}.pdf`;
}

export function userPartsOf(content: string | LlmContentPart[]): LlmContentPart[] {
  return typeof content === "string" ? [{ type: "text", text: content }] : content;
}

export function messageTextOf(content: string | LlmContentPart[]): string {
  if (typeof content === "string") return content;
  return content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
}

/** A JSON Schema the answer must follow, with a short name some providers ask for. */
export interface LlmJsonSchema {
  name: string;
  schema: Record<string, unknown>;
}

export type LlmMessage =
  /**
   * `cache` marks the end of a part of the prompt that stays the same from turn
   * to turn: a provider with explicit prompt caching keeps everything up to it.
   */
  | { role: "system"; content: string; cache?: true }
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

/** Asks the provider to search the web itself (its server-side search tool) while it answers. */
export interface NativeSearchRequest {
  /** Searches the provider may run for this answer. */
  maxUses: number;
  /** Restrict the search to this domain. */
  site?: string;
  /**
   * Chat Completions only: how this provider is asked to search (`ChatSearchDialect`). The registry fills in the
   * one found for the model; a caller names one only to try it.
   */
  dialect?: string;
  /** The console's check: only the model itself is asked (no backup), and a refusal does not rest it. */
  probe?: boolean;
}

/** A source a provider's own web search gave for an answer. */
export interface LlmCitation {
  url: string;
  title: string;
  /** The passage the answer rests on, when the provider gives one. */
  snippet?: string;
  /** When the page was published or last changed, as the provider words it. */
  publishedAt?: string;
}

/**
 * Whether a protocol can run the provider's own web search. Chat Completions has no such tool of its own, but
 * providers that speak it added theirs (`src/llm/search-dialects.ts`); which one a model takes is found by a search.
 */
export function protocolHasNativeSearch(protocol: string): boolean {
  return protocol === "anthropic" || protocol === "openai-responses" || protocol === "gemini" || protocol === "openai";
}

/**
 * What a model call is for, recorded with its usage so background work can be
 * told apart from conversation. A plugin's calls are `plugin:<id>`.
 */
export const USAGE_PURPOSES = [
  "chat", "extract", "compaction", "digest", "learning", "goal", "background", "job", "kb-import",
  "verify", "media", "embedding", "playground", "probe", "search", "other",
] as const;
export type UsagePurpose = (typeof USAGE_PURPOSES)[number] | `plugin:${string}`;

export interface LlmGenerateParams {
  slot: ModelSlotName;
  /** Per-call temperature override (e.g. 0 for classification), ignored by fixedSampling models. */
  temperature?: number;
  /** Stable conversation key, sent as `x-opencode-session` for prompt-cache affinity. */
  sessionKey: string;
  messages: LlmMessage[];
  tools?: JsonSchemaTool[];
  toolChoice?: ToolChoice;
  /** Ask for a single JSON object (guard slot question generation). */
  jsonMode?: boolean;
  abortSignal?: AbortSignal;
  /** Recorded with the usage of this call; `other` when absent. */
  purpose: UsagePurpose;
  /** Conversation this call belongs to, recorded with its usage. */
  scopeKey?: string;
  /**
   * Asks for the answer as it is generated. The result is the same as without
   * it; JSON mode and a model that refuses streaming answer in one piece and
   * never call it.
   */
  onDelta?: (delta: LlmDelta) => void;
  /** An import must never silently drop its source on fallback. */
  requireDocuments?: boolean;
  /** Lets the provider search the web for this answer; the sources come back as `citations`. Never streamed. */
  nativeSearch?: NativeSearchRequest;
  /**
   * The shape the JSON answer must have. A model with native structured output
   * is held to it by its provider; any other gets plain JSON mode, so the
   * caller validates either way. Implies `jsonMode`.
   */
  jsonSchema?: LlmJsonSchema;
  /** Answer with this model instead of the slot's (a conversation's own model); the slot's settings still apply. */
  model?: ModelRef;
  /**
   * The conversation's own reasoning effort, asked for instead of the slot's from whichever model answers (a backup
   * included); sent only to a model that takes one.
   */
  reasoningEffort?: ReasoningEffort;
  /** Whom the call is for (`<instanceId>:user:<userId>`), recorded with its usage and counted against that person's budget. */
  callerKey?: string;
  /** An owner's own request: budgets do not stop it while owners are exempt. */
  budgetExempt?: boolean;
}

/** A piece of an answer on its way. */
export type LlmDelta =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  /** The model started to call this tool. */
  | { type: "tool_call"; name: string }
  /** Everything sent so far is void: the request starts over on another path or another model. */
  | { type: "reset" };

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  /** Tokens written to the provider's prompt cache by this call (Anthropic bills them above the input price). */
  cacheWriteTokens?: number;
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
  /** Sources of an answer made with `nativeSearch`, in the order the provider gave them, without duplicates. */
  citations?: LlmCitation[];
  /** A backup model answered instead of the slot's own (DU-112). */
  fallback?: boolean;
  /** The request carried tools and the answering model takes none: they were left out (DU-113). */
  toolsDropped?: boolean;
  /** The answering model could not see the submitted images. */
  imagesDropped?: boolean;
}

/** Everything an adapter needs for one request, resolved from a slot (or an ad-hoc probe). */
export interface ResolvedTarget {
  provider: Provider;
  modelId: string;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
  /** The slot's reasoning effort; sent only to a model that takes one. */
  reasoningEffort?: ReasoningEffort | null;
}

/** What the answering model takes, as the gateway knows it (`modelCapabilities`). */
export interface AdapterCapabilities {
  audioIn?: boolean;
  videoIn?: boolean;
  vision?: boolean;
  fixedSampling: boolean;
  reasoning: boolean;
  jsonSchema: boolean;
}

export interface AdapterRequest {
  openaiVideoReadMode?: import("../settings").RuntimeSettingsValues["openaiVideoReadMode"];
  strictLocalOnly?: boolean;
  filesEndpointSupported?: boolean;
  onFilesUnsupported?: () => void;
  warn?: (message: string) => void;
  /** Absent for a bare probe: the adapter then sends what every model takes. */
  caps?: AdapterCapabilities;
  /** Set only when the model takes a reasoning effort. */
  reasoningEffort?: ReasoningEffort;
  /** Set only when the model's provider enforces a schema; `jsonMode` is set with it. */
  jsonSchema?: LlmJsonSchema;
  /** A key that stays the same for one conversation, for providers that route by it to their prompt cache. */
  cacheKey?: string;
  target: ResolvedTarget;
  sessionKey: string;
  messages: LlmMessage[];
  tools?: JsonSchemaTool[];
  toolChoice?: ToolChoice;
  jsonMode?: boolean;
  signal: AbortSignal;
  /** Streaming only: called for every chunk received, so the caller can tell silence from a slow answer. */
  onActivity?: () => void;
  beforeContinuation?: (usage: LlmUsage) => void;
  nativeSearch?: NativeSearchRequest;
}

/** Keeps the first citation of every URL, at most `limit` of them. */
export function uniqueCitations(citations: readonly LlmCitation[], limit = 20): LlmCitation[] {
  const seen = new Map<string, LlmCitation>();
  for (const citation of citations) {
    if (!/^https?:\/\//i.test(citation.url)) continue;
    const known = seen.get(citation.url);
    if (!known) seen.set(citation.url, { ...citation });
    else {
      known.snippet ??= citation.snippet;
      known.publishedAt ??= citation.publishedAt;
    }
  }
  return [...seen.values()].slice(0, limit);
}

export interface ProtocolAdapter {
  generate(req: AdapterRequest): Promise<Omit<LlmGenerateResult, "latencyMs">>;
  /** The same request answered as a stream; resolves to what `generate` would have returned. */
  stream(req: AdapterRequest, onDelta: (delta: LlmDelta) => void): Promise<Omit<LlmGenerateResult, "latencyMs">>;
  /** URL of the provider's model listing endpoint. */
  modelsUrl(provider: Provider): string;
}

/** Minimal interface the agent loop and services depend on (mockable in tests). */
export interface LlmClient {
  generate(params: LlmGenerateParams): Promise<LlmGenerateResult>;
  /** Whether the model that would answer on `slot` (or the conversation's own model) can be shown a photo. */
  answersWithVision?(slot: ModelSlotName, model?: ModelRef | null): boolean;
  answersWithAudio?(slot: ModelSlotName, model?: ModelRef | null, mime?: LlmAudioMime): boolean;
  answersWithVideo?(slot: ModelSlotName, model?: ModelRef | null): boolean;
  /** Whether that model reads a PDF handed to it as a document. */
  answersWithDocuments?(slot: ModelSlotName, model?: ModelRef | null): boolean;
}

export function slotToTarget(provider: Provider, slot: ModelSlot): ResolvedTarget {
  return {
    provider,
    modelId: slot.modelId,
    temperature: slot.temperature,
    maxTokens: slot.maxTokens,
    timeoutMs: slot.timeoutMs,
    reasoningEffort: slot.reasoningEffort,
  };
}

/**
 * What a failure says beyond its status, kept apart from the message so it survives a message that is replaced:
 * `policy`, the provider account may not use this model at all (it trains on request data); `unsuitable`, this
 * model cannot serve this one request (no documents, no search) and was never asked.
 */
export type LlmErrorKind = "policy" | "unsuitable";
export interface LlmErrorHint {
  retryAfterMs?: number;
  kind?: LlmErrorKind;
}
/** How a provider words "this model trains on request data and your account does not allow that". */
export const TRAINING_REJECTED_RE = /trains? on (?:request|prompt|user) data/i;

export class LlmError extends Error {
  override name = "LlmError";
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: string,
    hint: LlmErrorHint = {},
  ) {
    super(message);
    this.retryAfterMs = hint.retryAfterMs;
    this.kind = hint.kind;
  }
  /** How long the provider asked to wait before the next request, when it said so. */
  readonly retryAfterMs?: number;
  readonly kind?: LlmErrorKind;
}
