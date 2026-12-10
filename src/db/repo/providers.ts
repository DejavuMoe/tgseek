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
export const MULTIMODAL_SLOTS = ["stt", "tts", "image", "embedding"] as const;
export const MODEL_SLOTS = [...TEXT_MODEL_SLOTS, ...MULTIMODAL_SLOTS] as const;
export type ModelSlotName = (typeof MODEL_SLOTS)[number];
export type MultimodalSlotName = (typeof MULTIMODAL_SLOTS)[number];

export interface Provider {
  id: string;
  protocol: Protocol;
  baseUrl: string;
  apiKey: string;
  extraHeaders: Record<string, string>;
  enabled: boolean;
  updatedAt: number;
}

export interface ModelSlot {
  slot: ModelSlotName;
  providerId: string;
  modelId: string;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
  updatedAt: number;
}

/** Optional per-model entry saved under a provider (for multi-model gateways & vision overrides). */
export interface ProviderModel {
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
  updatedAt: number;
}

/** A model row as callers write it: the limits are optional and kept when left out. */
export type ProviderModelInput = Omit<ProviderModel, "updatedAt" | "contextWindow" | "maxOutputTokens" | "tokenRatio"> & {
  contextWindow?: number | null;
  maxOutputTokens?: number | null;
};

interface ProviderRow {
  id: string;
  protocol: string;
  base_url: string;
  api_key: string;
  extra_headers_json: string;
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
  updated_at: number;
}

interface ProviderModelRow {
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
  updated_at: number;
}

function toProvider(row: ProviderRow): Provider {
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
    extraHeaders: headers,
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
    updatedAt: row.updated_at,
  };
}

function toProviderModel(row: ProviderModelRow): ProviderModel {
  return {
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
    updatedAt: row.updated_at,
  };
}

export class ProvidersRepo {
  constructor(private readonly db: Db) {}

  count(): number {
    return this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM providers").get()?.n ?? 0;
  }

  get(id: string): Provider | null {
    const row = this.db
      .query<ProviderRow, { id: string }>("SELECT * FROM providers WHERE id = $id")
      .get({ id });
    return row ? toProvider(row) : null;
  }

  list(): Provider[] {
    return this.db.query<ProviderRow, []>("SELECT * FROM providers ORDER BY id").all().map(toProvider);
  }

  upsert(p: Omit<Provider, "updatedAt">): Provider {
    this.db
      .query(
        `INSERT INTO providers (id, protocol, base_url, api_key, extra_headers_json, enabled, updated_at)
         VALUES ($id, $protocol, $base_url, $api_key, $extra_headers_json, $enabled, $now)
         ON CONFLICT(id) DO UPDATE SET
           protocol = excluded.protocol,
           base_url = excluded.base_url,
           api_key = excluded.api_key,
           extra_headers_json = excluded.extra_headers_json,
           enabled = excluded.enabled,
           updated_at = excluded.updated_at`,
      )
      .run({
        id: p.id,
        protocol: p.protocol,
        base_url: p.baseUrl,
        api_key: p.apiKey,
        extra_headers_json: JSON.stringify(p.extraHeaders),
        enabled: p.enabled ? 1 : 0,
        now: Date.now(),
      });
    const saved = this.get(p.id);
    if (!saved) throw new Error(`provider ${p.id} was not saved`);
    return saved;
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

  assignSlot(s: Omit<ModelSlot, "updatedAt">): ModelSlot {
    this.db
      .query(
        `INSERT INTO model_slots (slot, provider_id, model_id, temperature, max_tokens, timeout_ms, updated_at)
         VALUES ($slot, $provider_id, $model_id, $temperature, $max_tokens, $timeout_ms, $now)
         ON CONFLICT(slot) DO UPDATE SET
           provider_id = excluded.provider_id,
           model_id = excluded.model_id,
           temperature = excluded.temperature,
           max_tokens = excluded.max_tokens,
           timeout_ms = excluded.timeout_ms,
           updated_at = excluded.updated_at`,
      )
      .run({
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

  /** Saves a model row. `contextWindow` and `maxOutputTokens` left `undefined` keep their stored values. */
  upsertModel(m: ProviderModelInput): ProviderModel {
    const current = this.getModel(m.providerId, m.modelId);
    const contextWindow = m.contextWindow === undefined ? (current?.contextWindow ?? null) : m.contextWindow;
    const maxOutputTokens = m.maxOutputTokens === undefined ? (current?.maxOutputTokens ?? null) : m.maxOutputTokens;
    this.db
      .query(
        `INSERT INTO provider_models
           (provider_id, model_id, display_name, protocol, base_url, supports_vision, enabled, context_window, max_output_tokens, updated_at)
         VALUES ($provider_id, $model_id, $display_name, $protocol, $base_url, $supports_vision, $enabled, $context_window, $max_output_tokens, $now)
         ON CONFLICT(provider_id, model_id) DO UPDATE SET
           display_name = excluded.display_name,
           protocol = excluded.protocol,
           base_url = excluded.base_url,
           supports_vision = excluded.supports_vision,
           enabled = excluded.enabled,
           context_window = excluded.context_window,
           max_output_tokens = excluded.max_output_tokens,
           updated_at = excluded.updated_at`,
      )
      .run({
        provider_id: m.providerId,
        model_id: m.modelId,
        display_name: m.displayName,
        protocol: m.protocol,
        base_url: m.baseUrl,
        supports_vision: m.supportsVision === null ? null : m.supportsVision ? 1 : 0,
        enabled: m.enabled ? 1 : 0,
        context_window: contextWindow,
        max_output_tokens: maxOutputTokens,
        now: Date.now(),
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

  deleteModel(providerId: string, modelId: string): boolean {
    return (
      this.db
        .query("DELETE FROM provider_models WHERE provider_id = $provider_id AND model_id = $model_id")
        .run({ provider_id: providerId, model_id: modelId }).changes > 0
    );
  }
}
