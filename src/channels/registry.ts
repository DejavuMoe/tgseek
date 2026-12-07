/**
 * Holds every connected chat platform. Starting, stopping and inbound
 * delivery are isolated per channel: one platform failing to connect, or a
 * handler throwing for one message, never affects the others.
 */
import type { Logger } from "../logger";
import type { PlatformId } from "../scope";
import type { ChannelAdapter, ChannelPort, InboundMessage } from "./types";

export type InboundHandler = (msg: InboundMessage) => void | Promise<void>;

export interface ChannelHealth {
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
  ok: PlatformId[];
  failed: Array<{ platform: PlatformId; error: string }>;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface Entry {
  adapter: ChannelAdapter;
  lastError?: string;
  lastInboundAt?: number;
}

export class ChannelRegistry {
  private readonly entries = new Map<PlatformId, Entry>();

  constructor(private readonly log?: Pick<Logger, "info" | "warn" | "error">) {}

  /** Adds an adapter; one adapter per platform. */
  register(adapter: ChannelAdapter): this {
    if (this.entries.has(adapter.platform)) throw new Error(`channel already registered: ${adapter.platform}`);
    if (adapter.port.platform !== adapter.platform) {
      throw new Error(`channel ${adapter.platform} exposes a port for ${adapter.port.platform}`);
    }
    this.entries.set(adapter.platform, { adapter });
    return this;
  }

  /** Removes an adapter (stop it first); returns whether it was registered. */
  unregister(platform: PlatformId): boolean {
    return this.entries.delete(platform);
  }

  has(platform: PlatformId): boolean {
    return this.entries.has(platform);
  }

  get(platform: PlatformId): ChannelAdapter | undefined {
    return this.entries.get(platform)?.adapter;
  }

  /** Outbound port of a platform; throws when it is not registered. */
  port(platform: PlatformId): ChannelPort {
    const a = this.get(platform);
    if (!a) throw new Error(`channel not registered: ${platform}`);
    return a.port;
  }

  list(): ChannelAdapter[] {
    return [...this.entries.values()].map((e) => e.adapter);
  }

  health(platform: PlatformId): ChannelHealth | undefined;
  health(): RegistryHealth;
  health(platform?: PlatformId): ChannelHealth | RegistryHealth | undefined {
    const one = (e: Entry): ChannelHealth => ({
      platform: e.adapter.platform,
      running: safeRunning(e.adapter),
      ...(e.lastError ? { lastError: e.lastError } : {}),
      ...(e.lastInboundAt ? { lastInboundAt: e.lastInboundAt } : {}),
    });
    if (platform !== undefined) {
      const e = this.entries.get(platform);
      return e ? one(e) : undefined;
    }
    const channels = [...this.entries.values()].map(one);
    const running = channels.filter((c) => c.running).length;
    return { ok: channels.length > 0 && running === channels.length, running, total: channels.length, channels };
  }

  /**
   * Starts every registered channel concurrently. Each channel's messages go
   * to `handler`; a handler error is logged and recorded for that channel only.
   */
  async startAll(handler: InboundHandler): Promise<LifecycleReport> {
    return this.each("start", async (e) => {
      await e.adapter.start(async (msg) => {
        e.lastInboundAt = Date.now();
        try {
          await handler(msg);
        } catch (err) {
          e.lastError = errorText(err);
          this.log?.error("channel handler failed", { platform: e.adapter.platform, err });
        }
      });
    });
  }

  /** Stops every channel concurrently; failures are reported, never thrown. */
  async stopAll(): Promise<LifecycleReport> {
    return this.each("stop", (e) => e.adapter.stop());
  }

  private async each(action: "start" | "stop", fn: (e: Entry) => Promise<void>): Promise<LifecycleReport> {
    const entries = [...this.entries.values()];
    const results = await Promise.allSettled(entries.map((e) => Promise.resolve().then(() => fn(e))));
    const report: LifecycleReport = { ok: [], failed: [] };
    results.forEach((r, i) => {
      const e = entries[i] as Entry;
      const platform = e.adapter.platform;
      if (r.status === "fulfilled") {
        report.ok.push(platform);
        if (action === "start") delete e.lastError;
        this.log?.info(action === "start" ? "channel started" : "channel stopped", { platform });
      } else {
        const error = errorText(r.reason);
        e.lastError = error;
        report.failed.push({ platform, error });
        this.log?.warn(`channel ${action} failed`, { platform, err: r.reason });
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
