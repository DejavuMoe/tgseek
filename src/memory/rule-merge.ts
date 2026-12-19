/**
 * Global rules that merge themselves (DU-96).
 *
 * The owner's pinned global rules reach every prompt, so they are capped
 * (`GLOBAL_RULE_CAP`). When an owner's own save would pass the cap, the write
 * makes room without asking: the new rule is merged into the existing rule it
 * is closest to, or the two closest existing rules are merged with each other
 * and the new one is kept beside them. Only this owner-started write merges a
 * pinned rule; no automatic pass does (invariant 3). The originals are retired
 * (`merged`), never deleted, and the merge is a `learning_events` entry whose
 * undo puts them back. A rule that repeats a sentence of the persona is not
 * stored a second time.
 */
import { z } from "zod";
import type { Repos } from "../db/repo";
import type { LearningEvent } from "../db/repo/learning-events";
import type { Memory, MemoryCategory } from "../db/repo/memories";
import { LedgerError, type LearningLedger } from "../learning/ledger";
import { jaccard, negations, sentences, termsOf } from "../learning/text";
import type { LlmClient } from "../llm/types";
import { loadPersona, PERSONA_LAYERS, type PersonaLayer } from "../llm/persona";
import { generateStructured } from "../llm/structured";
import { GLOBAL_SCOPE_KEY } from "../scope";

/** Pinned global rules; they are injected into every chat. */
export const GLOBAL_RULE_CAP = 10;
/** The longest a memory may be, a merged rule included. */
export const RULE_MAX_CHARS = 300;
/** A rule this much like a persona sentence (and saying "no" where it does) repeats it. */
const PERSONA_SAME = 0.75;
/** A rule whose own terms are this much contained in a persona sentence/clause repeats it. */
const PERSONA_CONTAIN = 0.8;
/** Two rules this alike are about the same thing. */
const RELATED = 0.25;
/** A merged text keeps at least this share of each rule's terms, else the plain join is used. */
const KEPT_TERMS = 0.8;
/** A rule needs this many terms before it is compared with the persona. */
const MIN_TERMS = 3;

/** Whose budget a merge is counted against (the owner's own request), and what stops it. */
export interface RuleBudget {
  scopeKey?: string;
  callerKey?: string;
  exempt?: boolean;
  signal?: AbortSignal;
}

/** Writes one rule that says everything both say (the second wins a conflict); null when it cannot. */
export type CombineRules = (older: string, newer: string, budget?: RuleBudget) => Promise<string | null>;

export interface RuleWriterDeps {
  repos: Pick<Repos, "memories" | "settings">;
  ledger?: Pick<LearningLedger, "record">;
  /** A model that merges two rules; without one the two are joined as they are. */
  combine?: CombineRules;
  /** Redaction; a merged text it would change is not kept. */
  scrub?: (text: string) => string;
  now?: () => number;
}

export interface OwnerRule {
  fact: string;
  category: MemoryCategory;
  createdBy: string;
  targetUserId?: string | null;
  expiresAt?: number | null;
}

export type RuleWrite =
  /** There was room. */
  | { status: "saved"; memory: Memory }
  /** The new rule went into an existing one. */
  | { status: "merged"; memory: Memory; replaced: Memory[] }
  /** Two existing rules became one, and the new rule was kept beside it. */
  | { status: "made-room"; memory: Memory; merged: Memory; replaced: Memory[] }
  /** A persona layer already says it. */
  | { status: "persona"; layer: PersonaLayer }
  /** Nothing could be merged within the length of one rule. */
  | { status: "full" };

// i18n-exempt-begin: CJK punctuation and negation characters, matched against stored rules and the persona
const NUMBERS = /\d+(?:\.\d+)?/g;

function numbersOf(text: string): Set<string> {
  return new Set(text.normalize("NFKC").match(NUMBERS) ?? []);
}

function hasNewNumber(ruleNumbers: ReadonlySet<string>, piece: string): boolean {
  if (ruleNumbers.size === 0) return false;
  const pieceNumbers = numbersOf(piece);
  for (const num of ruleNumbers) if (!pieceNumbers.has(num)) return true;
  return false;
}

function containment(terms: ReadonlySet<string>, other: ReadonlySet<string>): number {
  if (terms.size === 0) return 0;
  let shared = 0;
  for (const term of terms) if (other.has(term)) shared++;
  return shared / terms.size;
}

