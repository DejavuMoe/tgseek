/**
 * Channel drivers and their instances.
 *
 * A channel plugin registers one `ChannelDriver` per platform. The operator
 * creates any number of instances of it (`channel_instances`): each enabled
 * instance of a registered driver becomes a `ChannelAdapter` in the
 * `ChannelRegistry`. Disabling the plugin, the instance, or upgrading the
 * plugin stops the adapters it owns; nothing else in the core knows where a
 * channel came from.
 */
import { z } from "zod";
import type { ChannelInstance, ChannelInstancesRepo } from "../db/repo/channels";
import { redact, type Logger } from "../logger";
import { hostAllowed } from "../plugins/permissions";
import { PluginPermissionError } from "../sdk/errors";
import type {
  AnyChannelDriver,
  ChannelAdapter as DriverAdapter,
  ChannelHttp,
  ChannelInstanceContext,
  ChannelSocketHandlers,
  ChannelWebSocket,
  ChannelWebSocketOptions,
} from "../sdk/types";
import type { EgressRoute } from "../web/proxy-router";
import type { ChannelRegistry } from "./registry";
import type { ChannelAdapter, ChannelCapabilities, ChannelPort, InboundEvent, InboundSink } from "./types";

/** Path of an instance's webhook on the console listener. */
export const channelWebhookPath = (instanceId: string): string => `/webhooks/channel/${instanceId}`;
/** Path of an instance's WebSocket endpoint (e.g. OneBot v11 reverse WS). */
export const channelSocketPath = (instanceId: string): string => `/ws/channel/${instanceId}`;

/** How channel instances leave the host. */
export interface ChannelEgress {
  /** The configured web proxy, if any. */
  proxy?: Exclude<Bun.FetchProxyOption, false>;
  /** A proxy is configured but cannot be used: everything except `direct` instances fails closed. */
  proxyUnavailable?: boolean;
  /** Per-request route from the `ProxyRouter` (`channelsDefault` plus the instance's mode); wins over `proxy`. */
  route?: (mode: ChannelInstance["proxyMode"]) => EgressRoute;
  fetchImpl?: typeof fetch;
  /** WebSocket constructor for outbound sockets (tests inject a fake); defaults to Bun's `WebSocket`. */
  webSocketImpl?: ChannelWebSocketConstructor;
}

/** Bun's `WebSocket` constructor with its extended init (`headers`, `proxy`, `protocols`). */
export type ChannelWebSocketConstructor = new (
  url: string,
  init: { headers?: Record<string, string>; protocols?: string | string[]; proxy?: Exclude<Bun.FetchProxyOption, false> },
) => WebSocket;

/** Core services an instance reaches through narrow facades (never the services themselves). */
export interface ChannelFacadeServices {
  /** Button tokens issued by the core. */
  actions?: { get(token: string): { kind: string; scopeKey: string; expiresAt: number } | undefined };
  /** Pending join verifications. */
  verifications?: { get(scopeKey: string, userId: string): { expiresAt: number } | null };
}

/** What the SDK runtime hands over when a plugin calls `api.channel(driver)`. */
export interface DriverRegistration {
  pluginId: string;
  driver: AnyChannelDriver;
  /** Hosts the plugin may reach (`permissions.network`). */
  hosts: readonly string[];
  /** Vault secret kinds the plugin may read (`permissions.secrets`); shown so the UI can create a matching secret. */
  secretKinds?: readonly string[];
  /** Builds the context of one instance; `base` carries what the registry itself provides. */
  context(base: InstanceBase): ChannelInstanceContext;
}

export interface InstanceBase {
  instance: ChannelInstance;
  config: unknown;
  signal: AbortSignal;
  http: ChannelHttp;
  /** Outbound WebSockets: only the plugin's hosts, through the proxy the instance's mode asks for. */
  ws: ChannelWebSocket;
  webhookPath: string;
  wsPath: string;
  /** Feeds normalized events into the core pipeline (only events of this instance). */
  inbound: { dispatch(event: InboundEvent): Promise<boolean> };
  /** Read-only lookup of a core button token of this instance. */
  actions: { lookup(token: string): { kind: string; scopeKey: string; expiresAt: number } | null };
  /** Whether a member of a chat of this instance still has to pass join verification. */
  verification: { isPending(scopeKey: string, userId: string): boolean };
  reportStatus(status: Record<string, unknown>): void;
}

