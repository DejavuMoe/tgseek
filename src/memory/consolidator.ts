/**
 * Long-term memory consolidation, run by daily maintenance.
 *
 * 1. Deterministic: purges memories retired more than 30 days ago, drops
 *    expired ones, merges exact / normalized duplicates (same wording once
 *    case, width, spacing and punctuation are ignored, same member, same
 *    audience), keeping the richer (then newer) one, and archives unpinned
 *    low-confidence memories nothing has used for 180 days.
 * 2. Optional LLM pass: when a conversation has enough not-yet-reviewed
 *    memories, the digest slot sees them next to their nearest neighbours
 *    among ALL memories of the conversation and proposes merges of redundant
 *    or conflicting facts as strict JSON, validated before anything is written.
 *    A memory merged away is retired, not deleted. Rules are left out: the
 *    model neither sees them nor may reword or retire one.
 * 3. The conversation's `MEMORY.md` is rewritten from its strongest memories
 *    when they changed.
 *
 * Hard invariants: a pinned memory is never modified, retired or deleted
 * here. The owner's `global` scope and the profile scopes only get the
 * deterministic duplicate pass (and no expiry purge for `global`): an LLM
 * merge could rewrite an owner rule or move a private profile entry in front
 * of a group.
 */
import { z } from "zod";
import type { Repos } from "../db/repo";
import type { ConsolidationMode, ConsolidationSource } from "../db/repo/consolidation-runs";
import { MEMORY_CATEGORIES, normalizeFact, type Memory } from "../db/repo/memories";
import { createHash } from "node:crypto";
import { UNTRUSTED_DATA_RULE } from "../llm/prompts";
import { generateStructured, parseJsonAnswer } from "../llm/structured";
import { isContextOverflowError } from "../llm/tokens";
import type { LlmClient } from "../llm/types";
import { isProfileScopeKey } from "../scope";
import { TaskTracker } from "../util/tasks";
import { redact, type Logger } from "../logger";
import { MEMORY_NOTE_MAX_CHARS, type CuratedNotes } from "./notes";

export const GLOBAL_SCOPE_KEY = "global";
const DAY_MS = 86_400_000;
/** A retired memory can be restored for this long, then it is deleted. */
export const RETIRED_RETENTION_MS = 30 * DAY_MS;
/** Unpinned memories below `ARCHIVE_MAX_CONFIDENCE` that nothing used or edited for this long are archived. */
export const ARCHIVE_UNUSED_MS = 180 * DAY_MS;
export const ARCHIVE_MAX_CONFIDENCE = 0.8;
/** Reviewed neighbours shown to the model next to each unreviewed memory. */
const NEIGHBOURS_PER_MEMORY = 3;
/** A conversation needs this many memories before a `MEMORY.md` is written for it. */
export const MEMORY_NOTE_MIN_MEMORIES = 8;
const MEMORY_NOTE_INPUT_MEMORIES = 60;
/** A scope needs at least this many unreviewed non-pinned memories before the LLM pass runs. */
export const LLM_CONSOLIDATION_MIN = 15;
/** Memories shown to the model per scope and batch. */
export const LLM_BATCH = 25;
/** Maximum LLM merge batches drained for one scope per consolidation run. */
export const MAX_BATCHES_PER_SCOPE = 3;
/** A failed batch larger than this is split in half and retried once. */
const SPLIT_MIN_CANDIDATES = 8;
const MAX_FACT_CHARS = 300;
const MAX_FAILURE_REASON_CHARS = 200;

export interface ConsolidationReport {
  scopes: number;
  expired: number;
  /** Duplicates removed by the deterministic pass. */
  deduplicated: number;
  /** Memories retired because the LLM merged them into another one. */
  merged: number;
  /** Unpinned low-confidence memories archived after 180 unused days. */
  archived?: number;
  /** Retired memories deleted after their 30 days. */
  purged?: number;
  /** `MEMORY.md` notes rewritten. */
  notes?: number;
  failedScopes?: number;
  /** Concise scrubbed failure reason per failed scope (absent when no scope failed). */
  failureReasons?: Record<string, string>;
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
  /** Rewrites each conversation's `MEMORY.md` after its memories were reviewed (needs `llm`). */
  notes?: Pick<CuratedNotes, "memoryNoteSnapshot" | "writeMemoryNote">;
  /** A member's display name in a conversation, for `MEMORY.md`. */
  nameOf?: (scopeKey: string, userId: string) => string | null;
  /** Removes secrets and private data from text before it is stored. */
  scrub?: (text: string) => string;
  signal?: AbortSignal;
}

