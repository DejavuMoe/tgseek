import { attributedJobId } from "../../util/attribution";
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
  /** Whom the call was for (`<instanceId>:user:<userId>`); null for work nobody asked for in person. */
  callerKey?: string | null;
  /** What the call cost in millionths of a US dollar; null when the model has no known price. */
  costMicroUsd?: number | null;
  /** The scheduled job the call was made for; read from the running job when absent (`withJobAttribution`). */
  jobId?: string | null;
}

/** What a job's model calls used: in one run, or over a period. */
export interface JobSpend {
  calls: number;
  tokens: number;
  costMicroUsd: number;
  /** Tokens of calls whose model had no price, so the cost above leaves them out. */
  unpricedTokens: number;
}

interface UsageTotals {
  calls: number;
  failures: number;
  fallbackCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  latencyMs: number;
  /** Sum of the priced calls, in millionths of a US dollar. */
  costMicroUsd: number;
  /** Tokens of calls whose model had no price, so the cost above leaves them out. */
  unpricedTokens: number;
}

/** A balance and the last ledger row included in it. */
export interface SpendSnapshot extends SpendFilter {
  readonly sinceMs: number;
  /** Local writes and changes by other SQLite connections are tracked separately. */
  readonly revision: number | null;
  readonly dataVersion: number;
  readonly lastId: number;
  readonly spend: UsageSpend;
}

export interface SpendFilter {
  readonly scopeKey?: string;
  readonly callerKey?: string;
}

/** What one day, conversation or person spent. */
export interface UsageSpend {
  tokens: number;
  costMicroUsd: number;
}

const TOTALS = `
  COUNT(*) AS calls,
  COALESCE(SUM(1 - ok), 0) AS failures,
  COALESCE(SUM(is_fallback), 0) AS fallbackCalls,
  COALESCE(SUM(input_tokens), 0) AS inputTokens,
  COALESCE(SUM(output_tokens), 0) AS outputTokens,
  COALESCE(SUM(cached_tokens), 0) AS cachedTokens,
  COALESCE(ROUND(AVG(latency_ms)), 0) AS latencyMs,
  COALESCE(SUM(cost_micro_usd), 0) AS costMicroUsd,
  COALESCE(SUM(CASE WHEN cost_micro_usd IS NULL AND ok = 1 THEN max(input_tokens, 0) + max(output_tokens, 0) ELSE 0 END), 0) AS unpricedTokens
`;

const TOKENS = "max(input_tokens, 0) + max(output_tokens, 0)";

// A quiet caller should use its own index instead of scanning a large burst from other conversations.
const MAX_DELTA_WRITES = 256;

/** Rows written before purposes existed have none; they are reported as `other`. */
const PURPOSE = "CASE WHEN purpose = '' THEN 'other' ELSE purpose END";

export class UsageRepo {
  /** Local writes to usage_events, counted by `record` and `purgeOlderThan`. */
  private revision = 0;
  /**
   * The revision of the last write that changed or removed rows already counted.
   * A cached balance adds only rows with a higher id, so every path that UPDATEs or
   * DELETEs existing rows must set `lastPurge = ++this.revision`, as `purgeOlderThan` does;
   * this connection's own writes do not change `data_version`.
   */
  private lastPurge = 0;

  constructor(private readonly db: Db) {}

