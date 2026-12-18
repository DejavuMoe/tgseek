import { z } from "zod";
import type { CatalogRow } from "./model-catalog.data";

export const MAX_CATALOG_OVERLAY_ROWS = 2_000;
export const catalogModelId = z.string().max(160).regex(/^[a-z0-9][a-z0-9._-]*$/);

/** First-party listings, in the order that decides which one names a model both carry. */
const PROVIDERS = [
  "anthropic", "openai", "google", "deepseek", "xai", "mistral", "moonshotai", "zai", "zhipuai", "alibaba", "minimax",
] as const;

/** Providers that also resell other vendors' models: only their own families are taken from them. */
const OWN_FAMILIES: Partial<Record<(typeof PROVIDERS)[number], RegExp>> = {
  moonshotai: /^(kimi|moonshot)/,
  zai: /^(zai-)?glm/,
  zhipuai: /^glm/,
  alibaba: /^(qwen|qwq|qvq)/,
  minimax: /^(minimax|abab)/,
};

const numeric = z.number().nonnegative().nullish();
const listedModel = z.object({
  id: z.string().optional(),
  status: z.string().optional(),
  reasoning: z.boolean().optional(),
  reasoning_options: z.array(z.object({ type: z.string().optional() })).nullish(),
  tool_call: z.boolean().optional(),
  structured_output: z.boolean().optional(),
  temperature: z.boolean().optional(),
  modalities: z.object({ input: z.array(z.string()), output: z.array(z.string()) }).optional(),
  limit: z.object({ context: numeric, output: numeric }).nullish(),
  cost: z.object({ input: numeric, output: numeric, cache_read: numeric }).nullish(),
});

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

/** Only first-party text chat models. An invalid snapshot must never replace a working one. */
export function parseModelsDevCatalog(listing: unknown): Record<string, CatalogRow> {
  if (!plainObject(listing)) throw new Error("Invalid catalog");
  const rows = new Map<string, CatalogRow>();
  for (const provider of PROVIDERS) {
    if (!Object.hasOwn(listing, provider)) continue;
    const source = listing[provider];
    if (!plainObject(source) || !plainObject(source.models)) throw new Error("Invalid provider listing");
    for (const [key, value] of Object.entries(source.models).sort(([a], [b]) => a.localeCompare(b))) {
      const model = listedModel.parse(value);
      const id = (model.id ?? key).toLowerCase().split("/").at(-1) ?? "";
      const input = model.modalities?.input ?? [];
      const output = model.modalities?.output ?? [];
      // Chat models only: something that answers in text and nothing but text.
      if (rows.has(id) || model.status === "deprecated" || output.length !== 1 || output[0] !== "text" || !input.includes("text")) continue;
      if (/embed|tts|transcri|whisper|moderation|rerank/.test(id)) continue;
      if (OWN_FAMILIES[provider] && !OWN_FAMILIES[provider].test(id)) continue;
      catalogModelId.parse(id);
      if (rows.size >= MAX_CATALOG_OVERLAY_ROWS) throw new Error("Too many catalog rows");
      const { input: priceIn, output: priceOut, cache_read } = model.cost ?? {};
      const priced = priceIn != null && priceOut != null;
      const effort = (model.reasoning_options ?? []).some((option) => option.type === "effort");
      const flags = [
        input.includes("image") ? "v" : "",
        input.includes("pdf") ? "d" : "",
        model.tool_call ? "t" : "",
        model.reasoning ? "r" : "",
        model.reasoning && effort ? "e" : "",
        model.structured_output ? "s" : "",
        model.temperature === false ? "f" : "",
      ].join("");
      rows.set(id, [
        priced ? priceIn : null, priced ? priceOut : null, priced ? cache_read ?? null : null,
        model.limit?.context || null, model.limit?.output || null, flags,
      ]);
    }
  }
  if (!rows.size) throw new Error("Empty catalog");
  return Object.fromEntries(rows);
}
