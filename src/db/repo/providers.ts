import { z } from "zod";
import { applicableEndpointCaps, clearEndpointObservations } from "../../llm/endpoint-caps";
import type { Db } from "../client";

export const PROTOCOLS = ["openai", "anthropic", "gemini", "openai-responses"] as const;
export type Protocol = (typeof PROTOCOLS)[number];

/**
 * Text slots. `fast` serves short structured passes (memory extraction,
 * episode records) and `agent` serves autonomous work (background tasks,
 * goals, agent jobs); both answer with another slot's model while they are
 * not assigned (`SLOT_FALLBACKS` in `src/llm/registry.ts`).
 */
export const TEXT_MODEL_SLOTS = ["chat", "guard", "digest", "planner", "fast", "agent"] as const;
export const MULTIMODAL_SLOTS = ["stt", "tts", "image", "music", "video", "embedding"] as const;
// Decisions use a dedicated endpoint, outside the text playground and media clients.
export const MODEL_SLOTS = [...TEXT_MODEL_SLOTS, "decision", ...MULTIMODAL_SLOTS] as const;
export type ModelSlotName = (typeof MODEL_SLOTS)[number];
export type MultimodalSlotName = (typeof MULTIMODAL_SLOTS)[number];

/** How hard a reasoning model thinks before it answers; `off` asks for none where the protocol can say so. */
export const REASONING_EFFORTS = ["off", "low", "medium", "high"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/** Where a model row's capabilities and prices came from; a later source never overwrites an earlier one in this list. */
export const META_SOURCES = ["manual", "provider", "preset"] as const;
/** Discovery also identifies specialized models for which there is no slot yet. */
export const MODEL_KINDS = ["chat", "decision", "embedding", "stt", "tts", "image", "music", "video", "realtime", "moderation"] as const;
export type ModelKind = (typeof MODEL_KINDS)[number];
const modelKind = (value: string | null | undefined): ModelKind | null =>
  value && (MODEL_KINDS as readonly string[]).includes(value) ? (value as ModelKind) : null;
export type MetaSource = (typeof META_SOURCES)[number];

/** Further API keys a provider may hold beside its first. */
export const MAX_EXTRA_API_KEYS = 7;
/** Backup models one slot may name. */
export const MAX_SLOT_FALLBACKS = 5;

export interface ModelRef {
  providerId: string;
  modelId: string;
}

const optionalFlag = z.boolean().nullable().optional();
export const endpointSchema = z.object({
  chatCompletions: optionalFlag, responses: optionalFlag, decisions: optionalFlag,
  interactions: optionalFlag, files: optionalFlag, audioSpeech: optionalFlag,
  audioTranscriptions: optionalFlag, images: optionalFlag, embeddings: optionalFlag, models: optionalFlag,
});
export type ProviderEndpointCaps = z.infer<typeof endpointSchema>;

export const extendedSchema = z.object({
  audioIn: optionalFlag, videoIn: optionalFlag, interactions: optionalFlag,
  thoughtSignature: optionalFlag, videoRead: optionalFlag, multiTurnImage: optionalFlag,
  resolutions: z.array(z.string().trim().min(1).max(64)).max(64).optional(),
});
export type ModelExtendedCaps = z.infer<typeof extendedSchema>;

/** A malformed field must not discard the other flags or replace a saved override. */
function sanitizeCaps<T extends z.ZodObject>(schema: T, value: unknown): z.infer<T> {
  const clean: Record<string, unknown> = {};
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, field] of Object.entries(schema.shape)) {
      const result = field.safeParse((value as Record<string, unknown>)[key]);
      if (result.success && result.data !== undefined) clean[key] = result.data;
    }
  }
  return clean as z.infer<T>;
}

function endpointPins(protocol: Protocol, value: unknown, existing: ProviderEndpointCaps = {}): ProviderEndpointCaps {
  const merged = { ...existing, ...sanitizeCaps(endpointSchema, value) };
  const pins: ProviderEndpointCaps = {};
  for (const key of applicableEndpointCaps(protocol)) {
    if (typeof merged[key] === "boolean") pins[key] = merged[key];
  }
  return pins;
}