function emptyReport(): ConsolidationReport {
  return { scopes: 0, expired: 0, deduplicated: 0, merged: 0 };
}

function eligibleScopes(repos: Repos, only?: readonly string[]): string[] {
  return (only ?? repos.memories.listScopes()).filter((k) => k !== GLOBAL_SCOPE_KEY);
}

/** Scopes the LLM pass and `MEMORY.md` apply to: conversations only. */
function conversationScopes(repos: Repos, only?: readonly string[]): string[] {
  return eligibleScopes(repos, only).filter((k) => !isProfileScopeKey(k));
}

/** Richer wins (longer fact), then newer (higher id). */
function better(a: Memory, b: Memory): Memory {
  const la = [...a.fact].length;
  const lb = [...b.fact].length;
  if (la !== lb) return la > lb ? a : b;
  return a.id > b.id ? a : b;
}

/** Deterministic pass for one non-global scope. */
function dedupeScope(repos: Repos, scopeKey: string, now: number): { expired: number; deduplicated: number; archived: number } {
  const { memories } = repos;
  const expired = memories.purgeExpiredInScope(scopeKey, now);
  let archived = 0;
  // A person's profile is put into their turns without being recalled, so nothing marks its entries as used: they
  // are never archived for want of use.
  if (!isProfileScopeKey(scopeKey)) {
    for (const stale of memories.listUnused(scopeKey, now - ARCHIVE_UNUSED_MS, ARCHIVE_MAX_CONFIDENCE, 500, now)) {
      if (memories.retire(scopeKey, stale.id, "unused", { at: now })) archived++;
    }
  }
  const groups = new Map<string, Memory[]>();
  for (const m of memories.listForConsolidation(scopeKey, 5000, now)) {
    const key = normalizeFact(m.fact);
    if (!key) continue;
    // Entries with different audiences are never folded together (a profile's private and shared entries).
    const groupKey = `${m.targetUserId ?? ""}|${m.visibility}|${key}`;
    const list = groups.get(groupKey);
    if (list) list.push(m);
    else groups.set(groupKey, [m]);
  }
  let deduplicated = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // A rule is never dropped in favour of a fact with the same words: among duplicates a rule is the one kept.
    const rules = group.filter((m) => m.category === "rule");
    const keeper = (rules.length ? rules : group).reduce(better);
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
  return { expired, deduplicated, archived };
}

/**
 * The owner's global scope: only unpinned exact duplicates are removed, and a
 * pinned entry always wins over an unpinned copy of itself.
 */
function dedupeGlobal(repos: Repos, now: number): number {
  const { memories } = repos;
  const pinned = new Set(memories.listPinned(GLOBAL_SCOPE_KEY, 100, now).map((m) => normalizeFact(m.fact)));
  const seen = new Map<string, Memory>();
  let removed = 0;
  // Newest first, so the newest unpinned copy is the one kept.
  for (const m of memories.listForConsolidation(GLOBAL_SCOPE_KEY, 5000, now).reverse()) {
    const key = normalizeFact(m.fact);
    if (!key) continue;
    if (pinned.has(key) || seen.has(key)) {
      if (memories.delete(GLOBAL_SCOPE_KEY, m.id)) removed++;
    } else {
      seen.set(key, m);
    }
  }
  return removed;
}