export interface DriverInfo {
  platform: string;
  pluginId: string;
  name: string;
  description: string;
  capabilities: ChannelCapabilities;
  /** JSON Schema of one instance's settings; null when the schema cannot be expressed. */
  configSchema: Record<string, unknown> | null;
  /** Vault secret kinds this driver's plugin is permitted to read. */
  secretKinds: string[];
}

export class ChannelDriverError extends Error {
  override name = "ChannelDriverError";
}

interface Running {
  registration: DriverRegistration;
  adapter: DriverAdapter;
  core: ChannelAdapter;
  controller: AbortController;
}

const MAX_STATUS_BYTES = 4 * 1024;

/** A plugin's error, safe to store and show: secrets scrubbed, bounded. */
function errorText(err: unknown): string {
  return redact(err instanceof Error ? err.message : String(err)).slice(0, 500);
}

/** The core channel of one driver instance: split ports folded into one `ChannelPort`. */
export function composeChannelAdapter(instanceId: string, driver: AnyChannelDriver, adapter: DriverAdapter): ChannelAdapter {
  const source = adapter.port;
  if (typeof adapter.start !== "function" || typeof adapter.stop !== "function" || typeof source?.send !== "function") {
    throw new ChannelDriverError(`driver ${driver.platform} returned an adapter without start, stop or port.send`);
  }
  const { streamPort, interactionPort, modPort } = adapter;
  let started = false;
  const port: ChannelPort = {
    instanceId,
    platform: driver.platform,
    capabilities: Object.freeze({
      ...driver.capabilities,
      supportsEdit: driver.capabilities.supportsEdit && typeof source.edit === "function",
      supportsDelete: driver.capabilities.supportsDelete && typeof source.deleteMessage === "function",
      supportsFiles: driver.capabilities.supportsFiles && typeof source.sendDocument === "function",
      supportsTyping: driver.capabilities.supportsTyping && typeof source.sendTyping === "function",
      supportsButtons: driver.capabilities.supportsButtons && interactionPort !== undefined,
      supportsModeration: driver.capabilities.supportsModeration && modPort !== undefined,
    }),
    // Resolved on every read: an account is usually known only after `start()`.
    get identity() { return source.identity; },
    send: (chatId, message, opts) => source.send(chatId, message, opts),
    ...(source.edit ? { edit: (chatId, messageId, message, opts) => source.edit!(chatId, messageId, message, opts) } : {}),
    ...(source.deleteMessage ? { deleteMessage: (chatId, messageId) => source.deleteMessage!(chatId, messageId) } : {}),
    ...(source.sendDocument ? { sendDocument: (chatId, file, caption, opts) => source.sendDocument!(chatId, file, caption, opts) } : {}),
    ...(source.sendTyping ? { sendTyping: (chatId, threadId) => source.sendTyping!(chatId, threadId) } : {}),
    ...(source.messageLink ? { messageLink: (chat, messageId) => source.messageLink!(chat, messageId) } : {}),
    ...(streamPort ? { sendDraft: (chatId, draftId, message, opts) => streamPort.sendDraft(chatId, draftId, message, opts) } : {}),
    ...(interactionPort ? { answerAction: (actionId, text, alert) => interactionPort.answerAction(actionId, text, alert) } : {}),
    ...(modPort ? { moderation: modPort } : {}),
    ...(source.directory ? { directory: source.directory } : {}),
  };
  return {
    instanceId,
    platform: driver.platform,
    port,
    isRunning: () => (adapter.isRunning ? adapter.isRunning() : started),
    async start(sink: InboundSink) {
      await adapter.start(sink);
      started = true;
    },
    async stop() {
      started = false;
      await adapter.stop();
    },
  };
}

