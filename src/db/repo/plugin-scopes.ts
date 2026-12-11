import type { Db } from "../client";

/** One conversation where a plugin is switched on or off against its default. */
export interface PluginScopeRow {
  pluginId: string;
  scopeKey: string;
  enabled: boolean;
  /** A user id, or `admin` for the console. */
  updatedBy: string;
  updatedAt: number;
}

interface Row {
  plugin_id: string;
  scope_key: string;
  enabled: number;
  updated_by: string;
  updated_at: number;
}

const toRow = (r: Row): PluginScopeRow => ({
  pluginId: r.plugin_id,
  scopeKey: r.scope_key,
  enabled: r.enabled === 1,
  updatedBy: r.updated_by,
  updatedAt: r.updated_at,
});

export class PluginScopesRepo {
  constructor(private readonly db: Db) {}

  all(): PluginScopeRow[] {
    return this.db.query<Row, []>("SELECT * FROM plugin_scopes ORDER BY plugin_id, scope_key").all().map(toRow);
  }

  listFor(pluginId: string): PluginScopeRow[] {
    return this.db.query<Row, [string]>("SELECT * FROM plugin_scopes WHERE plugin_id = ? ORDER BY scope_key").all(pluginId).map(toRow);
  }

  set(pluginId: string, scopeKey: string, enabled: boolean, updatedBy: string): void {
    this.db
      .query(
        `INSERT INTO plugin_scopes (plugin_id, scope_key, enabled, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(plugin_id, scope_key) DO UPDATE SET enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      )
      .run(pluginId, scopeKey, enabled ? 1 : 0, updatedBy, Date.now());
  }

  /** Returns the conversation to the plugin's default. */
  clear(pluginId: string, scopeKey: string): boolean {
    return this.db.query("DELETE FROM plugin_scopes WHERE plugin_id = ? AND scope_key = ?").run(pluginId, scopeKey).changes > 0;
  }

  purge(pluginId: string): void {
    this.db.query("DELETE FROM plugin_scopes WHERE plugin_id = ?").run(pluginId);
  }
}
