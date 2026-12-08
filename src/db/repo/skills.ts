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
  updatedAt: number;
}

export type SkillInput = Pick<Skill, "id" | "name" | "contentMd"> &
  Partial<Pick<Skill, "description" | "sourceUrl" | "enabled" | "scopes">>;

interface Row {
  id: string;
  name: string;
  description: string;
  source_url: string | null;
  enabled: number;
  scopes_json: string;
  content_md: string;
  updated_at: number;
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
    updatedAt: row.updated_at,
  };
}

export class SkillsRepo {
  constructor(private readonly db: Db) {}

  upsert(s: SkillInput): Skill {
    const row = this.db
      .query<Row, Record<string, string | number | null>>(
        `INSERT INTO skills (id, name, description, source_url, enabled, scopes_json, content_md, updated_at)
         VALUES ($id, $name, $description, $source_url, $enabled, $scopes, $content_md, $now)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description,
           source_url = excluded.source_url, enabled = excluded.enabled, scopes_json = excluded.scopes_json,
           content_md = excluded.content_md, updated_at = excluded.updated_at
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
    return this.db
      .query("UPDATE skills SET enabled = ?, updated_at = ? WHERE id = ?")
      .run(enabled ? 1 : 0, Date.now(), id).changes > 0;
  }

  delete(id: string): boolean {
    return this.db.query("DELETE FROM skills WHERE id = ?").run(id).changes > 0;
  }
}
