import type { Db } from "../client";
import { normalizeFact } from "./memories";
import { toOrigin, type LearningOrigin } from "./outcomes";

/**
 * How far a lesson reaches:
 * - `global`: owner turns and autonomous runs an owner started (`scope_key` is `global`);
 * - `chat`: every turn of one conversation;
 * - `member`: one member's turns in one conversation (`subject` is the user id);
 * - `tool`: wherever that tool is offered (`subject` is the tool name), everywhere when
 *   `scope_key` is `global`, otherwise in that conversation only;
 * - `skill`: returned with that skill when it is read (`subject` is the skill id), bounded the same way.
 */
export const LESSON_KINDS = ["global", "chat", "member", "tool", "skill"] as const;
export type LessonKind = (typeof LESSON_KINDS)[number];

/** What wrote a lesson. */
export const LESSON_SOURCES = ["turn", "reflection", "admin", "file"] as const;
export type LessonSource = (typeof LESSON_SOURCES)[number];

export const LESSON_RETIRE_REASONS = [
  "low-confidence", "merged", "replaced", "evicted", "removed", "undone", "forgotten",
  // DU-97: the nightly care of lessons.
  "unused", "corrected", "tool-changed", "contradicts", "source-reading",
  // W2-3: a capability the lesson says is missing is there now; a newer lesson says the opposite.
  "env-changed", "superseded",
] as const;
export type LessonRetireReason = (typeof LESSON_RETIRE_REASONS)[number];

export const MAX_LESSON_CHARS = 300;
/** Live lessons one reach may hold; beyond it the least useful one is retired. */
export const LESSON_CAPS: Record<LessonKind, number> = { global: 200, chat: 100, member: 30, tool: 20, skill: 10 };
/** A retired lesson can be restored for this long, then it is deleted. */
export const LESSON_RETIRED_RETENTION_MS = 90 * 86_400_000;
const GLOBAL = "global";
const MAX_LIST = 500;

export interface LessonEvidence {
  /** Transcript turns the lesson was learned from. */
  turns?: string[];
  /** `agent_traces` ids. */
  traces?: number[];
  /** `episodes` ids. */
  episodes?: number[];
}

export interface Lesson {
  id: number;
  kind: LessonKind;
  scopeKey: string;
  subject: string;
  text: string;
  origin: LearningOrigin;
  source: LessonSource;
  evidence: LessonEvidence;
  confidence: number;
  /** How often a turn carried it. */
  useCount: number;
  /** How often a turn that carried it was later corrected or disliked. */
  correctedCount: number;
  /** How often a turn that carried it was later praised or liked. */
  praisedCount: number;
  /** A tool lesson: the version of the tool's schema it was learned against (`''` when unknown). */
  subjectVersion: string;
  lastUsedAt: number | null;
  createdAt: number;
  updatedAt: number;
  retiredAt: number | null;
  retiredReason: LessonRetireReason | null;
  supersededBy: number | null;
}

export interface LessonReach {
  kind: LessonKind;
  scopeKey: string;
  subject?: string;
}

export interface NewLesson extends LessonReach {
  text: string;
  origin: LearningOrigin;
  source: LessonSource;
  evidence?: LessonEvidence;
  confidence?: number;
  subjectVersion?: string;
  createdAt?: number;
}

interface Row {
  id: number;
  kind: string;
  scope_key: string;
  subject: string;
  text: string;
  origin: string;
  source: string;
  evidence_json: string;
  confidence: number;
  use_count: number;
  corrected_count: number;
  praised_count: number;
  subject_version: string;
  last_used_at: number | null;
  created_at: number;
  updated_at: number;
  retired_at: number | null;
  retired_reason: string | null;
  superseded_by: number | null;
}

function oneOf<T extends string>(values: readonly T[], raw: string | null, fallback: T): T {
  return (values as readonly string[]).includes(raw ?? "") ? (raw as T) : fallback;
}

function parseEvidence(raw: string): LessonEvidence {
  try {
    const v = JSON.parse(raw) as Record<string, unknown> | null;
    if (!v || typeof v !== "object") return {};
    const out: LessonEvidence = {};
    if (Array.isArray(v.turns)) out.turns = v.turns.filter((x): x is string => typeof x === "string").slice(0, 20);
    if (Array.isArray(v.traces)) out.traces = v.traces.filter((x): x is number => Number.isSafeInteger(x)).slice(0, 50);
    if (Array.isArray(v.episodes)) out.episodes = v.episodes.filter((x): x is number => Number.isSafeInteger(x)).slice(0, 20);
    return out;
  } catch {
    return {};
  }
}

