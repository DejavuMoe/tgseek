import { randomUUID } from "node:crypto";
import { parseSkillFiles, serializeSkillFiles, type SkillFiles } from "../../skills/files";
import type { Db } from "../client";

/** Who saved a skill revision. */
export const SKILL_REVISION_SOURCES = ["admin", "agent", "reflection", "learning", "rollback"] as const;
export type SkillRevisionSource = (typeof SKILL_REVISION_SOURCES)[number];

export const SKILL_DRAFT_ACTIONS = ["create", "update"] as const;
export type SkillDraftAction = (typeof SKILL_DRAFT_ACTIONS)[number];

export const SKILL_DRAFT_STATUSES = ["pending", "approved", "rejected"] as const;
export type SkillDraftStatus = (typeof SKILL_DRAFT_STATUSES)[number];

/** Revisions kept per skill; older ones are pruned when a new one is recorded. */
export const MAX_SKILL_REVISIONS = 50;

/** One saved version of a skill's `SKILL.md`, script files and scopes. */
export interface SkillRevision {
  id: number;
  skillId: string;
  content: string;
  /** The whole files map of this version (schema v11). */
  files: SkillFiles;
  scopes: string[];
  source: SkillRevisionSource;
  note: string;
  createdAt: number;
}

/** A skill change proposed by the agent, waiting for the owner while `learningMode` is `confirm`. */
export interface SkillDraft {
  id: string;
  skillId: string;
  action: SkillDraftAction;
  content: string;
  /** The script files the skill would carry once the draft is approved (schema v11). */
  files: SkillFiles;
  scopes: string[];
  reason: string;
  status: SkillDraftStatus;
  createdAt: number;
  resolvedAt: number | null;
}

interface RevisionRow {
  id: number;
  skill_id: string;
  content: string;
  files_json: string;
  scopes_json: string;
  source: string;
  note: string;
  created_at: number;
}

interface DraftRow {
  id: string;
  skill_id: string;
  action: string;
  content: string;
  files_json: string;
  scopes_json: string;
  reason: string;
  status: string;
  created_at: number;
  resolved_at: number | null;
}

function parseScopes(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];
  } catch {
    return [];
  }
}

function oneOf<T extends string>(values: readonly T[], raw: string, fallback: T): T {
  return (values as readonly string[]).includes(raw) ? (raw as T) : fallback;
}

function toRevision(row: RevisionRow): SkillRevision {
  return {
    id: row.id,
    skillId: row.skill_id,
    content: row.content,
    files: parseSkillFiles(row.files_json),
    scopes: parseScopes(row.scopes_json),
    source: oneOf(SKILL_REVISION_SOURCES, row.source, "admin"),
    note: row.note,
    createdAt: row.created_at,
  };
}

function toDraft(row: DraftRow): SkillDraft {
  return {
    id: row.id,
    skillId: row.skill_id,
    action: oneOf(SKILL_DRAFT_ACTIONS, row.action, "update"),
    content: row.content,
    files: parseSkillFiles(row.files_json),
    scopes: parseScopes(row.scopes_json),
    reason: row.reason,
    status: oneOf(SKILL_DRAFT_STATUSES, row.status, "pending"),
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}

/** `skill_revisions`: the version history of every skill. */
export class SkillRevisionsRepo {
  constructor(private readonly db: Db) {}

  add(
    input: { skillId: string; content: string; files?: SkillFiles; scopes: readonly string[]; source: SkillRevisionSource; note?: string }, keep = MAX_SKILL_REVISIONS,
  ): SkillRevision {
    const row = this.db
      .query<RevisionRow, [string, string, string, string, string, string, number]>(
        `INSERT INTO skill_revisions (skill_id, content, files_json, scopes_json, source, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(input.skillId, input.content, serializeSkillFiles(input.files), JSON.stringify(input.scopes), input.source, (input.note ?? "").slice(0, 500), Date.now());
    if (!row) throw new Error("skill revision insert returned no row");
    this.db
      .query(
        `DELETE FROM skill_revisions WHERE skill_id = ? AND id NOT IN
           (SELECT id FROM skill_revisions WHERE skill_id = ? ORDER BY created_at DESC, id DESC LIMIT ?)`,
      )
      .run(input.skillId, input.skillId, keep);
    return toRevision(row);
  }

  get(id: number): SkillRevision | null {
    const row = this.db.query<RevisionRow, [number]>("SELECT * FROM skill_revisions WHERE id = ?").get(id);
    return row ? toRevision(row) : null;
  }

  /** Newest first. */
  list(skillId: string, limit = MAX_SKILL_REVISIONS): SkillRevision[] {
    return this.db
      .query<RevisionRow, [string, number]>("SELECT * FROM skill_revisions WHERE skill_id = ? ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(skillId, limit)
      .map(toRevision);
  }

  latest(skillId: string): SkillRevision | null {
    return this.list(skillId, 1)[0] ?? null;
  }

  deleteForSkill(skillId: string): number {
    return this.db.query("DELETE FROM skill_revisions WHERE skill_id = ?").run(skillId).changes;
  }
}

/** `skill_drafts`: agent proposals waiting for the owner's approval. */
export class SkillDraftsRepo {
  constructor(private readonly db: Db) {}

  create(input: { skillId: string; action: SkillDraftAction; content: string; files?: SkillFiles; scopes: readonly string[]; reason?: string }): SkillDraft {
    const row = this.db
      .query<DraftRow, [string, string, string, string, string, string, string, number]>(
        `INSERT INTO skill_drafts (id, skill_id, action, content, files_json, scopes_json, reason, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?) RETURNING *`,
      )
      .get(
        randomUUID(), input.skillId, input.action, input.content, serializeSkillFiles(input.files), JSON.stringify(input.scopes),
        (input.reason ?? "").slice(0, 1_000), Date.now(),
      );
    if (!row) throw new Error("skill draft insert returned no row");
    return toDraft(row);
  }

  get(id: string): SkillDraft | null {
    const row = this.db.query<DraftRow, [string]>("SELECT * FROM skill_drafts WHERE id = ?").get(id);
    return row ? toDraft(row) : null;
  }

  /** Newest first; all statuses when `status` is omitted. */
  list(status?: SkillDraftStatus, limit = 200): SkillDraft[] {
    const rows = status
      ? this.db.query<DraftRow, [string, number]>("SELECT * FROM skill_drafts WHERE status = ? ORDER BY created_at DESC, id LIMIT ?").all(status, limit)
      : this.db.query<DraftRow, [number]>("SELECT * FROM skill_drafts ORDER BY created_at DESC, id LIMIT ?").all(limit);
    return rows.map(toDraft);
  }

  countPending(): number {
    return this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM skill_drafts WHERE status = 'pending'").get()?.n ?? 0;
  }

  /** Moves a pending draft to `approved` or `rejected`; false when it was not pending. */
  resolve(id: string, status: Exclude<SkillDraftStatus, "pending">): boolean {
    return this.db
      .query("UPDATE skill_drafts SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'")
      .run(status, Date.now(), id).changes > 0;
  }

  /** Drops resolved drafts older than `before`. */
  pruneResolved(before: number): number {
    return this.db.query("DELETE FROM skill_drafts WHERE status != 'pending' AND resolved_at < ?").run(before).changes;
  }
}
