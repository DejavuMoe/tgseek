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
import { msg } from "../i18n";
import { redact, type Logger } from "../logger";
import { hostAllowed, permits } from "../plugins/permissions";
import { PluginPermissionError } from "../sdk/errors";
import { validatePluginTool, wrapPluginTool } from "../sdk/tool-wrap";
import type {
  AnyChannelDriver,
  ChannelAdapter as DriverAdapter,
  ChannelToolSpec,
  ChannelHttp,
  ChannelInstanceContext,
  ChannelSocketHandlers,
  ChannelWebSocket,
  ChannelWebSocketOptions,
} from "../sdk/types";
import type { AnyToolSpec } from "../tools/executor";
import { holdsTool, ToolError, type ToolContext, type ToolRoute } from "../tools/types";
import type { EgressRoute } from "../web/proxy-router";
import type { ChannelRegistry } from "./registry";
import { inboundInstanceId, type ChannelAdapter, type ChannelCapabilities, type ChannelPort, type InboundEvent, type InboundSink } from "./types";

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
  /** The plugin's description in other languages (its manifest's `descriptions`), shown beside the driver. */
  descriptions?: Partial<Record<"zh-CN" | "en", string>>;
  /** Tool names the plugin may register (`permissions.tools`); a channel tool outside it is refused. */
  toolPermissions?: readonly string[];
  /** Builds the context of one instance; `base` carries what the registry itself provides. */
  context(base: InstanceBase): ChannelInstanceContext;
  /**
   * Turns a native tool of one instance into a core tool (timeout, abort on
   * stop, plugin storage and HTTP). The SDK runtime provides it; without it a
   * minimal wrapper with no storage or HTTP is used.
   */
  wrapTool?(spec: ChannelToolSpec, base: InstanceBase): AnyToolSpec;
}

/** Where channel tools are registered: the core `ToolExecutor`. */
export interface ChannelToolHost {
  register(spec: AnyToolSpec): () => void;
}

export interface InstanceBase {
  instance: ChannelInstance;
  config: unknown;
  signal: AbortSignal;
  /** Fires after adapter.stop has finished flushing instance data. */
  disposed: AbortSignal;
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
  /** The plugin's description in other languages, when its manifest has them (DU-103). */
  descriptions?: Partial<Record<"zh-CN" | "en", string>>;
}

export class ChannelDriverError extends Error {
  override name = "ChannelDriverError";
}

interface Running {
  registration: DriverRegistration;
  adapter: DriverAdapter;
  core: ChannelAdapter;
  controller: AbortController;
  /** Removes this instance's native tools from the executor. */
  unbindTools: () => void;
  toolNames: string[];
}

/**
 * One native tool name shared by every running instance that declares it.
 * The executor sees a single dispatcher; each call goes to the instance of
 * the conversation (`ctx.scope.instanceId`), and the tool is visible only in
 * conversations of an instance that has a route.
 */
interface ChannelToolEntry {
  pluginId: string;
  platform: string;
  /** Instance id → that instance's wrapped tool, in start order. */
  routes: Map<string, AnyToolSpec>;
  /** Removes the dispatcher currently registered in the executor. */
  unregister?: () => void;
}

const MAX_STATUS_BYTES = 4 * 1024;

/** A plugin's error, safe to store and show: secrets scrubbed, bounded. */
function errorText(err: unknown): string {
  return redact(err instanceof Error ? err.message : String(err)).slice(0, 500);
}

/** The core channel of one driver instance: split ports folded into one `ChannelPort`. */
export function composeChannelAdapter(instanceId: string, driver: AnyChannelDriver, adapter: DriverAdapter, stop = () => adapter.stop()): ChannelAdapter {
  const source = adapter.port;
  if (typeof adapter.start !== "function" || typeof adapter.stop !== "function" || typeof source?.send !== "function") {
    throw new ChannelDriverError(`driver ${driver.platform} returned an adapter without start, stop or port.send`);
  }
  const { streamPort, interactionPort, modPort } = adapter;
  let started = false;
  let activeSink: InboundSink | undefined;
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
    ...(source.sendChatAction ? { sendChatAction: (chatId, action, threadId) => source.sendChatAction!(chatId, action, threadId) } : {}),
    ...(typeof source.setCommands === "function" ? { setCommands: (commands) => source.setCommands!(commands) } : {}),
    ...(source.messageLink ? { messageLink: (chat, messageId) => source.messageLink!(chat, messageId) } : {}),
    ...(source.sendMedia ? { sendMedia: (chatId, media, opts) => source.sendMedia!(chatId, media, opts) } : {}),
    ...(source.react ? { react: (chatId, messageId, emoji) => source.react!(chatId, messageId, emoji) } : {}),
    ...(source.sendPoll ? { sendPoll: (chatId, poll, opts) => source.sendPoll!(chatId, poll, opts) } : {}),
    ...(source.stopPoll ? { stopPoll: (chatId, messageId) => source.stopPoll!(chatId, messageId) } : {}),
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
      // The start sink takes only this instance's own events, like `ctx.inbound.dispatch`.
      activeSink = sink;
      await adapter.start(async (event) => {
        if (activeSink !== sink) return;
        const owner = inboundInstanceId(event);
        if (owner !== instanceId) throw new ChannelDriverError(`channel ${instanceId} cannot deliver events of ${String(owner)}`);
        return sink(event);
      });
      if (activeSink === sink) started = true;
    },
    async stop() {
      activeSink = undefined;
      started = false;
      await stop();
    },
  };
}

