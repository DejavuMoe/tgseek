import type { Db } from "../client";

/**
 * Key/value rows of extension plugins (`plugin_kv`, v11). `scopeKey` is `""`
 * for plugin-wide data and the trusted chat scope key for tool data; the SDK
 * chooses it, never plugin code. Values are stored as JSON text.
 */
export class PluginKvRepo {
  constructor(private readonly db: Db) {}

  get(pluginId: string, scopeKey: string, key: string): string | null {
    const row = this.db
      .query<{ value_json: string }, [string, string, string]>(
        "SELECT value_json FROM plugin_kv WHERE plugin_id = ? AND scope_key = ? AND key = ?",
      )
      .get(pluginId, scopeKey, key);
    return row?.value_json ?? null;
  }

  /** Inserts or replaces one value. */
  set(pluginId: string, scopeKey: string, key: string, valueJson: string, now = Date.now()): void {
    this.db
      .query(
        `INSERT INTO plugin_kv (plugin_id, scope_key, key, value_json, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(plugin_id, scope_key, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(pluginId, scopeKey, key, valueJson, now);
  }

  delete(pluginId: string, scopeKey: string, key: string): boolean {
    return (
      this.db.query("DELETE FROM plugin_kv WHERE plugin_id = ? AND scope_key = ? AND key = ?").run(pluginId, scopeKey, key)
        .changes > 0
    );
  }

  /** Keys in one namespace, sorted; `prefix` is matched literally. */
  keys(pluginId: string, scopeKey: string, prefix = ""): string[] {
    return this.db
      .query<{ key: string }, [string, string, number, string]>(
        "SELECT key FROM plugin_kv WHERE plugin_id = ? AND scope_key = ? AND substr(key, 1, ?) = ? ORDER BY key",
      )
      .all(pluginId, scopeKey, prefix.length, prefix)
      .map((r) => r.key);
  }

  /** Whether a row exists (an overwrite does not count against the entry quota). */
  has(pluginId: string, scopeKey: string, key: string): boolean {
    return this.get(pluginId, scopeKey, key) !== null;
  }

  purge(pluginId: string): void {
    this.db.query("DELETE FROM plugin_kv WHERE plugin_id = ?").run(pluginId);
  }

  /** Rows of a plugin across all scopes. */
  count(pluginId: string): number {
    return (
      this.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM plugin_kv WHERE plugin_id = ?").get(pluginId)?.n ?? 0
    );
  }
}