/**
 * Candidate pieces of one persona sentence paired with their effective negation polarity:
 * - the full sentence;
 * - major clauses split on Chinese comma / semicolons (`，`, `；`, `;`) plus contiguous same-polarity clause runs;
 * - ASCII comma parts (inheriting an earlier negation in the same major clause so "Do not mention A, B or C" keeps
 *   its negation on "B or C");
 * - Chinese enumeration (`、`) sub-items inheriting their enclosing clause's polarity.
 */
function clausePieces(sentence: string): Array<{ text: string; negated: boolean }> {
  const out: Array<{ text: string; negated: boolean }> = [{ text: sentence, negated: negations(sentence) > 0 }];
  const major = sentence.split(/[，；;]+/u).map((c) => c.trim()).filter(Boolean);
  if (major.length > 1) {
    let runText: string[] = [];
    let runNeg: boolean | null = null;
    const flushRun = () => {
      if (runText.length > 1 && runNeg !== null) out.push({ text: runText.join("，"), negated: runNeg });
      runText = [];
      runNeg = null;
    };
    for (const clause of major) {
      const clauseNeg = negations(clause) > 0;
      if (runNeg !== null && runNeg !== clauseNeg) flushRun();
      runNeg = clauseNeg;
      runText.push(clause);
    }
    flushRun();
  }
  for (const clause of major) {
    const clauseNeg = negations(clause) > 0;
    if (major.length > 1) out.push({ text: clause, negated: clauseNeg });
    const commaParts = clause.split(/,+/u).map((p) => p.trim()).filter(Boolean);
    let seenNeg = false;
    for (const part of commaParts) {
      const ownNeg = negations(part) > 0;
      const partNeg = ownNeg || seenNeg;
      if (ownNeg) seenNeg = true;
      if (commaParts.length > 1) out.push({ text: part, negated: partNeg });
      const enumItems = part.split(/、+/u).map((e) => e.trim()).filter(Boolean);
      if (enumItems.length > 1) {
        for (const item of enumItems) out.push({ text: item, negated: partNeg });
      }
    }
  }
  return out;
}

/**
 * The persona layer that already says a rule, or null. Matches either a nearly identical sentence/clause (Jaccard)
 * or asymmetric containment (when a short rule is embedded inside a longer persona sentence or clause), while
 * preserving negation parity and refusing rules that introduce distinct numbers absent from the persona piece.
 * Lexical only: no model, no index.
 */
export function personaRepeat(layers: Record<PersonaLayer, string>, text: string): PersonaLayer | null {
  const terms = termsOf(text);
  if (terms.size < MIN_TERMS) return null;
  const no = negations(text) > 0;
  const ruleNumbers = numbersOf(text);
  for (const layer of PERSONA_LAYERS) {
    for (const sentence of sentences(layers[layer])) {
      for (const { text: piece, negated } of clausePieces(sentence)) {
        if (negated !== no || hasNewNumber(ruleNumbers, piece)) continue;
        const other = termsOf(piece);
        if (other.size < MIN_TERMS) continue;
        if (jaccard(terms, other) >= PERSONA_SAME) return layer;
        if ((terms.size >= 4 || other.size >= terms.size) && containment(terms, other) >= PERSONA_CONTAIN) return layer;
      }
    }
  }
  return null;
}

const CJK_END = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}。！？；，、]$/u;

/** Two rules in one text, without a model: the first, then the second. */
export function joinRules(first: string, second: string): string {
  const a = first.trim();
  const b = second.trim();
  if (/[.!?。！？；;]$/u.test(a)) return CJK_END.test(a) ? a + b : `${a} ${b}`;
  return CJK_END.test(a) ? `${a}；${b}` : `${a}; ${b}`;
}

// i18n-exempt-end

/** Whether a merged text still carries enough of each rule's terms (a model may not drop one of them). */
function keepsBoth(merged: string, first: string, second: string): boolean {
  const kept = termsOf(merged);
  return [first, second].every((rule) => {
    const terms = termsOf(rule);
    if (terms.size === 0) return true;
    let shared = 0;
    for (const term of terms) if (kept.has(term)) shared++;
    return shared / terms.size >= KEPT_TERMS;
  });
}

