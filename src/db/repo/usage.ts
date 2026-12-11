import type { Db } from "../client";

interface UsageEvent {
  createdAt?: number;
  slot: string;
  /** What the call was for (`chat`, `extract`, `goal`, `plugin:<id>`, …). */
  purpose?: string;
  /** Conversation the call belongs to, when there is one. */
  scopeKey?: string | null;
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

/** Rows written before purposes existed have none; they are reported as `other`. */
const PURPOSE = "CASE WHEN purpose = '' THEN 'other' ELSE purpose END";

export class UsageRepo {
  constructor(private readonly db: Db) {}

  record(event: UsageEvent): void {
    this.db.query(`
      INSERT INTO usage_events (
        created_at, slot, purpose, scope_key, provider_id, model_id,
        input_tokens, output_tokens, cached_tokens, latency_ms, ok, is_fallback
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      event.createdAt ?? Date.now(), event.slot, event.purpose ?? "other", event.scopeKey ?? null,
      event.providerId, event.modelId,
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
    const byPurpose = this.db.query<UsageTotals & { purpose: string }, [number]>(
      `SELECT ${PURPOSE} AS purpose, ${TOTALS} FROM usage_events WHERE created_at >= ? GROUP BY 1 ORDER BY calls DESC, 1`,
    ).all(sinceMs);
    const byModel = this.db.query<UsageTotals & { providerId: string; modelId: string }, [number]>(
      `SELECT provider_id AS providerId, model_id AS modelId, ${TOTALS}
       FROM usage_events WHERE created_at >= ? GROUP BY provider_id, model_id ORDER BY provider_id, model_id`,
    ).all(sinceMs);
    return { ...totals, bySlot, byPurpose, byModel };
  }

  /** Calls and tokens of one purpose since `sinceMs`, optionally in one conversation (for caps on background work). */
  countPurpose(purpose: string, sinceMs: number, scopeKey?: string): { calls: number; tokens: number } {
    const scoped = scopeKey === undefined ? "" : "AND scope_key = ?";
    const args: (string | number)[] = scopeKey === undefined ? [purpose, sinceMs] : [purpose, sinceMs, scopeKey];
    return this.db.query<{ calls: number; tokens: number }, (string | number)[]>(
      `SELECT COUNT(*) AS calls, COALESCE(SUM(max(input_tokens, 0) + max(output_tokens, 0)), 0) AS tokens
       FROM usage_events WHERE purpose = ? AND created_at >= ? ${scoped}`,
    ).get(...args)!;
  }

  purgeOlderThan(cutoffMs: number): number {
    return this.db.query("DELETE FROM usage_events WHERE created_at < ?").run(cutoffMs).changes;
  }
}
