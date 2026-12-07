import type { Db } from "../client";

/** Stored on/off switch and settings of one compiled-in plugin. */
export interface PluginConfig {
  pluginId: string;
  enabled: boolean;
  config: Record<string, unknown>;
  updatedAt: number;
}

interface PluginConfigRow {
  plugin_id: string;
  enabled: number;
  config_json: string;
  updated_at: number;
}

function parseConfig(raw: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function toConfig(row: PluginConfigRow): PluginConfig {
  return { pluginId: row.plugin_id, enabled: row.enabled === 1, config: parseConfig(row.config_json), updatedAt: row.updated_at };
}

export class PluginConfigsRepo {
  constructor(private readonly db: Db) {}

  get(pluginId: string): PluginConfig | null {
    const row = this.db.query<PluginConfigRow, [string]>("SELECT * FROM plugin_configs WHERE plugin_id = ?").get(pluginId);
    return row ? toConfig(row) : null;
  }

  list(): PluginConfig[] {
    return this.db.query<PluginConfigRow, []>("SELECT * FROM plugin_configs ORDER BY plugin_id").all().map(toConfig);
  }

  upsert(pluginId: string, enabled: boolean, config: Record<string, unknown> = {}): PluginConfig {
    const row = this.db
      .query<PluginConfigRow, [string, number, string, number]>(
        `INSERT INTO plugin_configs (plugin_id, enabled, config_json, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(plugin_id) DO UPDATE SET enabled = excluded.enabled, config_json = excluded.config_json,
           updated_at = excluded.updated_at
         RETURNING *`,
      )
      .get(pluginId, enabled ? 1 : 0, JSON.stringify(config), Date.now());
    if (!row) throw new Error("plugin config upsert returned no row");
    return toConfig(row);
  }

  delete(pluginId: string): boolean {
    return this.db.query("DELETE FROM plugin_configs WHERE plugin_id = ?").run(pluginId).changes > 0;
  }
}