const chars = (text: string) => [...text].length;
/** A rule that ends or that is about one person keeps its own row: a merge would lose its expiry or its subject. */
const mergeable = (m: Pick<Memory, "expiresAt" | "targetUserId">) => m.expiresAt === null && !m.targetUserId;
/** Older first: the newer rule wins a conflict. */
const byAge = (a: Memory, b: Memory) => a.createdAt - b.createdAt || a.id - b.id;

export class GlobalRuleWriter {
  /** One write at a time: two merges must not both read the same full set (the cap and the originals). */
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: RuleWriterDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(work, work);
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** The persona layer a rule repeats, or null. */
  repeatsPersona(text: string): PersonaLayer | null {
    return personaRepeat(loadPersona(this.deps.repos.settings), text);
  }

  /**
   * Saves a new pinned global rule for an owner, merging when the rules are
   * full. The caller has checked that the speaker is an owner and that the
   * same text is not already stored.
   */
  save(rule: OwnerRule, budget?: RuleBudget): Promise<RuleWrite> {
    return this.serial(async () => {
      const layer = this.repeatsPersona(rule.fact);
      if (layer) return { status: "persona", layer };
      const { memories } = this.deps.repos;
      const store = () =>
        memories.save({
          scopeKey: GLOBAL_SCOPE_KEY,
          targetUserId: rule.targetUserId ?? null,
          fact: rule.fact,
          createdBy: rule.createdBy,
          category: rule.category,
          pinned: true,
          expiresAt: rule.expiresAt ?? null,
          source: "tool",
        });
      if (memories.countPinned(GLOBAL_SCOPE_KEY, this.now()) < GLOBAL_RULE_CAP) return { status: "saved", memory: store() };
      const incoming = { fact: rule.fact, category: rule.category, mergeable: mergeable({ expiresAt: rule.expiresAt ?? null, targetUserId: rule.targetUserId ?? null }) };
      return this.makeRoom(incoming, store, rule.createdBy, budget);
    });
  }

  /**
   * Pins an unpinned global memory an owner chose to keep (a rule proposal),
   * merging when the rules are full.
   */
  pin(proposal: Memory, by: string, budget?: RuleBudget): Promise<RuleWrite> {
    return this.serial(async () => {
      const { memories } = this.deps.repos;
      // Read again inside the lock: a second press of the same button finds it pinned or merged already.
      const memory = memories.get(GLOBAL_SCOPE_KEY, proposal.id);
      if (!memory) return { status: "full" };
      if (memory.pinned) return { status: "saved", memory };
      const layer = this.repeatsPersona(memory.fact);
      if (layer) return { status: "persona", layer };
      const pinIt = () => memories.update(GLOBAL_SCOPE_KEY, memory.id, { pinned: true, confidence: 1 }) ?? memory;
      if (memories.countPinned(GLOBAL_SCOPE_KEY, this.now()) < GLOBAL_RULE_CAP) return { status: "saved", memory: pinIt() };
      return this.makeRoom({ fact: memory.fact, category: memory.category, existing: memory, mergeable: mergeable(memory) }, pinIt, by, budget);
    });
  }

