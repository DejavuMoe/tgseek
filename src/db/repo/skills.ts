import { parseSkillFiles, serializeSkillFiles, type SkillFiles } from "../../skills/files";
import type { Db } from "../client";

/** A Markdown skill: reusable instructions the agent may load for the listed scopes. */
export interface Skill {
  id: string;
  name: string;
  description: string;
  sourceUrl: string | null;
  enabled: boolean;
  /** `global`, a scope type (`chat`, `channel`, `dm`) or a full scope key. */
  scopes: string[];
  contentMd: string;
  /** Script files (schema v11): relative path → UTF-8 text. They grant nothing (D11). */
  files: SkillFiles;
  updatedAt: number;
  /** Times `skill_read` loaded the skill (schema v8). */
  useCount: number;
  lastUsedAt: number | null;
  /** Uses since the text last changed, and how many of those turns failed or were corrected. */
  recentUses: number;
  recentFails: number;
  /** When counting began for the current text. */
  trackedSince: number | null;
}

export type SkillInput = Pick<Skill, "id" | "name" | "contentMd"> &
  Partial<Pick<Skill, "description" | "sourceUrl" | "enabled" | "scopes" | "files">>;

interface Row {
  id: string;
  name: string;
  description: string;
  source_url: string | null;
  enabled: number;
  scopes_json: string;
  content_md: string;
  files_json: string;
  updated_at: number;
  use_count: number;
  last_used_at: number | null;
  recent_uses: number;
  recent_fails: number;
  tracked_since: number | null;
}

function parseScopes(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];
  } catch {
    return [];
  }
}

function toSkill(row: Row): Skill {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    sourceUrl: row.source_url,
    enabled: row.enabled === 1,
    scopes: parseScopes(row.scopes_json),
    contentMd: row.content_md,
    files: parseSkillFiles(row.files_json),
    updatedAt: row.updated_at,
    useCount: row.use_count ?? 0,
    lastUsedAt: row.last_used_at ?? null,
    recentUses: row.recent_uses ?? 0,
    recentFails: row.recent_fails ?? 0,
    trackedSince: row.tracked_since ?? null,
  };
}

export class SkillsRepo {
  constructor(private readonly db: Db) {}

  // v14 drafts have no base revision column. Keep the binding only while a draft is pending.
  bindDraft(id: string, version: string): void {
    this.db.query("INSERT INTO kv_settings (key, value, updated_at) VALUES (?, ?, ?)").run("skill_draft_base:" + id, version, Date.now());
  }

  draftBase(id: string): string | null {
    return this.db.query<{ value: string }, [string]>("SELECT value FROM kv_settings WHERE key = ?").get("skill_draft_base:" + id)?.value ?? null;
  }

  forgetDraft(id: string): void {
    this.db.query("DELETE FROM kv_settings WHERE key = ?").run("skill_draft_base:" + id);
  }

  private readonly reads = new Map<string, Map<string, string>>();

  // The revision distinguishes a deleted and recreated id even within the same millisecond.
  generation(id: string): string | null {
    return this.db.query<{ generation: string }, [string]>(
      `SELECT COALESCE(tracked_since, updated_at) || ':' ||
         COALESCE((SELECT MAX(id) FROM skill_revisions WHERE skill_id = skills.id), 0) AS generation
       FROM skills WHERE id = ?`,
    ).get(id)?.generation ?? null;
  }

  noteRead(turnId: string, id: string): void {
    const generation = this.generation(id);
    if (generation == null) return;
    // Aborted turns may never report an outcome.
    if (this.reads.size >= 1024) this.reads.delete(this.reads.keys().next().value!);
    const turn = this.reads.get(turnId) ?? new Map<string, string>();
    turn.set(id, generation);
    this.reads.set(turnId, turn);
  }

  finishReads(turnId: string, ids: readonly string[]): Record<string, string> {
    const turn = this.reads.get(turnId);
    this.reads.delete(turnId);
    return Object.fromEntries(ids.map(id => [id, turn?.get(id) ?? this.generation(id) ?? ""]));
  }