/** Synchronous deterministic consolidation of every non-global scope (daily housekeeping). */
export function consolidateDeterministic(repos: Repos, opts: Pick<ConsolidateOptions, "now" | "scopeKeys"> = {}): ConsolidationReport {
  const now = opts.now ?? Date.now();
  const report = emptyReport();
  if (!opts.scopeKeys) {
    const purged = repos.memories.purgeRetired(now - RETIRED_RETENTION_MS);
    if (purged) report.purged = purged;
    report.deduplicated += repos.db.transaction(() => dedupeGlobal(repos, now))();
  }
  for (const scopeKey of eligibleScopes(repos, opts.scopeKeys)) {
    const r = repos.db.transaction(() => dedupeScope(repos, scopeKey, now))();
    report.scopes++;
    report.expired += r.expired;
    report.deduplicated += r.deduplicated;
    if (r.archived) report.archived = (report.archived ?? 0) + r.archived;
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

export const CONSOLIDATION_PROMPT = `You tidy the long-term memory of one chat conversation. Each input line is "#id [category] [about user_id:ID] text". Lines marked [reviewed] were checked before and are listed because they resemble a newer line.
Find entries that say the same thing, scattered entries that belong in one sentence, and entries that contradict each other (the one with the larger id is newer and wins). Merge each such group into one sentence that names its subject.
Answer with one JSON object and nothing else:
{"merges":[{"mergeIds":[3,8],"mergedFact":"one merged sentence","category":"fact"}]}
Rules:
- A group has at least 2 ids, uses only ids from the input, and an id appears in one group only. Never merge memories about different members.
- "category" is one of fact, preference, rule, event; leave it out when unsure.
- "mergedFact" has at most ${MAX_FACT_CHARS} characters, is written in the language of the entries, and says only what the entries say.
- Answer {"merges":[]} when nothing needs merging.
${UNTRUSTED_DATA_RULE}`;

export const MEMORY_NOTE_PROMPT = `You write the standing notes of one chat conversation for a chat assistant, from its long-term memory. Each input line is "[category] [about NAME] text"; lines marked [pinned] are standing rules.
Write short Markdown with these three sections, leaving out a section that would be empty:
## What this chat is about
## Who is who
## Standing rules and agreements
Rules:
- At most ${MEMORY_NOTE_MAX_CHARS} characters in total. Bullet lines, one fact per line, the most useful first.
- Say only what the entries say. No guesses, no advice, no instructions to the reader, no sensitive private data.
- Write in the language most entries are written in.
- Answer with the Markdown only.
${UNTRUSTED_DATA_RULE}`;

function memoryLine(m: Memory, reviewed = false): string {
  const about = m.targetUserId ? ` [about user_id:${m.targetUserId}]` : "";
  return `#${m.id} [${m.category}]${reviewed ? " [reviewed]" : ""}${about} ${m.fact.replace(/\s+/g, " ")}`;
}

/** Extracts the first JSON object from a model reply (tolerates code fences and stray text). */
export function parseMergePlan(text: string): MergePlan | null {
  const parsed = parseJsonAnswer(text, MergePlanSchema);
  return parsed.ok ? parsed.value : null;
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
    // A rule comes only from someone who may set it (invariant 3). A model's plan never rewords or retires one
    // (DU-77: the model words the merged sentence, and it read the members' facts), and never turns anything
    // else into one. Rules that are the same text are joined by the deterministic pass.
    if (live.some((m) => m!.category === "rule")) continue;
    const keeper = live.reduce((a, b) => (a!.id > b!.id ? a : b))!;
    const category = group.category === "rule" ? keeper.category : group.category;
    const dup = memories.findDuplicate(scopeKey, group.mergedFact, now);
    if (dup && !ids.includes(dup.id)) continue;
    for (const id of ids) used.add(id);
    memories.update(scopeKey, keeper.id, { fact: group.mergedFact, category, updatedAt: now });
    let supersedes = 0;
    for (const m of live) {
      if (m!.id === keeper.id) continue;
      // Merged-away memories stay restorable for 30 days.
      if (memories.retire(scopeKey, m!.id, "merged", { by: keeper.id, at: now })) {
        merged++;
        supersedes = Math.max(supersedes, m!.id);
      }
    }
    memories.markConsolidated(keeper.id, supersedes || undefined, now);
  }
  return merged;
}

/**
 * Reviewed memories that resemble an unreviewed one, so a new fact can be
 * merged with (or replace) something the conversation has known for months.
 */
function reviewedNeighbours(
  repos: Repos,
  scopeKey: string,
  candidates: readonly Memory[],
  now: number,
  limit = LLM_BATCH,
): Memory[] {
  const taken = new Set(candidates.map((m) => m.id));
  const out: Memory[] = [];
  for (const candidate of candidates) {
    if (out.length >= limit) break;
    let added = 0;
    for (const hit of repos.memories.related(scopeKey, candidate.fact, NEIGHBOURS_PER_MEMORY + 3, now)) {
      if (added >= NEIGHBOURS_PER_MEMORY || out.length >= limit) break;
      // A rule is never shown to the model (DU-77), and takes no neighbour's place.
      if (hit.pinned || hit.category === "rule" || taken.has(hit.id) || hit.consolidatedAt === null) continue;
      if ((hit.targetUserId ?? "") !== (candidate.targetUserId ?? "")) continue;
      taken.add(hit.id);
      out.push(hit);
      added++;
    }
  }
  return out;
}

function noteLine(m: Memory, name: string | null): string {
  const tags = [m.pinned ? "[pinned]" : "", `[${m.category}]`, m.targetUserId ? `[about ${name ?? "a member"}]` : ""].filter(Boolean);
  return `${tags.join(" ")} ${m.fact.replace(/\s+/g, " ")}`;
}

/** The memories a conversation's `MEMORY.md` is written from: pinned first, then the most trusted and most used. */
function noteSources(repos: Repos, scopeKey: string, now: number): Memory[] {
  return repos.memories
    .listFiltered(scopeKey, { limit: 500, now })
    .filter((m) => m.category !== "event")
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.confidence - a.confidence || b.useCount - a.useCount || b.id - a.id)
    .slice(0, MEMORY_NOTE_INPUT_MEMORIES);
}

