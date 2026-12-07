import type { Protocol } from "../db/repo/providers";

interface ProviderPreset {
  id: string;
  name: string;
  protocol: Protocol;
  baseUrl: string;
  requiresApiKey: boolean;
  note: string;
}

const PRESETS = {
  "opencode-go": { name: "OpenCode Go", protocol: "openai", baseUrl: "https://opencode.ai/inference/go/openai/v1", requiresApiKey: true, note: "OpenCode Go subscription endpoint." },
  openai: { name: "OpenAI", protocol: "openai", baseUrl: "https://api.openai.com/v1", requiresApiKey: true, note: "Chat Completions API." },
  "openai-responses": { name: "OpenAI Responses", protocol: "openai-responses", baseUrl: "https://api.openai.com/v1", requiresApiKey: true, note: "Responses API with reasoning replay." },
  anthropic: { name: "Anthropic", protocol: "anthropic", baseUrl: "https://api.anthropic.com", requiresApiKey: true, note: "The adapter appends /v1/messages." },
  gemini: { name: "Google Gemini", protocol: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", requiresApiKey: true, note: "Native Gemini API." },
  openrouter: { name: "OpenRouter", protocol: "openai", baseUrl: "https://openrouter.ai/api/v1", requiresApiKey: true, note: "Use provider-prefixed model IDs." },
  deepseek: { name: "DeepSeek", protocol: "openai", baseUrl: "https://api.deepseek.com/v1", requiresApiKey: true, note: "OpenAI-compatible API." },
  xai: { name: "xAI", protocol: "openai", baseUrl: "https://api.x.ai/v1", requiresApiKey: true, note: "OpenAI-compatible API." },
  groq: { name: "Groq", protocol: "openai", baseUrl: "https://api.groq.com/openai/v1", requiresApiKey: true, note: "OpenAI-compatible API." },
  ollama: { name: "Ollama", protocol: "openai", baseUrl: "http://localhost:11434/v1", requiresApiKey: false, note: "Use an address reachable from the bot runtime." },
} satisfies Record<string, Omit<ProviderPreset, "id">>;

export type ProviderPresetId = keyof typeof PRESETS;
export const PROVIDER_PRESETS = Object.fromEntries(
  Object.entries(PRESETS).map(([id, preset]) => [id, { id, ...preset }]),
) as Record<ProviderPresetId, ProviderPreset>;
