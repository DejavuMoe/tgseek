import type { Db } from "../client";

interface UsageEvent {
  createdAt?: number;
  slot: string;
  providerId: string;
  modelId: string;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  latencyMs?: number;
  ok?: boolean;
  isFallback?: boolean;
}

interface UsageTotals {
  calls: number;
  failures: number;
  fallbackCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  latencyMs: number;
}

const TOTALS = `
  COUNT(*) AS calls,
  COALESCE(SUM(1 - ok), 0) AS failures,
  COALESCE(SUM(is_fallback), 0) AS fallbackCalls,
  COALESCE(SUM(input_tokens), 0) AS inputTokens,
  COALESCE(SUM(output_tokens), 0) AS outputTokens,
  COALESCE(SUM(cached_tokens), 0) AS cachedTokens,
  COALESCE(ROUND(AVG(latency_ms)), 0) AS latencyMs
`;

export class UsageRepo {
  constructor(private readonly db: Db) {}

  record(event: UsageEvent): void {
    this.db.query(`
      INSERT INTO usage_events (
        created_at, slot, provider_id, model_id, input_tokens, output_tokens, cached_tokens, latency_ms, ok, is_fallback
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      event.createdAt ?? Date.now(), event.slot, event.providerId, event.modelId,
      event.inputTokens ?? 0, event.outputTokens ?? 0, event.cachedTokens ?? 0, event.latencyMs ?? 0,
      event.ok === false ? 0 : 1, event.isFallback ? 1 : 0,
    );
  }

  summarize(sinceMs: number) {
    const totals = this.db.query<UsageTotals, [number]>(
      `SELECT ${TOTALS} FROM usage_events WHERE created_at >= ?`,
    ).get(sinceMs)!;
    const bySlot = this.db.query<UsageTotals & { slot: string }, [number]>(
      `SELECT slot, ${TOTALS} FROM usage_events WHERE created_at >= ? GROUP BY slot ORDER BY slot`,
    ).all(sinceMs);
    const byModel = this.db.query<UsageTotals & { providerId: string; modelId: string }, [number]>(
      `SELECT provider_id AS providerId, model_id AS modelId, ${TOTALS}
       FROM usage_events WHERE created_at >= ? GROUP BY provider_id, model_id ORDER BY provider_id, model_id`,
    ).all(sinceMs);
    return { ...totals, bySlot, byModel };
  }

  purgeOlderThan(cutoffMs: number): number {
    return this.db.query("DELETE FROM usage_events WHERE created_at < ?").run(cutoffMs).changes;
  }
}
