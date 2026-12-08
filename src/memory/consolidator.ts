/**
 * L2 long-term memory consolidation (§12.4.1), run by daily maintenance.
 *
 * 1. Deterministic: drops expired memories and merges exact / normalized
 *    duplicates (same wording once case, width, spacing and punctuation are
 *    ignored, same member), keeping the richer (then newer) one.
 * 2. Optional LLM pass: when a scope has enough not-yet-reviewed memories, the
 *    digest slot proposes merges of redundant or conflicting facts as strict
 *    JSON, validated before anything is written.
 *
 * Hard invariant: pinned memories and the owner's global scope are never
 * modified or deleted here.
 */
import { z } from "zod";
import type { Repos } from "../db/repo";
import { MEMORY_CATEGORIES, normalizeFact, type Memory } from "../db/repo/memories";
import { UNTRUSTED_DATA_RULE } from "../llm/prompts";
import type { LlmClient } from "../llm/types";
import { TaskTracker } from "../util/tasks";
import type { Logger } from "../logger";

export const GLOBAL_SCOPE_KEY = "global";
/** A scope needs at least this many unreviewed non-pinned memories before the LLM pass runs. */
export const LLM_CONSOLIDATION_MIN = 15;
/** Memories shown to the model per scope and pass. */
const LLM_BATCH = 80;
const MAX_FACT_CHARS = 300;

export interface ConsolidationReport {
  scopes: number;
  expired: number;
  /** Duplicates removed by the deterministic pass. */
  deduplicated: number;
  /** Memories removed because the LLM merged them into another one. */
  merged: number;
  failedScopes?: number;
}

export interface ConsolidateOptions {
  now?: number;
  manual?: boolean;
  /** Enables the LLM-assisted pass. */
  llm?: LlmClient;
  log?: Logger;
  /** Restrict to these scopes (default: every scope holding memories). */
  scopeKeys?: readonly string[];
  minForLlm?: number;
  signal?: AbortSignal;
}

function emptyReport(): ConsolidationReport {
  return { scopes: 0, expired: 0, deduplicated: 0, merged: 0 };
}

function eligibleScopes(repos: Repos, only?: readonly string[]): string[] {
  return (only ?? repos.memories.listScopes()).filter((k) => k !== GLOBAL_SCOPE_KEY);
}

/** Richer wins (longer fact), then newer (higher id). */
function better(a: Memory, b: Memory): Memory {
  const la = [...a.fact].length;
  const lb = [...b.fact].length;
  if (la !== lb) return la > lb ? a : b;
  return a.id > b.id ? a : b;
}

/** Deterministic pass for one non-global scope. */
function dedupeScope(repos: Repos, scopeKey: string, now: number): { expired: number; deduplicated: number } {
  const { memories } = repos;
  const expired = memories.purgeExpiredInScope(scopeKey, now);
  const groups = new Map<string, Memory[]>();
  for (const m of memories.listForConsolidation(scopeKey, 5000, now)) {
    const key = normalizeFact(m.fact);
    if (!key) continue;
    const groupKey = `${m.targetUserId ?? ""}|${key}`;
    const list = groups.get(groupKey);
    if (list) list.push(m);
    else groups.set(groupKey, [m]);
  }
  let deduplicated = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const keeper = group.reduce(better);
    let supersedes: number | null = null;
    for (const m of group) {
      if (m.id === keeper.id || m.pinned) continue;
      if (memories.delete(scopeKey, m.id)) {
        deduplicated++;
        supersedes = supersedes === null ? m.id : Math.max(supersedes, m.id);
      }
    }
    if (supersedes !== null) memories.markConsolidated(keeper.id, supersedes, now);
  }
  return { expired, deduplicated };
}

/** Synchronous deterministic consolidation of every non-global scope (daily housekeeping). */
export function consolidateDeterministic(repos: Repos, opts: Pick<ConsolidateOptions, "now" | "scopeKeys"> = {}): ConsolidationReport {
  const now = opts.now ?? Date.now();
  const report = emptyReport();
  for (const scopeKey of eligibleScopes(repos, opts.scopeKeys)) {
    const r = repos.db.transaction(() => dedupeScope(repos, scopeKey, now))();
    report.scopes++;
    report.expired += r.expired;
    report.deduplicated += r.deduplicated;
  }
  return report;
}

// ---------------------------------------------------------------------------
// LLM-assisted pass