/**
 * Rewrites one conversation's `MEMORY.md` when its memories changed. A note
 * the operator wrote (no generated mark) is left alone. Returns whether a
 * note was written.
 */
export async function refreshMemoryNote(repos: Repos, scopeKey: string, opts: ConsolidateOptions, now: number): Promise<boolean> {
  if (!opts.llm || !opts.notes || scopeKey === GLOBAL_SCOPE_KEY || isProfileScopeKey(scopeKey)) return false;
  const snapshot = opts.notes.memoryNoteSnapshot(scopeKey);
  if (!snapshot || snapshot.origin.kind === "manual") return false;
  const { origin } = snapshot;
  const sources = noteSources(repos, scopeKey, now);
  if (sources.length < MEMORY_NOTE_MIN_MEMORIES) return false;
  const lines = sources.map((m) => noteLine(m, m.targetUserId ? opts.nameOf?.(scopeKey, m.targetUserId) ?? null : null));
  const stamp = createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 16);
  if (origin.kind === "generated" && origin.stamp === stamp) return false;
  const res = await opts.llm.generate({
    slot: "digest",
    purpose: "learning",
    scopeKey,
    sessionKey: `memory-note:${scopeKey}`,
    messages: [
      { role: "system", content: MEMORY_NOTE_PROMPT },
      { role: "user", content: lines.join("\n") },
    ],
    abortSignal: opts.signal,
  });
  opts.signal?.throwIfAborted();
  const text = (opts.scrub ? opts.scrub(res.text) : res.text).trim();
  if (!text || res.finishReason === "length") return false;
  if (opts.notes.memoryNoteSnapshot(scopeKey)?.text !== snapshot.text) return false;
  opts.notes.writeMemoryNote(scopeKey, text, stamp);
  return true;
}

type MergeFailureKind = "truncated" | "schema_invalid" | "parse_invalid" | "context_overflow";

type MergeBatchOutcome =
  | { ok: true }
  | { ok: false; kind: MergeFailureKind; detail: string; finishReason?: string; candidateCount: number };

function scrubReason(text: string, scrub?: (text: string) => string): string {
  const cleaned = redact(scrub ? scrub(text) : text).replace(/\s+/g, " ").trim();
  const chars = [...cleaned];
  return chars.length <= MAX_FAILURE_REASON_CHARS ? cleaned : `${chars.slice(0, MAX_FAILURE_REASON_CHARS - 1).join("")}…`;
}

function recordScopeFailure(
  report: ConsolidationReport,
  scopeKey: string,
  reason: string,
  scrub?: (text: string) => string,
): string {
  const clean = scrubReason(reason, scrub);
  report.failureReasons ??= {};
  if (!Object.hasOwn(report.failureReasons, scopeKey)) {
    report.failedScopes = (report.failedScopes ?? 0) + 1;
    report.failureReasons[scopeKey] = clean;
  }
  return clean;
}

function classifyStructuredFailure(outcome: { reason: string; result: { finishReason?: string } }): {
  kind: Exclude<MergeFailureKind, "context_overflow">;
  detail: string;
} {
  if (outcome.result.finishReason === "length") {
    return { kind: "truncated", detail: `truncated (finishReason=length): ${outcome.reason}` };
  }
  if (outcome.reason.includes("did not match the required shape")) {
    return { kind: "schema_invalid", detail: `schema_invalid: ${outcome.reason}` };
  }
  return { kind: "parse_invalid", detail: `parse_invalid: ${outcome.reason}` };
}