/** A channel tool without the SDK runtime (tests, compiled-in drivers): no plugin storage or HTTP, stops with the instance. */
function minimalChannelTool(spec: ChannelToolSpec, pluginId: string, instanceSignal: AbortSignal): AnyToolSpec {
  const unavailable = (): never => {
    throw new ToolError(msg("channels.tool.noStorage", { name: spec.name }));
  };
  return wrapPluginTool(spec, pluginId, {
    signal: instanceSignal,
    active: () => !instanceSignal.aborted,
    track: (work) => work(),
  }, {
    storageFor: () => ({ get: unavailable, set: unavailable, delete: unavailable, keys: unavailable }),
    httpFor: () => ({ getText: unavailable, getJson: unavailable, head: unavailable, graphql: unavailable }),
  });
}

export class ChannelDriverRegistry {
  private readonly drivers = new Map<string, DriverRegistration>();
  private readonly creating = new Map<AbortController, DriverRegistration>();
  private readonly running = new Map<string, Running>();
  /** Serializes start/stop per instance id, so an upgrade never overlaps two adapters of one account. */
  private readonly chains = new Map<string, Promise<unknown>>();
  /** Native channel tools by name (see `ChannelToolEntry`). */
  private readonly channelTools = new Map<string, ChannelToolEntry>();

  constructor(
    private readonly channels: ChannelRegistry,
    private readonly repo: Pick<ChannelInstancesRepo, "get" | "list" | "update">,
    private readonly egress: ChannelEgress = {},
    private readonly log?: Pick<Logger, "info" | "warn" | "error">,
    private readonly facades: ChannelFacadeServices = {},
    /** Where native channel tools go; without it a driver that declares tools cannot start an instance. */
    private readonly tools?: ChannelToolHost,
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
      for (const [controller, owner] of this.creating) {
        if (owner === registration) controller.abort(new Error("channel driver removed"));
      }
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
    return [...this.drivers.values()].map(({ pluginId, driver, secretKinds, descriptions }) => {
      let configSchema: Record<string, unknown> | null = null;
      try {
        configSchema = z.toJSONSchema(driver.instanceConfigSchema) as Record<string, unknown>;
      } catch { /* A schema with transforms or custom checks has no JSON Schema form. */ }
      return { platform: driver.platform, pluginId, name: driver.name, description: driver.description, capabilities: driver.capabilities, configSchema, secretKinds: [...(secretKinds ?? [])], ...(descriptions ? { descriptions } : {}) };
    });
  }

  isRunning(instanceId: string): boolean {
    return this.running.has(instanceId);
  }

  /** Names of the native tools a running instance offers (empty when it is stopped). */
  toolsOf(instanceId: string): string[] {
    return [...(this.running.get(instanceId)?.toolNames ?? [])];
  }

  /** Instances that currently route a native tool, in start order. */
  toolRoutes(name: string): string[] {
    return [...(this.channelTools.get(name)?.routes.keys() ?? [])];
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
    for (const controller of this.creating.keys()) controller.abort(new Error("channel registry stopped"));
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
    const owner = inboundInstanceId(event);
    if (owner !== instanceId) throw new ChannelDriverError(`channel ${instanceId} cannot dispatch events of ${String(owner)}`);
    if (!this.running.has(instanceId)) return false;
    return this.channels.dispatch(instanceId, event);
  }

  private instancesOf(registration: DriverRegistration): ChannelInstance[] {
    return this.repo.list().filter((row) => row.pluginId === registration.pluginId && row.platform === registration.driver.platform);
  }

  private saveStatus(instanceId: string, status: Record<string, unknown>): boolean {
    try {
      // A driver's status is shown in the console and may quote a platform error (an address with a token in it).
      const json = JSON.stringify(status, (_key, value: unknown) => (typeof value === "string" ? redact(value) : value));
      if (Buffer.byteLength(json) > MAX_STATUS_BYTES) return false;
      const next = JSON.parse(json) as Record<string, unknown>;
      const now = Date.now();
      // `since` is when the instance entered this state: a driver repeating `reconnecting` on every retry keeps
      // the start of the streak (`at` moves with each report), so health can tell a blip from a channel that stays broken.
      const previous = this.repo.get(instanceId)?.status;
      const sameState = typeof next.state === "string" && previous?.state === next.state;
      const carried = sameState ? [previous?.since, previous?.at].find((value): value is number => typeof value === "number") : undefined;
      this.repo.update(instanceId, { status: { ...next, at: now, since: carried ?? now } });
      return true;
    } catch (err) {
      this.log?.warn("channel status was not saved", { instanceId, err });
      return false;
    }
  }