function parseCaps(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export interface Provider {
  id: string;
  protocol: Protocol;
  baseUrl: string;
  apiKey: string;
  /** Further keys of the same account or pool, used in turn when one is refused (schema v10). */
  apiKeys: string[];
  extraHeaders: Record<string, string>;
  /** Always present on stored rows, optional for adapters building a transient provider. */
  endpointCaps?: ProviderEndpointCaps;
  enabled: boolean;
  updatedAt: number;
}

export class ProviderUrlKeyError extends Error {
  constructor() {
    super("Remove the old key from the provider and model addresses before rotating it.");
  }
}

export function maskedUrl(provider: Pick<Provider, "apiKey" | "apiKeys">, url: string): string {
  for (const key of [provider.apiKey, ...provider.apiKeys].sort((a, b) => b.length - a.length)) {
    if (key) url = url.replaceAll(key, "…").replaceAll(encodeURIComponent(key), "…");
  }
  return url;
}

export function maskedModel<T extends { baseUrl: string | null }>(provider: Provider, model: T): T {
  return { ...model, baseUrl: model.baseUrl ? maskedUrl(provider, model.baseUrl) : model.baseUrl };
}

/** A provider as callers write it: omitted keys and endpoint overrides keep their stored values. */
export type ProviderInput = Omit<Provider, "updatedAt" | "apiKeys"> & { apiKeys?: string[] };
type StoredProvider = Provider & { endpointCaps: ProviderEndpointCaps };

export interface ModelSlot {
  slot: ModelSlotName;
  providerId: string;
  modelId: string;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
  /** Null leaves the provider's default (schema v10). */
  reasoningEffort: ReasoningEffort | null;
  /** The slot's own backup models, tried in order before the shared chain (schema v10). */
  fallbacks: ModelRef[];
  updatedAt: number;
}

/** A slot as callers write it: the v10 fields left out keep their stored values. */
export type ModelSlotInput = Omit<ModelSlot, "updatedAt" | "reasoningEffort" | "fallbacks"> & {
  reasoningEffort?: ReasoningEffort | null;
  fallbacks?: ModelRef[];
};

/** What a model can do and costs, as far as anybody said (schema v10). Null: not stated, the catalog answers. */
export interface ModelMeta {
  supportsTools: boolean | null;
  supportsStreaming: boolean | null;
  supportsDocuments: boolean | null;
  supportsReasoning: boolean | null;
  /** Native structured output (a JSON schema the provider enforces). */
  supportsJsonSchema: boolean | null;
  /** The provider's own web search works with this model. */
  nativeSearch: boolean | null;
  /** USD per million input tokens. */
  priceIn: number | null;
  priceOut: number | null;
  /** USD per million input tokens read from the prompt cache. */
  priceCached: number | null;
  /** What the model is for; null: not stated, the catalog and its name answer (schema v13, DU-98). */
  kind: ModelKind | null;
  /** USD per million characters of text a speech model reads aloud; used instead of token prices (schema v13, DU-91). */
  pricePerMChars: number | null;
}

export const EMPTY_MODEL_META: ModelMeta = {
  supportsTools: null, supportsStreaming: null, supportsDocuments: null, supportsReasoning: null,
  supportsJsonSchema: null, nativeSearch: null, priceIn: null, priceOut: null, priceCached: null, kind: null, pricePerMChars: null,
};

/** Optional per-model entry saved under a provider (for multi-model gateways & vision overrides). */
export interface ProviderModel extends ModelMeta {
  capabilities: ModelExtendedCaps;
  lastProbedAt: number | null;
  lastProbeOk: boolean | null;
  providerId: string;
  modelId: string;
  displayName: string;
  protocol: Protocol | null;
  baseUrl: string | null;
  supportsVision: boolean | null;
  enabled: boolean;
  /** Tokens of the model's whole window; null when nobody has said (schema v6). */
  contextWindow: number | null;
  /** Largest reply the model produces, in tokens; null when unknown. */
  maxOutputTokens: number | null;
  /** Calibration of the token estimate, learned from reported input tokens; null before the first observation. */
  tokenRatio: number | null;
  metaSource: MetaSource;
  updatedAt: number;
}

/** A model row as callers write it: the limits, capabilities and prices are optional and kept when left out. */
export type ProviderModelInput = Omit<ProviderModel, "updatedAt" | "contextWindow" | "maxOutputTokens" | "tokenRatio" |
  "metaSource" | "capabilities" | "lastProbedAt" | "lastProbeOk" | keyof ModelMeta> & {
  capabilities?: ModelExtendedCaps;
  contextWindow?: number | null;
  maxOutputTokens?: number | null;
  metaSource?: MetaSource;
} & Partial<ModelMeta>;

interface ProviderRow {
  id: string;
  protocol: string;
  base_url: string;
  api_key: string;
  api_keys_json: string;
  extra_headers_json: string;
  endpoint_caps_json: string;
  enabled: number;
  updated_at: number;
}

interface SlotRow {
  slot: string;
  provider_id: string;
  model_id: string;
  temperature: number;
  max_tokens: number;
  timeout_ms: number;
  reasoning_effort: string | null;
  fallbacks_json: string;
  updated_at: number;
}

interface ProviderModelRow {
  capabilities_json: string;
  last_probed_at: number | null;
  last_probe_ok: number | null;
  provider_id: string;
  model_id: string;
  display_name: string;
  protocol: string | null;
  base_url: string | null;
  supports_vision: number | null;
  enabled: number;
  context_window: number | null;
  max_output_tokens: number | null;
  token_ratio: number | null;
  supports_tools: number | null;
  supports_streaming: number | null;
  supports_documents: number | null;
  supports_reasoning: number | null;
  supports_json_schema: number | null;
  native_search: number | null;
  price_in: number | null;
  price_out: number | null;
  price_cached: number | null;
  kind: string | null;
  price_per_mchars: number | null;
  meta_source: string;
  updated_at: number;
}

const flag = (value: number | null | undefined): boolean | null => (value === null || value === undefined ? null : value === 1);
const flagValue = (value: boolean | null): number | null => (value === null ? null : value ? 1 : 0);
const price = (value: number | null | undefined): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

function parseKeys(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((key): key is string => typeof key === "string" && key.length > 0))].slice(0, MAX_EXTRA_API_KEYS);
  } catch {
    return [];
  }
}