function toLesson(row: Row): Lesson {
  return {
    id: row.id,
    kind: oneOf(LESSON_KINDS, row.kind, "chat"),
    scopeKey: row.scope_key,
    subject: row.subject,
    text: row.text,
    origin: toOrigin(row.origin),
    source: oneOf(LESSON_SOURCES, row.source, "turn"),
    evidence: parseEvidence(row.evidence_json),
    confidence: row.confidence,
    useCount: row.use_count,
    correctedCount: row.corrected_count,
    praisedCount: row.praised_count,
    subjectVersion: row.subject_version ?? "",
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    retiredAt: row.retired_at,
    retiredReason: row.retired_at === null ? null : oneOf(LESSON_RETIRE_REASONS, row.retired_reason, "removed"),
    supersededBy: row.superseded_by,
  };
}

/** A lesson's text as stored: one line, bounded. */
export function cleanLessonText(text: string): string {
  const flat = text.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").replace(/\s+/g, " ").trim();
  const chars = [...flat];
  return chars.length > MAX_LESSON_CHARS ? `${chars.slice(0, MAX_LESSON_CHARS - 1).join("")}…` : flat;
}

/** Whether a reach is well formed: the kind decides which of `scope_key` and `subject` it needs. */
export function validReach(reach: LessonReach): boolean {
  const subject = reach.subject ?? "";
  switch (reach.kind) {
    case "global":
      return reach.scopeKey === GLOBAL && subject === "";
    case "chat":
      return reach.scopeKey !== GLOBAL && subject === "";
    case "member":
      return reach.scopeKey !== GLOBAL && subject !== "";
    case "tool":
    case "skill":
      return subject !== "";
  }
}

const clamp = (v: number): number => Math.max(0, Math.min(1, v));

export class LessonCapacityError extends Error {}

export class LessonsRepo {
  /** Told of every lesson that was written or reworded, so its vector can be made; a write never fails because of it. */
  onChange: ((lesson: Pick<Lesson, "id">) => void) | null = null;

  constructor(private readonly db: Db) {}

  private changed(lesson: Pick<Lesson, "id">): void {
    try {
      this.onChange?.(lesson);
    } catch {
      // Indexing is best effort.
    }
  }

  /**
   * Stores a lesson. At the reach's cap the least useful live lesson (least used,
   * oldest last-used, then lowest confidence, then oldest) is retired first; its id
   * is returned so the caller can record it.
   */
  add(l: NewLesson): { lesson: Lesson; evicted: Lesson | null } {
    return this.db.transaction(() => this.insert(l)).immediate();
  }

  private insert(l: NewLesson): { lesson: Lesson; evicted: Lesson | null } {
    const reach = { kind: l.kind, scopeKey: l.scopeKey, subject: l.subject ?? "" };
    if (!validReach(reach)) throw new Error(`invalid lesson reach: ${l.kind} in ${l.scopeKey}`);
    const text = cleanLessonText(l.text);
    if (!text) throw new Error("empty lesson");
    const now = l.createdAt ?? Date.now();
    let evicted: Lesson | null = null;
    if (this.count(reach) >= LESSON_CAPS[l.kind]) {
      const victim = this.db
        .query<Row, Record<string, string>>(
          `SELECT * FROM lessons WHERE kind = $kind AND scope_key = $scope AND subject = $subject AND retired_at IS NULL
             AND source NOT IN ('admin', 'file')
           ORDER BY use_count ASC, COALESCE(last_used_at, 0) ASC, confidence ASC, created_at ASC, id ASC LIMIT 1`,
        )
        .get({ kind: reach.kind, scope: reach.scopeKey, subject: reach.subject });
      if (!victim || !this.retire(victim.id, "evicted", { at: now })) throw new LessonCapacityError("all lesson slots are protected");
      evicted = { ...toLesson(victim), retiredAt: now, retiredReason: "evicted" };
    }
    const row = this.db
      .query<Row, Record<string, string | number>>(
        `INSERT INTO lessons (kind, scope_key, subject, text, origin, source, evidence_json, confidence, subject_version, created_at, updated_at)
         VALUES ($kind, $scope, $subject, $text, $origin, $source, $evidence, $confidence, $version, $now, $now) RETURNING *`,
      )
      .get({
        kind: reach.kind,
        scope: reach.scopeKey,
        subject: reach.subject,
        text,
        origin: l.origin,
        source: l.source,
        evidence: JSON.stringify(l.evidence ?? {}),
        confidence: clamp(l.confidence ?? 0.7),
        version: l.subjectVersion ?? "",
        now,
      });
    if (!row) throw new Error("lesson insert returned no row");
    this.changed(row);
    return { lesson: toLesson(row), evicted };
  }