  /**
   * Checks and registers the native tools of a new instance. Every tool is
   * validated first (shape, `permissions.tools`, no clash with another plugin
   * or a core tool), so a refused tool leaves nothing registered. Returns the
   * undo, which is idempotent.
   */
  private bindTools(registration: DriverRegistration, base: InstanceBase, adapter: DriverAdapter): { unbind: () => void; names: string[] } {
    const declared = adapter.tools;
    if (declared === undefined) return { unbind: () => {}, names: [] };
    if (!Array.isArray(declared)) throw new ChannelDriverError(`driver ${registration.driver.platform} declared tools that are not a list`);
    if (declared.length === 0) return { unbind: () => {}, names: [] };
    const { pluginId } = registration;
    const instanceId = base.instance.id;
    const wrapped: AnyToolSpec[] = [];
    const seen = new Set<string>();
    for (const spec of declared as readonly ChannelToolSpec[]) {
      validatePluginTool(spec, pluginId);
      if (!permits("tools", registration.toolPermissions ?? [], spec.name)) throw new PluginPermissionError(pluginId, "tools", spec.name);
      if (seen.has(spec.name)) throw new ChannelDriverError(`channel ${instanceId} declares tool ${spec.name} twice`);
      seen.add(spec.name);
      const owner = this.channelTools.get(spec.name);
      if (owner && owner.pluginId !== pluginId) throw new ChannelDriverError(`tool ${spec.name} is already provided by plugin ${owner.pluginId}`);
      wrapped.push(registration.wrapTool ? registration.wrapTool(spec, base) : minimalChannelTool(spec, pluginId, base.signal));
    }
    if (!this.tools) throw new ChannelDriverError(`channel ${instanceId} declares tools, but this runtime has no tool executor`);
    const bound: string[] = [];
    const unbind = () => {
      for (const name of bound.splice(0).reverse()) this.removeRoute(name, instanceId);
    };
    try {
      for (const spec of wrapped) {
        this.addRoute(spec, pluginId, registration.driver.platform, instanceId);
        bound.push(spec.name);
      }
    } catch (err) {
      unbind();
      throw err;
    }
    this.log?.info("channel tools registered", { instanceId, tools: wrapped.map((spec) => spec.name) });
    return { unbind, names: wrapped.map((spec) => spec.name) };
  }

  private addRoute(spec: AnyToolSpec, pluginId: string, platform: string, instanceId: string): void {
    let entry = this.channelTools.get(spec.name);
    const created = !entry;
    if (!entry) {
      entry = { pluginId, platform, routes: new Map() };
      this.channelTools.set(spec.name, entry);
    }
    entry.routes.set(instanceId, spec);
    try {
      this.publish(spec.name, entry);
    } catch (err) {
      entry.routes.delete(instanceId);
      if (created) this.channelTools.delete(spec.name);
      else this.publish(spec.name, entry);
      throw err;
    }
  }

  private removeRoute(name: string, instanceId: string): void {
    const entry = this.channelTools.get(name);
    if (!entry?.routes.delete(instanceId)) return;
    if (entry.routes.size === 0) {
      entry.unregister?.();
      this.channelTools.delete(name);
      return;
    }
    this.publish(name, entry);
  }

