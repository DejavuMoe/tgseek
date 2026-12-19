/**
 * Multi-instance channel manager.
 *
 * The operator runs any number of instances (`channel_instances`) of every
 * installed channel driver: two Telegram bots, a OneBot account and a Discord
 * bot side by side. This manager is the one place that creates, changes,
 * starts, stops and removes them; it validates settings against the driver's
 * Zod schema and reports live status. The lifecycle itself (adapter creation,
 * per-instance context, serialized restarts) lives in `ChannelDriverRegistry`.
 *
 * Platforms reach a running instance through the unified ingress on the
 * console listener, outside `/api/` and without an admin session (the driver
 * authenticates its platform):
 *
 * - `/webhooks/channel/<instanceId>[/<sub-path>]` → `adapter.handleWebhook(req)`
 * - `/ws/channel/<instanceId>` (WebSocket upgrade) → `adapter.handleWebSocketUpgrade(req)`
 */
import type { ChannelInstance, ChannelInstancesRepo, ProxyMode } from "../db/repo/channels";
import type { SettingsRepo } from "../db/repo/settings";
import { LocalizedError, msg, type Msg } from "../i18n";
import type { Logger } from "../logger";
import { isValidInstanceId } from "../scope";
import type { ChannelSocketHandlers } from "../sdk/types";
import { channelSocketPath, channelWebhookPath, ChannelDriverError, type ChannelDriverRegistry, type DriverInfo } from "./drivers";
import type { ChannelHealth, ChannelRegistry, RegistryHealth } from "./registry";

/** A change to a channel instance that cannot be made; worded for the operator. */
export class ChannelManagerError extends LocalizedError {
  override name = "ChannelManagerError";
  constructor(message: string | Msg, readonly status = 400, readonly code?: string) {
    super(message);
  }
}

/** Live state of one instance, as the console shows it. */
export type ChannelState = "running" | "registered" | "stopped" | "disabled" | "unavailable" | "error" | "starting" | "awaiting_qr" | "reconnecting";

/** A channel's health with the live state the console shows for it (`running` is true only in state `running`). */
export type LiveChannelHealth = ChannelHealth & { state?: ChannelState };
export type LiveRegistryHealth = Omit<RegistryHealth, "channels"> & { channels: LiveChannelHealth[] };

/**
 * Lays the live state of each instance over the registry's health. A registered adapter says only whether it is
 * running; a driver that reports `reconnecting`, `error` or `awaiting_qr` is not serving its chats then, so it is
 * not counted as running here (the console's channel list, the overview and the self-inspection tool agree).
 */
export function withLiveChannelStates(
  health: RegistryHealth,
  rows: ReadonlyArray<Pick<ChannelInstance, "id" | "enabled" | "status">>,
): LiveRegistryHealth {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const channels = health.channels.map((channel): LiveChannelHealth => {
    const row = byId.get(channel.instanceId);
    if (!row) return channel;
    const stored = typeof row.status.state === "string" ? row.status.state : null;
    let state: ChannelState;
    if (!row.enabled) state = "disabled";
    else if (stored === "awaiting_qr" || stored === "reconnecting" || stored === "error") state = stored;
    else state = channel.running ? "running" : "registered";
    return { ...channel, state, running: channel.running && state === "running" };
  });
  const running = channels.filter((channel) => channel.running).length;
  return { ok: channels.length > 0 && running === channels.length, running, total: health.total, channels };
}

export interface ChannelInstanceView extends ChannelInstance {
  /** Live state: combines running adapter status with driver-reported states such as awaiting_qr, reconnecting and error. */
  state: ChannelState;
  running: boolean;
  /** Whether the driver of its platform (from its plugin) is registered. */
  driverAvailable: boolean;
  health: ChannelHealth | null;
  webhookPath: string;
  wsPath: string;
  /** Native tools the running instance offers in its own chats. */
  tools: string[];
}

export interface NewInstanceInput {
  id: string;
  platform: string;
  name: string;
  config?: Record<string, unknown>;
  proxyMode?: ProxyMode;
  enabled?: boolean;
}

export type InstancePatch = Partial<Pick<ChannelInstance, "name" | "config" | "proxyMode" | "enabled">>;

export interface ConfigValidation {
  ok: boolean;
  config?: Record<string, unknown>;
  error?: string;
}

