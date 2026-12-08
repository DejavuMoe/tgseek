import { isValidInstanceId } from "../../scope";
import type { Db } from "../client";

export const PROXY_MODES = ["inherit", "direct", "proxy"] as const;
export type ProxyMode = (typeof PROXY_MODES)[number];

/** One configured connection to a chat platform (a bot account), provided by a channel plugin. */
export interface ChannelInstance {
  /** Also the first segment of every scope key of this instance. */
  id: string;
  pluginId: string;
  platform: string;
  name: string;
  enabled: boolean;
  /** Non-secret settings; credentials live in the Secrets Vault under `channel:<id>`. */
  config: Record<string, unknown>;
  proxyMode: ProxyMode;
  /** Last reported connection status (opaque to the core). */
  status: Record<string, unknown>;
  updatedAt: number;
}

export type NewChannelInstance = Pick<ChannelInstance, "id" | "pluginId" | "platform" | "name"> &
  Partial<Pick<ChannelInstance, "enabled" | "config" | "proxyMode">>;

export type ChannelInstancePatch = Partial<Pick<ChannelInstance, "name" | "enabled" | "config" | "proxyMode" | "status">>;

/** A platform account that is the owner of this installation on one channel instance. */
export interface OwnerIdentity {
  channelInstanceId: string;
  platform: string;
  platformUserId: string;
  displayName: string;
  /** How the identity was proven: `pairing_code`, `web_admin`, … */
  verifiedVia: string;
  createdAt: number;
}

export interface PairingCode {
  code: string;
  expiresAt: number;
  createdAt: number;
}

interface InstanceRow {
  id: string;
  plugin_id: string;
  platform: string;
  name: string;
  enabled: number;
  config_json: string;
  proxy_mode: string;
  status_json: string;
  updated_at: number;
}

interface OwnerRow {
  channel_instance_id: string;
  platform: string;
  platform_user_id: string;
  display_name: string;
  verified_via: string;
  created_at: number;
}

