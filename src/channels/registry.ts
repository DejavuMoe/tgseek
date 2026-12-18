/**
 * Holds every connected channel instance, keyed by instance id. Starting,
 * stopping and inbound delivery are isolated per instance: one failing to
 * connect, or a handler throwing for one event, never affects the others. An
 * empty registry is a normal state (a fresh install has no channel yet).
 */
import { redact, type Logger } from "../logger";
import { isValidInstanceId, type PlatformId } from "../scope";
import type { ChannelAdapter, ChannelPort, InboundEvent } from "./types";

export type InboundHandler = (event: InboundEvent) => void | Promise<void>;

export interface ChannelHealth {
  instanceId: string;
  platform: PlatformId;
  running: boolean;
  /** Last start/stop/handler error, if any. */
  lastError?: string;
  /** Epoch ms of the last inbound message. */
  lastInboundAt?: number;
}

export interface RegistryHealth {
  /** True when at least one channel is registered and every channel is running. */
  ok: boolean;
  running: number;
  total: number;
  channels: ChannelHealth[];
}

export interface LifecycleReport {
  ok: string[];
  failed: Array<{ instanceId: string; error: string }>;
}

/** The channel instance a conversation belongs to is not connected (disabled, removed or not installed). */
export class ChannelUnavailableError extends Error {
  override name = "ChannelUnavailableError";
  constructor(readonly instanceId: string) {
    super(`channel instance is not connected: ${instanceId}`);
  }
}

function errorText(err: unknown): string {
  // Shown in the console and to `sys_status`: a platform error may quote a request address with a token in it.
  return redact(err instanceof Error ? err.message : String(err));
}

interface Entry {
  adapter: ChannelAdapter;
  startToken?: symbol;
  lastError?: string;
  lastInboundAt?: number;
}

export class ChannelRegistry {
  private readonly entries = new Map<string, Entry>();
  private handler: InboundHandler | undefined;
  private readonly startedListeners = new Set<(instanceId: string) => void>();

  constructor(private readonly log?: Pick<Logger, "info" | "warn" | "error">) {}

  /** Adds an adapter; one adapter per instance id. */
  register(adapter: ChannelAdapter): this {
    const id = adapter.instanceId;
    if (!isValidInstanceId(id)) throw new Error(`invalid channel instance id: ${id}`);
    if (this.entries.has(id)) throw new Error(`channel already registered: ${id}`);
    if (adapter.port.instanceId !== id || adapter.port.platform !== adapter.platform) {
      throw new Error(`channel ${id} exposes a port for ${adapter.port.instanceId} (${adapter.port.platform})`);
    }
    this.entries.set(id, { adapter });
    return this;
  }

  /** Removes an adapter (stop it first); returns whether it was registered. */
  unregister(instanceId: string): boolean {
    return this.entries.delete(instanceId);
  }

  has(instanceId: string): boolean {
    return this.entries.has(instanceId);
  }

  get size(): number {
    return this.entries.size;
  }

  get(instanceId: string): ChannelAdapter | undefined {
    return this.entries.get(instanceId)?.adapter;
  }

  /** Outbound port of an instance, or undefined when it is not connected. */
  findPort(instanceId: string): ChannelPort | undefined {
    return this.get(instanceId)?.port;
  }

  /** Whether the instance is registered and its adapter says it is connected; an adapter that throws is not. */
  isRunning(instanceId: string): boolean {
    const adapter = this.get(instanceId);
    return adapter ? safeRunning(adapter) : false;
  }

  /** Outbound port of an instance; throws when it is not registered. */
  port(instanceId: string): ChannelPort {
    const a = this.get(instanceId);
    if (!a) throw new ChannelUnavailableError(instanceId);
    return a.port;
  }

  list(): ChannelAdapter[] {
    return [...this.entries.values()].map((e) => e.adapter);
  }

  health(instanceId: string): ChannelHealth | undefined;
  health(): RegistryHealth;
  health(instanceId?: string): ChannelHealth | RegistryHealth | undefined {
    const one = (e: Entry): ChannelHealth => ({
      instanceId: e.adapter.instanceId,
      platform: e.adapter.platform,
      running: safeRunning(e.adapter),
      ...(e.lastError ? { lastError: e.lastError } : {}),
      ...(e.lastInboundAt ? { lastInboundAt: e.lastInboundAt } : {}),
    });
    if (instanceId !== undefined) {
      const e = this.entries.get(instanceId);
      return e ? one(e) : undefined;
    }
    const channels = [...this.entries.values()].map(one);
    const running = channels.filter((c) => c.running).length;
    return { ok: channels.length > 0 && running === channels.length, running, total: channels.length, channels };
  }