export interface ChannelManagerDeps {
  drivers: ChannelDriverRegistry;
  repo: Pick<ChannelInstancesRepo, "get" | "list" | "create" | "update" | "delete">;
  channels: Pick<ChannelRegistry, "health">;
  /** Optional chat settings repo used to recover `lastInboundAt` from stored `lastMessageAt` after a restart. */
  settings?: Pick<SettingsRepo, "listChats">;
  /** Optional override for recovering `lastInboundAt` when a running channel has not received a new message yet. */
  lastInboundOf?: (instanceId: string) => number | null;
  log?: Pick<Logger, "info" | "warn">;
}

const MAX_INSTANCES = 64;

export class ChannelManager {
  constructor(private readonly deps: ChannelManagerDeps) {}

  /** Installed drivers with the JSON Schema of their instance settings. */
  drivers(): DriverInfo[] {
    return this.deps.drivers.list();
  }

  /** Returns a manager wired with stored chat-timestamp fallback when none was passed at construction. */
  withSettingsFallback(settings: Pick<SettingsRepo, "listChats">): ChannelManager {
    return this.deps.settings || this.deps.lastInboundOf ? this : new ChannelManager({ ...this.deps, settings });
  }

  list(): ChannelInstanceView[] {
    const cache = this.lastInboundMap();
    return this.deps.repo.list().map((row) => this.view(row, cache));
  }

  get(id: string): ChannelInstanceView | null {
    const row = isValidInstanceId(id) ? this.deps.repo.get(id) : null;
    return row ? this.view(row) : null;
  }