function parseRefs(raw: string): ModelRef[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const refs: ModelRef[] = [];
    for (const item of parsed) {
      const ref = item as Partial<ModelRef> | null;
      if (ref && typeof ref.providerId === "string" && typeof ref.modelId === "string" && ref.providerId && ref.modelId) {
        refs.push({ providerId: ref.providerId, modelId: ref.modelId });
      }
    }
    return refs.slice(0, MAX_SLOT_FALLBACKS);
  } catch {
    return [];
  }
}

function toProvider(row: ProviderRow): StoredProvider {
  let headers: Record<string, string> = {};
  try {
    const parsed: unknown = JSON.parse(row.extra_headers_json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      headers = Object.fromEntries(
        Object.entries(parsed as Record<string, unknown>).filter(
          (e): e is [string, string] => typeof e[1] === "string",
        ),
      );
    }
  } catch {
    // keep empty headers on corrupt JSON
  }
  return {
    id: row.id,
    protocol: row.protocol as Protocol,
    baseUrl: row.base_url,
    apiKey: row.api_key,
    apiKeys: parseKeys(row.api_keys_json).filter((key) => key !== row.api_key),
    extraHeaders: headers,
    endpointCaps: endpointPins(row.protocol as Protocol, parseCaps(row.endpoint_caps_json)),
    enabled: row.enabled === 1,
    updatedAt: row.updated_at,
  };
}

function toSlot(row: SlotRow): ModelSlot {
  return {
    slot: row.slot as ModelSlotName,
    providerId: row.provider_id,
    modelId: row.model_id,
    temperature: row.temperature,
    maxTokens: row.max_tokens,
    timeoutMs: row.timeout_ms,
    reasoningEffort: (REASONING_EFFORTS as readonly string[]).includes(row.reasoning_effort ?? "") ? (row.reasoning_effort as ReasoningEffort) : null,
    fallbacks: parseRefs(row.fallbacks_json),
    updatedAt: row.updated_at,
  };
}