  /**
   * Starts every registered channel concurrently. Each channel's events go
   * to `handler`; a handler error is logged and recorded for that channel only.
   */
  async startAll(handler: InboundHandler): Promise<LifecycleReport> {
    this.handler = handler;
    return this.each("start", (e) => this.startEntry(e, handler));
  }

  /**
   * Starts one registered channel when the registry is already running (a
   * channel enabled at runtime); before `startAll` it does nothing. A failed
   * start is recorded in the channel's health and rethrown.
   */
  async start(instanceId: string): Promise<void> {
    const entry = this.entries.get(instanceId);
    if (!entry) throw new ChannelUnavailableError(instanceId);
    if (!this.handler) return;
    try {
      await this.startEntry(entry, this.handler);
      this.log?.info("channel started", { instanceId, platform: entry.adapter.platform });
    } catch (err) {
      entry.lastError = errorText(err);
      this.log?.warn("channel start failed", { instanceId, err });
      throw err;
    }
  }

  /** Registers and starts one more channel after `startAll`. */
  async add(adapter: ChannelAdapter): Promise<void> {
    this.register(adapter);
    await this.start(adapter.instanceId);
  }

  /** Removes one channel at once (no further sends reach it), then stops it; returns whether it was registered. */
  async remove(instanceId: string): Promise<boolean> {
    const entry = this.entries.get(instanceId);
    if (!entry) return false;
    this.entries.delete(instanceId);
    try {
      await entry.adapter.stop();
    } catch (err) {
      this.log?.warn("channel stop failed", { instanceId, err });
    }
    return true;
  }

  /**
   * Delivers one event of a registered channel outside its start sink (a
   * webhook handled by the driver). False when the channel is not registered
   * or the registry is not running yet.
   */
  async dispatch(instanceId: string, event: InboundEvent): Promise<boolean> {
    const entry = this.entries.get(instanceId);
    if (!entry || !this.handler) return false;
    entry.lastInboundAt = Date.now();
    try {
      await this.handler(event);
    } catch (err) {
      entry.lastError = errorText(err);
      this.log?.error("channel handler failed", { instanceId, err });
    }
    return true;
  }

  private async startEntry(e: Entry, handler: InboundHandler): Promise<void> {
    const token = e.startToken = Symbol();
    const live = () => this.entries.get(e.adapter.instanceId) === e && e.startToken === token && this.handler === handler;
    await e.adapter.start(async (event) => {
      if (!live()) return;
      e.lastInboundAt = Date.now();
      try {
        await handler(event);
      } catch (err) {
        e.lastError = errorText(err);
        this.log?.error("channel handler failed", { instanceId: e.adapter.instanceId, err });
      }
    });
    if (!live()) return;
    for (const listener of this.startedListeners) {
      try {
        listener(e.adapter.instanceId);
      } catch (err) {
        this.log?.warn("channel start listener failed", { instanceId: e.adapter.instanceId, err });
      }
    }
  }

  /** Calls `listener` with the instance id every time a channel has started; returns the unsubscribe function. */
  onStarted(listener: (instanceId: string) => void): () => void {
    this.startedListeners.add(listener);
    return () => this.startedListeners.delete(listener);
  }

  /** Stops every channel concurrently; failures are reported, never thrown. */
  async stopAll(): Promise<LifecycleReport> {
    this.handler = undefined;
    for (const entry of this.entries.values()) delete entry.startToken;
    return this.each("stop", (e) => e.adapter.stop());
  }

  private async each(action: "start" | "stop", fn: (e: Entry) => Promise<void>): Promise<LifecycleReport> {
    const entries = [...this.entries.values()];
    const results = await Promise.allSettled(entries.map((e) => Promise.resolve().then(() => fn(e))));
    const report: LifecycleReport = { ok: [], failed: [] };
    results.forEach((r, i) => {
      const e = entries[i] as Entry;
      const instanceId = e.adapter.instanceId;
      if (r.status === "fulfilled") {
        report.ok.push(instanceId);
        if (action === "start") delete e.lastError;
        this.log?.info(action === "start" ? "channel started" : "channel stopped", { instanceId });
      } else {
        const error = errorText(r.reason);
        e.lastError = error;
        report.failed.push({ instanceId, error });
        this.log?.warn(`channel ${action} failed`, { instanceId, err: r.reason });
      }
    });
    return report;
  }
}

function safeRunning(a: ChannelAdapter): boolean {
  try {
    return a.isRunning();
  } catch {
    return false;
  }
}