  /** Validates settings against the platform's driver without saving anything. */
  validateConfig(platform: string, config: unknown): ConfigValidation {
    try {
      return { ok: true, config: this.deps.drivers.parseConfig(platform, config) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async create(input: NewInstanceInput): Promise<ChannelInstanceView> {
    if (!isValidInstanceId(input.id)) throw new ChannelManagerError(msg("channels.error.invalidId"), 400, "CHANNEL_ID_INVALID");
    const pluginId = this.deps.drivers.pluginOf(input.platform);
    if (!pluginId) throw new ChannelManagerError(msg("channels.error.noDriver"), 409, "CHANNEL_DRIVER_MISSING");
    if (this.deps.repo.get(input.id)) throw new ChannelManagerError(msg("channels.error.exists"), 409, "CHANNEL_EXISTS");
    if (this.deps.repo.list().length >= MAX_INSTANCES) throw new ChannelManagerError(msg("channels.error.limit", { max: MAX_INSTANCES }), 409, "CHANNEL_LIMIT");
    const config = this.parse(input.platform, input.config ?? {});
    this.deps.repo.create({
      id: input.id, pluginId, platform: input.platform, name: input.name, config,
      ...(input.proxyMode ? { proxyMode: input.proxyMode } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    });
    this.deps.log?.info("channel instance created", { instanceId: input.id, platform: input.platform, enabled: input.enabled ?? false });
    await this.deps.drivers.apply(input.id);
    return this.require(input.id);
  }

  async update(id: string, patch: InstancePatch): Promise<ChannelInstanceView> {
    const row = this.requireRow(id);
    const next: InstancePatch = { ...patch };
    // Settings are only accepted while the driver that understands them is registered.
    if (patch.config !== undefined) next.config = this.parse(row.platform, patch.config);
    this.deps.repo.update(id, next);
    await this.deps.drivers.apply(id);
    return this.require(id);
  }

  async delete(id: string): Promise<boolean> {
    if (!isValidInstanceId(id) || !this.deps.repo.delete(id)) return false;
    await this.deps.drivers.apply(id);
    this.deps.log?.info("channel instance deleted", { instanceId: id });
    return true;
  }

  /** Enables the instance and starts it. */
  async start(id: string): Promise<ChannelInstanceView> {
    this.requireRow(id);
    this.deps.repo.update(id, { enabled: true });
    await this.deps.drivers.apply(id);
    return this.require(id);
  }

  /** Disables the instance and stops it. */
  async stop(id: string): Promise<ChannelInstanceView> {
    this.requireRow(id);
    this.deps.repo.update(id, { enabled: false });
    await this.deps.drivers.apply(id);
    return this.require(id);
  }

  /** Stops and starts an enabled instance with its stored settings (a new adapter). */
  async restart(id: string): Promise<ChannelInstanceView> {
    const row = this.requireRow(id);
    if (!row.enabled) throw new ChannelManagerError(msg("channels.error.disabled"), 409, "CHANNEL_DISABLED");
    await this.deps.drivers.apply(id);
    return this.require(id);
  }

  /** Unified webhook ingress; null when no running instance takes it. */
  async handleWebhook(id: string, req: Request): Promise<Response | null> {
    if (!isValidInstanceId(id)) return null;
    return this.deps.drivers.handleWebhook(id, req);
  }

  /** Unified WebSocket ingress; null refuses the upgrade. */
  async handleWebSocketUpgrade(id: string, req: Request): Promise<ChannelSocketHandlers | null> {
    if (!isValidInstanceId(id)) return null;
    return this.deps.drivers.handleWebSocketUpgrade(id, req);
  }

  private parse(platform: string, config: Record<string, unknown>): Record<string, unknown> {
    try {
      this.deps.drivers.parseConfig(platform, config);
      return config;
    } catch (err) {
      if (err instanceof ChannelDriverError) throw new ChannelManagerError(err.message, 400, "CHANNEL_CONFIG_INVALID");
      throw err;
    }
  }

  private requireRow(id: string): ChannelInstance {
    const row = isValidInstanceId(id) ? this.deps.repo.get(id) : null;
    if (!row) throw new ChannelManagerError(msg("channels.error.notFound"), 404, "CHANNEL_NOT_FOUND");
    return row;
  }

  private require(id: string): ChannelInstanceView {
    return this.view(this.requireRow(id));
  }

  private lastInboundMap(): Map<string, number> | null {
    if (this.deps.lastInboundOf || !this.deps.settings) return null;
    const latest = new Map<string, number>();
    for (const chat of this.deps.settings.listChats()) {
      if (chat.lastMessageAt > 0) {
        const prev = latest.get(chat.instanceId) ?? 0;
        if (chat.lastMessageAt > prev) latest.set(chat.instanceId, chat.lastMessageAt);
      }
    }
    return latest;
  }

  private fallbackLastInbound(instanceId: string, cache?: Map<string, number> | null): number | null {
    if (this.deps.lastInboundOf) {
      const at = this.deps.lastInboundOf(instanceId);
      return at && at > 0 ? at : null;
    }
    if (cache) return cache.get(instanceId) ?? null;
    if (!this.deps.settings) return null;
    let best = 0;
    for (const chat of this.deps.settings.listChats()) {
      if (chat.instanceId === instanceId && chat.lastMessageAt > best) best = chat.lastMessageAt;
    }
    return best > 0 ? best : null;
  }

  private view(row: ChannelInstance, cache?: Map<string, number> | null): ChannelInstanceView {
    const rawHealth = this.deps.channels.health(row.id) ?? null;
    const running = this.deps.drivers.isRunning(row.id) && (rawHealth?.running ?? false);
    const fallbackInbound = rawHealth?.lastInboundAt ? null : this.fallbackLastInbound(row.id, cache);
    const health: ChannelHealth | null = rawHealth
      ? (fallbackInbound ? { ...rawHealth, lastInboundAt: fallbackInbound } : rawHealth)
      : (fallbackInbound ? { instanceId: row.id, platform: row.platform, running: false, lastInboundAt: fallbackInbound } : null);
    const driverAvailable = this.deps.drivers.pluginOf(row.platform) === row.pluginId;
    const stored = typeof row.status.state === "string" ? row.status.state : null;
    let state: ChannelState;
    if (!row.enabled) state = "disabled";
    else if (!driverAvailable) state = "unavailable";
    else if (stored === "awaiting_qr" && this.deps.drivers.isRunning(row.id)) state = "awaiting_qr";
    else if (stored === "reconnecting" && this.deps.drivers.isRunning(row.id)) state = "reconnecting";
    else if (stored === "error") state = "error";
    else if (running) state = "running";
    else if (this.deps.drivers.isRunning(row.id)) state = "registered";
    else state = stored === "running" ? "stopped" : "starting";
    return {
      ...row, state, running, driverAvailable, health,
      webhookPath: channelWebhookPath(row.id), wsPath: channelSocketPath(row.id), tools: this.deps.drivers.toolsOf(row.id),
    };
  }
}
