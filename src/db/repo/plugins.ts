import type { Db } from "../client";

/** Manifest schema generation written by this release. */
export const PLUGIN_SCHEMA_VERSION = 2;

/** One installed plugin: where it came from, what it may do, and its on/off switch and settings. */
export interface InstalledPlugin {
  id: string;
  version: string;
  schemaVersion: number;
  /** `builtin` for compiled-in plugins; the manifest `kind` (`plugin`) for installed bundles. */
  kind: string;
  /** `safe`, `standard` or `elevated`. */
  risk: string;
  /** Marketplace source the plugin was installed from; null for compiled-in, uploaded and direct-URL plugins. */
  sourceId: string | null;
  /** SHA-256 of the installed bundle; empty for compiled-in plugins. */
  sha256: string;
  /** `plugins/<id>/<sha256>.mjs` relative to `DATA_DIR`; null for compiled-in plugins. */
  bundlePath: string | null;
  manifest: Record<string, unknown>;
  /** The approved permissions: one list of entries per domain. */
  permissions: Record<string, unknown>;
  enabled: boolean;
  config: Record<string, unknown>;
  /** Model tokens the plugin may use per day; null: the default budget. */
  llmDailyTokens: number | null;
  installedAt: number;
  updatedAt: number;
}

/** Descriptive fields of a plugin; anything left out keeps its stored value (or a neutral default on insert). */
export type InstalledPluginMeta = Partial<
  Pick<InstalledPlugin, "version" | "schemaVersion" | "kind" | "risk" | "sourceId" | "sha256" | "bundlePath" | "manifest" | "permissions">
>;

interface Row {
  id: string;
  version: string;
  schema_version: number;
  kind: string;
  risk: string;
  source_id: string | null;
  sha256: string;
  bundle_path: string | null;
  manifest_json: string;
  permissions_json: string;
  enabled: number;
  config_json: string;
  llm_daily_tokens: number | null;
  installed_at: number;
  updated_at: number;
}

function parseObject(raw: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function toPlugin(row: Row): InstalledPlugin {
  return {
    id: row.id,
    version: row.version,
    schemaVersion: row.schema_version,
    kind: row.kind,
    risk: row.risk,
    sourceId: row.source_id,
    sha256: row.sha256,
    bundlePath: row.bundle_path,
    manifest: parseObject(row.manifest_json),
    permissions: parseObject(row.permissions_json),
    enabled: row.enabled === 1,
    config: parseObject(row.config_json),
    llmDailyTokens: row.llm_daily_tokens ?? null,
    installedAt: row.installed_at,
    updatedAt: row.updated_at,
  };
}

export class InstalledPluginsRepo {
  constructor(private readonly db: Db) {}

  get(id: string): InstalledPlugin | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM installed_plugins WHERE id = ?").get(id);
    return row ? toPlugin(row) : null;
  }

  list(): InstalledPlugin[] {
    return this.db.query<Row, []>("SELECT * FROM installed_plugins ORDER BY id").all().map(toPlugin);
  }

  /**
   * Saves the on/off switch and settings of a plugin, creating its row when
   * needed. `meta` fields overwrite the stored ones; omitted fields are kept.
   */
  upsert(id: string, enabled: boolean, config: Record<string, unknown> = {}, meta: InstalledPluginMeta = {}): InstalledPlugin {
    const now = Date.now();
    const row = this.db
      .query<Row, Record<string, string | number | null>>(
        `INSERT INTO installed_plugins (id, version, schema_version, kind, risk, source_id, sha256, bundle_path,
           manifest_json, permissions_json, enabled, config_json, installed_at, updated_at)
         VALUES ($id, COALESCE($version, '0.0.0'), COALESCE($schema_version, ${PLUGIN_SCHEMA_VERSION}), COALESCE($kind, 'builtin'),
           COALESCE($risk, 'safe'), $source_id, COALESCE($sha256, ''), $bundle_path,
           COALESCE($manifest_json, '{}'), COALESCE($permissions_json, '{}'), $enabled, $config_json, $now, $now)
         ON CONFLICT(id) DO UPDATE SET
           version = COALESCE($version, installed_plugins.version),
           schema_version = COALESCE($schema_version, installed_plugins.schema_version),
           kind = COALESCE($kind, installed_plugins.kind),
           risk = COALESCE($risk, installed_plugins.risk),
           source_id = CASE WHEN $has_source = 1 THEN $source_id ELSE installed_plugins.source_id END,
           sha256 = COALESCE($sha256, installed_plugins.sha256),
           bundle_path = CASE WHEN $has_bundle = 1 THEN $bundle_path ELSE installed_plugins.bundle_path END,
           manifest_json = COALESCE($manifest_json, installed_plugins.manifest_json),
           permissions_json = COALESCE($permissions_json, installed_plugins.permissions_json),
           enabled = excluded.enabled,
           config_json = excluded.config_json,
           updated_at = excluded.updated_at
         RETURNING *`,
      )
      .get({
        id,
        version: meta.version ?? null,
        schema_version: meta.schemaVersion ?? null,
        kind: meta.kind ?? null,
        risk: meta.risk ?? null,
        source_id: meta.sourceId ?? null,
        has_source: meta.sourceId === undefined ? 0 : 1,
        sha256: meta.sha256 ?? null,
        bundle_path: meta.bundlePath ?? null,
        has_bundle: meta.bundlePath === undefined ? 0 : 1,
        manifest_json: meta.manifest ? JSON.stringify(meta.manifest) : null,
        permissions_json: meta.permissions ? JSON.stringify(meta.permissions) : null,
        enabled: enabled ? 1 : 0,
        config_json: JSON.stringify(config),
        now,
      });
    if (!row) throw new Error("installed plugin upsert returned no row");
    return toPlugin(row);
  }

  setEnabled(id: string, enabled: boolean): boolean {
    return this.db
      .query("UPDATE installed_plugins SET enabled = ?, updated_at = ? WHERE id = ?")
      .run(enabled ? 1 : 0, Date.now(), id).changes > 0;
  }

  /** Sets the daily budget of model tokens; null returns to the default. */
  setLlmBudget(id: string, tokens: number | null): boolean {
    return this.db
      .query("UPDATE installed_plugins SET llm_daily_tokens = ?, updated_at = ? WHERE id = ?")
      .run(tokens, Date.now(), id).changes > 0;
  }

  delete(id: string): boolean {
    return this.db.query("DELETE FROM installed_plugins WHERE id = ?").run(id).changes > 0;
  }
}
