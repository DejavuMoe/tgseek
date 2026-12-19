/**
 * Lessons as retrievable memory.
 *
 * A lesson is one sentence about how to work or how to answer someone, stored
 * as a row with its reach, origin, evidence and confidence. This module is the
 * only writer:
 *
 * - `propose` takes a candidate a model wrote, screens it (`safety.ts`),
 *   decides in code where it may be stored from whose evidence it is
 *   (`reachFor`), and then adds it, reinforces a lesson that already says it,
 *   or leaves it for the owner (`lessonLearningMode`). Every change goes into
 *   the ledger and can be undone.
 * - `forTurn` picks the few lessons a turn carries: the caller's own lessons
 *   in this conversation, the conversation's lessons, lessons of the tools the
 *   caller is offered, and the global lessons for an owner's turn or an
 *   owner's autonomous run. The choice is bounded and weighs relevance to the
 *   message, confidence and reach.
 * - A turn that carried a lesson and was corrected lowers its confidence;
 *   below the floor the lesson is retired (and can be restored).
 * - `global/LESSONS.md` mirrors the global lessons, both ways: the file is
 *   rewritten when they change, and an edit of the file is taken over.
 * - `care` looks after them every night (DU-97): a lesson nobody used for 30
 *   days, one corrected more than praised, and a tool lesson whose tool is
 *   gone or changed are retired, and the global lessons are kept near a soft
 *   target. Each step is a ledger entry with undo, told only in the weekly summary.
 * - A lesson that says a capability is missing is retired as `env-changed` once the service reports it (W2-3), and
 *   a new lesson that says the opposite of a live one of the same reach (and not the operator's) supersedes it, or
 *   names it in the pending proposal until the owner approves.
 */
import { createHash } from "node:crypto";
import type { Repos } from "../db/repo";
import type { LearningEvent, LearningEvidence, LearningEventSource } from "../db/repo/learning-events";
import {
  cleanLessonText, LessonCapacityError, LESSON_CAPS, LESSON_KINDS, MAX_LESSON_CHARS, validReach,
  type Lesson, type LessonKind, type LessonReach, type LessonSource,
} from "../db/repo/lessons";
import { normalizeFact } from "../db/repo/memories";
import type { LearningOrigin } from "../db/repo/outcomes";
import type { Logger } from "../logger";
import { KnowledgeBaseError, type KnowledgeBase } from "../memory/kb";
import { personaRepeat } from "../memory/rule-merge";
import { GLOBAL_SCOPE_KEY } from "../scope";
import type { LearnMode } from "../settings";
import { environmentFingerprint, staleCapabilityClaim, type EnvironmentCapabilities } from "./environment";
import { LedgerError, type LearningLedger } from "./ledger";
import { loadPersona, PERSONA_LAYERS } from "../llm/persona";
import {
  mayReach, mentionsInternalDetails, reachFor, screenLearnedText, teachesSourceReading,
  type LessonAbout, type LessonAuthor, type ScreenRefusal,
} from "./safety";
import { contradicted, jaccard, negations, overlap, refines, relevance, sentences, termsOf } from "./text";

export const LESSONS_FILE = "LESSONS.md";
/** `kv_settings` key: hash of the `LESSONS.md` text the table and the file last agreed on. */
export const LESSONS_MIRROR_KEY = "lessons_mirror_hash";

/** Confidence a new lesson starts with, by what it rests on. */
export const LESSON_CONFIDENCE = { correction: 0.8, request: 0.85, outcome: 0.6, reflection: 0.7, written: 0.9 } as const;
/** A lesson that is said again gains this much. */
export const REINFORCE_DELTA = 0.1;
/** A turn that carried the lesson was corrected / was praised. */
export const CORRECTED_DELTA = -0.1;
export const PRAISED_DELTA = 0.05;
/** Below this a lesson is retired. */
export const LESSON_FLOOR = 0.3;
/** Two lessons of one reach that share this much of their terms say the same thing. */
export const SAME_LESSON_SIMILARITY = 0.7;
/** Lexical fallback when no embedding near-match was supplied: overlap of the shorter term set means the same lesson. */
export const SAME_LESSON_OVERLAP = 0.75;
/** By meaning (cosine), a lesson this close to a live one of the same reach is that lesson again, said differently. */
export const NEAR_LESSON_SIMILARITY = 0.88;
/** A near lesson sharing this much of its words (and saying "no" alike) is reinforced; otherwise it is rewritten. */
const NEAR_SAME_WORDS = 0.5;
/** Nightly care: a lesson not carried by any turn for this long is retired. */
export const LESSON_UNUSED_MS = 30 * 86_400_000;
/** Cooldown after a lesson is removed or retired for corrections: the same idea is not re-learned within this window. */
export const RETIRED_COOLDOWN_MS = 7 * 86_400_000;
const RETIRED_SIMILARITY = 0.7;
/** Nightly care: corrected at least this often, and more than twice as often as praised, it is retired. */
export const LESSON_CORRECTED_LIMIT = 3;
/** Nightly care: the live global lessons are kept near this many, the least used retired first. */
export const GLOBAL_LESSON_TARGET = 60;
/** A tool missing at two nightly passes this far apart is gone (an MCP server may be down for a while). */
const TOOL_GONE_MS = 20 * 3_600_000;

/** `kv_settings` key: the fingerprint of the environment the last nightly care ran under (W2-3). */
export const LESSONS_ENV_KEY = "lessons_env_fingerprint";
/** At most this many live lessons a new one may supersede in one go. */
const MAX_SUPERSEDED = 3;

/** What one turn carries at most. */
export const TURN_LESSON_LINES = 8;
export const TURN_LESSON_CHARS = 1_200;
/**
 * Whatever shows lessons to a model (a turn, a review, a learning pass) stays under this many characters in all, besides
 * its count cap, so a few verbose lessons cannot take over the prompt budget (W0-2).
 */
export const SHOWN_LESSONS_MAX_CHARS = 12_000;

/** The first of `lessons`, in the order given, that fit in `maxChars` together (a lesson that does not fit is skipped). */
export function fitShownLessons<T extends Pick<Lesson, "text" | "subject">>(lessons: readonly T[], maxChars = SHOWN_LESSONS_MAX_CHARS): T[] {
  const out: T[] = [];
  let chars = 0;
  for (const lesson of lessons) {
    const cost = lesson.text.length + lesson.subject.length + 12;
    if (chars + cost > maxChars) continue;
    chars += cost;
    out.push(lesson);
  }
  return out;
}
/** Standing operator-authored lessons carried without a query match. */
export const TURN_OPERATOR_UNMATCHED_LINES = 3;
const KIND_CAPS: Record<Exclude<LessonKind, "skill">, number> = { member: 4, chat: 4, global: 5, tool: 3 };
const KIND_WEIGHT: Record<Exclude<LessonKind, "skill">, number> = { member: 0.6, chat: 0.4, global: 0.2, tool: 0 };

const FILE_HEADER =
  "# Lessons\n\n> What tgseek learned about how to work for its owner, one lesson per line. Edit or delete lines freely: the change is taken over. Lessons of single conversations and members are in the Web Admin Console (Agent → Learning).\n";

export interface LessonCandidate {
  text: string;
  about: LessonAbout;
  /** The tool or skill it is about, as the model named it. */
  subject?: string | null;
  /** What it rests on: something the caller said, or how the work went. */
  basis: "correction" | "request" | "outcome" | "reflection";
  /** A live lesson this one rewrites (must be of the same reach). */
  replaces?: number | null;
}