  private async makeRoom(
    incoming: { fact: string; category: MemoryCategory; existing?: Memory; mergeable: boolean },
    keep: () => Memory,
    by: string,
    budget?: RuleBudget,
  ): Promise<RuleWrite> {
    const { memories } = this.deps.repos;
    const pinned = memories.listPinned(GLOBAL_SCOPE_KEY, GLOBAL_RULE_CAP * 2, this.now())
      .filter((m) => m.id !== incoming.existing?.id && mergeable(m))
      .sort(byAge);
    const terms = new Map(pinned.map((m) => [m.id, termsOf(m.fact)]));
    const newTerms = termsOf(incoming.fact);
    // The existing rule closest to the new one, and the closest pair of existing rules.
    const intoNew = incoming.mergeable
      ? pinned.map((m) => ({ m, score: jaccard(newTerms, terms.get(m.id)!) })).sort((a, b) => b.score - a.score)[0]
      : undefined;
    let pair: { a: Memory; b: Memory; score: number } | undefined;
    for (let i = 0; i < pinned.length; i++) {
      for (let j = i + 1; j < pinned.length; j++) {
        const score = jaccard(terms.get(pinned[i]!.id)!, terms.get(pinned[j]!.id)!);
        if (!pair || score > pair.score) pair = { a: pinned[i]!, b: pinned[j]!, score };
      }
    }
    const mergeNew = intoNew && (async (): Promise<RuleWrite | null> => {
      const text = await this.combined(intoNew.m.fact, incoming.fact, budget);
      if (!text) return null;
      const replaced = [intoNew.m, ...(incoming.existing ? [incoming.existing] : [])];
      const merged = this.replace(replaced, text, mergedCategory(intoNew.m.category, incoming.category), by, null);
      return merged ? { status: "merged", memory: merged, replaced } : { status: "full" };
    });
    const mergePair = pair && (async (): Promise<RuleWrite | null> => {
      const text = await this.combined(pair.a.fact, pair.b.fact, budget);
      if (!text) return null;
      if (incoming.existing && !memories.getUnchanged(GLOBAL_SCOPE_KEY, incoming.existing)) return { status: "full" };
      const merged = this.replace([pair.a, pair.b], text, mergedCategory(pair.a.category, pair.b.category), by, keep);
      return merged ? { status: "made-room", memory: merged.kept!, merged, replaced: [pair.a, pair.b] } : { status: "full" };
    });
    // The new rule goes into its closest rule when they are about the same thing; a rule unlike every other one is
    // kept as it is and the two most alike existing rules make room, unless they are even less alike.
    const intoNewFirst = !mergePair || (intoNew !== undefined && intoNew.score > 0 && (intoNew.score >= RELATED || intoNew.score >= pair!.score));
    for (const attempt of intoNewFirst ? [mergeNew, mergePair] : [mergePair, mergeNew]) {
      if (!attempt) continue;
      const done = await attempt();
      if (done) return done;
    }
    return { status: "full" };
  }

  /** One text for two rules: the model's when it gives a usable one, else the two joined; null when too long. */
  private async combined(older: string, newer: string, budget?: RuleBudget): Promise<string | null> {
    if (this.deps.combine) {
      try {
        const text = (await this.deps.combine(older, newer, budget))?.replace(/\s+/gu, " ").trim();
        if (text && chars(text) >= 2 && chars(text) <= RULE_MAX_CHARS && (this.deps.scrub?.(text) ?? text) === text && keepsBoth(text, older, newer)) {
          return text;
        }
      } catch {
        // The plain join below still works.
      }
    }
    const joined = joinRules(older, newer);
    return chars(joined) <= RULE_MAX_CHARS ? joined : null;
  }

  /**
   * Stores the merged rule, retires the originals, keeps the new rule when the merge only made room for it, and
   * records it all as one ledger entry. Checked again first, with no await in between: when an original changed while
   * the model was writing (deleted, unpinned, pinned, merged), or the room is gone, nothing is written.
   */
  private replace(originals: Memory[], fact: string, category: MemoryCategory, by: string, keep: (() => Memory) | null): (Memory & { kept?: Memory }) | null {
    const { memories } = this.deps.repos;
    const now = this.now();
    const unchanged = originals.every((o) => memories.getUnchanged(GLOBAL_SCOPE_KEY, o));
    const pinnedOriginals = originals.filter((o) => o.pinned).length;
    // After the write: the originals' pinned rows go, the merged rule comes, and the kept rule when there is one.
    const after = memories.countPinned(GLOBAL_SCOPE_KEY, now) - pinnedOriginals + 1 + (keep ? 1 : 0);
    if (!unchanged || after > GLOBAL_RULE_CAP) return null;
    const merged = memories.save({
      scopeKey: GLOBAL_SCOPE_KEY, targetUserId: null, fact, createdBy: by, category, pinned: true, expiresAt: null, source: "tool",
    });
    for (const original of originals) memories.retire(GLOBAL_SCOPE_KEY, original.id, "merged", { by: merged.id, at: now, force: true });
    const kept = keep?.();
    this.deps.ledger?.record({
      kind: "fact", action: "merge", status: "applied", scopeKey: GLOBAL_SCOPE_KEY, targetId: String(merged.id),
      summary: fact, origin: "owner", originUserId: by, source: "tool",
      before: { memoryIds: originals.map((m) => m.id), facts: originals.map((m) => m.fact), pinned: originals.map((m) => m.pinned) },
      after: { memoryId: merged.id, scopeKey: GLOBAL_SCOPE_KEY, fact, category, ...(kept ? { keptId: kept.id } : {}) },
      evidence: { reason: "global rules were full" },
      createdAt: now,
    });
    return kept ? { ...merged, kept } : merged;
  }
}