function toProviderModel(row: ProviderModelRow): ProviderModel {
  return {
    capabilities: sanitizeCaps(extendedSchema, parseCaps(row.capabilities_json)),
    lastProbedAt: row.last_probed_at,
    lastProbeOk: flag(row.last_probe_ok),
    providerId: row.provider_id,
    modelId: row.model_id,
    displayName: row.display_name,
    protocol: row.protocol ? (row.protocol as Protocol) : null,
    baseUrl: row.base_url ?? null,
    supportsVision: row.supports_vision === null ? null : row.supports_vision === 1,
    enabled: row.enabled === 1,
    contextWindow: row.context_window ?? null,
    maxOutputTokens: row.max_output_tokens ?? null,
    tokenRatio: row.token_ratio ?? null,
    supportsTools: flag(row.supports_tools),
    supportsStreaming: flag(row.supports_streaming),
    supportsDocuments: flag(row.supports_documents),
    supportsReasoning: flag(row.supports_reasoning),
    supportsJsonSchema: flag(row.supports_json_schema),
    nativeSearch: flag(row.native_search),
    priceIn: price(row.price_in),
    priceOut: price(row.price_out),
    priceCached: price(row.price_cached),
    kind: modelKind(row.kind),
    pricePerMChars: price(row.price_per_mchars),
    metaSource: (META_SOURCES as readonly string[]).includes(row.meta_source) ? (row.meta_source as MetaSource) : "manual",
    updatedAt: row.updated_at,
  };
}

export class ProvidersRepo {
  constructor(private readonly db: Db) {}

  count(): number {
    return this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM providers").get()?.n ?? 0;
  }

  get(id: string): StoredProvider | null {
    const row = this.db
      .query<ProviderRow, { id: string }>("SELECT * FROM providers WHERE id = $id")
      .get({ id });
    return row ? toProvider(row) : null;
  }

  list(): StoredProvider[] {
    return this.db.query<ProviderRow, []>("SELECT * FROM providers ORDER BY id").all().map(toProvider);
  }

  upsert(p: ProviderInput): StoredProvider {
    const existing = this.get(p.id);
    const baseCaps = existing && existing.protocol === p.protocol && existing.baseUrl === p.baseUrl
      ? existing.endpointCaps : {};
    const keys = (p.apiKeys ?? existing?.apiKeys ?? []).filter((key) => key && key !== p.apiKey);
    const apiKeys = [...new Set(keys)].slice(0, MAX_EXTRA_API_KEYS);
    if (existing) {
      // Never leave a former key in a URL that would lose its mask after this save.
      const retained = new Set([p.apiKey, ...apiKeys]);
      const removed = [existing.apiKey, ...existing.apiKeys].filter((key) => !retained.has(key));
      if (removed.length) {
        const addresses = [p.baseUrl, ...this.listModels(p.id).map((m) => m.baseUrl)];
        const retired = { apiKey: "", apiKeys: removed };
        if (addresses.some((url) => url && maskedUrl(retired, url) !== url)) {
          throw new ProviderUrlKeyError();
        }
      }
    }
    this.db
      .query(
        `INSERT INTO providers (id, protocol, base_url, api_key, api_keys_json, extra_headers_json, endpoint_caps_json, enabled, updated_at)
         VALUES ($id, $protocol, $base_url, $api_key, $api_keys_json, $extra_headers_json, $endpoint_caps_json, $enabled, $now)
         ON CONFLICT(id) DO UPDATE SET
           protocol = excluded.protocol,
           base_url = excluded.base_url,
           api_key = excluded.api_key,
           api_keys_json = excluded.api_keys_json,
           extra_headers_json = excluded.extra_headers_json,
           endpoint_caps_json = excluded.endpoint_caps_json,
           enabled = excluded.enabled,
           updated_at = excluded.updated_at`,
      )
      .run({
        id: p.id,
        protocol: p.protocol,
        base_url: p.baseUrl,
        api_key: p.apiKey,
        api_keys_json: JSON.stringify(apiKeys),
        extra_headers_json: JSON.stringify(p.extraHeaders),
        endpoint_caps_json: JSON.stringify(endpointPins(p.protocol, p.endpointCaps, baseCaps)),
        enabled: p.enabled ? 1 : 0,
        now: Date.now(),
      });
    if (!existing || existing.protocol !== p.protocol || existing.baseUrl !== p.baseUrl) clearEndpointObservations(p.id);
    const saved = this.get(p.id);
    if (!saved) throw new Error(`provider ${p.id} was not saved`);
    return saved;
  }