export class ChannelDriverRegistry {
  private readonly drivers = new Map<string, DriverRegistration>();
  private readonly running = new Map<string, Running>();
  /** Serializes start/stop per instance id, so an upgrade never overlaps two adapters of one account. */
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(
    private readonly channels: ChannelRegistry,
    private readonly repo: Pick<ChannelInstancesRepo, "get" | "list" | "update">,
    private readonly egress: ChannelEgress = {},
    private readonly log?: Pick<Logger, "info" | "warn" | "error">,
    private readonly facades: ChannelFacadeServices = {},
  ) {}

  /**
   * Adds a driver and starts its enabled instances in the background. One
   * driver per platform. The returned disposer removes the driver and stops
   * every instance it runs.
   */
  register(registration: DriverRegistration): () => Promise<void> {
    const { platform } = registration.driver;
    const existing = this.drivers.get(platform);
    if (existing) throw new ChannelDriverError(`channel driver for ${platform} is already registered by plugin ${existing.pluginId}`);
    this.drivers.set(platform, registration);
    this.log?.info("channel driver registered", { platform, plugin: registration.pluginId });
    for (const instance of this.instancesOf(registration)) void this.apply(instance.id).catch(() => undefined);
    return async () => {
      if (this.drivers.get(platform) !== registration) return;
      this.drivers.delete(platform);
      const owned = [...this.running].filter(([, entry]) => entry.registration === registration).map(([id]) => id);
      await Promise.all(owned.map((id) => this.apply(id)));
      this.log?.info("channel driver removed", { platform, plugin: registration.pluginId });
    };
  }

  has(platform: string): boolean {
    return this.drivers.has(platform);
  }

  /** The plugin that provides `platform`, or undefined when no driver is registered. */
  pluginOf(platform: string): string | undefined {
    return this.drivers.get(platform)?.pluginId;
  }

  list(): DriverInfo[] {
    return [...this.drivers.values()].map(({ pluginId, driver, secretKinds }) => {
      let configSchema: Record<string, unknown> | null = null;
      try {
        configSchema = z.toJSONSchema(driver.instanceConfigSchema) as Record<string, unknown>;
      } catch { /* A schema with transforms or custom checks has no JSON Schema form. */ }
      return { platform: driver.platform, pluginId, name: driver.name, description: driver.description, capabilities: driver.capabilities, configSchema, secretKinds: [...(secretKinds ?? [])] };
    });
  }

  isRunning(instanceId: string): boolean {
    return this.running.has(instanceId);
  }

  /** Validates instance settings against the registered driver; throws `ChannelDriverError` with the first problems. */
  parseConfig(platform: string, config: unknown): Record<string, unknown> {
    const registration = this.drivers.get(platform);
    if (!registration) throw new ChannelDriverError(`no channel driver is registered for ${platform}`);
    const parsed = registration.driver.instanceConfigSchema.safeParse(config ?? {});
    if (!parsed.success) {
      const issues = parsed.error.issues.slice(0, 5).map((issue) => `${issue.path.join(".") || "(config)"}: ${issue.message}`).join("; ");
      throw new ChannelDriverError(`invalid channel settings: ${issues}`);
    }
    if (parsed.data === null || typeof parsed.data !== "object" || Array.isArray(parsed.data)) {
      throw new ChannelDriverError("channel settings must be an object");
    }
    return parsed.data as Record<string, unknown>;
  }

  /**
   * Brings one instance in line with its stored row: (re)starts it when it is
   * enabled and its plugin's driver is registered, stops it otherwise. A failed
   * start is recorded in the instance status and never thrown.
   */
  apply(instanceId: string): Promise<void> {
    const previous = this.chains.get(instanceId) ?? Promise.resolve();
    const run = previous.then(() => this.reconcile(instanceId));
    const tail = run.catch(() => undefined);
    this.chains.set(instanceId, tail);
    void tail.then(() => {
      if (this.chains.get(instanceId) === tail) this.chains.delete(instanceId);
    });
    return run;
  }