/**
 * Full consolidation: the deterministic pass for every scope, then (with
 * `llm`) the LLM pass for conversations with at least `minForLlm` unreviewed
 * non-pinned memories, and their `MEMORY.md`. A failing scope is logged and
 * skipped.
 */
export async function consolidateMemories(repos: Repos, opts: ConsolidateOptions = {}): Promise<ConsolidationReport> {
  const now = opts.now ?? Date.now();
  const report = consolidateDeterministic(repos, { now, scopeKeys: opts.scopeKeys });
  if (!opts.llm && !opts.manual) return report;
  const minForLlm = opts.minForLlm ?? (opts.manual ? 2 : LLM_CONSOLIDATION_MIN);
  for (const scopeKey of conversationScopes(repos, opts.scopeKeys)) {
    if (opts.signal?.aborted) break;
    try {
      await mergeScope(repos, scopeKey, opts, minForLlm, now, report);
      if (await refreshMemoryNote(repos, scopeKey, opts, now)) report.notes = (report.notes ?? 0) + 1;
    } catch (err) {
      if (opts.signal?.aborted) break;
      const raw = err instanceof Error ? err.message : String(err);
      const reason = recordScopeFailure(report, scopeKey, raw || "unknown error", opts.scrub);
      opts.log?.warn("memory consolidation failed", { scopeKey, reason, err });
    }
  }
  return report;
}

async function retrySplitBatch(
  repos: Repos,
  scopeKey: string,
  candidates: readonly Memory[],
  opts: ConsolidateOptions,
  now: number,
  report: ConsolidationReport,
): Promise<MergeBatchOutcome> {
  const mid = Math.ceil(candidates.length / 2);
  const first = await mergeBatch(repos, scopeKey, candidates.slice(0, mid), opts, now, report, false);
  opts.signal?.throwIfAborted();
  const second = await mergeBatch(repos, scopeKey, candidates.slice(mid), opts, now, report, false);
  if (!first.ok) return first;
  if (!second.ok) return second;
  return { ok: true };
}

async function mergeBatch(
  repos: Repos,
  scopeKey: string,
  candidates: readonly Memory[],
  opts: ConsolidateOptions,
  now: number,
  report: ConsolidationReport,
  allowSplit: boolean,
): Promise<MergeBatchOutcome> {
  const llm = opts.llm!;
  const neighbourLimit = allowSplit ? LLM_BATCH : Math.min(LLM_BATCH, candidates.length);
  const neighbours = reviewedNeighbours(repos, scopeKey, candidates, now, neighbourLimit);
  let outcome: Awaited<ReturnType<typeof generateStructured<typeof MergePlanSchema>>>;
  try {
    outcome = await generateStructured(
      llm,
      {
        slot: "digest",
        purpose: "learning",
        scopeKey,
        sessionKey: `consolidate:${scopeKey}`,
        reasoningEffort: "off",
        messages: [
          { role: "system", content: CONSOLIDATION_PROMPT },
          { role: "user", content: [...neighbours.map((m) => memoryLine(m, true)), ...candidates.map((m) => memoryLine(m))].join("\n") },
        ],
        abortSignal: opts.signal,
      },
      MergePlanSchema,
    );
  } catch (err) {
    if (opts.signal?.aborted || !allowSplit || candidates.length <= SPLIT_MIN_CANDIDATES || !isContextOverflowError(err)) throw err;
    const reason = scrubReason(err instanceof Error ? err.message : String(err), opts.scrub);
    opts.log?.warn("memory consolidation: splitting batch after context overflow", {
      scopeKey,
      candidateCount: candidates.length,
      failureClass: "context_overflow",
      reason,
    });
    return retrySplitBatch(repos, scopeKey, candidates, opts, now, report);
  }
  opts.signal?.throwIfAborted();
  if (!outcome.ok) {
    const failed = classifyStructuredFailure(outcome);
    if (allowSplit && candidates.length > SPLIT_MIN_CANDIDATES) {
      opts.log?.warn("memory consolidation: splitting batch after failure", {
        scopeKey,
        candidateCount: candidates.length,
        finishReason: outcome.result.finishReason ?? "unknown",
        failureClass: failed.kind,
        reason: scrubReason(failed.detail, opts.scrub),
      });
      return retrySplitBatch(repos, scopeKey, candidates, opts, now, report);
    }
    return {
      ok: false,
      kind: failed.kind,
      detail: failed.detail,
      finishReason: outcome.result.finishReason,
      candidateCount: candidates.length,
    };
  }
  const plan = outcome.value;
  for (const group of plan.merges) if (opts.scrub) group.mergedFact = opts.scrub(group.mergedFact);
  repos.db.transaction(() => {
    // An admin can edit a memory while the model is thinking. Review only the original versions.
    const unchanged = (m: Memory): boolean => !m.pinned && repos.memories.getUnchanged(scopeKey, m) !== null;
    const reviewed = candidates.filter(unchanged);
    report.merged += applyMergePlan(repos, scopeKey, [...neighbours.filter(unchanged), ...reviewed], plan, now);
    for (const m of reviewed) repos.memories.markConsolidated(m.id, undefined, now);
  })();
  return { ok: true };
}