function mergedCategory(a: MemoryCategory, b: MemoryCategory): MemoryCategory {
  return a === "rule" || b === "rule" ? "rule" : a;
}

/**
 * Undoes a merge of global rules: the merged rule is retired, the originals come back as they were (pinned or not),
 * and a rule that was pinned only because the merge made room for it is unpinned again (it stays, inactive, for the
 * owner to pin later). Refused, changing nothing, when an original is gone or the rules would pass the cap.
 */
export function undoRuleMerge(memories: Repos["memories"], event: LearningEvent, now = Date.now()): void {
  const id = Number(event.targetId);
  const ids = Array.isArray(event.before?.memoryIds) ? (event.before.memoryIds as unknown[]).map(Number) : [];
  const wasPinned = Array.isArray(event.before?.pinned) ? (event.before.pinned as unknown[]) : [];
  if (!ids.length || ids.some((n) => !Number.isSafeInteger(n) || n <= 0)) throw new LedgerError("this entry names no memories", "FAILED");
  // Every original must still be kept, retired: one purged or put back by hand would be lost or doubled.
  if (ids.some((memoryId) => memories.getAny(GLOBAL_SCOPE_KEY, memoryId)?.supersededAt == null)) {
    throw new LedgerError("an original rule is no longer kept", "FAILED");
  }
  const current = memories.get(GLOBAL_SCOPE_KEY, id);
  const keptId = Number(event.after?.keptId);
  const kept = Number.isSafeInteger(keptId) && keptId > 0 ? memories.get(GLOBAL_SCOPE_KEY, keptId) : null;
  const repin = ids.filter((_, i) => wasPinned[i] !== false).length;
  const after = memories.countPinned(GLOBAL_SCOPE_KEY, now) - (current?.pinned ? 1 : 0) - (kept?.pinned ? 1 : 0) + repin;
  if (after > GLOBAL_RULE_CAP) throw new LedgerError(`global rules would pass ${GLOBAL_RULE_CAP}; remove one first`, "FAILED", 409);
  if (current) memories.retire(GLOBAL_SCOPE_KEY, id, "forgotten", { force: true, at: now });
  if (kept?.pinned) memories.update(GLOBAL_SCOPE_KEY, kept.id, { pinned: false });
  ids.forEach((memoryId, i) => {
    if (memories.restore(GLOBAL_SCOPE_KEY, memoryId) && wasPinned[i] !== false) memories.update(GLOBAL_SCOPE_KEY, memoryId, { pinned: true });
  });
}

const MERGE_PROMPT = `You merge two standing rules the owner gave an assistant into one rule.
Keep every instruction of both rules and add nothing of your own. Where they disagree, Rule B (the newer) wins.
Write in the language of the rules, as one or two plain sentences of at most ${RULE_MAX_CHARS} characters.
Answer with one JSON object: {"rule": "<the merged rule>"}.`;

const MergeAnswer = z.object({ rule: z.string().min(2).max(RULE_MAX_CHARS * 2) });

/** Merges two rules with the `fast` slot (or its stand-in); null when no model can serve it or the answer is unusable. */
export function modelCombiner(llm: LlmClient, usable: () => boolean, signal?: AbortSignal): CombineRules {
  return async (older, newer, budget) => {
    if (!usable()) return null;
    const out = await generateStructured(llm, {
      slot: "fast",
      purpose: "learning",
      sessionKey: "rule-merge",
      scopeKey: budget?.scopeKey,
      callerKey: budget?.callerKey,
      budgetExempt: budget?.exempt,
      abortSignal: budget?.signal && signal ? AbortSignal.any([budget.signal, signal]) : budget?.signal ?? signal,
      messages: [
        { role: "system", content: MERGE_PROMPT },
        { role: "user", content: `Rule A: ${older}\nRule B: ${newer}` },
      ],
    }, MergeAnswer);
    return out.ok ? out.value.rule : null;
  };
}