export const MergePlanSchema = z.object({
  merges: z
    .array(
      z.object({
        mergeIds: z.array(z.number().int().positive()).min(2).max(20),
        mergedFact: z.string().trim().min(2).max(MAX_FACT_CHARS),
        category: z.enum(MEMORY_CATEGORIES).optional(),
      }),
    )
    .max(30),
});
export type MergePlan = z.infer<typeof MergePlanSchema>;

export const CONSOLIDATION_PROMPT = `你在整理一个 Telegram 会话的长期记忆库。输入是若干条记忆，每行格式为「#id [类别] [关于 tg_id] 内容」。
找出说的是同一件事的重复条目、可以合成一句的零散条目，以及前后矛盾的条目（以 id 更大、更新的为准），把它们合并成一句写清主语的记忆。
只输出一个 JSON 对象，不要输出其他文字或代码块标记：
{"merges":[{"mergeIds":[3,8],"mergedFact":"合并后的一句话","category":"fact"}]}
规则：
- 每组至少 2 个 id，只能用输入里出现的 id，同一个 id 只能出现在一组；关于不同成员的记忆不要合并；
- category 只能是 fact、preference、rule、event 之一，不确定就省略；
- mergedFact 不超过 ${MAX_FACT_CHARS} 字，只依据原有内容，不编造；
- 没有需要合并的就输出 {"merges":[]}。
${UNTRUSTED_DATA_RULE}`;

function memoryLine(m: Memory): string {
  const about = m.targetUserId ? ` [关于 tg_id:${m.targetUserId}]` : "";
  return `#${m.id} [${m.category}]${about} ${m.fact.replace(/\s+/g, " ")}`;
}

