import type { Db } from "../client";
import { toOrigin, type LearningOrigin } from "./outcomes";

/** What kind of item a ledger entry is about. */
export const LEARNING_KINDS = ["fact", "profile", "lesson", "skill", "preference"] as const;
export type LearningKind = (typeof LEARNING_KINDS)[number];

/** What happened to the item. */
export const LEARNING_ACTIONS = ["add", "update", "supersede", "merge", "retire", "create", "disable", "append"] as const;
export type LearningAction = (typeof LEARNING_ACTIONS)[number];

/**
 * `pending` waits for the owner, `applied` is in effect, `rejected` was
 * declined before it took effect, `undone` was in effect and was taken back.
 */
export const LEARNING_STATUSES = ["pending", "applied", "rejected", "undone"] as const;
export type LearningStatus = (typeof LEARNING_STATUSES)[number];

/** `autonomous`: learned from the record of a goal run, a scheduled agent job or a background task (always confirmed). */
export const LEARNING_EVENT_SOURCES = ["turn", "reflection", "skill-lifecycle", "tool", "admin", "plugin", "autonomous", "housekeeping"] as const;
export type LearningEventSource = (typeof LEARNING_EVENT_SOURCES)[number];

/** Resolved entries are kept this long; pending ones this long before they lapse. */
export const LEDGER_RETENTION_MS = 180 * 86_400_000;
export const LEDGER_PENDING_MS = 30 * 86_400_000;
const MAX_SUMMARY_CHARS = 400;
const MAX_STATE_BYTES = 96 * 1024;
const MAX_LIST = 500;

export interface LearningEvidence {
  turnId?: string;
  turns?: string[];
  traces?: number[];
  episodes?: number[];
  /** Free text: why the change was proposed. */
  reason?: string;
  /** A lesson proposal: the live lessons of the same reach it contradicts (ids); approving or applying it retires them as `superseded`. */
  conflictsWith?: number[];
  /** Nightly care: the fingerprint of the environment (`environmentFingerprint`) the change was decided under. */
  environment?: string;
}

export interface LearningEvent {
  id: number;
  kind: LearningKind;
  action: LearningAction;
  status: LearningStatus;
  /** Where the item lives (`global`, a conversation or a profile scope). */
  scopeKey: string;
  /** The item: a memory id, a lesson id, a skill id; null for an entry that is not applied yet. */
  targetId: string | null;
  /** One line a person can read. */
  summary: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  evidence: LearningEvidence;
  origin: LearningOrigin;
  originUserId: string | null;
  source: LearningEventSource;
  /** Who approved, rejected or undid it: `auto`, `admin` or `owner:<userId>`. */
  resolvedBy: string | null;
  createdAt: number;
  resolvedAt: number | null;
}

export type NewLearningEvent = Pick<LearningEvent, "kind" | "action" | "status" | "scopeKey" | "summary" | "origin" | "source"> &
  Partial<Pick<LearningEvent, "targetId" | "before" | "after" | "evidence" | "originUserId" | "resolvedBy" | "createdAt">>;

interface Row {
  id: number;
  kind: string;
  action: string;
  status: string;
  scope_key: string;
  target_id: string | null;
  summary: string;
  before_json: string | null;
  after_json: string | null;
  evidence_json: string;
  origin: string;
  origin_user_id: string | null;
  source: string;
  resolved_by: string | null;
  created_at: number;
  resolved_at: number | null;
}

function oneOf<T extends string>(values: readonly T[], raw: string, fallback: T): T {
  return (values as readonly string[]).includes(raw) ? (raw as T) : fallback;
}