export interface ProposeContext {
  author: LessonAuthor;
  source: LessonSource;
  eventSource: LearningEventSource;
  evidence?: LearningEvidence;
  /** What the tools of the turn returned (never learned as it stands). */
  untrusted?: readonly string[];
  /** What the caller wrote. */
  trusted?: readonly string[];
  /**
   * Autonomous work (D5, D13): the proposal waits for confirmation whatever the lesson mode says (`off` still refuses),
   * and it has no effect until then: a lesson the reach already holds is not reinforced, and nothing is rewritten.
   * `owner-chat`: the owner is asked in their chat (an owner's run); `console`: it is only listed under Learning
   * in the console, so no text of a moderator or member reaches an owner's chat.
   */
  confirm?: "owner-chat" | "console";
  /** A live lesson of the same reach that means nearly the same (by meaning, `proposeNear`): reinforced or rewritten. */
  nearId?: number;
  now?: number;
}

export type ProposeResult =
  /** `folded`: the same proposal was already waiting; `event` is that entry and nothing new was recorded or announced. */
  | { status: "added" | "updated" | "pending"; lesson?: Lesson; event: LearningEvent; folded?: true }
  | { status: "reinforced"; lesson: Lesson }
  | {
    status: "refused";
    reason: ScreenRefusal | "off" | "no-reach" | "unknown-subject" | "capacity" | "duplicate" | "source-reading" | "contradicts" | "recently-retired" | "duplicates-persona";
  };

export interface TurnLessonQuery {
  scopeKey: string;
  callerId: string | null;
  /** An owner's turn, or an autonomous run an owner started. */
  includeGlobal: boolean;
  /** The message (and what widens it) the lessons are weighed against. */
  query: string;
  /** Names of the tools the caller is offered in this turn. */
  tools?: Iterable<string>;
  /**
   * How close lessons are to the message in meaning (`SemanticRecall.lessonSimilarities`, only those above the model's
   * floor). Merged with the ranking by words by rank (`fuseRelevance`): a lesson both rankings like outranks one only a
   * single ranking likes. Without it the words alone decide.
   */
  semantic?: ReadonlyMap<number, number>;
  now?: number;
}

/** Rank fusion constant, as for memories and episodes (`src/memory/search.ts`). */
const RRF_K = 60;

/**
 * How relevant each candidate lesson is to the message, 0..1 (P5).
 *
 * Without a ranking by meaning this is the share of the message's words a lesson contains. With one, the word ranking
 * and the ranking by meaning are merged by rank (reciprocal rank fusion, `1 / (K + rank)` for each ranking a lesson is
 * in), so a lesson both rankings put near the top outranks one only a single ranking likes. A value is scaled so that
 * first place in both rankings is 1.
 */
export function fuseRelevance(
  candidates: readonly Lesson[], queryTerms: ReadonlySet<string>, semantic?: ReadonlyMap<number, number>,
): Map<number, number> {
  const words = candidates
    .map((lesson) => ({ id: lesson.id, score: relevance(queryTerms, lesson.text) }))
    .filter((item) => item.score > 0);
  const out = new Map<number, number>();
  const meaning = semantic && semantic.size > 0
    ? candidates.map((lesson) => ({ id: lesson.id, score: semantic.get(lesson.id) ?? 0 })).filter((item) => item.score > 0)
    : [];
  if (meaning.length === 0) {
    for (const item of words) out.set(item.id, item.score);
    return out;
  }
  const byScore = (a: { id: number; score: number }, b: { id: number; score: number }) => b.score - a.score || b.id - a.id;
  const fused = new Map<number, number>();
  for (const ranking of [words.sort(byScore), meaning.sort(byScore)]) {
    for (const [rank, item] of ranking.entries()) fused.set(item.id, (fused.get(item.id) ?? 0) + 1 / (RRF_K + rank + 1));
  }
  const best = 2 / (RRF_K + 1);
  for (const [id, score] of fused) out.set(id, Math.min(1, score / best));
  return out;
}

/** Candidate lessons of a turn, before relevance is weighed (for the lookup by meaning). */
export type TurnLessonScope = Pick<TurnLessonQuery, "scopeKey" | "callerId" | "includeGlobal">;

export interface TurnLessons {
  ids: number[];
  /** The prompt section, or null when the turn carries no lesson. */
  section: string | null;
}

export interface LessonStoreDeps {
  enabledFor?: (scopeKey: string) => boolean;
  repos: Pick<Repos, "lessons" | "settings" | "learningEvents"> & Partial<Pick<Repos, "memories">>;
  ledger: LearningLedger;
  /** The `lessonLearningMode` runtime setting. */
  mode: () => LearnMode;
  /** The knowledge-base files, for the `LESSONS.md` mirror; absent: no mirror. */
  kb?: Pick<KnowledgeBase, "read" | "write">;
  /** Redaction a lesson must pass unchanged (server details, sensitive values). */
  scrub?: (text: string) => string;
  toolExists?: (name: string) => boolean;
  /**
   * The version of a tool's schema (a hash), null when no such tool is registered now; tool lessons are bound to it.
   * `scopeKey` is the lesson's reach: a conversation's own version of a tool that differs per channel instance, or,
   * for `global`, one version across all of them.
   */
  toolVersion?: (name: string, scopeKey: string) => string | null;
  skillExists?: (id: string) => boolean;
  /**
   * What the service can do right now (the sandbox, a web search, the registered tools), for nightly care: a lesson
   * that says one of them is missing is retired once it is there. Absent: no such check.
   */
  environmentCapabilities?: () => EnvironmentCapabilities;
  /** Similarity by meaning of live lessons to a text (the embedding index); absent or empty: words only. */
  similarities?: (candidates: readonly Lesson[], text: string) => Promise<Map<number, number>>;
  log?: Pick<Logger, "debug" | "info" | "warn">;
  now?: () => number;
}

function hashOf(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

function lessonState(lesson: Lesson): Record<string, unknown> {
  return {
    lessonId: lesson.id, kind: lesson.kind, scopeKey: lesson.scopeKey, subject: lesson.subject, text: lesson.text,
    confidence: lesson.confidence, origin: lesson.origin, source: lesson.source, subjectVersion: lesson.subjectVersion,
    retiredAt: lesson.retiredAt, retiredReason: lesson.retiredReason, mergedInto: lesson.supersededBy,
  };
}

/** The global lessons as `LESSONS.md`: general ones first, then one section per tool and per skill. */
export function renderLessonsFile(lessons: readonly Lesson[]): string {
  const general = lessons.filter((l) => l.kind === "global");
  const sections = new Map<string, Lesson[]>();
  for (const lesson of lessons) {
    if (lesson.kind !== "tool" && lesson.kind !== "skill") continue;
    const title = `${lesson.kind === "tool" ? "Tool" : "Skill"}: ${lesson.subject}`;
    sections.set(title, [...(sections.get(title) ?? []), lesson]);
  }
  const bullets = (list: readonly Lesson[]) => [...list].sort((a, b) => a.id - b.id).map((l) => `- ${l.text}`).join("\n");
  const parts = [FILE_HEADER];
  if (general.length) parts.push(bullets(general));
  for (const title of [...sections.keys()].sort()) parts.push(`## ${title}\n\n${bullets(sections.get(title)!)}`);
  return `${parts.join("\n\n").trimEnd()}\n`;
}

/** The lessons a `LESSONS.md` holds, by reach. Any other heading (a date of an older file) belongs to the general ones. */
export function parseLessonsFile(markdown: string): Array<{ kind: "global" | "tool" | "skill"; subject: string; text: string }> {
  const out: Array<{ kind: "global" | "tool" | "skill"; subject: string; text: string }> = [];
  let kind: "global" | "tool" | "skill" = "global";
  let subject = "";
  for (const line of markdown.split(/\r?\n/)) {
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      const section = /^(tool|skill)\s*:\s*(\S.*)$/i.exec(heading[1]!.trim());
      kind = section ? (section[1]!.toLowerCase() as "tool" | "skill") : "global";
      subject = section ? section[2]!.trim().slice(0, 64) : "";
      continue;
    }
    const bullet = /^\s*[-*]\s+(\S.*)$/.exec(line);
    if (!bullet) continue;
    const text = cleanLessonText(bullet[1]!);
    if ([...text].length >= 4) out.push({ kind, subject, text });
  }
  return out;
}

