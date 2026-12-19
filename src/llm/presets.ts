import type { Protocol, Provider, ProviderModel } from "../db/repo/providers";

interface ProviderPreset {
  id: string;
  name: string;
  protocol: Protocol;
  baseUrl: string;
  requiresApiKey: boolean;
  defaultVision: boolean;
  note: string;
}

const PRESETS = {
  "opencode-go": { name: "OpenCode Go", protocol: "openai", baseUrl: "https://opencode.ai/inference/go/openai/v1", requiresApiKey: true, defaultVision: true, note: "OpenCode Go subscription endpoint." },
  openai: { name: "OpenAI", protocol: "openai", baseUrl: "https://api.openai.com/v1", requiresApiKey: true, defaultVision: true, note: "Chat Completions API." },
  "openai-responses": { name: "OpenAI Responses", protocol: "openai-responses", baseUrl: "https://api.openai.com/v1", requiresApiKey: true, defaultVision: true, note: "Responses API with reasoning replay." },
  anthropic: { name: "Anthropic", protocol: "anthropic", baseUrl: "https://api.anthropic.com", requiresApiKey: true, defaultVision: true, note: "The adapter appends /v1/messages." },
  gemini: { name: "Google Gemini", protocol: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", requiresApiKey: true, defaultVision: true, note: "Native Gemini API." },
  openrouter: { name: "OpenRouter", protocol: "openai", baseUrl: "https://openrouter.ai/api/v1", requiresApiKey: true, defaultVision: true, note: "Use provider-prefixed model IDs." },
  deepseek: { name: "DeepSeek", protocol: "openai", baseUrl: "https://api.deepseek.com/v1", requiresApiKey: true, defaultVision: false, note: "OpenAI-compatible API." },
  xai: { name: "xAI", protocol: "openai", baseUrl: "https://api.x.ai/v1", requiresApiKey: true, defaultVision: true, note: "OpenAI-compatible API." },
  groq: { name: "Groq", protocol: "openai", baseUrl: "https://api.groq.com/openai/v1", requiresApiKey: true, defaultVision: false, note: "OpenAI-compatible API." },
  ollama: { name: "Ollama", protocol: "openai", baseUrl: "http://localhost:11434/v1", requiresApiKey: false, defaultVision: false, note: "Use an address reachable from the bot runtime." },
} satisfies Record<string, Omit<ProviderPreset, "id">>;

export type ProviderPresetId = keyof typeof PRESETS;
export const PROVIDER_PRESETS = Object.fromEntries(
  Object.entries(PRESETS).map(([id, preset]) => [id, { id, ...preset }]),
) as Record<ProviderPresetId, ProviderPreset>;

/** Official OpenCode Go endpoints per wire protocol (https://opencode.ai/docs/go/). */
export const OPENCODE_GO_BASE_URLS: Record<Protocol, string> = {
  openai: PROVIDER_PRESETS["opencode-go"].baseUrl,
  "openai-responses": PROVIDER_PRESETS["opencode-go"].baseUrl,
  anthropic: "https://opencode.ai/inference/go/anthropic",
  gemini: "https://opencode.ai/inference/go/google/v1beta",
};

/**
 * The protocol and address a model is actually called with: its own row's, else the provider's (OpenCode Go
 * picks the official address of an overridden protocol). One rule for the console's model lists and the
 * knowledge-base index key, so they cannot drift apart.
 */
export function effectiveProvider(
  provider: Pick<Provider, "id" | "protocol" | "baseUrl">,
  model?: Pick<ProviderModel, "protocol" | "baseUrl"> | null,
): { protocol: Protocol; baseUrl: string } {
  return {
    protocol: model?.protocol ?? provider.protocol,
    baseUrl: model?.baseUrl ?? (model?.protocol && provider.id === "opencode-go" ? OPENCODE_GO_BASE_URLS[model.protocol] : provider.baseUrl),
  };
}

// The capability heuristics moved to `model-catalog.ts`; these names stay for their callers.
export { modelSupportsDocuments, modelSupportsVision } from "./model-catalog";