function parseObject(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function toEvent(row: Row): LearningEvent {
  return {
    id: row.id,
    kind: oneOf(LEARNING_KINDS, row.kind, "fact"),
    action: oneOf(LEARNING_ACTIONS, row.action, "add"),
    status: oneOf(LEARNING_STATUSES, row.status, "applied"),
    scopeKey: row.scope_key,
    targetId: row.target_id,
    summary: row.summary,
    before: parseObject(row.before_json),
    after: parseObject(row.after_json),
    evidence: (parseObject(row.evidence_json) ?? {}) as LearningEvidence,
    origin: toOrigin(row.origin),
    originUserId: row.origin_user_id,
    source: oneOf(LEARNING_EVENT_SOURCES, row.source, "turn"),
    resolvedBy: row.resolved_by,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}

function clip(text: string, max: number): string {
  const chars = [...text.replace(/\s+/g, " ").trim()];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
}

/** A state snapshot as stored; one that would not fit is dropped rather than cut in the middle. */
function stateJson(value: Record<string, unknown> | null | undefined): string | null {
  if (!value) return null;
  const json = JSON.stringify(value);
  return Buffer.byteLength(json) > MAX_STATE_BYTES ? null : json;
}

export interface LearningEventQuery {
  status?: LearningStatus;
  /** Only entries of this source, or (`notSource`) of every other. */
  source?: LearningEventSource;
  notSource?: LearningEventSource;
  kind?: LearningKind;
  scopeKey?: string;
  since?: number;
  until?: number;
  limit?: number;
  beforeId?: number;
  byResolution?: boolean;
}

/** `learning_events`: the ledger of everything the agent learned, with what is needed to take each entry back. */
export class LearningEventsRepo {
  constructor(private readonly db: Db) {}

  transaction<T>(write: () => T): T {
    return this.db.transaction(write).immediate();
  }

  record(e: NewLearningEvent): LearningEvent {
    const now = e.createdAt ?? Date.now();
    const row = this.db
      .query<Row, Record<string, string | number | null>>(
        `INSERT INTO learning_events
           (kind, action, status, scope_key, target_id, summary, before_json, after_json, evidence_json, origin, origin_user_id,
            source, resolved_by, created_at, resolved_at)
         VALUES ($kind, $action, $status, $scope, $target, $summary, $before, $after, $evidence, $origin, $user,
            $source, $by, $now, $resolved) RETURNING *`,
      )
      .get({
        kind: e.kind,
        action: e.action,
        status: e.status,
        scope: e.scopeKey,
        target: e.targetId ?? null,
        summary: clip(e.summary, MAX_SUMMARY_CHARS) || e.kind,
        before: stateJson(e.before),
        after: stateJson(e.after),
        evidence: JSON.stringify(e.evidence ?? {}),
        origin: e.origin,
        user: e.originUserId ?? null,
        source: e.source,
        by: e.resolvedBy ?? (e.status === "applied" ? "auto" : null),
        now,
        resolved: e.status === "pending" ? null : now,
      });
    if (!row) throw new Error("learning event insert returned no row");
    return toEvent(row);
  }

  /**
   * Adds lesson ids to the `conflictsWith` of a pending entry (a repeated proposal that found more of them); false when
   * the entry is not pending or has nothing new to add. At most `max` ids are kept, the earlier ones first.
   */
  mergeConflicts(id: number, ids: readonly number[], max: number): boolean {
    return this.db.transaction(() => {
      const event = this.get(id);
      if (!event || event.status !== "pending") return false;
      const have = Array.isArray(event.evidence.conflictsWith) ? event.evidence.conflictsWith : [];
      const merged = [...new Set([...have, ...ids])].slice(0, max);
      if (merged.length === have.length) return false;
      const evidence = { ...event.evidence, conflictsWith: merged };
      return this.db.query("UPDATE learning_events SET evidence_json = ? WHERE id = ? AND status = 'pending'").run(JSON.stringify(evidence), id).changes > 0;
    }).immediate();
  }

  get(id: number): LearningEvent | null {
    const row = this.db.query<Row, [number]>("SELECT * FROM learning_events WHERE id = ?").get(id);
    return row ? toEvent(row) : null;
  }

  /**
   * Moves an entry from one status to another; false when it was not in
   * `from` any more (two people pressed the same button).
   */
  resolve(
    id: number, from: LearningStatus, to: LearningStatus, by: string,
    patch: { targetId?: string | null; after?: Record<string, unknown> | null; at?: number } = {},
  ): boolean {
    return this.db
      .query(
        `UPDATE learning_events SET status = $to, resolved_by = $by, resolved_at = $at,
           target_id = COALESCE($target, target_id), after_json = COALESCE($after, after_json)
         WHERE id = $id AND status = $from`,
      )
      .run({ id, from, to, by, at: patch.at ?? Date.now(), target: patch.targetId ?? null, after: stateJson(patch.after) }).changes > 0;
  }

  /** How many entries of one source still wait for a person (all of them, however many there are). */
  countPendingBySource(source: LearningEventSource): number {
    return this.db
      .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM learning_events WHERE status = 'pending' AND source = ?")
      .get(source)!.n;
  }

  /** Newest first. */
  *all(q: LearningEventQuery): Generator<LearningEvent> {
    let beforeId = q.beforeId;
    let resolvedAt: number | null | undefined;
    for (;;) {
      const page = this.page({ ...q, beforeId, limit: 200 }, resolvedAt);
      yield* page;
      if (page.length < 200) return;
      const last = page.at(-1)!;
      beforeId = last.id;
      if (q.byResolution) resolvedAt = last.resolvedAt;
    }
  }

  list(q: LearningEventQuery = {}): LearningEvent[] {
    return this.page(q);
  }

  private page(q: LearningEventQuery, resolvedAt?: number | null): LearningEvent[] {
    if (q.byResolution && resolvedAt === undefined && q.beforeId !== undefined) resolvedAt = this.get(q.beforeId)?.resolvedAt;
    const where: string[] = [];
    const params: Record<string, string | number> = { n: Math.max(1, Math.min(q.limit ?? 50, MAX_LIST)) };
    const add = (clause: string, key: string, value: string | number | undefined) => {
      if (value === undefined) return;
      where.push(clause);
      params[key] = value;
    };
    add("status = $status", "status", q.status);
    add("kind = $kind", "kind", q.kind);
    add("source = $source", "source", q.source);
    add("source <> $notSource", "notSource", q.notSource);
    add("scope_key = $scope", "scope", q.scopeKey);
    const time = q.byResolution ? "resolved_at" : "created_at";
    add(`${time} >= $since`, "since", q.since);
    add(`${time} < $until`, "until", q.until);
    if (resolvedAt === undefined) {
      add("id < $before", "before", q.beforeId);
    } else if (resolvedAt === null) {
      add("resolved_at IS NULL AND id < $before", "before", q.beforeId);
    } else {
      params.resolved = resolvedAt;
      add("(resolved_at IS NULL OR (resolved_at, id) < ($resolved, $before))", "before", q.beforeId);
    }
    return this.db
      .query<Row, Record<string, string | number>>(
        `SELECT * FROM learning_events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${q.byResolution ? "resolved_at DESC, " : ""}id DESC LIMIT $n`,
      )
      .all(params)
      .map(toEvent);
  }

  /** The newest entry about one item, optionally in one status (a skill draft's pending entry, a lesson's last change). */
  latestFor(kind: LearningKind, targetId: string, status?: LearningStatus): LearningEvent | null {
    const row = this.db
      .query<Row, Record<string, string>>(
        `SELECT * FROM learning_events WHERE kind = $kind AND target_id = $target ${status ? "AND status = $status" : ""}
         ORDER BY id DESC LIMIT 1`,
      )
      .get({ kind, target: targetId, ...(status ? { status } : {}) });
    return row ? toEvent(row) : null;
  }

  weeklyTotals(since: number, until: number) {
    return this.db.query<{ kind: LearningKind; status: LearningStatus; source: string; n: number }, [number, number]>(
      `SELECT kind, status, source, COUNT(*) AS n FROM learning_events
       WHERE status IN ('pending','applied','undone')
         AND (CASE WHEN status = 'pending' THEN created_at ELSE resolved_at END) >= ?1
         AND (CASE WHEN status = 'pending' THEN created_at ELSE resolved_at END) < ?2
       GROUP BY kind, status, source`,
    ).all(since, until);
  }

  countPending(): number {
    return this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM learning_events WHERE status = 'pending'").get()?.n ?? 0;
  }

  /** Entries of `[since, until)` by kind and status, for the weekly figures and the weekly summary. */
  stats(since: number, until: number): Array<{ kind: LearningKind; action: LearningAction; status: LearningStatus; n: number }> {
    return this.db
      .query<{ kind: string; action: string; status: string; n: number }, [number, number]>(
        `SELECT kind, action, status, COUNT(*) AS n FROM learning_events
         WHERE created_at >= ? AND created_at < ? GROUP BY kind, action, status`,
      )
      .all(since, until)
      .map((row) => ({
        kind: oneOf(LEARNING_KINDS, row.kind, "fact"),
        action: oneOf(LEARNING_ACTIONS, row.action, "add"),
        status: oneOf(LEARNING_STATUSES, row.status, "applied"),
        n: row.n,
      }));
  }

  // Repair drafts left open by older versions that expired only the ledger row.
  reconcileExpiredDrafts(): void {
    this.transaction(() => {
      this.db.query(`UPDATE skill_drafts SET status = 'rejected', resolved_at = ?
        WHERE status = 'pending' AND 'draft:' || id IN
          (SELECT target_id FROM learning_events WHERE kind = 'skill' AND status = 'rejected' AND resolved_by = 'expired')`).run(Date.now());
      this.db.query(`DELETE FROM kv_settings WHERE key GLOB 'skill_draft_base:*'
        AND key NOT IN (SELECT 'skill_draft_base:' || id FROM skill_drafts WHERE status = 'pending')`).run();
    });
  }

  /** Expiration belongs to the ledger so kind-specific cleanup always runs. */
  prune(now = Date.now()): number {
    return this.db.query("DELETE FROM learning_events WHERE status <> 'pending' AND resolved_at < ?")
      .run(now - LEDGER_RETENTION_MS).changes;
  }

  deleteScope(scopeKey: string): number {
    return this.db.query("DELETE FROM learning_events WHERE scope_key = ?").run(scopeKey).changes;
  }
}