  /** A live lesson. */
  get(id: number): Lesson | null {
    const row = this.db.query<Row, [number]>("SELECT * FROM lessons WHERE id = ? AND retired_at IS NULL").get(id);
    return row ? toLesson(row) : null;
  }

  /** A lesson, retired or not. */
  getAny(id: number): Lesson | null {
    const row = this.db.query<Row, [number]>("SELECT * FROM lessons WHERE id = ?").get(id);
    return row ? toLesson(row) : null;
  }

  count(reach: LessonReach): number {
    return this.db
      .query<{ n: number }, Record<string, string>>(
        "SELECT COUNT(*) AS n FROM lessons WHERE kind = $kind AND scope_key = $scope AND subject = $subject AND retired_at IS NULL",
      )
      .get({ kind: reach.kind, scope: reach.scopeKey, subject: reach.subject ?? "" })?.n ?? 0;
  }

  /** Live lessons of one reach, most confident first. */
  live(reach: LessonReach, limit = MAX_LIST): Lesson[] {
    return this.db
      .query<Row, Record<string, string | number>>(
        `SELECT * FROM lessons WHERE kind = $kind AND scope_key = $scope AND subject = $subject AND retired_at IS NULL
         ORDER BY confidence DESC, id DESC LIMIT $n`,
      )
      .all({ kind: reach.kind, scope: reach.scopeKey, subject: reach.subject ?? "", n: Math.max(1, Math.min(limit, MAX_LIST)) })
      .map(toLesson);
  }

  /** A live lesson of the same reach that says the same thing (case, spacing and punctuation aside). */
  findDuplicate(reach: LessonReach, text: string): Lesson | null {
    const key = normalizeFact(text);
    if (!key) return null;
    return this.live(reach).find((lesson) => normalizeFact(lesson.text) === key) ?? null;
  }

  /**
   * Every live lesson a turn may carry, before relevance is weighed:
   * the conversation's lessons, the caller's own lessons in it, tool lessons
   * of this conversation or of every conversation, and the global lessons
   * when `includeGlobal` (an owner's turn or an owner's autonomous run).
   * Skill lessons are not part of a prompt; they come with `skill_read`.
   */
  candidates(q: { scopeKey: string; callerId: string | null; includeGlobal: boolean }): Lesson[] {
    return this.db
      .query<Row, Record<string, string | number>>(
        `SELECT * FROM lessons WHERE retired_at IS NULL AND (
           (kind = 'chat' AND scope_key = $scope)
           OR (kind = 'member' AND scope_key = $scope AND subject = $caller AND $caller <> '')
           OR (kind = 'tool' AND scope_key IN ('global', $scope))
           OR (kind = 'global' AND scope_key = 'global' AND $global = 1)
         ) ORDER BY confidence DESC, id DESC LIMIT ${MAX_LIST}`,
      )
      .all({ scope: q.scopeKey, caller: q.callerId ?? "", global: q.includeGlobal ? 1 : 0 })
      .map(toLesson);
  }

  /** Lessons returned with a skill when it is read in `scopeKey`. */
  forSkill(skillId: string, scopeKey: string, limit = 5): Lesson[] {
    return this.db
      .query<Row, Record<string, string | number>>(
        `SELECT * FROM lessons WHERE retired_at IS NULL AND kind = 'skill' AND subject = $skill AND scope_key IN ('global', $scope)
         ORDER BY confidence DESC, id DESC LIMIT $n`,
      )
      .all({ skill: skillId, scope: scopeKey, n: limit })
      .map(toLesson);
  }

  update(id: number, patch: { text?: string; confidence?: number; evidence?: LessonEvidence; subjectVersion?: string; updatedAt?: number }): Lesson | null {
    const current = this.get(id);
    if (!current) return null;
    const text = patch.text === undefined ? current.text : cleanLessonText(patch.text);
    if (!text) return null;
    const row = this.db
      .query<Row, Record<string, string | number>>(
        `UPDATE lessons SET text = $text, confidence = $confidence, evidence_json = $evidence, subject_version = $version, updated_at = $now
         WHERE id = $id AND retired_at IS NULL RETURNING *`,
      )
      .get({
        id,
        text,
        confidence: clamp(patch.confidence ?? current.confidence),
        evidence: JSON.stringify(patch.evidence ?? current.evidence),
        version: patch.subjectVersion ?? current.subjectVersion,
        now: patch.updatedAt ?? Date.now(),
      });
    if (row) this.changed(row);
    return row ? toLesson(row) : null;
  }