function parseObject(raw: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function toInstance(row: InstanceRow): ChannelInstance {
  return {
    id: row.id,
    pluginId: row.plugin_id,
    platform: row.platform,
    name: row.name,
    enabled: row.enabled === 1,
    config: parseObject(row.config_json),
    proxyMode: (PROXY_MODES as readonly string[]).includes(row.proxy_mode) ? (row.proxy_mode as ProxyMode) : "inherit",
    status: parseObject(row.status_json),
    updatedAt: row.updated_at,
  };
}

function toOwner(row: OwnerRow): OwnerIdentity {
  return {
    channelInstanceId: row.channel_instance_id,
    platform: row.platform,
    platformUserId: row.platform_user_id,
    displayName: row.display_name,
    verifiedVia: row.verified_via,
    createdAt: row.created_at,
  };
}

export class ChannelInstancesRepo {
  constructor(private readonly db: Db) {}

  create(c: NewChannelInstance): ChannelInstance {
    if (!isValidInstanceId(c.id)) throw new Error(`invalid channel instance id: ${c.id}`);
    this.db
      .query(
        `INSERT INTO channel_instances (id, plugin_id, platform, name, enabled, config_json, proxy_mode, status_json, updated_at)
         VALUES ($id, $plugin_id, $platform, $name, $enabled, $config, $proxy_mode, '{}', $now)`,
      )
      .run({
        id: c.id,
        plugin_id: c.pluginId,
        platform: c.platform,
        name: c.name,
        enabled: c.enabled ? 1 : 0,
        config: JSON.stringify(c.config ?? {}),
        proxy_mode: c.proxyMode ?? "inherit",
        now: Date.now(),
      });
    return this.get(c.id) as ChannelInstance;
  }

  get(id: string): ChannelInstance | null {
    const row = this.db.query<InstanceRow, [string]>("SELECT * FROM channel_instances WHERE id = ?").get(id);
    return row ? toInstance(row) : null;
  }

  /** Platform family of an instance; null when the instance is unknown. */
  platformOf(id: string): string | null {
    return this.db.query<{ platform: string }, [string]>("SELECT platform FROM channel_instances WHERE id = ?").get(id)?.platform ?? null;
  }

  list(): ChannelInstance[] {
    return this.db.query<InstanceRow, []>("SELECT * FROM channel_instances ORDER BY id").all().map(toInstance);
  }

  listEnabled(): ChannelInstance[] {
    return this.list().filter((c) => c.enabled);
  }

  count(): number {
    return this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM channel_instances").get()?.n ?? 0;
  }

  update(id: string, patch: ChannelInstancePatch): ChannelInstance | null {
    const current = this.get(id);
    if (!current) return null;
    const next = { ...current, ...patch };
    this.db
      .query(
        `UPDATE channel_instances SET name = $name, enabled = $enabled, config_json = $config, proxy_mode = $proxy_mode,
           status_json = $status, updated_at = $now WHERE id = $id`,
      )
      .run({
        id,
        name: next.name,
        enabled: next.enabled ? 1 : 0,
        config: JSON.stringify(next.config),
        proxy_mode: next.proxyMode,
        status: JSON.stringify(next.status),
        now: Date.now(),
      });
    return this.get(id);
  }

  /** Deletes the instance and its owner identities; conversations and history are left to the caller. */
  delete(id: string): boolean {
    return this.db.transaction(() => {
      this.db.query("DELETE FROM owner_identities WHERE channel_instance_id = ?").run(id);
      return this.db.query("DELETE FROM channel_instances WHERE id = ?").run(id).changes > 0;
    }).immediate();
  }
}

/**
 * Who the owner is on each channel instance. This table replaces the single
 * owner id of v0.3.x: the `system` capability is derived from it at request
 * time and is never written to `acl_rules`.
 */
export class OwnerIdentitiesRepo {
  constructor(private readonly db: Db) {}

  add(o: Omit<OwnerIdentity, "createdAt">): OwnerIdentity {
    this.db
      .query(
        `INSERT INTO owner_identities (channel_instance_id, platform, platform_user_id, display_name, verified_via, created_at)
         VALUES ($instance, $platform, $user_id, $display_name, $verified_via, $now)
         ON CONFLICT(channel_instance_id, platform_user_id) DO UPDATE SET
           platform = excluded.platform, display_name = excluded.display_name, verified_via = excluded.verified_via`,
      )
      .run({
        instance: o.channelInstanceId,
        platform: o.platform,
        user_id: o.platformUserId,
        display_name: o.displayName,
        verified_via: o.verifiedVia,
        now: Date.now(),
      });
    return this.get(o.channelInstanceId, o.platformUserId) as OwnerIdentity;
  }

  get(instanceId: string, userId: string): OwnerIdentity | null {
    const row = this.db
      .query<OwnerRow, [string, string]>(
        "SELECT * FROM owner_identities WHERE channel_instance_id = ? AND platform_user_id = ?",
      )
      .get(instanceId, userId);
    return row ? toOwner(row) : null;
  }

  isOwner(instanceId: string, userId: string): boolean {
    return (
      this.db
        .query<{ n: number }, [string, string]>(
          "SELECT 1 AS n FROM owner_identities WHERE channel_instance_id = ? AND platform_user_id = ?",
        )
        .get(instanceId, userId) != null
    );
  }

  list(instanceId?: string): OwnerIdentity[] {
    const rows = instanceId
      ? this.db
          .query<OwnerRow, [string]>("SELECT * FROM owner_identities WHERE channel_instance_id = ? ORDER BY created_at")
          .all(instanceId)
      : this.db.query<OwnerRow, []>("SELECT * FROM owner_identities ORDER BY channel_instance_id, created_at").all();
    return rows.map(toOwner);
  }

  remove(instanceId: string, userId: string): boolean {
    return this.db
      .query("DELETE FROM owner_identities WHERE channel_instance_id = ? AND platform_user_id = ?")
      .run(instanceId, userId).changes > 0;
  }
}

/** One-time codes the admin creates in the console and sends to the bot to claim ownership on a channel. */
export class PairingCodesRepo {
  constructor(private readonly db: Db) {}

  create(code: string, expiresAt: number): PairingCode {
    const now = Date.now();
    this.db
      .query("INSERT INTO pairing_codes (code, expires_at, created_at) VALUES (?, ?, ?)")
      .run(code, expiresAt, now);
    return { code, expiresAt, createdAt: now };
  }

  /** Atomically redeems a code: true exactly once, and only before it expires. */
  consume(code: string, now = Date.now()): boolean {
    return this.db.query("DELETE FROM pairing_codes WHERE code = ? AND expires_at > ?").run(code, now).changes > 0;
  }

  listActive(now = Date.now()): PairingCode[] {
    return this.db
      .query<{ code: string; expires_at: number; created_at: number }, [number]>(
        "SELECT * FROM pairing_codes WHERE expires_at > ? ORDER BY created_at",
      )
      .all(now)
      .map((r) => ({ code: r.code, expiresAt: r.expires_at, createdAt: r.created_at }));
  }

  purgeExpired(now = Date.now()): number {
    return this.db.query("DELETE FROM pairing_codes WHERE expires_at <= ?").run(now).changes;
  }
}
