import type { Db } from "../client";

export const KB_SOURCE_STATUSES = ["never", "ok", "error"] as const;
export type KbSourceStatus = (typeof KB_SOURCE_STATUSES)[number];

/** What one run of a source did. */
export interface KbSourceStats {
  added: number;
  updated: number;
  unchanged: number;
  removed: number;
  /** Documents the core refused (too large, a stored secret, a bad path), with the reason of the first few. */
  skipped: number;
  notes: string[];
}

/** A place a plugin's importer pulls knowledge-base documents from. */
export interface KbSource {
  id: number;
  pluginId: string;
  importerId: string;
  name: string;
  /** The collection the documents go into: `global` or one conversation. */
  scopeKey: string;
  /** Folder inside that collection; one source owns it. */
  folder: string;
  config: Record<string, unknown>;
  intervalMinutes: number;
  enabled: boolean;
  lastRunAt: number | null;
  lastOkAt: number | null;
  lastStatus: KbSourceStatus;
  lastError: string | null;
  lastStats: KbSourceStats | null;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface KbSourceDoc {
  /** The path the importer gave. */
  path: string;
  /** The file in the knowledge base. */
  kbPath: string;
  /** Everything the core stored for the document (format, title, address, content): tells whether to import again. */
  hash: string;
  /** SHA-256 of the content alone, as the importer delivered it: what the importer gets back as `previous`. */
  contentHash: string;
  updatedAt: number;
}

interface Row {
  id: number;
  plugin_id: string;
  importer_id: string;
  name: string;
  scope_key: string;
  folder: string;
  config_json: string;
  interval_minutes: number;
  enabled: number;
  last_run_at: number | null;
  last_ok_at: number | null;
  last_status: string;
  last_error: string | null;
  last_stats_json: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
}

function parse<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as T) : fallback;
  } catch {
    return fallback;
  }
}

const toSource = (r: Row): KbSource => ({
  id: r.id,
  pluginId: r.plugin_id,
  importerId: r.importer_id,
  name: r.name,
  scopeKey: r.scope_key,
  folder: r.folder,
  config: parse<Record<string, unknown>>(r.config_json, {}),
  intervalMinutes: r.interval_minutes,
  enabled: r.enabled === 1,
  lastRunAt: r.last_run_at,
  lastOkAt: r.last_ok_at,
  lastStatus: (KB_SOURCE_STATUSES as readonly string[]).includes(r.last_status) ? (r.last_status as KbSourceStatus) : "never",
  lastError: r.last_error,
  lastStats: parse<KbSourceStats | null>(r.last_stats_json, null),
  createdBy: r.created_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export class KbSourcesRepo {
  constructor(private readonly db: Db) {}

  list(): KbSource[] {
    return this.db.query<Row, []>("SELECT * FROM kb_sources ORDER BY id").all().map(toSource);
  }

  get(id: number): KbSource | null {
    const row = this.db.query<Row, [number]>("SELECT * FROM kb_sources WHERE id = ?").get(id);
    return row ? toSource(row) : null;
  }

  /** The source that owns `folder` of a collection, if any. */
  findByFolder(scopeKey: string, folder: string): KbSource | null {
    const row = this.db.query<Row, [string, string]>("SELECT * FROM kb_sources WHERE scope_key = ? AND folder = ?").get(scopeKey, folder);
    return row ? toSource(row) : null;
  }

  create(input: Pick<KbSource, "pluginId" | "importerId" | "name" | "scopeKey" | "folder" | "config" | "intervalMinutes" | "enabled" | "createdBy">): KbSource {
    const now = Date.now();
    const row = this.db
      .query<Row, [string, string, string, string, string, string, number, number, string, number, number]>(
        `INSERT INTO kb_sources (plugin_id, importer_id, name, scope_key, folder, config_json, interval_minutes, enabled, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(input.pluginId, input.importerId, input.name, input.scopeKey, input.folder, JSON.stringify(input.config), input.intervalMinutes, input.enabled ? 1 : 0, input.createdBy, now, now);
    if (!row) throw new Error("kb source insert returned no row");
    return toSource(row);
  }

  update(id: number, patch: Partial<Pick<KbSource, "name" | "config" | "intervalMinutes" | "enabled">>): KbSource | null {
    const current = this.get(id);
    if (!current) return null;
    const next = { ...current, ...patch };
    this.db
      .query("UPDATE kb_sources SET name = ?, config_json = ?, interval_minutes = ?, enabled = ?, updated_at = ? WHERE id = ?")
      .run(next.name, JSON.stringify(next.config), next.intervalMinutes, next.enabled ? 1 : 0, Date.now(), id);
    return this.get(id);
  }

  recordRun(id: number, run: { at: number; ok: boolean; error?: string | null; stats?: KbSourceStats | null }): void {
    this.db
      .query(
        `UPDATE kb_sources SET last_run_at = ?, last_ok_at = CASE WHEN ? = 1 THEN ? ELSE last_ok_at END,
           last_status = ?, last_error = ?, last_stats_json = ? WHERE id = ?`,
      )
      .run(run.at, run.ok ? 1 : 0, run.at, run.ok ? "ok" : "error", run.error ?? null, run.stats ? JSON.stringify(run.stats) : null, id);
  }

  delete(id: number): boolean {
    return this.db.transaction(() => {
      this.db.query("DELETE FROM kb_source_docs WHERE source_id = ?").run(id);
      return this.db.query("DELETE FROM kb_sources WHERE id = ?").run(id).changes > 0;
    })();
  }

  /** Sources of one plugin; they stop being pulled when the plugin is gone. */
  listForPlugin(pluginId: string): KbSource[] {
    return this.db.query<Row, [string]>("SELECT * FROM kb_sources WHERE plugin_id = ? ORDER BY id").all(pluginId).map(toSource);
  }

  docs(sourceId: number): KbSourceDoc[] {
    return this.db
      .query<{ path: string; kb_path: string; hash: string; content_hash: string; updated_at: number }, [number]>(
        "SELECT path, kb_path, hash, content_hash, updated_at FROM kb_source_docs WHERE source_id = ? ORDER BY path",
      )
      .all(sourceId)
      .map((r) => ({ path: r.path, kbPath: r.kb_path, hash: r.hash, contentHash: r.content_hash, updatedAt: r.updated_at }));
  }

  putDoc(sourceId: number, doc: Pick<KbSourceDoc, "path" | "kbPath" | "hash" | "contentHash">): void {
    this.db
      .query(
        `INSERT INTO kb_source_docs (source_id, path, kb_path, hash, content_hash, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(source_id, path) DO UPDATE SET kb_path = excluded.kb_path, hash = excluded.hash,
           content_hash = excluded.content_hash, updated_at = excluded.updated_at`,
      )
      .run(sourceId, doc.path, doc.kbPath, doc.hash, doc.contentHash, Date.now());
  }

  removeDoc(sourceId: number, path: string): void {
    this.db.query("DELETE FROM kb_source_docs WHERE source_id = ? AND path = ?").run(sourceId, path);
  }
}
