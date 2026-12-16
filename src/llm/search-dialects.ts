/**
 * The provider's own web search on the Chat Completions protocol. The protocol has no search of its own, but many
 * providers that speak it added one, each in its own way. A dialect is one such way: what the request gains, and
 * (for all of them alike) where the sources of the answer are found in the response.
 *
 * - `deepseek`: the server tool `{"type": "deepseek_web_search"}` (api-docs.deepseek.com, Web Tools).
 * - `options`: `web_search_options` (OpenAI's search models; gateways that pass it on to the provider behind them).
 * - `plugin`: `plugins: [{"id": "web"}]` (OpenRouter).
 * - `zhipu`: the tool `{"type": "web_search", "web_search": {…}}` (Zhipu GLM).
 * - `builtin`: nothing is added: the model searches by itself (Perplexity Sonar and other search models).
 *
 * Which one a model takes is found by one real search (`SearchService.detectNative`) and kept per model.
 */
import type { LlmCitation } from "./types";

export const CHAT_SEARCH_DIALECTS = ["deepseek", "options", "plugin", "zhipu", "builtin"] as const;
export type ChatSearchDialect = (typeof CHAT_SEARCH_DIALECTS)[number];

export function isChatSearchDialect(value: unknown): value is ChatSearchDialect {
  return typeof value === "string" && (CHAT_SEARCH_DIALECTS as readonly string[]).includes(value);
}

/** Hosts that are known for one dialect. */
const HOST_DIALECTS: ReadonlyArray<readonly [RegExp, ChatSearchDialect]> = [
  [/(^|\.)deepseek\.com$/, "deepseek"],
  [/(^|\.)openai\.com$/, "options"],
  [/(^|\.)openrouter\.ai$/, "plugin"],
  [/(^|\.)(bigmodel\.cn|z\.ai)$/, "zhipu"],
  [/(^|\.)perplexity\.ai$/, "builtin"],
];

/** Model names that point at one dialect when the host is a gateway. */
const MODEL_DIALECTS: ReadonlyArray<readonly [RegExp, ChatSearchDialect]> = [
  [/deepseek/i, "deepseek"],
  [/(^|[/_-])glm[-_]?\d/i, "zhipu"],
  [/sonar|[-_]search([-_]|$)|[-_]online$/i, "builtin"],
  [/gpt|grok|gemini|claude|o[134]([-_]|$)/i, "options"],
];

/** Every dialect, the likeliest for this address and model first. */
export function guessChatSearchDialects(baseUrl: string, modelId: string): ChatSearchDialect[] {
  const host = URL.parse(baseUrl)?.hostname.toLowerCase() ?? "";
  const first = [
    ...HOST_DIALECTS.filter(([pattern]) => pattern.test(host)).map(([, dialect]) => dialect),
    ...MODEL_DIALECTS.filter(([pattern]) => pattern.test(modelId)).map(([, dialect]) => dialect),
  ];
  return [...new Set<ChatSearchDialect>([...first, ...CHAT_SEARCH_DIALECTS])];
}

/** Adds what a dialect needs to a Chat Completions request. */
export function applyChatSearch(body: Record<string, unknown>, dialect: ChatSearchDialect, maxUses: number): void {
  const tools = Array.isArray(body.tools) ? (body.tools as unknown[]) : [];
  switch (dialect) {
    case "deepseek":
      body.tools = [...tools, { type: "deepseek_web_search" }];
      break;
    case "options":
      body.web_search_options = {};
      // The search models refuse sampling parameters.
      delete body.temperature;
      break;
    case "plugin":
      body.plugins = [{ id: "web", max_results: Math.max(1, Math.min(10, maxUses * 2)) }];
      break;
    case "zhipu":
      body.tools = [...tools, { type: "web_search", web_search: { enable: true, search_result: true } }];
      break;
    case "builtin":
      break;
  }
}

type Json = Record<string, unknown>;
const obj = (value: unknown): Json | undefined => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const str = (value: unknown): string => (typeof value === "string" ? value : "");

function citation(value: unknown): LlmCitation[] {
  if (typeof value === "string") return /^https?:\/\//i.test(value) ? [{ url: value, title: "" }] : [];
  const item = obj(value);
  if (!item) return [];
  const url = str(item.url) || str(item.link);
  if (!/^https?:\/\//i.test(url)) return [];
  const snippet = (str(item.snippet) || str(item.content)).slice(0, 500);
  return [{ url, title: str(item.title).slice(0, 300), ...(snippet ? { snippet } : {}) }];
}

/**
 * The sources of a Chat Completions answer that searched, wherever the provider put them: the ones the text cites
 * first (`message.annotations`), then the pages the search found (`server_tool_calls`, `citations`,
 * `search_results`, `web_search`). Read only from an answer that was asked to search.
 */
export function chatSearchCitations(raw: unknown): LlmCitation[] {
  const root = obj(raw);
  const message = obj(obj(list(root?.choices)[0])?.message);
  return [
    ...list(message?.annotations).flatMap((a) => citation(obj(obj(a)?.url_citation) ?? a)),
    ...list(message?.server_tool_calls).flatMap((step) => list(obj(step)?.calls).flatMap((call) => list(obj(call)?.sources).flatMap(citation))),
    ...list(root?.citations).flatMap(citation),
    ...list(root?.search_results).flatMap(citation),
    ...list(root?.web_search).flatMap(citation),
  ].slice(0, 60);
}

/** Where the dialect each model was found to take is kept (`kv_settings`): `{ "<provider>/<model>": "<dialect>" }`. */
export const CHAT_SEARCH_DIALECTS_KEY = "native_search_dialects";

interface SettingsStore { get(key: string): string | null | undefined; set(key: string, value: string): void }

function storedDialects(settings: SettingsStore): Record<string, ChatSearchDialect> {
  try {
    const parsed = obj(JSON.parse(settings.get(CHAT_SEARCH_DIALECTS_KEY) ?? "{}")) ?? {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, ChatSearchDialect] => isChatSearchDialect(entry[1])));
  } catch {
    return {};
  }
}

/**
 * The dialect a model is known to take: the one a real search found, else the one of a provider's own address.
 * A gateway's model that was never checked has none: a guess from its name is only where the check starts.
 */
export function knownChatSearchDialect(settings: SettingsStore, provider: { id: string; baseUrl: string }, modelId: string): ChatSearchDialect | undefined {
  const stored = storedDialects(settings)[`${provider.id}/${modelId}`];
  if (stored) return stored;
  const host = URL.parse(provider.baseUrl)?.hostname.toLowerCase() ?? "";
  return HOST_DIALECTS.find(([pattern]) => pattern.test(host))?.[1];
}

/** Keeps the dialect a real search found for a model (at most 200 models; the oldest entries go first). */
export function rememberChatSearchDialect(settings: SettingsStore, providerId: string, modelId: string, dialect: ChatSearchDialect): void {
  const all = storedDialects(settings);
  delete all[`${providerId}/${modelId}`];
  all[`${providerId}/${modelId}`] = dialect;
  settings.set(CHAT_SEARCH_DIALECTS_KEY, JSON.stringify(Object.fromEntries(Object.entries(all).slice(-200))));
}