  /** Stops every running instance (shutdown). Never throws. */
  async stopAll(): Promise<void> {
    this.drivers.clear();
    await Promise.allSettled([...this.running.keys()].map((id) => this.apply(id)));
  }

  /** `/webhooks/channel/<instanceId>`; null when the instance is not running or takes no webhooks. */
  async handleWebhook(instanceId: string, req: Request): Promise<Response | null> {
    const handler = this.running.get(instanceId)?.adapter.handleWebhook;
    if (!handler) return null;
    return handler.call(this.running.get(instanceId)!.adapter, req);
  }

  /** `GET /ws/channel/<instanceId>`; null refuses the upgrade. */
  async handleWebSocketUpgrade(instanceId: string, req: Request): Promise<ChannelSocketHandlers | null> {
    const entry = this.running.get(instanceId);
    if (!entry?.adapter.handleWebSocketUpgrade) return null;
    return (await entry.adapter.handleWebSocketUpgrade(req)) ?? null;
  }

  /**
   * The proxy an instance's connection must use (undefined: direct). Throws
   * instead of falling back to a direct connection when the proxy is required
   * but missing or broken (fail closed).
   */
  private proxyFor(instance: Pick<ChannelInstance, "id" | "proxyMode">): Exclude<Bun.FetchProxyOption, false> | undefined {
    const { proxy, proxyUnavailable, route } = this.egress;
    const mode = instance.proxyMode;
    if (route) {
      // The router resolves `inherit` through the `channelsDefault` policy and fails closed itself.
      const resolved = route(mode);
      if (resolved.unavailable) throw new ChannelDriverError(`channel ${instance.id} requires the web proxy, but it is not configured or not working`);
      return resolved.proxy;
    }
    if (mode !== "direct" && proxyUnavailable) throw new ChannelDriverError("the web proxy is configured but unusable");
    if (mode === "proxy" && proxy === undefined) throw new ChannelDriverError(`channel ${instance.id} requires the web proxy, but none is configured`);
    return mode !== "direct" ? proxy : undefined;
  }

