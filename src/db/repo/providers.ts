import type { Db } from "../client";

export const PROTOCOLS = ["openai", "anthropic", "gemini", "openai-responses"] as const;
export type Protocol = (typeof PROTOCOLS)[number];

export const MODEL_SLOTS = ["chat", "guard", "digest", "planner"] as const;
export type ModelSlotName = (typeof MODEL_SLOTS)[number];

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
}