  updateEndpointCaps(providerId: string, patch: ProviderEndpointCaps): boolean {
    const current = this.get(providerId);
    if (!current) return false;
    const caps = endpointPins(current.protocol, patch, current.endpointCaps);
    return this.db.query("UPDATE providers SET endpoint_caps_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(caps), Date.now(), providerId).changes > 0;
  }

  recordModelProbe(providerId: string, modelId: string, ok: boolean, at = Date.now()): boolean {
    return this.db.query("UPDATE provider_models SET last_probed_at = ?, last_probe_ok = ? WHERE provider_id = ? AND model_id = ?")
      .run(at, flagValue(ok), providerId, modelId).changes > 0;
  }

  getSlot(slot: ModelSlotName): ModelSlot | null {
    const row = this.db
      .query<SlotRow, { slot: string }>("SELECT * FROM model_slots WHERE slot = $slot")
      .get({ slot });
    return row ? toSlot(row) : null;
  }

  listSlots(): ModelSlot[] {
    return this.db.query<SlotRow, []>("SELECT * FROM model_slots ORDER BY slot").all().map(toSlot);
  }

  /** Empties a slot. `chat` is the one slot a working installation cannot do without, so it is only ever reassigned. */
  clearSlot(slot: Exclude<ModelSlotName, "chat">): boolean {
    return this.db.query("DELETE FROM model_slots WHERE slot = ?").run(slot).changes > 0;
  }

  assignSlot(s: ModelSlotInput): ModelSlot {
    const current = this.getSlot(s.slot);
    const reasoningEffort = s.reasoningEffort === undefined ? (current?.reasoningEffort ?? null) : s.reasoningEffort;
    const fallbacks = (s.fallbacks ?? current?.fallbacks ?? [])
      .filter((ref) => !(ref.providerId === s.providerId && ref.modelId === s.modelId))
      .slice(0, MAX_SLOT_FALLBACKS);
    this.db
      .query(
        `INSERT INTO model_slots (slot, provider_id, model_id, temperature, max_tokens, timeout_ms, reasoning_effort, fallbacks_json, updated_at)
         VALUES ($slot, $provider_id, $model_id, $temperature, $max_tokens, $timeout_ms, $reasoning_effort, $fallbacks_json, $now)
         ON CONFLICT(slot) DO UPDATE SET
           provider_id = excluded.provider_id,
           model_id = excluded.model_id,
           temperature = excluded.temperature,
           max_tokens = excluded.max_tokens,
           timeout_ms = excluded.timeout_ms,
           reasoning_effort = excluded.reasoning_effort,
           fallbacks_json = excluded.fallbacks_json,
           updated_at = excluded.updated_at`,
      )
      .run({
        reasoning_effort: reasoningEffort,
        fallbacks_json: JSON.stringify(fallbacks.map(({ providerId, modelId }) => ({ providerId, modelId }))),
        slot: s.slot,
        provider_id: s.providerId,
        model_id: s.modelId,
        temperature: s.temperature,
        max_tokens: s.maxTokens,
        timeout_ms: s.timeoutMs,
        now: Date.now(),
      });
    const saved = this.getSlot(s.slot);
    if (!saved) throw new Error(`slot ${s.slot} was not saved`);
    return saved;
  }

  delete(id: string): boolean {
    clearEndpointObservations(id);
    return this.db.query("DELETE FROM providers WHERE id = $id").run({ id }).changes > 0;
  }

  getModel(providerId: string, modelId: string): ProviderModel | null {
    const row = this.db
      .query<ProviderModelRow, { provider_id: string; model_id: string }>(
        "SELECT * FROM provider_models WHERE provider_id = $provider_id AND model_id = $model_id",
      )
      .get({ provider_id: providerId, model_id: modelId });
    return row ? toProviderModel(row) : null;
  }

  listModels(providerId?: string): ProviderModel[] {
    if (providerId) {
      return this.db
        .query<ProviderModelRow, { provider_id: string }>(
          "SELECT * FROM provider_models WHERE provider_id = $provider_id ORDER BY enabled DESC, model_id ASC",
        )
        .all({ provider_id: providerId })
        .map(toProviderModel);
    }
    return this.db
      .query<ProviderModelRow, []>("SELECT * FROM provider_models ORDER BY provider_id ASC, enabled DESC, model_id ASC")
      .all()
      .map(toProviderModel);
  }

  /** Saves a model row. The limits, capabilities, prices and source left `undefined` keep their stored values. */
  upsertModel(m: ProviderModelInput): ProviderModel {
    const current = this.getModel(m.providerId, m.modelId);
    const contextWindow = m.contextWindow === undefined ? (current?.contextWindow ?? null) : m.contextWindow;
    const maxOutputTokens = m.maxOutputTokens === undefined ? (current?.maxOutputTokens ?? null) : m.maxOutputTokens;
    const kept = <K extends keyof ModelMeta>(key: K): ModelMeta[K] => (m[key] === undefined ? (current?.[key] ?? null) : m[key]) as ModelMeta[K];
    this.db
      .query(
        `INSERT INTO provider_models
           (provider_id, model_id, display_name, protocol, base_url, supports_vision, enabled, context_window, max_output_tokens,
            supports_tools, supports_streaming, supports_documents, supports_reasoning, supports_json_schema, native_search,
            price_in, price_out, price_cached, kind, price_per_mchars, meta_source, capabilities_json, updated_at)
         VALUES ($provider_id, $model_id, $display_name, $protocol, $base_url, $supports_vision, $enabled, $context_window, $max_output_tokens,
            $supports_tools, $supports_streaming, $supports_documents, $supports_reasoning, $supports_json_schema, $native_search,
            $price_in, $price_out, $price_cached, $kind, $price_per_mchars, $meta_source, $capabilities_json, $now)
         ON CONFLICT(provider_id, model_id) DO UPDATE SET
           display_name = excluded.display_name,
           protocol = excluded.protocol,
           base_url = excluded.base_url,
           supports_vision = excluded.supports_vision,
           enabled = excluded.enabled,
           context_window = excluded.context_window,
           max_output_tokens = excluded.max_output_tokens,
           supports_tools = excluded.supports_tools,
           supports_streaming = excluded.supports_streaming,
           supports_documents = excluded.supports_documents,
           supports_reasoning = excluded.supports_reasoning,
           supports_json_schema = excluded.supports_json_schema,
           native_search = excluded.native_search,
           price_in = excluded.price_in,
           price_out = excluded.price_out,
           price_cached = excluded.price_cached,
           kind = excluded.kind,
           price_per_mchars = excluded.price_per_mchars,
           meta_source = excluded.meta_source,
           capabilities_json = excluded.capabilities_json,
           updated_at = excluded.updated_at`,
      )
      .run({
        supports_tools: flagValue(kept("supportsTools")),
        supports_streaming: flagValue(kept("supportsStreaming")),
        supports_documents: flagValue(kept("supportsDocuments")),
        supports_reasoning: flagValue(kept("supportsReasoning")),
        supports_json_schema: flagValue(kept("supportsJsonSchema")),
        native_search: flagValue(kept("nativeSearch")),
        price_in: price(kept("priceIn")),
        price_out: price(kept("priceOut")),
        price_cached: price(kept("priceCached")),
        kind: modelKind(kept("kind")),
        price_per_mchars: price(kept("pricePerMChars")),
        meta_source: m.metaSource ?? current?.metaSource ?? "manual",
        capabilities_json: JSON.stringify(
          { ...current?.capabilities, ...sanitizeCaps(extendedSchema, m.capabilities) },
          (_, value) => value ?? undefined,
        ),
        provider_id: m.providerId,
        model_id: m.modelId,
        display_name: m.displayName,
        protocol: m.protocol,
        base_url: m.baseUrl,
        supports_vision: m.supportsVision === null ? null : m.supportsVision ? 1 : 0,
        enabled: m.enabled ? 1 : 0,
        context_window: contextWindow,
        max_output_tokens: maxOutputTokens,
        now: Math.max(Date.now(), (current?.updatedAt ?? 0) + 1),
      });
    const saved = this.getModel(m.providerId, m.modelId);
    if (!saved) throw new Error(`provider model ${m.providerId}/${m.modelId} was not saved`);
    return saved;
  }

  /**
   * Stores the calibration ratio of a model the operator has listed. A model
   * without a row is left alone (no row is invented for it); returns whether
   * a row was updated.
   */
  setTokenRatio(providerId: string, modelId: string, ratio: number): boolean {
    return (
      this.db
        .query("UPDATE provider_models SET token_ratio = $ratio WHERE provider_id = $provider_id AND model_id = $model_id")
        .run({ provider_id: providerId, model_id: modelId, ratio }).changes > 0
    );
  }

  /**
   * Records what a probe or a provider's listing said about a model the
   * operator has listed, without touching what a more trusted source set: a
   * field is written only while it is unset. Returns whether a row changed.
   */
  fillModelMeta(providerId: string, modelId: string, meta: Partial<ModelMeta>, source: MetaSource,
    limits?: Pick<ProviderModelInput, "contextWindow" | "maxOutputTokens">): boolean {
    const current = this.getModel(providerId, modelId);
    if (!current) return false;
    const patch: Partial<ModelMeta> = {};
    for (const key of Object.keys(EMPTY_MODEL_META) as (keyof ModelMeta)[]) {
      const value = meta[key];
      if (value === undefined || value === null || current[key] !== null) continue;
      (patch as Record<string, unknown>)[key] = value;
    }
    const context = current.contextWindow ?? limits?.contextWindow ?? null;
    const output = current.maxOutputTokens ?? limits?.maxOutputTokens ?? null;
    const hasMeta = Object.keys(patch).length > 0;
    if (!hasMeta && context === current.contextWindow && output === current.maxOutputTokens) return false;
    const rank = (s: MetaSource) => META_SOURCES.indexOf(s);
    const origin = hasMeta && rank(source) < rank(current.metaSource) ? source : current.metaSource;
    return this.db.query(
      `UPDATE provider_models SET
         context_window = COALESCE(context_window, ?), max_output_tokens = COALESCE(max_output_tokens, ?),
         supports_tools = COALESCE(supports_tools, ?), supports_streaming = COALESCE(supports_streaming, ?),
         supports_documents = COALESCE(supports_documents, ?), supports_reasoning = COALESCE(supports_reasoning, ?),
         supports_json_schema = COALESCE(supports_json_schema, ?), native_search = COALESCE(native_search, ?),
         price_in = COALESCE(price_in, ?), price_out = COALESCE(price_out, ?), price_cached = COALESCE(price_cached, ?),
         kind = COALESCE(kind, ?), price_per_mchars = COALESCE(price_per_mchars, ?), meta_source = ?, updated_at = ?
       WHERE provider_id = ? AND model_id = ?`,
    ).run(context, output, flagValue(patch.supportsTools ?? null), flagValue(patch.supportsStreaming ?? null),
      flagValue(patch.supportsDocuments ?? null), flagValue(patch.supportsReasoning ?? null),
      flagValue(patch.supportsJsonSchema ?? null), flagValue(patch.nativeSearch ?? null),
      price(patch.priceIn), price(patch.priceOut), price(patch.priceCached), modelKind(patch.kind),
      price(patch.pricePerMChars), origin, Date.now(), providerId, modelId).changes > 0;
  }

  /** Sets one capability flag from an observation (a probe), whatever was stored. */
  setModelFlag(providerId: string, modelId: string, key: "supportsTools" | "supportsStreaming" | "supportsJsonSchema", value: boolean): boolean {
    const current = this.getModel(providerId, modelId);
    if (!current || current[key] === value) return false;
    this.upsertModel({ ...current, [key]: value });
    return true;
  }

  /**
   * Keeps whether the provider's own web search works with a model, as one real search found. A model without a
   * row gets one (the chat model of a relay is often typed in by hand); every other value of a row stays.
   */
  noteNativeSearch(providerId: string, modelId: string, works: boolean): void {
    const current = this.getModel(providerId, modelId);
    // What the operator set on the row stays: only an unknown value is filled in.
    if ((current && current.nativeSearch !== null && current.nativeSearch !== undefined) || !this.get(providerId)) return;
    this.upsertModel(current
      ? { ...current, nativeSearch: works }
      : { providerId, modelId, displayName: "", protocol: null, baseUrl: null, supportsVision: null, enabled: true, nativeSearch: works });
  }

  deleteModel(providerId: string, modelId: string): boolean {
    return (
      this.db
        .query("DELETE FROM provider_models WHERE provider_id = $provider_id AND model_id = $model_id")
        .run({ provider_id: providerId, model_id: modelId }).changes > 0
    );
  }
}
