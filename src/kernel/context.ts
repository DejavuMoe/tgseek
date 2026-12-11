/**
 * The Cordis microkernel root (§12.2.1). Core services are resident on the
 * root `Context`; plugins declare which of them they need with `inject` and
 * receive a child context whose `effect()`s, listeners and timers are torn
 * down in LIFO order when the plugin's fiber is disposed.
 */
import { Context } from "cordis";
import type { ActionPort } from "../channels/action-port";
import type { ChannelDriverRegistry } from "../channels/drivers";
import type { ChannelRegistry } from "../channels/registry";
import type { ChannelAdapter } from "../channels/types";
import type { ReadOnlyHttpClient } from "../connectors";
import type { AppConfig } from "../config";
import type { Db } from "../db/client";
import type { Repos } from "../db/repo";
import type { GoalEngine } from "../goals/engine";
import type { FallbackManager } from "../llm/fallback";
import type { LlmRegistry } from "../llm/registry";
import type { Logger } from "../logger";
import type { PrivacyGuard } from "../privacy";
import type { RuntimeSettings } from "../settings";
import type { PlaybookRegistry } from "../playbooks/types";
import type { PluginHost } from "../plugins/host";
import type { PluginWebhookRegistry } from "../plugins/webhooks";
import type { JobScheduler } from "../scheduler/jobs";
import type { SecretsVault } from "../secrets/vault";
import type { AnyToolSpec, ToolExecutor } from "../tools/executor";
import type { TaskTracker } from "../util/tasks";

/** Resident services every plugin may `inject`. */
export interface CoreServices {
  db: Db;
  repos: Repos;
  appConfig: AppConfig;
  /** Operator settings kept in `kv_settings` (log level, rate limits, proxy, plugin policy). */
  runtimeSettings: RuntimeSettings;
  privacy: PrivacyGuard;
  llm: LlmRegistry;
  fallback: FallbackManager;
  tools: ToolExecutor;
  channels: ChannelRegistry;
  scheduler: JobScheduler;
  tasks: TaskTracker;
  log: Logger;
  /** Encrypted credential vault (Phase 5); absent in minimal kernels and tests. */
  secrets?: SecretsVault;
  /** Compiled-in Hybrid Playbooks (Phase 5), filled by mounted providers. */
  playbooks?: PlaybookRegistry;
  /** Read-only outbound connector (§12.3.3), shared by playbooks and extension plugins. */
  http?: ReadOnlyHttpClient;
  /** Channel drivers registered by channel plugins and the instances they run. */
  channelDrivers?: ChannelDriverRegistry;
  /** Inbound HTTP webhooks registered by feature plugins (`/webhooks/plugin/<id>`). */
  pluginWebhooks?: PluginWebhookRegistry;
  /** Outbound rich-Markdown delivery for plugin notifications (`permissions.automation`: `notify`). */
  actionPort?: Pick<ActionPort, "sendRichMarkdown">;
  /** Persistent goals engine for webhook event triggers (`permissions.automation`: `webhook`). */
  goals?: Pick<GoalEngine, "onWebhook">;
  /** What SDK 2.2 plugins reach conversations, the model, memory and the provider registries through. */
  pluginHost?: PluginHost;
}

export type CoreServiceName = keyof CoreServices;

export const CORE_SERVICES: readonly CoreServiceName[] = Object.freeze([
  "db",
  "repos",
  "appConfig",
  "runtimeSettings",
  "privacy",
  "llm",
  "fallback",
  "tools",
  "channels",
  "scheduler",
  "tasks",
  "log",
  "secrets",
  "playbooks",
  "http",
  "channelDrivers",
  "pluginWebhooks",
  "actionPort",
  "goals",
  "pluginHost",
]);

declare module "cordis" {
  interface Context extends Omit<CoreServices, "secrets" | "playbooks" | "http" | "channelDrivers" | "pluginWebhooks" | "actionPort" | "goals" | "pluginHost"> {
    secrets: SecretsVault;
    playbooks: PlaybookRegistry;
    http: ReadOnlyHttpClient;
    channelDrivers: ChannelDriverRegistry;
    pluginWebhooks?: PluginWebhookRegistry;
    actionPort?: Pick<ActionPort, "sendRichMarkdown">;
    goals?: Pick<GoalEngine, "onWebhook">;
    pluginHost?: PluginHost;
  }
}

export type TgseekContext = Context;

/** Fiber state `ACTIVE` (cordis declares `FiberState` as a `const enum`, unusable under isolatedModules). */
export const FIBER_ACTIVE = 2;

const CORDIS_LEVELS = new Set(["debug", "info", "warn", "error"]);

/**
 * Creates the root context and provides the given core services on it.
 * Cordis' own diagnostics (plugin crashes, failed disposers) are forwarded to
 * `log`, so nothing is printed outside the JSON log stream.
 */
export function createKernel(services: Partial<CoreServices> = {}, log?: Logger): Context {
  const root = new Context();
  if (log) {
    const klog = log.child({ mod: "kernel" });
    root.logger.exporter({
      export(message) {
        const level = CORDIS_LEVELS.has(message.type) ? message.type : "info";
        const [first, ...rest] = message.args;
        const err = first instanceof Error ? first : undefined;
        klog[level as "info"](err ? err.message : String(first), {
          scope: message.name || undefined,
          ...(err ? { err } : {}),
          ...(rest.length ? { args: rest } : {}),
        });
      },
    });
  }
  provideServices(root, services);
  return root;
}

/** Provides (or replaces) core services on `ctx`; returns a disposer that withdraws them. */
export function provideServices(ctx: Context, services: Partial<CoreServices>): () => void {
  const disposers: Array<() => unknown> = [];
  for (const [name, value] of Object.entries(services)) {
    if (value === undefined) continue;
    disposers.push(ctx.provide(name, value));
  }
  return () => {
    for (const d of disposers.reverse()) void d();
  };
}

/** Registers a tool for the lifetime of `ctx`'s fiber (removed when the plugin is disposed). */
export function useTool(ctx: Context, spec: AnyToolSpec, executor: ToolExecutor = ctx.tools): void {
  executor.registerOn(ctx, spec);
}

/**
 * Connects one channel instance for the lifetime of `ctx`'s fiber. Registering
 * is synchronous: an instance id that is already taken fails the plugin. When
 * the registry is already running the adapter starts right away; a failed
 * start is recorded in the registry's health and does not crash the plugin.
 * Disposing the fiber removes and stops the instance.
 */
export function useChannel(ctx: Context, adapter: ChannelAdapter, registry: ChannelRegistry = ctx.channels): void {
  ctx.effect(() => {
    registry.register(adapter);
    void registry.start(adapter.instanceId).catch(() => undefined);
    return () => {
      if (registry.get(adapter.instanceId) === adapter) void registry.remove(adapter.instanceId);
    };
  }, `channel:${adapter.instanceId}`);
}

/** A `setInterval` cleared when `ctx`'s fiber is disposed. */
export function useInterval(ctx: Context, fn: () => void, ms: number): void {
  ctx.effect(() => {
    const timer = setInterval(fn, ms);
    return () => clearInterval(timer);
  }, "interval");
}