  /** (Re)registers the dispatcher of one tool name for its current routes. */
  private publish(name: string, entry: ChannelToolEntry): void {
    entry.unregister?.();
    entry.unregister = undefined;
    const routes = [...entry.routes.values()];
    const primary = routes[0];
    if (!primary || !this.tools) return;
    const routeOf = (ctx: ToolContext) => entry.routes.get(ctx.scope.instanceId);
    const asRoute = (route: AnyToolSpec): ToolRoute => ({
      nativeChannel: true,
      description: route.description, schema: route.schema, ...(route.parameters ? { parameters: route.parameters } : {}),
      execute: (args, at) => route.execute(args, at),
    });
    const dispatcher: AnyToolSpec = {
      name,
      description: primary.description,
      schema: primary.schema,
      ...(primary.parameters ? { parameters: primary.parameters } : {}),
      // The executor's first pass uses the widest grant of all routes; `visible` then applies the route's own rules.
      anyOf: [...new Set(routes.flatMap((route) => route.anyOf))],
      scopes: [...new Set(routes.flatMap((route) => route.scopes))],
      ownerDmOnly: routes.every((route) => route.ownerDmOnly),
      phase: 3,
      group: `plugin:${entry.pluginId}`,
      visible: (ctx) => {
        const route = routeOf(ctx);
        if (!route) return false;
        if (!route.scopes.includes(ctx.scope.type)) return false;
        if (route.ownerDmOnly && !ctx.isOwnerDm) return false;
        if (!holdsTool(ctx.caller, name, route.anyOf)) return false;
        return route.visible ? route.visible(ctx) : true;
      },
      // Instances of one driver may describe a tool differently: the executor offers, parses (once) and runs the
      // route of the caller's instance, after the checks above.
      resolve: (ctx) => {
        const route = routeOf(ctx);
        return route ? asRoute(route) : null;
      },
      // The tool's schema version (DU-97) is taken over these, per conversation or across every instance.
      routes: () => new Map([...entry.routes].map(([instanceId, route]) => [instanceId, asRoute(route)])),
      async execute(args, ctx) {
        // The executor runs the resolved route; a caller that does not resolve gets the route without a second parse.
        const route = routeOf(ctx);
        if (!route) throw new ToolError(msg("channels.tool.unavailable", { name }));
        return route.execute(args, ctx);
      },
    };
    entry.unregister = this.tools.register(dispatcher);
  }

  private async reconcile(instanceId: string): Promise<void> {
    const current = this.running.get(instanceId);
    if (current) {
      this.running.delete(instanceId);
      current.unbindTools();
      current.controller.abort(new Error("channel instance stopped"));
      if (this.channels.get(instanceId) === current.core) await this.channels.remove(instanceId);
    }
    const row = this.repo.get(instanceId);
    if (!row) return;
    const registration = this.drivers.get(row.platform);
    if (!row.enabled) return void this.saveStatus(instanceId, { state: "disabled" });
    if (!registration || registration.pluginId !== row.pluginId) return void this.saveStatus(instanceId, { state: "unavailable", error: "its channel plugin is not enabled" });

    const controller = new AbortController();
    const disposed = new AbortController();
    let reported = false;
    let core: ChannelAdapter;
    let adapter: DriverAdapter;
    let stop: (() => Promise<void>) | undefined;
    let unbindTools: () => void = () => {};
    let toolNames: string[] = [];
    try {
      const config = this.parseConfig(row.platform, row.config);
      const base: InstanceBase = {
        instance: row,
        config,
        signal: controller.signal,
        disposed: disposed.signal,
        http: this.httpFor(registration, row),
        ws: this.wsFor(registration, row),
        webhookPath: channelWebhookPath(row.id),
        wsPath: channelSocketPath(row.id),
        inbound: { dispatch: (event) => controller.signal.aborted ? Promise.resolve(false) : this.dispatch(row.id, event) },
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
          if (controller.signal.aborted) return;
          if (this.saveStatus(instanceId, status)) reported = true;
        },
      };
      this.creating.set(controller, registration);
      try {
        adapter = await registration.driver.createInstance(registration.context(base));
      } finally {
        this.creating.delete(controller);
      }
      // Shutdown and driver removal may ask the same adapter to stop concurrently.
      let stopping: Promise<void> | undefined;
      stop = () => stopping ??= (async () => {
        controller.abort();
        try { await adapter.stop(); }
        finally { disposed.abort(); }
      })();
      if (controller.signal.aborted || this.drivers.get(row.platform) !== registration) {
        await stop();
        return void this.saveStatus(instanceId, { state: "unavailable" });
      }
      core = composeChannelAdapter(row.id, registration.driver, adapter, stop);
      ({ unbind: unbindTools, names: toolNames } = this.bindTools(registration, base, adapter));
      this.channels.register(core);
    } catch (err) {
      const cancelled = controller.signal.aborted;
      unbindTools();
      controller.abort(err);
      if (stop) {
        try { await stop(); }
        catch (cause) { this.log?.warn("channel rollback stop failed", { instanceId, err: cause }); }
      } else disposed.abort();
      if (cancelled) return void this.saveStatus(instanceId, { state: "unavailable" });
      this.log?.warn("channel instance was not created", { instanceId, platform: row.platform, err });
      return void this.saveStatus(instanceId, { state: "error", error: errorText(err) });
    }
    this.running.set(instanceId, { registration, adapter, core, controller, unbindTools, toolNames });
    try {
      await this.channels.start(instanceId);
      // What the driver said while it started (its account, a set-up problem) is the better status: it is kept.
      if (!reported) this.saveStatus(instanceId, { state: core.isRunning() ? "running" : "registered" });
    } catch (err) {
      // Stays registered: the console shows the failure and the operator can retry by saving the instance.
      this.saveStatus(instanceId, { state: "error", error: errorText(err) });
    }
  }
}