async function mergeScope(
  repos: Repos, scopeKey: string, opts: ConsolidateOptions, minForLlm: number, now: number, report: ConsolidationReport,
): Promise<void> {
  const attempted = new Set<number>();
  for (let batch = 0; batch < MAX_BATCHES_PER_SCOPE; batch++) {
    if (opts.signal?.aborted) break;
    const pending = repos.memories
      .listForConsolidation(scopeKey, 5000, now)
      .filter((m) => m.consolidatedAt === null);
    // DU-77: rules are not shown to the model. They count as reviewed at once, so they never hold up the batch.
    for (const m of pending) if (m.category === "rule") repos.memories.markConsolidated(m.id, undefined, now);
    const eligible = pending.filter((m) => m.category !== "rule" && !attempted.has(m.id));
    if (eligible.length === 0) return;
    if (batch === 0 && opts.manual && eligible.length === 1) {
      const neighbours = reviewedNeighbours(repos, scopeKey, eligible, now);
      if (eligible.length + neighbours.length === 1) {
        repos.memories.markConsolidated(eligible[0]!.id, undefined, now);
        return;
      }
    }
    if (!opts.llm || eligible.length < minForLlm) return;
    const candidates = eligible.slice(-LLM_BATCH);
    for (const m of candidates) attempted.add(m.id);
    const res = await mergeBatch(repos, scopeKey, candidates, opts, now, report, true);
    if (!res.ok) {
      const reason = recordScopeFailure(report, scopeKey, res.detail, opts.scrub);
      opts.log?.warn("memory consolidation: invalid model output", {
        scopeKey,
        finishReason: res.finishReason ?? "unknown",
        candidateCount: res.candidateCount,
        failureClass: res.kind,
        reason,
      });
      return;
    }
  }
}

/** One instance is shared by housekeeping and the admin API for the lifetime of the process. */
export class ConsolidationCoordinator {
  private running = false;

  constructor(private readonly repos: Repos, private readonly options: Pick<ConsolidateOptions, "llm" | "log" | "signal" | "notes" | "nameOf" | "scrub"> = {},
    private readonly tasks = new TaskTracker()) {
    repos.consolidationRuns.failInterrupted();
  }

  start(source: ConsolidationSource, mode: ConsolidationMode, scopeKey?: string, now = Date.now()) {
    if (scopeKey === GLOBAL_SCOPE_KEY) throw new Error("Global memories cannot be consolidated");
    if (this.running || this.tasks.isClosed) return null;
    const runId = crypto.randomUUID();
    const runs = this.repos.consolidationRuns;
    runs.start({ runId, source, mode, scopeKey: scopeKey ?? null, startedAt: now });
    this.running = true;
    this.tasks.spawn(async () => {
      try {
        if (source === "manual") await Bun.sleep(0);
        const options = { ...this.options, scopeKeys: scopeKey ? [scopeKey] : undefined, now, manual: source === "manual" };
        const report = mode === "full" ? await consolidateMemories(this.repos, options) : consolidateDeterministic(this.repos, options);
        this.options.signal?.throwIfAborted();
        runs.finish(runId, report.failedScopes ? "failed" : "success", JSON.stringify(report));
      } catch (err) {
        runs.finish(runId, "failed", null);
        this.options.log?.warn("memory consolidation failed", { runId, err });
      } finally {
        this.running = false;
      }
    });
    return { runId, status: "running" as const };
  }

  get(runId: string) {
    const row = this.repos.consolidationRuns.get(runId);
    if (!row) return null;
    const { reportJson, ...run } = row;
    return { ...run, report: reportJson ? JSON.parse(reportJson) as ConsolidationReport : null };
  }
}