/** Extracts the first JSON object from a model reply (tolerates code fences and stray text). */
export function parseMergePlan(text: string): MergePlan | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = MergePlanSchema.safeParse(JSON.parse(text.slice(start, end + 1)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Applies a validated plan to one scope; returns how many memories were merged away. */
export function applyMergePlan(repos: Repos, scopeKey: string, candidates: readonly Memory[], plan: MergePlan, now: number): number {
  if (scopeKey === GLOBAL_SCOPE_KEY) return 0;
  const { memories } = repos;
  const byId = new Map(candidates.filter((m) => !m.pinned && m.scopeKey === scopeKey).map((m) => [m.id, m]));
  const used = new Set<number>();
  let merged = 0;
  for (const group of plan.merges) {
    const ids = [...new Set(group.mergeIds)];
    if (ids.length < 2 || ids.some((id) => used.has(id) || !byId.has(id))) continue;
    const members = ids.map((id) => byId.get(id)!);
    if (new Set(members.map((m) => m.targetUserId ?? 0)).size > 1) continue;
    // Re-read: the row must still exist, be non-pinned and belong to the scope.
    const live = members.map((m) => memories.get(scopeKey, m.id));
    if (live.some((m) => !m || m.pinned)) continue;
    const keeper = live.reduce((a, b) => (a!.id > b!.id ? a : b))!;
    const dup = memories.findDuplicate(scopeKey, group.mergedFact, now);
    if (dup && !ids.includes(dup.id)) continue;
    for (const id of ids) used.add(id);
    memories.update(scopeKey, keeper.id, { fact: group.mergedFact, category: group.category, updatedAt: now });
    let supersedes = 0;
    for (const m of live) {
      if (m!.id === keeper.id) continue;
      if (memories.delete(scopeKey, m!.id)) {
        merged++;
        supersedes = Math.max(supersedes, m!.id);
      }
    }
    memories.markConsolidated(keeper.id, supersedes || undefined, now);
  }
  return merged;
}

/**
 * Full consolidation: the deterministic pass for every non-global scope,
 * then (with `llm`) the LLM pass for scopes with at least `minForLlm`
 * unreviewed non-pinned memories. A failing scope is logged and skipped.
 */
export async function consolidateMemories(repos: Repos, opts: ConsolidateOptions = {}): Promise<ConsolidationReport> {
  const now = opts.now ?? Date.now();
  const report = consolidateDeterministic(repos, { now, scopeKeys: opts.scopeKeys });
  if (!opts.llm && !opts.manual) return report;
  const minForLlm = opts.minForLlm ?? (opts.manual ? 2 : LLM_CONSOLIDATION_MIN);
  for (const scopeKey of eligibleScopes(repos, opts.scopeKeys)) {
    if (opts.signal?.aborted) break;
    const candidates = repos.memories
      .listForConsolidation(scopeKey, 5000, now)
      .filter((m) => m.consolidatedAt === null)
      .slice(-LLM_BATCH);
    if (opts.manual && candidates.length === 1) {
      repos.memories.markConsolidated(candidates[0]!.id, undefined, now);
      continue;
    }
    if (!opts.llm || candidates.length < minForLlm) continue;
    try {
      const res = await opts.llm.generate({
        slot: "digest",
        sessionKey: `consolidate:${scopeKey}`,
        messages: [
          { role: "system", content: CONSOLIDATION_PROMPT },
          { role: "user", content: candidates.map(memoryLine).join("\n") },
        ],
        jsonMode: true,
        abortSignal: opts.signal,
      });
      opts.signal?.throwIfAborted();
      const plan = parseMergePlan(res.text);
      if (!plan) {
        report.failedScopes = (report.failedScopes ?? 0) + 1;
        opts.log?.warn("memory consolidation: invalid model output", { scopeKey });
        continue;
      }
      repos.db.transaction(() => {
        // An admin can edit a memory while the model is thinking. Review only the original versions.
        const unchanged = candidates.filter(m => {
          const live = repos.memories.get(scopeKey, m.id);
          return live && !live.pinned && live.updatedAt === m.updatedAt && live.fact === m.fact &&
            live.category === m.category && live.expiresAt === m.expiresAt;
        });
        report.merged += applyMergePlan(repos, scopeKey, unchanged, plan, now);
        for (const m of unchanged) repos.memories.markConsolidated(m.id, undefined, now);
      })();
    } catch (err) {
      report.failedScopes = (report.failedScopes ?? 0) + 1;
      opts.log?.warn("memory consolidation failed", { scopeKey, err });
    }
  }
  return report;
}

type RunMode = "deterministic" | "full";
interface RunRow {
  runId: string; source: "manual" | "nightly"; mode: RunMode; scopeKey: string | null;
  status: "running" | "success" | "failed"; startedAt: number; finishedAt: number | null; reportJson: string | null;
}

/** One instance is shared by housekeeping and the admin API for the lifetime of the process. */
export class ConsolidationCoordinator {
  private running = false;

  constructor(private readonly repos: Repos, private readonly options: Pick<ConsolidateOptions, "llm" | "log" | "signal"> = {},
    private readonly tasks = new TaskTracker()) {
    repos.db.query("UPDATE consolidation_runs SET status='failed', finished_at=? WHERE status='running'").run(Date.now());
  }

  start(source: RunRow["source"], mode: RunMode, scopeKey?: string, now = Date.now()) {
    if (scopeKey === GLOBAL_SCOPE_KEY) throw new Error("Global memories cannot be consolidated");
    if (this.running || this.tasks.isClosed) return null;
    const runId = crypto.randomUUID();
    this.repos.db.query("INSERT INTO consolidation_runs (id,source,mode,scope_key,status,started_at) VALUES (?,?,?,?,'running',?)")
      .run(runId, source, mode, scopeKey ?? null, now);
    this.running = true;
    this.tasks.spawn(async () => {
      const finish = this.repos.db.query("UPDATE consolidation_runs SET status=?, finished_at=?, report_json=? WHERE id=?");
      try {
        if (source === "manual") await Bun.sleep(0);
        const options = { ...this.options, scopeKeys: scopeKey ? [scopeKey] : undefined, now, manual: source === "manual" };
        const report = mode === "full" ? await consolidateMemories(this.repos, options) : consolidateDeterministic(this.repos, options);
        this.options.signal?.throwIfAborted();
        finish.run(report.failedScopes ? "failed" : "success", Date.now(), JSON.stringify(report), runId);
      } catch (err) {
        finish.run("failed", Date.now(), null, runId);
        this.options.log?.warn("memory consolidation failed", { runId, err });
      } finally {
        this.running = false;
      }
    });
    return { runId, status: "running" as const };
  }

  get(runId: string) {
    const row = this.repos.db.query<RunRow, [string]>(`SELECT id AS runId, source, mode, scope_key AS scopeKey, status,
      started_at AS startedAt, finished_at AS finishedAt, report_json AS reportJson FROM consolidation_runs WHERE id=?`).get(runId);
    if (!row) return null;
    const { reportJson, ...run } = row;
    return { ...run, report: reportJson ? JSON.parse(reportJson) as ConsolidationReport : null };
  }
}
