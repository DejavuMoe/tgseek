import type { Protocol } from "../db/repo/providers";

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

/** Whether the model reads a PDF as a native document part. Conservative name-based default; `override` wins. */
export function modelSupportsDocuments(providerIdOrProtocol: string, modelId: string, override?: boolean): boolean {
  if (override !== undefined) return override;
  void providerIdOrProtocol;
  const model = modelId.trim().toLowerCase().split("/").at(-1) ?? "";
  // The providers read a PDF as text plus page images, so a model without image input is out.
  if (!model || /^o[13]-mini(?:$|[-:])/.test(model)
    || /(?:^|[-_])(?:audio|realtime|tts|transcribe|embedding|image|search)(?:$|[-_:.])/.test(model)) return false;
  return /^(?:claude-3[.-][5-9]|claude-[a-z]+-[4-9]|claude-[4-9]|gemini-(?:1\.5|[2-9])|gpt-(?:4o|4\.1|[5-9])|o[34])(?:$|[-.:])/.test(model);
}

export function modelSupportsVision(providerIdOrProtocol: string, modelId: string, override?: boolean): boolean {
  if (override !== undefined) return override;
  const model = modelId.trim().toLowerCase().split("/").at(-1) ?? "";
  if (!model || /^(?:deepseek-(?:chat|reasoner|r1|v[234])|gpt-3\.5|o[13]-mini)(?:$|[-:])/.test(model)
    || /^(?:gpt-4|gpt-4-\d{4}(?:-preview)?|gpt-4-turbo-preview)(?:$|:)/.test(model)
    || /(?:^|[-_])(?:text-only|embedding|image-generation|tts)(?:$|[-_:])/.test(model)) return false;
  if (/(?:^|[-_.])(?:vision|llava|bakllava|moondream|pixtral|internvl\d*|vl)(?:$|[-_.:])/.test(model)
    || /^(?:gpt-4o|gpt-4\.1|gpt-5|claude-[34]|claude-(?:sonnet|opus|haiku)-4|gemini-(?:1\.5|[2-9])|gemma-?3|llama-?4|qwen[\d.]+-?vl)(?:$|[-.:])/.test(model)) return true;
  const provider = providerIdOrProtocol.trim().toLowerCase();
  return Object.hasOwn(PROVIDER_PRESETS, provider)
    && PROVIDER_PRESETS[provider as ProviderPresetId].defaultVision;
}