  /** Every live lesson a learning pass wrote (not the operator's, not `LESSONS.md`'s), oldest first: what nightly care looks at. */
  learnedLive(limit = 10_000): Lesson[] {
    return this.db
      .query<Row, [number]>("SELECT * FROM lessons WHERE retired_at IS NULL AND source NOT IN ('admin', 'file') ORDER BY created_at ASC, id ASC LIMIT ?")
      .all(limit)
      .map(toLesson);
  }

  /** Counts a use of each lesson (a turn carried it). */
  markUsed(ids: readonly number[], now = Date.now()): void {
    const stmt = this.db.query("UPDATE lessons SET use_count = use_count + 1, last_used_at = ? WHERE id = ? AND retired_at IS NULL");
    for (const id of new Set(ids)) stmt.run(now, id);
  }

  /** Starts a lesson's feedback count again (an owner put back a lesson nightly care retired for its corrections). */
  resetFeedback(id: number): void {
    this.db.query("UPDATE lessons SET corrected_count = 0, praised_count = 0 WHERE id = ?").run(id);
  }

  /**
   * Counts what followed a turn that carried these lessons: it was corrected
   * (`-1`) or praised (`1`). The caller decides when a turn's feedback flipped,
   * so one turn counts once per polarity.
   */
  recordFeedback(ids: readonly number[], feedback: -1 | 1): void {
    const column = feedback < 0 ? "corrected_count" : "praised_count";
    const stmt = this.db.query(`UPDATE lessons SET ${column} = ${column} + 1 WHERE id = ?`);
    for (const id of new Set(ids)) stmt.run(id);
  }

  // ---- vectors (RM-2) -----------------------------------------------------------

  /** Live lessons without a vector of `model`, after `afterId`. */
  pendingEmbeddings(model: string, afterId: number, limit: number): Lesson[] {
    return this.db
      .query<Row, [string, number, number]>(
        `SELECT l.* FROM lessons l LEFT JOIN lesson_embeddings v ON v.lesson_id = l.id
         WHERE (v.model IS NULL OR v.model != ?1) AND l.id > ?2 AND l.retired_at IS NULL ORDER BY l.id LIMIT ?3`,
      )
      .all(model, afterId, limit)
      .map(toLesson);
  }

  /** Stores the unit-length vector of a live lesson; false when it is gone or the vector is unusable. */
  saveEmbedding(lesson: Pick<Lesson, "id" | "text">, model: string, vector: Float32Array): boolean {
    let sum = 0;
    for (const value of vector) sum += value * value;
    if (!model.trim() || !Number.isFinite(sum) || sum === 0) return false;
    const norm = Math.sqrt(sum);
    const blob = new Uint8Array(vector.map((value) => value / norm).buffer);
    // The text is part of the match: a lesson reworded meanwhile queued itself again.
    return this.db
      .query(
        `INSERT INTO lesson_embeddings (lesson_id, model, dim, vector, updated_at)
         SELECT id, $model, $dim, $blob, $now FROM lessons WHERE id = $id AND text = $text AND retired_at IS NULL
         ON CONFLICT(lesson_id) DO UPDATE SET model = excluded.model, dim = excluded.dim,
           vector = excluded.vector, updated_at = excluded.updated_at`,
      )
      .run({ model, dim: vector.length, blob, now: Date.now(), id: lesson.id, text: lesson.text }).changes > 0;
  }