  record(event: UsageEvent): void {
    this.db.query(`
      INSERT INTO usage_events (
        created_at, slot, purpose, scope_key, provider_id, model_id,
        input_tokens, output_tokens, cached_tokens, latency_ms, ok, is_fallback, caller_key, cost_micro_usd, job_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      event.createdAt ?? Date.now(), event.slot, event.purpose ?? "other", event.scopeKey ?? null,
      event.providerId, event.modelId,
      event.inputTokens ?? 0, event.outputTokens ?? 0, event.cachedTokens ?? 0, event.latencyMs ?? 0,
      event.ok === false ? 0 : 1, event.isFallback ? 1 : 0,
      event.callerKey ?? null,
      typeof event.costMicroUsd === "number" && Number.isFinite(event.costMicroUsd) ? Math.max(0, Math.round(event.costMicroUsd)) : null,
      event.jobId === undefined ? attributedJobId() ?? null : event.jobId,
    );
    this.revision++;
  }

  /** What one job's model calls used between two times (one run), or since a time when `untilMs` is absent. */
  jobSpend(jobId: string, sinceMs: number, untilMs?: number): JobSpend {
    const row = this.db.query<JobSpend, [string, number, number]>(`
      SELECT COUNT(*) AS calls, COALESCE(SUM(${TOKENS}), 0) AS tokens, COALESCE(SUM(cost_micro_usd), 0) AS costMicroUsd,
        COALESCE(SUM(CASE WHEN cost_micro_usd IS NULL AND ok = 1 THEN ${TOKENS} ELSE 0 END), 0) AS unpricedTokens
      FROM usage_events WHERE job_id = ? AND created_at >= ? AND created_at <= ?
    `).get(jobId, sinceMs, untilMs ?? Number.MAX_SAFE_INTEGER);
    return row ?? { calls: 0, tokens: 0, costMicroUsd: 0, unpricedTokens: 0 };
  }

  /** What every job's model calls used since a time, keyed by job id (jobs without calls are absent). */
  spendByJob(sinceMs: number): Map<string, JobSpend> {
    const rows = this.db.query<JobSpend & { jobId: string }, [number]>(`
      SELECT job_id AS jobId, COUNT(*) AS calls, COALESCE(SUM(${TOKENS}), 0) AS tokens, COALESCE(SUM(cost_micro_usd), 0) AS costMicroUsd,
        COALESCE(SUM(CASE WHEN cost_micro_usd IS NULL AND ok = 1 THEN ${TOKENS} ELSE 0 END), 0) AS unpricedTokens
      FROM usage_events WHERE job_id IS NOT NULL AND created_at >= ? GROUP BY job_id
    `).all(sinceMs);
    return new Map(rows.map(({ jobId, ...spend }) => [jobId, spend]));
  }

  /** Tokens and cost since `sinceMs`: of everything, of one conversation, or of one person. */
  spend(sinceMs: number, by: SpendFilter = {}): UsageSpend {
    return this.spendSnapshot(sinceMs, by).spend;
  }

  private reusable(sinceMs: number, by: SpendFilter, snapshot?: SpendSnapshot): SpendSnapshot | undefined {
    if (!snapshot || snapshot.revision === null || snapshot.revision < this.lastPurge) return;
    if (snapshot.sinceMs !== sinceMs || snapshot.scopeKey !== by.scopeKey || snapshot.callerKey !== by.callerKey) return;
    const writes = this.revision - snapshot.revision;
    if (writes >= 0 && writes <= MAX_DELTA_WRITES) return snapshot;
  }

  /** Refresh a cached sum for the same time window and subjects. A purge invalidates every prior sum. */
  spendSnapshot(sinceMs: number, by: SpendFilter, previous?: SpendSnapshot): SpendSnapshot {
    // A transaction may roll back and reuse row ids. Do not cache an uncommitted balance.
    const committed = !this.db.inTransaction;
    const base = committed ? this.reusable(sinceMs, by, previous) : undefined;
    if (base?.revision === this.revision) return base;

    const afterId = base?.lastId ?? 0;
    const where = ["created_at >= ?"];
    const args: (string | number)[] = [sinceMs];
    // In the short interval between checks, seek by the AUTOINCREMENT primary key.
    // Otherwise SQLite can walk the entire day through the scope or caller index.
    const scan = afterId > 0 ? "NOT INDEXED" : "";
    if (afterId > 0) {
      where.push("id > ?");
      args.push(afterId);
    }
    if (by.scopeKey !== undefined) {
      where.push("scope_key = ?");
      args.push(by.scopeKey);
    }
    if (by.callerKey !== undefined) {
      where.push("caller_key = ?");
      args.push(by.callerKey);
    }
    // Capture the last id in the same SQLite snapshot, even when no new row matched this filter.
    const row = this.db.query<UsageSpend & { lastId: number; dataVersion: number }, (string | number)[]>(
      `SELECT COALESCE(SUM(${TOKENS}), 0) AS tokens, COALESCE(SUM(cost_micro_usd), 0) AS costMicroUsd,
              COALESCE((SELECT MAX(id) FROM usage_events), 0) AS lastId,
              (SELECT data_version FROM pragma_data_version) AS dataVersion
       FROM usage_events ${scan} WHERE ${where.join(" AND ")}`,
    ).get(...args)!;
    // An external writer may have changed an earlier row. Discard the delta and recompute once.
    if (base && row.dataVersion !== base.dataVersion) return this.spendSnapshot(sinceMs, by);
    return {
      sinceMs,
      scopeKey: by.scopeKey,
      callerKey: by.callerKey,
      revision: committed && Number.isSafeInteger(row.lastId) ? this.revision : null,
      dataVersion: row.dataVersion,
      lastId: row.lastId,
      spend: {
        tokens: (base?.spend.tokens ?? 0) + row.tokens,
        costMicroUsd: (base?.spend.costMicroUsd ?? 0) + row.costMicroUsd,
      },
    };
  }

  /** The conversations that spent most since `sinceMs`. */
  byScope(sinceMs: number, limit = 10): Array<UsageSpend & { scopeKey: string; calls: number }> {
    return this.db.query<UsageSpend & { scopeKey: string; calls: number }, [number, number]>(
      `SELECT scope_key AS scopeKey, COUNT(*) AS calls, COALESCE(SUM(${TOKENS}), 0) AS tokens, COALESCE(SUM(cost_micro_usd), 0) AS costMicroUsd
       FROM usage_events WHERE created_at >= ? AND scope_key IS NOT NULL GROUP BY scope_key
       ORDER BY costMicroUsd DESC, tokens DESC LIMIT ?`,
    ).all(sinceMs, limit);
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
    const count = this.db.query("DELETE FROM usage_events WHERE created_at < ?").run(cutoffMs).changes;
    if (count) this.lastPurge = ++this.revision;
    return count;
  }
}