  /** HTTP of one instance: only the plugin's hosts, through the proxy its mode asks for. */
  httpFor(registration: Pick<DriverRegistration, "pluginId" | "hosts">, instance: Pick<ChannelInstance, "id" | "proxyMode">): ChannelHttp {
    const fetchImpl = this.egress.fetchImpl ?? fetch;
    return {
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (url.protocol !== "https:" && url.protocol !== "http:") throw new ChannelDriverError(`unsupported URL scheme: ${url.protocol}`);
        if (!hostAllowed(registration.hosts, url.hostname)) throw new PluginPermissionError(registration.pluginId, "network", url.hostname);
        const proxy = this.proxyFor(instance);
        // Redirects are never followed for the plugin: the next hop may be a host it has no permission for.
        return fetchImpl(url, { ...init, redirect: init?.redirect === "error" ? "error" : "manual", ...(proxy ? { proxy } : {}) });
      },
    };
  }

  /** Outbound WebSockets of one instance: `ws:`/`wss:` to the plugin's hosts only, through the proxy its mode asks for. */
  wsFor(registration: Pick<DriverRegistration, "pluginId" | "hosts">, instance: Pick<ChannelInstance, "id" | "proxyMode">): ChannelWebSocket {
    return {
      connect: (rawUrl: string, options?: ChannelWebSocketOptions): WebSocket => {
        const url = new URL(String(rawUrl));
        if (url.protocol !== "wss:" && url.protocol !== "ws:") throw new ChannelDriverError(`unsupported WebSocket URL scheme: ${url.protocol}`);
        if (!hostAllowed(registration.hosts, url.hostname)) throw new PluginPermissionError(registration.pluginId, "network", url.hostname);
        const proxy = this.proxyFor(instance);
        const init = {
          ...(options?.headers ? { headers: { ...options.headers } } : {}),
          ...(options?.protocols ? { protocols: options.protocols } : {}),
          ...(proxy ? { proxy } : {}),
        };
        const Impl = this.egress.webSocketImpl ?? (WebSocket as unknown as ChannelWebSocketConstructor);
        return new Impl(url.toString(), init);
      },
    };
  }

  /** Events an instance pushes outside its start sink: only its own events reach the pipeline. */
  private async dispatch(instanceId: string, event: InboundEvent): Promise<boolean> {
    const owner = event.type === "message" ? event.message.instanceId : event.type === "member" ? event.event.instanceId : event.action.instanceId;
    if (owner !== instanceId) throw new ChannelDriverError(`channel ${instanceId} cannot dispatch events of ${String(owner)}`);
    if (!this.running.has(instanceId)) return false;
    return this.channels.dispatch(instanceId, event);
  }

  private instancesOf(registration: DriverRegistration): ChannelInstance[] {
    return this.repo.list().filter((row) => row.pluginId === registration.pluginId && row.platform === registration.driver.platform);
  }

  private saveStatus(instanceId: string, status: Record<string, unknown>): void {
    try {
      const json = JSON.stringify(status);
      if (Buffer.byteLength(json) > MAX_STATUS_BYTES) return;
      this.repo.update(instanceId, { status: { ...(JSON.parse(json) as Record<string, unknown>), at: Date.now() } });
    } catch (err) {
      this.log?.warn("channel status was not saved", { instanceId, err });
    }
  }

  private async reconcile(instanceId: string): Promise<void> {
    const current = this.running.get(instanceId);
    if (current) {
      this.running.delete(instanceId);
      current.controller.abort(new Error("channel instance stopped"));
      if (this.channels.get(instanceId) === current.core) await this.channels.remove(instanceId);
    }
    const row = this.repo.get(instanceId);
    if (!row) return;
    const registration = this.drivers.get(row.platform);
    if (!row.enabled) return this.saveStatus(instanceId, { state: "disabled" });
    if (!registration || registration.pluginId !== row.pluginId) return this.saveStatus(instanceId, { state: "unavailable", error: "its channel plugin is not enabled" });

    const controller = new AbortController();
    let core: ChannelAdapter;
    let adapter: DriverAdapter;
    try {
      const config = this.parseConfig(row.platform, row.config);
      adapter = await registration.driver.createInstance(registration.context({
        instance: row,
        config,
        signal: controller.signal,
        http: this.httpFor(registration, row),
        ws: this.wsFor(registration, row),
        webhookPath: channelWebhookPath(row.id),
        wsPath: channelSocketPath(row.id),
        inbound: { dispatch: (event) => this.dispatch(row.id, event) },
        actions: {
          lookup: (token) => {
            const found = this.facades.actions?.get(token);
            return found && found.scopeKey.startsWith(`${row.id}:`) ? { kind: found.kind, scopeKey: found.scopeKey, expiresAt: found.expiresAt } : null;
          },
        },
        verification: {
          isPending: (scopeKey, userId) => scopeKey.startsWith(`${row.id}:`) && (this.facades.verifications?.get(scopeKey, userId) ?? null) !== null,
        },
        reportStatus: (status) => {
          if (!controller.signal.aborted) this.saveStatus(instanceId, status);
        },
      }));
      core = composeChannelAdapter(row.id, registration.driver, adapter);
      this.channels.register(core);
    } catch (err) {
      controller.abort(err);
      this.log?.warn("channel instance was not created", { instanceId, platform: row.platform, err });
      return this.saveStatus(instanceId, { state: "error", error: errorText(err) });
    }
    this.running.set(instanceId, { registration, adapter, core, controller });
    try {
      await this.channels.start(instanceId);
      this.saveStatus(instanceId, { state: core.isRunning() ? "running" : "registered" });
    } catch (err) {
      // Stays registered: the console shows the failure and the operator can retry by saving the instance.
      this.saveStatus(instanceId, { state: "error", error: errorText(err) });
    }
  }
}