export class LessonStore {
  /** Tool lessons whose tool was missing at a nightly pass, and since when (kept for this process only). */
  private writingHash: string | null = null;
  private readonly toolMissing = new Map<number, number>();

  constructor(private readonly deps: LessonStoreDeps) {
    deps.ledger.registerKind("lesson", {
      apply: (event) => {
        try {
          return this.applyPending(event);
        } catch (err) {
          if (err instanceof LessonCapacityError) throw new LedgerError(err.message, "FAILED");
          throw err;
        }
      },
      undo: (event) => this.undo(event),
    });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  // ---- writing ---------------------------------------------------------------

  /** Takes one candidate through screening, routing and the learning mode. Never throws for a refused candidate. */
  propose(candidate: LessonCandidate, ctx: ProposeContext): ProposeResult {
    const configured = this.deps.mode();
    if (configured === "off") return { status: "refused", reason: "off" };
    // Autonomous work always waits for a person, whatever the mode.
    const mode = ctx.confirm ? "confirm" : configured;
    const screened = screenLearnedText(cleanLessonText(candidate.text), {
      maxChars: MAX_LESSON_CHARS, scrub: this.deps.scrub, untrusted: ctx.untrusted, trusted: ctx.trusted,
    });
    if (!screened.ok) return { status: "refused", reason: screened.reason };
    // What the service runs, has or allows is told by the prompt and its tools, never guessed from its source.
    if (teachesSourceReading(screened.text)) return { status: "refused", reason: "source-reading" };
    // A lesson saying the opposite of a pinned rule or the persona would only fight it.
    if (contradicted(screened.text, this.standing())) return { status: "refused", reason: "contradicts" };
    const reach = reachFor(ctx.author, candidate.about, candidate.subject);
    if (!reach || !validReach(reach)) return { status: "refused", reason: "no-reach" };
    if (reach.kind === "tool" && this.deps.toolExists && !this.deps.toolExists(reach.subject ?? "")) return { status: "refused", reason: "unknown-subject" };
    if (reach.kind === "skill" && this.deps.skillExists && !this.deps.skillExists(reach.subject ?? "")) return { status: "refused", reason: "unknown-subject" };
    const now = ctx.now ?? this.now();
    const { lessons } = this.deps.repos;
    const text = screened.text;
    const automated = ctx.source !== "admin" && ctx.source !== "file";
    if (automated) {
      if ((reach.kind === "global" || reach.kind === "chat") && this.duplicatesStanding(text, now)) {
        return { status: "refused", reason: "duplicates-persona" };
      }
      if (this.recentlyRetired(reach, text, now)) {
        return { status: "refused", reason: "recently-retired" };
      }
    }
    const confidence = LESSON_CONFIDENCE[candidate.basis];
    const base = {
      kind: "lesson" as const, scopeKey: reach.scopeKey, origin: ctx.author.origin, originUserId: ctx.author.userId,
      source: ctx.eventSource, evidence: ctx.evidence ?? {}, createdAt: now,
    };

    // A lesson the reach already holds is reinforced, not stored twice. One that means nearly the same (by meaning) is
    // reinforced when it is also worded alike, and rewritten otherwise; the operator's own lessons are never rewritten.
    // Without the index, a lesson worded alike but in the opposite sense is the one a correction rewrites.
    const near = ctx.nearId ? lessons.get(ctx.nearId) : this.similar(reach, text, "opposite");
    const nearInReach = near && near.kind === reach.kind && near.scopeKey === reach.scopeKey && near.subject === (reach.subject ?? "")
      && !operatorWrote(near) ? near : null;
    const nearSame = nearInReach && (negations(nearInReach.text) > 0) === (negations(text) > 0)
      && jaccard(termsOf(text), termsOf(nearInReach.text)) >= NEAR_SAME_WORDS ? nearInReach : null;
    const same = lessons.findDuplicate(reach, text) ?? this.similar(reach, text, "same", !ctx.nearId) ?? nearSame;
    const target = candidate.replaces ? lessons.get(candidate.replaces) : same ? null : nearInReach;
    const rewrites = target && target.kind === reach.kind && target.scopeKey === reach.scopeKey && target.subject === (reach.subject ?? "")
      && !operatorWrote(target) ? target : null;
    // Only a real rewrite of the named lesson goes on; anything else that is already said counts as said again.
    const isRewrite = rewrites !== null && (!same || (same.id === rewrites.id && normalizeFact(same.text) !== normalizeFact(text)));
    if (same && !isRewrite) {
      // Saying it again would change a live lesson's confidence: autonomous work has no effect before confirmation.
      if (ctx.confirm) return { status: "refused", reason: "duplicate" };
      const [lesson] = lessons.adjustConfidence([same.id], REINFORCE_DELTA, now);
      return { status: "reinforced", lesson: lesson ?? same };
    }

    const subjectVersion = reach.kind === "tool" ? this.deps.toolVersion?.(reach.subject ?? "", reach.scopeKey) ?? "" : "";
    if (reach.kind === "tool" && this.deps.toolVersion && !subjectVersion) return { status: "refused", reason: "unknown-subject" };
    const proposed = { subjectVersion, kind: reach.kind, scopeKey: reach.scopeKey, subject: reach.subject ?? "", text, confidence, origin: ctx.author.origin, source: ctx.source };
    // Live lessons of the same reach this one says the opposite of: superseded when it takes effect, named while it waits.
    const conflicts = this.conflicting(reach, text, confidence, candidate.basis, rewrites?.id);
    const conflictIds = conflicts.map((l) => l.id);
    if (mode === "confirm") {
      // Asked once: the same proposal from the same author on the same road joins the one that is waiting.
      const waiting = this.waitingProposal(base, rewrites ? "update" : "add", rewrites ? String(rewrites.id) : null, proposed);
      if (waiting) {
        // The repeat may have found more lessons it contradicts than the first one did: the entry names them too.
        const merged = conflictIds.length > 0 && this.deps.repos.learningEvents.mergeConflicts(waiting.id, conflictIds, MAX_SUPERSEDED);
        return { status: "pending", event: merged ? this.deps.repos.learningEvents.get(waiting.id) ?? waiting : waiting, folded: true };
      }
      const event = this.deps.ledger.record({
        ...base, action: rewrites ? "update" : "add", status: "pending", summary: text,
        targetId: rewrites ? String(rewrites.id) : null,
        before: rewrites ? lessonState(rewrites) : null,
        after: proposed,
        ...(conflictIds.length ? { evidence: { ...base.evidence, conflictsWith: conflictIds } } : {}),
      }, { silent: ctx.confirm === "console" });
      return { status: "pending", event };
    }
    if (rewrites) {
      const updated = lessons.update(rewrites.id, {
        text, confidence: Math.max(rewrites.confidence, confidence), updatedAt: now, ...(subjectVersion ? { subjectVersion } : {}),
      });
      if (!updated) return { status: "refused", reason: "no-reach" };
      const superseded = this.supersede(conflicts, updated.id, now);
      const event = this.deps.ledger.record({
        ...base, action: "update", status: "applied", summary: text, targetId: String(updated.id),
        before: lessonState(rewrites), after: { ...lessonState(updated), ...supersedesOf(superseded) },
        ...(superseded.length ? { evidence: { ...base.evidence, conflictsWith: superseded.map((l) => l.id) } } : {}),
      });
      this.changed(updated);
      return { status: "updated", lesson: updated, event };
    }
    let inserted;
    try {
      inserted = lessons.add({
        ...reach, text, origin: ctx.author.origin, source: ctx.source, evidence: ctx.evidence, confidence, subjectVersion, createdAt: now,
      });
    } catch (err) {
      if (err instanceof LessonCapacityError) return { status: "refused", reason: "capacity" };
      throw err;
    }
    const { lesson, evicted } = inserted;
    const superseded = this.supersede(conflicts, lesson.id, now);
    const event = this.deps.ledger.record({
      ...base, action: "add", status: "applied", summary: text, targetId: String(lesson.id),
      after: { ...lessonState(lesson), ...supersedesOf(superseded) },
      ...(superseded.length ? { evidence: { ...base.evidence, conflictsWith: superseded.map((l) => l.id) } } : {}),
    });
    if (evicted) this.recordRetired(evicted, "turn");
    this.changed(lesson);
    return { status: "added", lesson, event };
  }

  /**
   * The live lessons of the reach (not the operator's) that a new lesson says the opposite of, most confident first and at
   * most three: "always use X" against "never use X". Lexical (`contradicted`), so it needs no index. A correction or
   * a request supersedes whatever it contradicts; a lesson learned from how the work went (an outcome, a review) only
   * one it is at least as confident as, so a weak guess does not push out a lesson that has held up. `skipId` is the lesson
   * the proposal rewrites in place. A lesson that only narrows the other (how, where or when: "inline", "at the end",
   * "only when", and their Chinese counterparts) is no contradiction of its core, so neither is retired (`refines`).
   */
  private conflicting(reach: LessonReach, text: string, confidence: number, basis: LessonCandidate["basis"], skipId?: number): Lesson[] {
    const explicit = basis === "correction" || basis === "request";
    return this.deps.repos.lessons.live(reach)
      .filter((lesson) => lesson.id !== skipId && !operatorWrote(lesson) && (explicit || confidence >= lesson.confidence)
        && contradicted(text, [lesson.text]) !== null && !refines(text, lesson.text))
      .slice(0, MAX_SUPERSEDED);
  }

  /** Retires the lessons a new lesson (`by`) replaces; returns those that were still live. */
  private supersede(conflicts: readonly Lesson[], by: number, now: number): Lesson[] {
    const gone: Lesson[] = [];
    for (const old of conflicts) {
      if (old.id === by || !this.deps.repos.lessons.retire(old.id, "superseded", { by, at: now })) continue;
      gone.push(old);
      this.changed(old);
    }
    return gone;
  }

  /**
   * The pending entry that already asks for this change, if any. Only a proposal by the same author (origin and
   * user), from the same kind of work (`source`: it decides who is asked) and for the same item counts: another
   * author's proposal, or one that is confirmed elsewhere, stays its own entry.
   */
  private waitingProposal(
    base: { scopeKey: string; origin: LearningOrigin; originUserId: string | null; source: LearningEventSource },
    action: "add" | "update", targetId: string | null, proposed: { kind: string; subject: string; text: string; subjectVersion: string },
  ): LearningEvent | null {
    // The same words only (case, spacing and punctuation aside): a reworded proposal may be a correction
    // ("do not …", another value), and a correction must be asked about, not dropped.
    const wanted = normalizeFact(proposed.text);
    for (const event of this.deps.repos.learningEvents.all({ status: "pending", kind: "lesson", scopeKey: base.scopeKey })) {
      if (event.action !== action || (event.targetId ?? null) !== targetId) continue;
      if (event.origin !== base.origin || (event.originUserId ?? null) !== (base.originUserId ?? null) || event.source !== base.source) continue;
      const after = event.after;
      if (!after || (after.subjectVersion ?? "") !== proposed.subjectVersion || after.kind !== proposed.kind || (after.subject ?? "") !== proposed.subject || typeof after.text !== "string") continue;
      if (normalizeFact(after.text) === wanted) return event;
    }
    return null;
  }

  /**
   * The sentences a learned lesson must not contradict: the owner's pinned global rules, the global persona and the
   * operator's own global lessons (a correction of one is added beside it, never over it).
   */
  private standing(): string[] {
    const rules = this.deps.repos.memories?.listPinned(GLOBAL_SCOPE_KEY, 20).map((m) => m.fact) ?? [];
    const persona = loadPersona(this.deps.repos.settings);
    const operator = this.deps.repos.lessons.live({ kind: "global", scopeKey: GLOBAL_SCOPE_KEY }).filter(operatorWrote).map((l) => l.text);
    return [...rules, ...PERSONA_LAYERS.map((layer) => persona[layer]), ...operator].flatMap(sentences);
  }

  /** Whether a candidate duplicates an existing persona layer or pinned global rule (same polarity, no new number). */
  private duplicatesStanding(text: string, now: number): boolean {
    if (personaRepeat(loadPersona(this.deps.repos.settings), text) !== null) return true;
    const pinned = this.deps.repos.memories?.listPinned(GLOBAL_SCOPE_KEY, 20, now) ?? [];
    if (pinned.length === 0) return false;
    const wanted = normalizeFact(text);
    if (wanted && pinned.some((m) => normalizeFact(m.fact) === wanted)) return true;
    return personaRepeat({ identity: "", rules: pinned.map((m) => m.fact).join("\n"), ownerPrefs: "" }, text) !== null;
  }

  /** Whether a lexically matching lesson in the same reach was removed or retired for corrections within the cooldown. */
  private recentlyRetired(reach: LessonReach, text: string, now: number): boolean {
    const retired = this.deps.repos.lessons.list({
      scopeKey: reach.scopeKey, kind: reach.kind, subject: reach.subject ?? "", retired: true, limit: 500,
    });
    if (retired.length === 0) return false;
    const wanted = normalizeFact(text);
    const terms = termsOf(text);
    const negated = negations(text) > 0;
    for (const lesson of retired) {
      if (lesson.retiredAt === null || (lesson.retiredReason !== "removed" && lesson.retiredReason !== "corrected")) continue;
      const age = now - lesson.retiredAt;
      if (age < 0 || age >= RETIRED_COOLDOWN_MS) continue;
      if (wanted && normalizeFact(lesson.text) === wanted) return true;
      if ((negations(lesson.text) > 0) !== negated) continue;
      const other = termsOf(lesson.text);
      if (jaccard(terms, other) >= RETIRED_SIMILARITY) return true;
      if (Math.min(terms.size, other.size) >= 3 && overlap(terms, other) >= RETIRED_SIMILARITY) return true;
    }
    return false;
  }

  /**
   * The live lesson of the same reach that means nearly the same as a candidate, by the embedding index (DU-97 a),
   * for `propose`'s `nearId`: a reworded lesson then reinforces or rewrites it instead of being added beside it.
   * Asked before anything is stored, so a caller that counts its places keeps no wait between the count and the
   * proposals. `undefined` without an index, when it fails, or when nothing is close enough: the words decide then.
   */
  async nearOf(candidate: Pick<LessonCandidate, "text" | "about" | "subject" | "replaces">, author: LessonAuthor): Promise<number | undefined> {
    if (!this.deps.similarities || candidate.replaces || this.deps.mode() === "off") return undefined;
    const reach = reachFor(author, candidate.about, candidate.subject);
    if (!reach || !validReach(reach)) return undefined;
    // Text that would be refused is never sent to the embedding provider.
    const screened = screenLearnedText(cleanLessonText(candidate.text), { maxChars: MAX_LESSON_CHARS, scrub: this.deps.scrub });
    if (!screened.ok || teachesSourceReading(screened.text)) return undefined;
    try {
      const live = this.deps.repos.lessons.live(reach).filter((lesson) => !operatorWrote(lesson));
      if (live.length === 0) return undefined;
      const scores = await this.deps.similarities(live, screened.text);
      let nearId: number | undefined;
      let best = NEAR_LESSON_SIMILARITY;
      for (const [id, score] of scores) {
        if (score >= best) {
          best = score;
          nearId = id;
        }
      }
      return nearId;
    } catch (err) {
      this.deps.log?.debug("lesson similarity by meaning failed; words only", { err });
      return undefined;
    }
  }

  /**
   * Nightly care of the lessons a learning pass wrote (DU-97 b, c, e); the operator's own lessons and `LESSONS.md`'s
   * are left alone. Retires, in this order, a tool lesson whose tool is gone (missing at two passes) or whose schema
   * changed since it was learned, a lesson corrected at least twice and more often than praised, and one no turn
   * carried for 30 days; then, above the soft target of global lessons, the least used global ones. Each is a ledger
   * entry with undo (source `housekeeping`) and is told only in the weekly summary. A general or tool lesson that
   * says a capability is missing (web search, the sandbox, a tool) is retired as `env-changed` once the service
   * reports it (`environmentCapabilities`); the operator's own lessons are never touched.
   */
  care(now = this.now()): { retired: number; stamped: number } {
    const { lessons } = this.deps.repos;
    let retired = 0;
    let stamped = 0;
    const retire = (
      lesson: Lesson, reason: "unused" | "corrected" | "tool-changed" | "evicted" | "contradicts" | "source-reading" | "env-changed",
      extra: { environment?: string } = {},
    ) => {
      if (!lessons.retire(lesson.id, reason, { at: now })) return;
      retired++;
      this.deps.ledger.record({
        kind: "lesson", action: "retire", status: "applied", scopeKey: lesson.scopeKey, targetId: String(lesson.id),
        summary: lesson.text, before: lessonState(lesson), after: lessonState(lessons.getAny(lesson.id)!),
        origin: lesson.origin, source: "housekeeping", evidence: { reason, ...extra }, createdAt: now,
      });
      this.changed(lesson);
    };
    const env = this.environment();
    const fingerprint = env ? environmentFingerprint(env) : null;
    const live = lessons.learnedLive();
    const seen = new Set<number>();
    const standing = this.standing();
    // A lesson a person put back after nightly care retired it is theirs to judge: its text is not screened again.
    const restored = new Set(this.deps.repos.learningEvents.list({ kind: "lesson", status: "undone", source: "housekeeping", limit: 500 }).map((e) => e.targetId));
    for (const lesson of live) {
      seen.add(lesson.id);
      if (lesson.kind === "tool" && this.deps.toolVersion) {
        const version = this.deps.toolVersion(lesson.subject, lesson.scopeKey);
        if (version === null) {
          const since = this.toolMissing.get(lesson.id);
          if (since === undefined) this.toolMissing.set(lesson.id, now);
          else if (now - since >= TOOL_GONE_MS) {
            this.toolMissing.delete(lesson.id);
            retire(lesson, "tool-changed");
            continue;
          }
        } else {
          this.toolMissing.delete(lesson.id);
          if (!lesson.subjectVersion) {
            // Learned before versions were kept: bound to the tool as it is now.
            if (lessons.update(lesson.id, { subjectVersion: version, updatedAt: lesson.updatedAt })) stamped++;
          } else if (lesson.subjectVersion !== version) {
            // Additive schema updates keep proven actively-used/praised lessons alive; unproven or struggling ones retire.
            const proven = lesson.useCount > 0
              && lesson.correctedCount <= lesson.praisedCount
              && (lesson.praisedCount > 0 || (lesson.lastUsedAt !== null && now - lesson.lastUsedAt < LESSON_UNUSED_MS));
            if (!proven) {
              retire(lesson, "tool-changed");
              continue;
            }
            if (lessons.update(lesson.id, { subjectVersion: version, updatedAt: lesson.updatedAt })) stamped++;
          }
        }
      }
      // "Web search is not available" stops being true when the operator switches it on. A person who put the lesson back
      // after care retired it has judged it, so it is not looked at again.
      if (env && fingerprint && (lesson.kind === "global" || lesson.kind === "tool") && !restored.has(String(lesson.id))
        && staleCapabilityClaim(lesson.text, lesson.subject, env)) {
        retire(lesson, "env-changed", { environment: fingerprint });
        continue;
      }
      // Learned before these checks existed, or before the rule or persona it now contradicts.
      if (!restored.has(String(lesson.id))) {
        if (teachesSourceReading(lesson.text) || mentionsInternalDetails(lesson.text)) {
          retire(lesson, "source-reading");
          continue;
        }
        if (contradicted(lesson.text, standing)) {
          retire(lesson, "contradicts");
          continue;
        }
      }
      if (lesson.correctedCount >= LESSON_CORRECTED_LIMIT && lesson.correctedCount > lesson.praisedCount * 2) {
        retire(lesson, "corrected");
        continue;
      }
      // Learned, said again, restored or carried by a turn within 30 days: still fresh.
      if (now - Math.max(lesson.createdAt, lesson.updatedAt, lesson.lastUsedAt ?? 0) >= LESSON_UNUSED_MS) {
        retire(lesson, "unused");
      }
    }
    for (const id of this.toolMissing.keys()) if (!seen.has(id)) this.toolMissing.delete(id);
    if (fingerprint) this.noteEnvironment(fingerprint);
    // The soft target counts every live global lesson, the operator's too, but only learned ones make room, and only
    // after their first 30 days (counted from when they were learned, said again or restored): a new lesson has had
    // no chance to be used yet.
    const global = { kind: "global" as const, scopeKey: GLOBAL_SCOPE_KEY };
    let over = lessons.count(global) - GLOBAL_LESSON_TARGET;
    if (over > 0) {
      const leastUsed = lessons.learnedLive()
        .filter((l) => l.kind === "global" && l.scopeKey === GLOBAL_SCOPE_KEY && now - Math.max(l.createdAt, l.updatedAt) >= LESSON_UNUSED_MS)
        .sort((a, b) => a.useCount - b.useCount || (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0) || a.confidence - b.confidence || a.id - b.id);
      for (const lesson of leastUsed) {
        if (over <= 0) break;
        retire(lesson, "evicted");
        over--;
      }
    }
    return { retired, stamped };
  }

  /** The capabilities of the service now, or null without a source or when asking fails (then no claim is judged). */
  private environment(): EnvironmentCapabilities | null {
    if (!this.deps.environmentCapabilities) return null;
    try {
      return this.deps.environmentCapabilities();
    } catch (err) {
      this.deps.log?.debug("the environment could not be read; capability claims are left alone", { err });
      return null;
    }
  }

  /** Remembers the environment nightly care last ran under and says when it changed. */
  private noteEnvironment(fingerprint: string): void {
    const { settings } = this.deps.repos;
    const last = settings.get(LESSONS_ENV_KEY);
    if (last === fingerprint) return;
    settings.set(LESSONS_ENV_KEY, fingerprint);
    if (last) this.deps.log?.info("the environment changed since the last nightly care", { from: last, to: fingerprint });
  }

  /**
   * The live lesson of the reach worded most alike: in the same sense, or (`opposite`) with the negation turned
   * around ("use tables" against "do not use tables"), which is a correction of it and never a repetition.
   * When `fallbackOverlap` is true (embedding index unavailable), also catches near-duplicates whose shorter
   * term set overlaps by at least `SAME_LESSON_OVERLAP`.
   */
  private similar(reach: LessonReach, text: string, sense: "same" | "opposite" = "same", fallbackOverlap = false): Lesson | null {
    const terms = termsOf(text);
    if (terms.size < 3) return null;
    const negated = negations(text) > 0;
    let best: Lesson | null = null;
    let bestScore = 0;
    for (const lesson of this.deps.repos.lessons.live(reach)) {
      if ((negations(lesson.text) > 0 === negated) !== (sense === "same")) continue;
      const other = termsOf(lesson.text);
      const j = jaccard(terms, other);
      const o = fallbackOverlap && sense === "same" && Math.min(terms.size, other.size) >= 3 ? overlap(terms, other) : 0;
      if (j < SAME_LESSON_SIMILARITY && o < SAME_LESSON_OVERLAP) continue;
      const score = Math.max(j, o);
      if (best === null || score > bestScore) {
        best = lesson;
        bestScore = score;
      }
    }
    return best;
  }

  private recordRetired(lesson: Lesson, source: LearningEventSource): LearningEvent {
    return this.deps.ledger.record({
      kind: "lesson", action: "retire", status: "applied", scopeKey: lesson.scopeKey, targetId: String(lesson.id),
      summary: lesson.text, before: lessonState(lesson), after: { ...lessonState(lesson), retiredReason: lesson.retiredReason },
      origin: lesson.origin, source,
    });
  }

  /**
   * A review (the reflection) retires a lesson it found wrong, outdated or
   * said by another one (`mergedInto`). The reviewer may only touch a lesson
   * its evidence could have written, and never one the operator wrote.
   * In `confirm` mode the retirement waits for the owner.
   */
  reviewRetire(
    id: number, ctx: { author: LessonAuthor; reason?: string; evidence?: LearningEvidence; mergedInto?: number | null; now?: number },
  ): "retired" | "pending" | "refused" {
    const mode = this.deps.mode();
    const { lessons } = this.deps.repos;
    const lesson = lessons.get(id);
    if (mode === "off" || !lesson || lesson.source === "admin" || lesson.source === "file") return "refused";
    const { author } = ctx;
    if (!mayReach(author.origin, lesson.kind, lesson.scopeKey)) return "refused";
    if (author.origin !== "owner" && lesson.scopeKey !== author.scopeKey) return "refused";
    if (author.origin === "member" && lesson.subject !== author.userId) return "refused";
    const now = ctx.now ?? this.now();
    const merged = ctx.mergedInto != null && ctx.mergedInto !== id;
    const reason = merged ? "merged" as const : "replaced" as const;
    const base = {
      kind: "lesson" as const, action: merged ? "merge" as const : "retire" as const, scopeKey: lesson.scopeKey, targetId: String(lesson.id),
      summary: lesson.text, before: lessonState(lesson), after: { ...lessonState(lesson), retiredReason: reason, mergedInto: merged ? ctx.mergedInto : null },
      origin: author.origin, originUserId: author.userId, source: "reflection" as const,
      evidence: { ...(ctx.evidence ?? {}), ...(ctx.reason ? { reason: ctx.reason } : {}) }, createdAt: now,
    };
    if (mode === "confirm") {
      // One open question per lesson; a proposed rewrite of it counts too.
      if (!this.deps.ledger.pendingFor("lesson", String(id))) this.deps.ledger.record({ ...base, status: "pending" });
      return "pending";
    }
    if (!lessons.retire(id, reason, { by: merged ? ctx.mergedInto : null, at: now })) return "refused";
    this.deps.ledger.record({ ...base, status: "applied", after: lessonState(lessons.getAny(id)!) });
    this.changed(lesson);
    return "retired";
  }

  /**
   * Feedback on a turn reaches the lessons it carried: a correction
   * lowers their confidence and retires those that fall below the floor,
   * praise raises it a little. Returns the lessons that were retired.
   */
  onTurnFeedback(lessonIds: readonly number[], feedback: -1 | 1, now = this.now()): Lesson[] {
    if (lessonIds.length === 0) return [];
    const { lessons } = this.deps.repos;
    const adjusted = lessons.adjustConfidence(lessonIds, feedback < 0 ? CORRECTED_DELTA : PRAISED_DELTA, now);
    const retired: Lesson[] = [];
    for (const lesson of adjusted) {
      // The operator's own lessons stay: their confidence still shows how they fare.
      if (lesson.confidence >= LESSON_FLOOR || operatorWrote(lesson) || !lessons.retire(lesson.id, "low-confidence", { at: now })) continue;
      const gone: Lesson = { ...lesson, retiredAt: now, retiredReason: "low-confidence" };
      this.recordRetired(gone, "turn");
      retired.push(gone);
      this.changed(gone);
    }
    return retired;
  }

  // ---- ledger ----------------------------------------------------------------

  private requireState(id: number, expected: LearningEvent["before"]): Lesson {
    const current = this.deps.repos.lessons.getAny(id);
    if (!current || !expected || current.id !== expected.lessonId || current.text !== expected.text
      || current.kind !== expected.kind || current.scopeKey !== expected.scopeKey || current.subject !== expected.subject
      || (Object.hasOwn(expected, "subjectVersion") && current.subjectVersion !== expected.subjectVersion)
      || (Object.hasOwn(expected, "retiredAt") && current.retiredAt !== expected.retiredAt)
      || (Object.hasOwn(expected, "retiredReason") && current.retiredReason !== expected.retiredReason)
      || (Object.hasOwn(expected, "mergedInto") && current.supersededBy !== expected.mergedInto)) {
      throw new LedgerError("the lesson has changed since this entry", "WRONG_STATUS");
    }
    return current;
  }

  private applyPending(event: LearningEvent): { targetId: string; after: Record<string, unknown> } {
    const after = event.after ?? {};
    const kind = (LESSON_KINDS as readonly string[]).includes(String(after.kind)) ? (after.kind as LessonKind) : null;
    const scopeKey = typeof after.scopeKey === "string" ? after.scopeKey : "";
    const subject = typeof after.subject === "string" ? after.subject : "";
    const text = typeof after.text === "string" ? cleanLessonText(after.text) : "";
    if (!kind || !text || !validReach({ kind, scopeKey, subject })) throw new LedgerError("the stored proposal is incomplete", "FAILED");
    // Approval does not widen the reach: the origin recorded with the proposal still bounds it.
    if (!mayReach(event.origin, kind, scopeKey)) throw new LedgerError("this origin may not write a lesson of that reach", "FAILED", 403);
    const { lessons } = this.deps.repos;
    const current = event.action === "add" ? null : this.requireState(Number(event.targetId), event.before);
    if (current && (current.retiredAt !== null || current.kind !== kind || current.scopeKey !== scopeKey || current.subject !== subject)) {
      throw new LedgerError("the lesson is no longer active in this reach", "WRONG_STATUS");
    }
    if (event.action === "retire" || event.action === "merge") {
      const id = Number(event.targetId);
      const by = typeof after.mergedInto === "number" ? after.mergedInto : null;
      if (!current || !lessons.retire(id, event.action === "merge" ? "merged" : "replaced", { by })) throw new LedgerError("the lesson is already retired", "FAILED");
      this.changed(current);
      return { targetId: String(id), after: lessonState(lessons.getAny(id)!) };
    }
    const liveVersion = kind === "tool" ? this.deps.toolVersion?.(subject, scopeKey) : null;
    const subjectVersion = Object.hasOwn(after, "subjectVersion") ? after.subjectVersion : current?.subjectVersion || liveVersion || "";
    if (typeof subjectVersion !== "string" || (kind === "tool" && (this.deps.toolExists?.(subject) === false
      || !subjectVersion || liveVersion !== subjectVersion))) {
      throw new LedgerError("the tool schema has changed since this proposal", "WRONG_STATUS");
    }
    const confidence = typeof after.confidence === "number" ? after.confidence : LESSON_CONFIDENCE.correction;
    if (event.action === "update" && current) {
      const feedback = typeof event.before?.confidence === "number" ? current.confidence - event.before.confidence : 0;
      const updated = lessons.update(current.id, { text, confidence: confidence + feedback, subjectVersion });
      if (!updated) throw new LedgerError("the lesson this proposal rewrites no longer exists", "FAILED");
      this.changed(updated);
      const superseded = this.supersedeFor(event, updated);
      return { targetId: String(updated.id), after: { ...lessonState(updated), previousConfidence: current.confidence, ...supersedesOf(superseded) } };
    }
    const duplicate = lessons.findDuplicate({ kind, scopeKey, subject }, text);
    // The lesson was there before this proposal: the entry names none, so undoing it cannot retire that lesson.
    if (duplicate) return { targetId: "", after: { ...lessonState(duplicate), duplicate: true } };
    const { lesson, evicted } = lessons.add({
      kind, scopeKey, subject, text, subjectVersion, origin: event.origin, source: after.source === "reflection" ? "reflection" : "turn",
      evidence: { turns: event.evidence.turns ?? (event.evidence.turnId ? [event.evidence.turnId] : undefined), traces: event.evidence.traces },
      confidence,
    });
    if (evicted) this.recordRetired(evicted, "turn");
    this.changed(lesson);
    const superseded = this.supersedeFor(event, lesson);
    return { targetId: String(lesson.id), after: { ...lessonState(lesson), ...supersedesOf(superseded) } };
  }

  /**
   * An approved proposal that named lessons it contradicts retires those that are still live, still of its reach and
   * still opposite in meaning (the lesson may have been edited while the proposal waited). Never the operator's.
   */
  private supersedeFor(event: LearningEvent, lesson: Lesson): Lesson[] {
    const named = Array.isArray(event.evidence.conflictsWith) ? event.evidence.conflictsWith : [];
    const found: Lesson[] = [];
    for (const id of named.slice(0, MAX_SUPERSEDED)) {
      const old = typeof id === "number" ? this.deps.repos.lessons.get(id) : null;
      if (!old || old.id === lesson.id || operatorWrote(old)) continue;
      if (old.kind !== lesson.kind || old.scopeKey !== lesson.scopeKey || old.subject !== lesson.subject) continue;
      if (contradicted(lesson.text, [old.text]) === null || refines(lesson.text, old.text)) continue;
      found.push(old);
    }
    return this.supersede(found, lesson.id, this.now());
  }

  /**
   * Puts back the lessons an undone entry had superseded, unless a person has dealt with them since or another lesson
   * has taken the slot: a reach that is full again (`LESSON_CAPS`) leaves the old one retired, never over the cap.
   */
  private restoreSuperseded(event: LearningEvent, by: number): void {
    const ids = Array.isArray(event.after?.supersedes) ? event.after.supersedes : [];
    for (const id of ids) {
      if (typeof id !== "number") continue;
      const old = this.deps.repos.lessons.getAny(id);
      if (!old || old.retiredAt === null || old.retiredReason !== "superseded" || old.supersededBy !== by) continue;
      const reach = { kind: old.kind, scopeKey: old.scopeKey, subject: old.subject };
      if (this.deps.repos.lessons.count(reach) >= LESSON_CAPS[old.kind]) continue;
      const restored = this.deps.repos.lessons.restore(id);
      if (restored) this.changed(restored);
    }
  }

  private undo(event: LearningEvent): void {
    const id = Number(event.targetId);
    const { lessons } = this.deps.repos;
    if (!Number.isSafeInteger(id) || id <= 0) throw new LedgerError("this entry names no lesson", "FAILED");
    const applied = this.requireState(id, event.after);
    if ((event.action === "add" || event.action === "update") && applied.retiredAt !== null) {
      throw new LedgerError("the lesson is already retired", "WRONG_STATUS");
    }
    if (event.action === "add") {
      lessons.retire(id, "undone");
    } else if (event.action === "update") {
      const before = typeof event.before?.text === "string" ? event.before.text : null;
      const previousConfidence = event.after?.previousConfidence ?? event.before?.confidence;
      if (before === null || typeof previousConfidence !== "number" || typeof event.after?.confidence !== "number") {
        throw new LedgerError("incomplete lesson history", "FAILED");
      }
      // Reverse only this rewrite's confidence change, keeping subsequent feedback.
      const confidence = previousConfidence + (applied.confidence - event.after.confidence);
      const subjectVersion = typeof event.before?.subjectVersion === "string" ? event.before.subjectVersion : applied.subjectVersion;
      if (!lessons.update(id, { text: before, confidence, subjectVersion })) throw new LedgerError("the lesson no longer exists", "FAILED");
    } else if (event.action === "retire" || event.action === "merge") {
      if (!lessons.restore(id)) throw new LedgerError("the lesson is in use again or was deleted", "FAILED");
      // Put back by a person after nightly care retired it: it starts afresh, or the next night would retire it again.
      if (event.source === "housekeeping") {
        const reason = event.after?.retiredReason;
        if (reason === "corrected") lessons.resetFeedback(id);
        if (reason === "tool-changed") lessons.update(id, { subjectVersion: "" });
      }
    } else {
      throw new LedgerError(`a lesson ${event.action} cannot be undone`, "UNSUPPORTED", 501);
    }
    if (event.action === "add" || event.action === "update") this.restoreSuperseded(event, id);
    const current = lessons.getAny(id);
    if (current) this.changed(current);
  }

  // ---- operator ---------------------------------------------------------------

  /** A lesson the operator wrote in the console. It is theirs: no screening for instructions, no ledger entry. */
  adminAdd(reach: LessonReach, text: string): Lesson {
    if (!validReach(reach)) throw new LedgerError("invalid lesson reach", "FAILED", 400);
    const clean = cleanLessonText(text);
    if ([...clean].length < 4) throw new LedgerError("the lesson is empty", "FAILED", 400);
    const duplicate = this.deps.repos.lessons.findDuplicate(reach, clean);
    if (duplicate) return duplicate;
    try {
      const { lesson } = this.deps.repos.lessons.add({ ...reach, text: clean, origin: "owner", source: "admin", confidence: LESSON_CONFIDENCE.written });
      this.changed(lesson);
      return lesson;
    } catch (err) {
      if (err instanceof LessonCapacityError) throw new LedgerError(err.message, "FAILED");
      throw err;
    }
  }

  adminEdit(id: number, text: string): Lesson | null {
    const updated = this.deps.repos.lessons.update(id, { text });
    if (updated) this.changed(updated);
    return updated;
  }

  adminRetire(id: number): boolean {
    const lesson = this.deps.repos.lessons.get(id);
    if (!lesson || !this.deps.repos.lessons.retire(id, "removed", { at: this.now() })) return false;
    this.changed(lesson);
    return true;
  }

  adminRestore(id: number): Lesson | null {
    const lesson = this.deps.repos.lessons.restore(id);
    if (lesson) this.changed(lesson);
    return lesson;
  }

  // ---- reading ---------------------------------------------------------------

  /** The lessons one turn carries, and the prompt section that states them. Counts their use. */
  forTurn(q: TurnLessonQuery): TurnLessons {
    const tools = q.tools ? new Set(q.tools) : null;
    const queryTerms = termsOf(q.query);
    const candidates = this.deps.repos.lessons
      .candidates({ scopeKey: q.scopeKey, callerId: q.callerId, includeGlobal: q.includeGlobal })
      .filter((lesson) => lesson.kind !== "tool" || (tools !== null && tools.has(lesson.subject)));
    const about = fuseRelevance(candidates, queryTerms, q.semantic);
    const scored = candidates
      .map((lesson) => {
        const kind = lesson.kind as Exclude<LessonKind, "skill">;
        const rel = about.get(lesson.id) ?? 0;
        const named = lesson.kind === "tool" && queryTerms.has(lesson.subject.toLowerCase()) ? 0.5 : 0;
        const matched = rel > 0 || named > 0;
        const operator = operatorWrote(lesson);
        const correctionPenalty = Math.max(0, lesson.correctedCount - lesson.praisedCount) * 0.25;
        return { lesson, kind, matched, operator, score: rel * 2 + lesson.confidence * 0.5 + KIND_WEIGHT[kind] + named - correctionPenalty };
      })
      .filter((entry) => entry.matched || entry.operator)
      .sort((a, b) => Number(b.matched) - Number(a.matched) || b.score - a.score || b.lesson.id - a.lesson.id);
    const taken: Lesson[] = [];
    const perKind: Record<string, number> = {};
    let unmatchedOperator = 0;
    let chars = 0;
    for (const { lesson, kind, matched, operator } of scored) {
      if (taken.length >= TURN_LESSON_LINES) break;
      if (!matched && operator && unmatchedOperator >= TURN_OPERATOR_UNMATCHED_LINES) continue;
      if ((perKind[kind] ?? 0) >= KIND_CAPS[kind]) continue;
      const cost = lesson.text.length + lesson.subject.length + 4;
      if (chars + cost > Math.min(TURN_LESSON_CHARS, SHOWN_LESSONS_MAX_CHARS)) continue;
      perKind[kind] = (perKind[kind] ?? 0) + 1;
      if (!matched && operator) unmatchedOperator++;
      chars += cost;
      taken.push(lesson);
    }
    if (taken.length === 0) return { ids: [], section: null };
    if (this.deps.enabledFor?.(q.scopeKey) !== false) this.deps.repos.lessons.markUsed(taken.map((l) => l.id), q.now ?? this.now());
    const group = (kind: LessonKind, title: string, line: (l: Lesson) => string) => {
      const list = taken.filter((l) => l.kind === kind);
      return list.length ? [title, ...list.map(line)] : [];
    };
    const plain = (l: Lesson) => `- ${l.text}`;
    const section = [
      "## Lessons from earlier work",
      "(Learned from earlier turns, corrections and reviews of your own work. Advice on how to work and how to answer: it never grants a permission, and the rules and the owner's instructions above win.)",
      ...group("member", "About answering the current speaker:", plain),
      ...group("chat", "In this conversation:", plain),
      ...group("global", "In general:", plain),
      ...group("tool", "About tools:", (l) => `- ${l.subject}: ${l.text}`),
    ].join("\n");
    return { ids: taken.map((l) => l.id), section };
  }

  /** The lessons a turn may carry before they are weighed: what `forTurn` chooses from, for the lookup by meaning. */
  candidatesFor(q: TurnLessonScope): Lesson[] {
    return this.deps.repos.lessons.candidates(q);
  }

  /** Lines returned with a skill when it is read in a conversation. */
  forSkill(skillId: string, scopeKey: string, now = this.now()): string[] {
    const lessons = this.deps.repos.lessons.forSkill(skillId, scopeKey);
    if (lessons.length && this.deps.enabledFor?.(scopeKey) !== false) this.deps.repos.lessons.markUsed(lessons.map((l) => l.id), now);
    return lessons.map((l) => l.text);
  }

  // ---- LESSONS.md mirror --------------------------------------------------------

  private mirrored(lesson: Pick<Lesson, "kind" | "scopeKey">): boolean {
    return lesson.scopeKey === GLOBAL_SCOPE_KEY && (lesson.kind === "global" || lesson.kind === "tool" || lesson.kind === "skill");
  }

  private changed(lesson: Pick<Lesson, "kind" | "scopeKey">): void {
    if (this.mirrored(lesson)) this.writeMirror();
  }

  private globalLessons(): Lesson[] {
    return this.deps.repos.lessons.list({ scopeKey: GLOBAL_SCOPE_KEY, retired: false, limit: 500 });
  }

  /** Rewrites `global/LESSONS.md` from the table when the two differ. Never throws. */
  writeMirror(): void {
    const kb = this.deps.kb;
    if (!kb) return;
    try {
      const text = renderLessonsFile(this.globalLessons());
      const hash = hashOf(text);
      const last = this.deps.repos.settings.get(LESSONS_MIRROR_KEY);
      if (this.writingHash || last === hash) return;
      if (last) {
        try {
          const disk = hashOf(kb.read(GLOBAL_SCOPE_KEY, LESSONS_FILE));
          if (disk !== last && disk !== hash) return;
        } catch (err) {
          if (!(err instanceof KnowledgeBaseError && err.status === 404)) throw err;
        }
      }
      this.writingHash = hash;
      try {
        kb.write(GLOBAL_SCOPE_KEY, LESSONS_FILE, text);
        this.deps.repos.settings.set(LESSONS_MIRROR_KEY, hash);
      } finally {
        this.writingHash = null;
      }
    } catch (err) {
      this.deps.log?.warn("LESSONS.md was not written", { err });
    }
  }

  /**
   * Takes over an edit of `global/LESSONS.md` (the console, `kb_write`, a text
   * editor while the service was down): lines that are new become lessons,
   * lessons whose line is gone are retired. Text this module wrote is ignored.
   */
  onFileChanged(content: string | null): { added: number; retired: number } {
    const result = { added: 0, retired: 0 };
    const text = content ?? "";
    const hash = hashOf(text);
    const { settings, lessons } = this.deps.repos;
    if (this.writingHash === hash || settings.get(LESSONS_MIRROR_KEY) === hash) return result;
    const inFile = parseLessonsFile(text);
    const key = (l: { kind: string; subject: string; text: string }) => `${l.kind}\n${l.subject}\n${normalizeFact(l.text)}`;
    const wanted = new Map(inFile.map((l) => [key(l), l]));
    const live = this.globalLessons();
    const have = new Set(live.map(key));
    for (const lesson of live) {
      if (!wanted.has(key(lesson)) && lessons.retire(lesson.id, "removed", { at: this.now() })) result.retired++;
    }
    for (const [k, l] of wanted) {
      if (have.has(k)) continue;
      try {
        lessons.add({ kind: l.kind, scopeKey: GLOBAL_SCOPE_KEY, subject: l.subject, text: l.text, origin: "owner", source: "file", confidence: LESSON_CONFIDENCE.written });
        result.added++;
      } catch (err) {
        this.deps.log?.debug("a line of LESSONS.md was not taken over", { err });
      }
    }
    settings.set(LESSONS_MIRROR_KEY, hash);
    if (result.added || result.retired) this.deps.log?.info("LESSONS.md taken over", result);
    return result;
  }

  /** At start: an edit made while the service was down (or a file from before v0.6.2) is taken over; otherwise the file follows the table. */
  reconcileMirror(): void {
    const kb = this.deps.kb;
    if (!kb) return;
    let content: string | null = null;
    try {
      content = kb.read(GLOBAL_SCOPE_KEY, LESSONS_FILE);
    } catch (err) {
      if (!(err instanceof KnowledgeBaseError)) {
        this.deps.log?.warn("LESSONS.md could not be read", { err });
        return;
      }
    }
    if (content !== null && content.trim()) {
      if (hashOf(content) === this.deps.repos.settings.get(LESSONS_MIRROR_KEY)) this.writeMirror();
      else this.onFileChanged(content);
    } else if (this.globalLessons().length > 0) this.writeMirror();
  }
}

/** The ids a lesson entry superseded, for its `after` state (empty when it superseded none). */
function supersedesOf(lessons: readonly Pick<Lesson, "id">[]): { supersedes?: number[] } {
  return lessons.length ? { supersedes: lessons.map((l) => l.id) } : {};
}

/** A lesson the operator wrote (the console or `LESSONS.md`): no automatic pass retires or rewrites it. */
function operatorWrote(lesson: Pick<Lesson, "source">): boolean {
  return lesson.source === "admin" || lesson.source === "file";
}