  /** The stored vectors of some lessons, for one model. */
  embeddingVectors(ids: readonly number[], model: string): Array<{ id: number; dim: number; vector: Uint8Array }> {
    const out: Array<{ id: number; dim: number; vector: Uint8Array }> = [];
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400);
      out.push(
        ...this.db
          .query<{ id: number; dim: number; vector: Uint8Array }, Array<string | number>>(
            `SELECT lesson_id AS id, dim, vector FROM lesson_embeddings WHERE model = ? AND lesson_id IN (${chunk.map(() => "?").join(",")})`,
          )
          .all(model, ...chunk),
      );
    }
    return out;
  }

  /** Moves the confidence of live lessons by `delta` (clamped to 0..1); returns them as they are now. */
  adjustConfidence(ids: readonly number[], delta: number, now = Date.now()): Lesson[] {
    const out: Lesson[] = [];
    const stmt = this.db.query<Row, Record<string, number>>(
      `UPDATE lessons SET confidence = MAX(0, MIN(1, confidence + $delta)), updated_at = $now
       WHERE id = $id AND retired_at IS NULL RETURNING *`,
    );
    for (const id of new Set(ids)) {
      const row = stmt.get({ id, delta, now });
      if (row) out.push(toLesson(row));
    }
    return out;
  }

  /** Takes a lesson out of use without deleting it. */
  retire(id: number, reason: LessonRetireReason, opts: { by?: number | null; at?: number } = {}): boolean {
    return this.db
      .query("UPDATE lessons SET retired_at = ?, retired_reason = ?, superseded_by = ? WHERE id = ? AND retired_at IS NULL")
      .run(opts.at ?? Date.now(), reason, opts.by ?? null, id).changes > 0;
  }

  /** Puts a retired lesson back. Null when it is missing or was never retired. */
  restore(id: number, now = Date.now()): Lesson | null {
    const row = this.db
      .query<Row, [number, number]>(
        `UPDATE lessons SET retired_at = NULL, retired_reason = NULL, superseded_by = NULL, updated_at = ?
         WHERE id = ? AND retired_at IS NOT NULL RETURNING *`,
      )
      .get(now, id);
    if (row) this.changed(row);
    return row ? toLesson(row) : null;
  }

  /** Console listing, newest first. `retired: true` lists only retired lessons, `false` only live ones. */
  list(q: { scopeKey?: string; kind?: LessonKind; subject?: string; retired?: boolean; limit?: number; beforeId?: number } = {}): Lesson[] {
    const where: string[] = [];
    const params: Record<string, string | number> = { n: Math.max(1, Math.min(q.limit ?? 100, MAX_LIST)) };
    if (q.scopeKey !== undefined) {
      where.push("scope_key = $scope");
      params.scope = q.scopeKey;
    }
    if (q.kind) {
      where.push("kind = $kind");
      params.kind = q.kind;
    }
    if (q.subject !== undefined) {
      where.push("subject = $subject");
      params.subject = q.subject;
    }
    if (q.retired !== undefined) where.push(q.retired ? "retired_at IS NOT NULL" : "retired_at IS NULL");
    if (q.beforeId !== undefined) {
      where.push("id < $before");
      params.before = q.beforeId;
    }
    return this.db
      .query<Row, Record<string, string | number>>(
        `SELECT * FROM lessons ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT $n`,
      )
      .all(params)
      .map(toLesson);
  }

  /** Where lessons live, with live and retired counts. */
  scopes(): Array<{ scopeKey: string; live: number; retired: number }> {
    return this.db
      .query<{ scopeKey: string; live: number; retired: number }, []>(
        `SELECT scope_key AS scopeKey, SUM(retired_at IS NULL) AS live, SUM(retired_at IS NOT NULL) AS retired
         FROM lessons GROUP BY scope_key ORDER BY (scope_key = 'global') DESC, live DESC, scope_key`,
      )
      .all();
  }

  /** Lessons added and retired in `[since, until)`. */
  stats(since: number, until: number): { added: number; retired: number; live: number } {
    const row = this.db
      .query<{ added: number | null; retired: number | null; live: number | null }, Record<string, number>>(
        `SELECT SUM(created_at >= $since AND created_at < $until) AS added,
           SUM(retired_at IS NOT NULL AND retired_at >= $since AND retired_at < $until) AS retired,
           SUM(retired_at IS NULL) AS live
         FROM lessons`,
      )
      .get({ since, until });
    return { added: row?.added ?? 0, retired: row?.retired ?? 0, live: row?.live ?? 0 };
  }

  /** Deletes lessons retired before `cutoffMs`; returns how many. */
  purgeRetired(cutoffMs: number): number {
    return this.db.query("DELETE FROM lessons WHERE retired_at IS NOT NULL AND retired_at <= ?").run(cutoffMs).changes;
  }

  /** Removes everything a conversation taught (chat purge). */
  deleteScope(scopeKey: string): number {
    if (scopeKey === GLOBAL) return 0;
    return this.db.query("DELETE FROM lessons WHERE scope_key = ?").run(scopeKey).changes;
  }
}