  currentReads(ids: readonly string[], generations?: Record<string, string>): string[] {
    return ids.filter(id => generations?.[id] === this.generation(id));
  }

  upsert(s: SkillInput): Skill {
    const row = this.db
      .query<Row, Record<string, string | number | null>>(
        `INSERT INTO skills (id, name, description, source_url, enabled, scopes_json, content_md, files_json, updated_at, tracked_since)
         VALUES ($id, $name, $description, $source_url, $enabled, $scopes, $content_md, $files, $now, $now)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description,
           source_url = excluded.source_url, enabled = excluded.enabled, scopes_json = excluded.scopes_json,
           -- A changed text or script starts a new track record; so does switching a disabled skill back on.
           recent_uses = CASE WHEN skills.content_md <> excluded.content_md OR skills.files_json <> excluded.files_json OR skills.enabled < excluded.enabled THEN 0 ELSE skills.recent_uses END,
           recent_fails = CASE WHEN skills.content_md <> excluded.content_md OR skills.files_json <> excluded.files_json OR skills.enabled < excluded.enabled THEN 0 ELSE skills.recent_fails END,
           tracked_since = CASE WHEN skills.content_md <> excluded.content_md OR skills.files_json <> excluded.files_json OR skills.enabled < excluded.enabled THEN MAX(excluded.updated_at, COALESCE(skills.tracked_since, 0) + 1) ELSE skills.tracked_since END,
           content_md = excluded.content_md, files_json = excluded.files_json, updated_at = excluded.updated_at
         RETURNING *`,
      )
      .get({
        id: s.id,
        name: s.name,
        description: s.description ?? "",
        source_url: s.sourceUrl ?? null,
        enabled: s.enabled === false ? 0 : 1,
        scopes: JSON.stringify(s.scopes ?? ["global"]),
        content_md: s.contentMd,
        files: serializeSkillFiles(s.files),
        now: Date.now(),
      });
    if (!row) throw new Error("skill upsert returned no row");
    return toSkill(row);
  }

  get(id: string): Skill | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM skills WHERE id = ?").get(id);
    return row ? toSkill(row) : null;
  }

  list(): Skill[] {
    return this.db.query<Row, []>("SELECT * FROM skills ORDER BY id").all().map(toSkill);
  }

  listEnabled(): Skill[] {
    return this.db.query<Row, []>("SELECT * FROM skills WHERE enabled = 1 ORDER BY id").all().map(toSkill);
  }

  setEnabled(id: string, enabled: boolean): boolean {
    const now = Date.now();
    return this.db
      .query(
        `UPDATE skills SET
           recent_uses = CASE WHEN enabled < $on THEN 0 ELSE recent_uses END,
           recent_fails = CASE WHEN enabled < $on THEN 0 ELSE recent_fails END,
           tracked_since = CASE WHEN enabled < $on THEN MAX($now, COALESCE(tracked_since, 0) + 1) ELSE tracked_since END,
           enabled = $on, updated_at = $now
         WHERE id = $id`,
      )
      .run({ on: enabled ? 1 : 0, now, id }).changes > 0;
  }

  /** Counts one read of each skill by a turn. */
  markUsed(ids: readonly string[], now = Date.now()): void {
    const stmt = this.db.query("UPDATE skills SET use_count = use_count + 1, recent_uses = recent_uses + 1, last_used_at = ? WHERE id = ?");
    for (const id of new Set(ids)) stmt.run(now, id);
  }

  /** Counts a turn that read the skill and then failed or was corrected. */
  markFailed(ids: readonly string[]): void {
    const stmt = this.db.query("UPDATE skills SET recent_fails = MIN(recent_uses, recent_fails + 1) WHERE id = ?");
    for (const id of new Set(ids)) stmt.run(id);
  }

  delete(id: string): boolean {
    return this.db.query("DELETE FROM skills WHERE id = ?").run(id).changes > 0;
  }
}
