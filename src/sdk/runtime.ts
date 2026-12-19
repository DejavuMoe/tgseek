/**
 * Turns an SDK plugin into a kernel `PluginDefinition` (§8.3). The plugin only
 * receives `PluginApi`; every registration goes through a Cordis
 * `ctx.effect()`, so disabling, reloading, upgrading or stopping the plugin
 * undoes it in LIFO order.
 *
 * The facade is also where permissions are enforced: a call that the plugin's
 * grant (its manifest, or its own declaration when it is compiled in) does not
 * cover throws `PluginPermissionError` and registers nothing.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { isIP } from "node:net";
import type { Context } from "cordis";
import { z } from "zod";
import type { ChannelWebSocketConstructor, InstanceBase } from "../channels/drivers";
import type { ButtonRows } from "../channels/types";
import { msg } from "../i18n";
import { AdvisoryLookupClient, GITHUB_API_BASE, GitHubReadOnlyClient, type ReadOnlyHttpClient } from "../connectors";
import type { RequestCredential } from "../connectors/http-ro";
import type { PluginKvRepo } from "../db/repo/plugin-kv";
import type { AnyPluginDefinition, PluginContributions } from "../kernel/plugin-manager";
import { runAgentLoop } from "../llm/agent-loop";
import { redact } from "../logger";
import type { PlaybookContext } from "../playbooks/types";
import { HOOK_DROPPED, HOOK_SKIPPED, type CommandInvocation } from "../plugins/hooks";
import { COMMAND_NAME_RE, isValidPluginToolName, PLATFORM_ID_RE, PLAYBOOK_ID_RE, PLUGIN_ID_RE, PROVIDER_ID_RE, RESERVED_COMMANDS, RESERVED_TOOL_PREFIXES, TOOL_NAME_RE } from "../plugins/ids";
import { effectiveRisk, hostAllowed, normalizePermissions, permits, type PermissionGrant, type PluginManifest } from "../plugins/permissions";
import { parseScopeKey } from "../scope";
import { channelConsumer, isSecretConsumerAllowed, pluginConsumer, SecretVaultError, type SecretsVault } from "../secrets/vault";
import { isInternalHostname, isPublicIp } from "../web/ssrf";
import { BUTTONS_PER_ROW, STORAGE_KEY_CHARS } from "./contract/plugin";
import { PluginHttpError, PluginPermissionError, PluginScopeError, PluginStorageError, PluginToolError } from "./errors";
import { DEFAULT_TOOL_TIMEOUT_MS, MAX_TOOL_TIMEOUT_MS, wrapPluginTool } from "./tool-wrap";
import {
  PLUGIN_SCHEMA_VERSION,
  type AnyPlugin,
  type ChannelInstanceContext,
  type ChannelSecrets,
  type PermissionDomain,
  type PluginActionContext,
  type PluginActionEvent,
  type PluginApi,
  type PluginButton,
  type PluginChat,
  type PluginCommandContext,
  type PluginCommandSpec,
  type PluginEventContext,
  type PluginHttp,
  type PluginLogger,
  type PluginMedia,
  type PluginPlaybookContext,
  type PluginRequestOptions,
  type PluginSecrets,
  type PluginSendOptions,
  type PluginStorage,
  type PluginToolSpec,
  type PluginWebSocket,
} from "./types";

export { PLAYBOOK_ID_RE, PLUGIN_ID_RE, TOOL_NAME_RE } from "../plugins/ids";
export const MIN_INTERVAL_MS = 60_000;
export { DEFAULT_TOOL_TIMEOUT_MS, MAX_TOOL_TIMEOUT_MS } from "./tool-wrap";
export const STORAGE_LIMITS = Object.freeze({ keyChars: STORAGE_KEY_CHARS, valueBytes: 64 * 1024, entries: 5_000 });
/** Longest text a plugin sends in one message; the port splits it at the platform's own limit. */
export const PLUGIN_MESSAGE_CHARS = 16_000;
/** Rows and buttons per row under one plugin message, and how long a press may take to handle. */
export const BUTTON_LIMITS = Object.freeze({ rows: 8, perRow: BUTTONS_PER_ROW, textChars: 64, dataChars: 256 });
export const ACTION_TIMEOUT_MS = 10_000;
/** How long stopping a plugin waits for work that is still running. */
export const DRAIN_TIMEOUT_MS = 5_000;
const BUTTON_ACTION_RE = /^[a-z][a-z0-9_-]{0,31}$/;
// Apply stage restrictions even to plugin-wide handles captured during setup.
const playbookStage = new AsyncLocalStorage<{ run: PlaybookContext; byOwner: boolean; dryRun?: boolean; active: boolean }>();

/** Services a plugin is mounted with; it stays pending until all exist. */
export const PLUGIN_INJECT = ["repos", "tools", "tasks", "log", "appConfig", "playbooks", "secrets", "http"];

type Vault = Pick<SecretsVault, "configured" | "resolveForPlugin"> &
  Partial<Pick<SecretsVault, "resolveForTool" | "resolveForChannel" | "list">>;

export interface PluginDefinitionOptions {
  /** The installed manifest: authoritative for risk, category and permissions. */
  manifest?: PluginManifest;
  /** `compiled` plugins are part of the binary; `installed` ones are bundles under `<DATA_DIR>/plugins`. */
  source?: "compiled" | "installed";
}

/** The permissions a plugin runs with: its manifest when installed, its own declaration when compiled in. */
export function grantOf(plugin: AnyPlugin, manifest?: PluginManifest): PermissionGrant {
  return manifest
    ? { risk: manifest.risk, permissions: manifest.permissions }
    : { risk: plugin.risk ?? "safe", permissions: normalizePermissions(plugin.permissions) };
}

/** Kernel definition for an SDK plugin; each call gets its own contribution tracking. */
export function toPluginDefinition(plugin: AnyPlugin, options: PluginDefinitionOptions = {}): AnyPluginDefinition {
  if (!PLUGIN_ID_RE.test(plugin.id)) throw new Error(`invalid plugin id: ${plugin.id}`);
  if (plugin.schemaVersion !== PLUGIN_SCHEMA_VERSION) throw new Error(`plugin ${plugin.id}: unsupported schemaVersion ${String(plugin.schemaVersion)}`);
  const { manifest } = options;
  const grant = grantOf(plugin, manifest);
  const none = (): PluginContributions => ({ tools: [], playbooks: [], channels: [], intervals: 0, commands: [], events: [], skills: [], providers: [] });
  let live = none();
  let drain: (() => Promise<void>) | undefined;
  return {
    drain: async () => { await drain?.(); },
    id: plugin.id,
    name: manifest?.name ?? plugin.name,
    description: manifest?.description ?? plugin.description,
    version: plugin.version,
    kind: "extension",
    source: options.source ?? "compiled",
    risk: effectiveRisk(grant),
    category: manifest?.category ?? plugin.category ?? "general",
    permissions: grant.permissions,
    templateIds: grant.permissions.automation.filter((entry) => entry.startsWith("playbook:")).map((entry) => entry.slice(9)),
    // Nothing a plugin ships turns itself on: the operator enables it.
    defaultEnabled: false,
    configSchema: plugin.configSchema ?? z.object({}),
    inject: grant.permissions.channel.length > 0 ? [...PLUGIN_INJECT, "channelDrivers"] : PLUGIN_INJECT,
    contributions: () => ({
      tools: [...live.tools], playbooks: [...live.playbooks], channels: [...live.channels], intervals: live.intervals,
      commands: [...live.commands], events: [...live.events], skills: [...live.skills], providers: [...live.providers],
    }),
    async apply(ctx: Context, config: unknown) {
      const mounted = none();
      const controller = new AbortController();
      const disposed = new AbortController();
      const disposers: Array<() => unknown> = [];
      const ready = Promise.withResolvers<void>();
      const pending = new Set<Promise<unknown>>();
      let active = false;
      let started = false;
      /** Events waiting for set-up to finish: each is let go of when it ends, its own wait is given up, or the mount stops. */
      const waiting = new Set<() => void>();
      const lifetime = {
        ready: ready.promise,
        disposed: disposed.signal,
        disposers,
        signal: controller.signal,
        active: () => active && !controller.signal.aborted,
        waitReady(signal: AbortSignal): Promise<boolean> {
          if (started || signal.aborted || controller.signal.aborted) return Promise.resolve(lifetime.active());
          return new Promise<boolean>((resolve) => {
            const done = () => {
              waiting.delete(done);
              signal.removeEventListener("abort", done);
              controller.signal.removeEventListener("abort", done);
              resolve(lifetime.active());
            };
            waiting.add(done);
            signal.addEventListener("abort", done, { once: true });
            controller.signal.addEventListener("abort", done, { once: true });
          });
        },
        async track<T>(work: () => Promise<T>) {
          const promise = work();
          pending.add(promise);
          try { return await promise; }
          finally { pending.delete(promise); }
        },
      };
      live = mounted;
      drain = async () => {
        controller.abort();
        // A handler that ignores its abort signal must not keep the plugin from stopping.
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.allSettled(pending),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, DRAIN_TIMEOUT_MS); }),
        ]);
        clearTimeout(timer);
      };
      // Cordis runs independent effects concurrently. Keep storage and logging until all cleanup has settled.
      ctx.effect(() => async () => {
        controller.abort();
        const results = await Promise.allSettled(disposers.reverse().map(async (dispose) => dispose()));
        disposed.abort();
        if (live === mounted) {
          live = none();
          drain = undefined;
        }
        for (const result of results) {
          if (result.status === "rejected") ctx.log.error("plugin cleanup failed", { plugin: plugin.id, err: result.reason });
        }
      }, "contributions");
      try {
        await plugin.setup(createPluginApi(ctx, plugin, grant, config, mounted, lifetime, manifest?.descriptions));
        active = true;
      } finally {
        if (!active) controller.abort();
        started = true;
        ready.resolve();
        for (const done of [...waiting]) done();
      }
    },
  };
}

// Setup can use storage, HTTP and registration before the mount is ready for events.
function requireOpen(signal: AbortSignal): void {
  if (signal.aborted) throw new PluginToolError("The plugin is not active.");
}

const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9a-z-]+$/i;
const SOCKET_RESERVED_HEADER = /^(?:host|connection|upgrade|keep-alive|te|trailer|transfer-encoding|content-length|expect|proxy-.*|sec-websocket-.*)$/i;
const MediaSocket = WebSocket as unknown as ChannelWebSocketConstructor;
// Keep host teardown independent of properties the provider can shadow on its socket.
const wsReadyState = Object.getOwnPropertyDescriptor(WebSocket.prototype, "readyState")?.get;
const wsClose = WebSocket.prototype.close;
const wsClosed = WebSocket.CLOSED;
const etAddEventListener = EventTarget.prototype.addEventListener;
const etRemoveEventListener = EventTarget.prototype.removeEventListener;

function createMediaWebSocket(
  pluginId: string, hosts: readonly string[], http: ReadOnlyHttpClient, sockets: Set<WebSocket>, signal: AbortSignal,
): PluginWebSocket {
  return {
    connect(raw, options) {
      const url = URL.parse(raw);
      if (url?.protocol !== "wss:" || url.username || url.password) throw new PluginToolError("Expected a wss: URL without credentials.");
      if (!hostAllowed(hosts, url.hostname)) throw new PluginPermissionError(pluginId, "network", url.hostname);
      // shortcut: synchronous connect checks names and literals, use an async transport for DNS pinning.
      const host = url.hostname.replace(/^\[|\]$/g, "");
      if (isInternalHostname(host) || (isIP(host) && !isPublicIp(host))) throw new PluginToolError("Expected a public WebSocket host.");

      const headers: Record<string, string> = Object.create(null);
      for (const [name, value] of Object.entries(options?.headers ?? {})) {
        if (!HTTP_TOKEN.test(name) || typeof value !== "string" || /[\x00-\x1f\x7f]/.test(value)) throw new PluginToolError("Invalid WebSocket header.");
        if (!SOCKET_RESERVED_HEADER.test(name)) headers[name] = value;
      }
      const requested = options?.protocols;
      const protocols = requested === undefined ? undefined : typeof requested === "string" ? [requested] : [...requested];
      if (protocols?.some((protocol) => typeof protocol !== "string" || !HTTP_TOKEN.test(protocol))) {
        throw new PluginToolError("Invalid WebSocket protocol.");
      }

      if (signal.aborted) throw new PluginToolError("The media request has ended.");
      if (sockets.size >= 4) throw new PluginToolError("A plugin may open at most four media WebSockets.");
      const { proxy, unavailable, directAccess } = http.mediaSocketRoute();
      if (unavailable) throw new PluginToolError("Network proxy is unavailable.");
      if (!proxy && directAccess === "none") throw new PluginToolError(msg("connectors.http.directBlocked"));
      let socket: WebSocket;
      try {
        socket = new MediaSocket(url.href, { headers, protocols, proxy });
      } catch {
        throw new PluginToolError("Could not open the media WebSocket.");
      }
      sockets.add(socket);
      const native: boolean = socket instanceof MediaSocket;
      const add = native ? etAddEventListener : socket.addEventListener;
      const remove = native ? etRemoveEventListener : socket.removeEventListener;
      const stop = () => {
        try {
          if (native) wsClose.call(socket);
          else socket.close();
        } catch { /* One failed close must not interrupt teardown of the other sockets. */ }
      };
      const release = (event: Event) => {
        if (native) {
          if (!event.isTrusted) return;
          if (wsReadyState ? wsReadyState.call(socket) !== wsClosed : event.type !== "close") return;
        } else if (socket.readyState !== wsClosed) return;
        sockets.delete(socket);
        etRemoveEventListener.call(signal, "abort", stop);
        remove.call(socket, "close", release);
        remove.call(socket, "error", release);
      };
      etAddEventListener.call(signal, "abort", stop, { once: true });
      add.call(socket, "close", release);
      add.call(socket, "error", release);
      return socket;
    },
  };
}

function pluginLog(log: PluginLogger, signal: AbortSignal): PluginLogger {
  return {
    debug(message, fields) { if (!signal.aborted) log.debug(message, fields); },
    info(message, fields) { if (!signal.aborted) log.info(message, fields); },
    warn(message, fields) { if (!signal.aborted) log.warn(message, fields); },
    error(message, fields) { if (!signal.aborted) log.error(message, fields); },
  };
}

interface MountLifetime {
  ready: Promise<void>;
  disposed: AbortSignal;
  disposers: Array<() => unknown>;
  signal: AbortSignal;
  active(): boolean;
  /** Resolves when set-up has finished (whether the mount is active then) or `signal` aborts (whether it is active now). */
  waitReady(signal: AbortSignal): Promise<boolean>;
  track<T>(work: () => Promise<T>): Promise<T>;
}

/**
 * `descriptions`: the manifest's description in other languages, shown beside a channel driver it registers; only
 * for a plugin of one platform, since a plugin-wide text would read wrong beside each of several drivers.
 */
function createPluginApi(
  ctx: Context, plugin: AnyPlugin, grant: PermissionGrant, config: unknown, contributions: PluginContributions, lifetime: MountLifetime,
  descriptions?: PluginManifest["descriptions"],
): PluginApi {
  const pluginId = plugin.id;
  const log = pluginLog(ctx.log.child({ plugin: pluginId }), lifetime.disposed);
  const allow = (domain: PermissionDomain, entry: string) => {
    if (!permits(domain, grant.permissions[domain], entry)) throw new PluginPermissionError(pluginId, domain, entry);
  };
  const storageFor = (scopeKey: string, scope: "plugin" | "chat", signal = scope === "plugin" ? lifetime.disposed : lifetime.signal) =>
    createStorage(ctx.repos.pluginKv, pluginId, scopeKey, signal, () => {
      allow("storage", scope);
      // A handle kept from an earlier call stops working once the plugin is switched off in that conversation.
      if (scope === "chat" && !enabledIn(scopeKey)) throw new PluginScopeError(pluginId, scopeKey);
    });
  const httpFor = (byOwner: boolean, toolName?: string, signal = lifetime.signal) =>
    createHttp({ client: ctx.http, vault: ctx.secrets, pluginId, byOwner, toolName, grant, signal });

  // Everything below reaches a conversation, the model or memory through the host (`src/plugins/host.ts`).
  const host = optionalService(ctx, "pluginHost");
  const missing = (what: string) => new Error(`plugin ${pluginId}: ${what} is not available in this runtime`);
  /** A kernel without the host (a minimal test kernel) has no per-conversation switch. */
  const enabledIn = (scopeKey: string): boolean => !lifetime.signal.aborted && (!host || host.scopes.isEnabled(pluginId, scopeKey));
  /** A plugin tool may never take a name of a core tool family (`RESERVED_TOOL_PREFIXES`, SDK 2.6.0). */
  const checkToolName = (name: unknown, what: string): void => {
    if (typeof name !== "string" || !isValidPluginToolName(name)) {
      const reserved = typeof name === "string" ? RESERVED_TOOL_PREFIXES.find((prefix) => name.startsWith(prefix)) : undefined;
      throw new Error(`plugin ${pluginId}: ${what} ${String(name)}: ${reserved ? `the prefix ${reserved} is reserved for core tools` : "invalid name"}`);
    }
  };
  const mediaSockets = new Set<WebSocket>();
  /**
   * A speech, transcription or image backend (DU-31), registered the way a search backend is: the permission
   * `provider:<kind>`, the plugin's read-only HTTP as the operator's choice, its conversation switch, its lifetime.
   * The core checks, meters and records each call (`MultimodalClient`); nothing it returns is trusted here.
   */
  const mediaProvider = (kind: "tts" | "stt" | "image", provider: unknown): void => {
    requireOpen(lifetime.signal);
    allow("automation", `provider:${kind}`);
    if (!host?.media) throw missing(`the ${kind} provider registry`);
    const method = kind === "tts" ? "synthesize" : kind === "stt" ? "transcribe" : "generate";
    const backend = provider as { id?: unknown; name?: unknown; voices?: unknown } & Record<string, unknown>;
    if (typeof backend?.name !== "string" || !backend.name.trim() || typeof backend[method] !== "function") {
      throw new Error(`plugin ${pluginId}: a ${kind} provider needs a name and a ${method} function`);
    }
    if (backend.id !== undefined && (typeof backend.id !== "string" || !PROVIDER_ID_RE.test(backend.id))) {
      throw new Error(`plugin ${pluginId}: invalid ${kind} provider id ${String(backend.id)}`);
    }
    let voices: string[] | undefined;
    if (kind === "tts" && backend.voices !== undefined) {
      if (!Array.isArray(backend.voices) || backend.voices.length > 200 || backend.voices.some((voice) => typeof voice !== "string" || !voice.trim() || voice.length > 80)) {
        throw new Error(`plugin ${pluginId}: a tts provider lists at most 200 voices of 1 to 80 characters`);
      }
      voices = [...new Set(backend.voices.map((voice: string) => voice.trim()))];
    }
    const run = backend[method] as (request: unknown, context: { http: PluginHttp; ws: PluginWebSocket; signal: AbortSignal }) => Promise<unknown>;
    const media = host.media;
    ctx.effect(() => media.register(kind, pluginId, {
      id: typeof backend.id === "string" ? backend.id : "default",
      name: oneLine(backend.name as string, 60),
      ...(voices ? { voices } : {}),
      enabledIn,
      call: (request: unknown, signal: AbortSignal) => {
        if (!lifetime.active()) throw new PluginToolError(`The ${kind} plugin is not active.`);
        return lifetime.track(async () => {
          const finished = new AbortController();
          const requestSignal = AbortSignal.any([signal, lifetime.signal, finished.signal]);
          const ws = createMediaWebSocket(pluginId, grant.permissions.network, ctx.http, mediaSockets, requestSignal);
          try {
            return await run.call(provider, { ...(request as object) }, { http: httpFor(true, undefined, requestSignal), ws, signal: requestSignal });
          } finally {
            finished.abort();
          }
        });
      },
    }), `provider:${kind}`);
    contributions.providers.push(kind);
  };
  const conversation = (scopeKey: string) => {
    const scope = typeof scopeKey === "string" ? parseScopeKey(scopeKey) : null;
    if (!scope) throw new PluginToolError(`Invalid scopeKey: ${String(scopeKey)}`);
    return scope;
  };
  /** A conversation the plugin may read from or write to; anything else throws. */
  const reachable = (scopeKey: string) => {
    conversation(scopeKey);
    if (!enabledIn(scopeKey)) throw new PluginScopeError(pluginId, scopeKey);
  };
  const chatOf = (scopeKey: string): PluginChat => {
    const scope = conversation(scopeKey);
    return { scopeKey, type: scope.type, instanceId: scope.instanceId, chatId: scope.chatId, title: ctx.repos.settings?.getChat(scopeKey)?.title ?? "" };
  };
  if (host) ctx.effect(() => host.scopes.declare(pluginId, grant.permissions), "plugin:scopes");

  /** Buttons under a message: a link, or a token of this plugin's own action kind bound to the conversation. */
  const buttonsFor = (scopeKey: string, rows: PluginButton[][] | undefined): ButtonRows | undefined => {
    if (rows === undefined) return undefined;
    if (!Array.isArray(rows) || rows.length > BUTTON_LIMITS.rows || rows.some((row) => !Array.isArray(row) || row.length === 0 || row.length > BUTTON_LIMITS.perRow)) {
      throw new PluginToolError(`A message takes at most ${BUTTON_LIMITS.rows} rows of ${BUTTON_LIMITS.perRow} buttons.`);
    }
    return rows.map((row) => row.map((button) => {
      const text = typeof button?.text === "string" ? button.text.trim().slice(0, BUTTON_LIMITS.textChars) : "";
      if (!text) throw new PluginToolError("A button needs a text.");
      if (button.url !== undefined) {
        const url = typeof button.url === "string" ? URL.parse(button.url) : null;
        if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) throw new PluginToolError("A button link must be an http(s) address.");
        return { text, url: url.href };
      }
      if (typeof button.action !== "string" || !BUTTON_ACTION_RE.test(button.action)) throw new PluginToolError("A button needs a url or an action such as \"confirm\".");
      const data = button.data ?? "";
      if (typeof data !== "string" || data.length > BUTTON_LIMITS.dataChars) throw new PluginToolError(`Button data is limited to ${BUTTON_LIMITS.dataChars} characters.`);
      if (!host?.actions) throw missing("buttons");
      const onlyFor = typeof button.onlyFor === "string" && button.onlyFor ? button.onlyFor : undefined;
      return {
        text,
        data: host.actions.issue({ kind: `plugin:${pluginId}`, scopeKey, requiredCaps: ["chat"], allowedUserId: onlyFor, payload: { a: button.action, d: data } }),
      };
    }));
  };
  /** Sends scrubbed Markdown to a conversation the plugin is switched on in. Never recorded as chat history. */
  const send = async (scopeKey: string, markdown: string, options: PluginSendOptions = {}): Promise<boolean> => {
    conversation(scopeKey);
    const text = typeof markdown === "string" ? markdown.trim() : "";
    if (!text || !lifetime.active() || !enabledIn(scopeKey)) return false;
    const port = host?.port ?? optionalService(ctx, "actionPort");
    if (!port) return false;
    const buttons = buttonsFor(scopeKey, options.buttons);
    const sent = await lifetime.track(() => port.sendRichMarkdown(scopeKey, text.slice(0, PLUGIN_MESSAGE_CHARS), {
      record: false,
      ...(typeof options.replyTo === "string" && options.replyTo ? { replyTo: options.replyTo } : {}),
      ...(typeof options.threadId === "string" && options.threadId ? { threadId: options.threadId } : {}),
      ...(options.silent ? { silent: true } : {}),
      ...(buttons ? { buttons } : {}),
    }));
    return sent.length > 0;
  };
  const sendMedia = async (scopeKey: string, media: PluginMedia, options: Omit<PluginSendOptions, "buttons"> = {}): Promise<boolean> => {
    conversation(scopeKey);
    if (!lifetime.active() || !enabledIn(scopeKey)) return false;
    const port = host?.port;
    if (!port) return false;
    if (!media || !(media.bytes instanceof Uint8Array) || typeof media.filename !== "string") throw new PluginToolError("Media needs bytes and a file name.");
    await lifetime.track(() => port.sendMedia(scopeKey, {
      kind: media.kind, bytes: media.bytes, filename: media.filename,
      ...(media.mime ? { mime: media.mime } : {}),
      ...(media.caption ? { caption: media.caption.slice(0, 1_000) } : {}),
    }, {
      record: false,
      ...(typeof options.replyTo === "string" && options.replyTo ? { replyTo: options.replyTo } : {}),
      ...(typeof options.threadId === "string" && options.threadId ? { threadId: options.threadId } : {}),
      ...(options.silent ? { silent: true } : {}),
    }));
    return true;
  };
  /**
   * What a handler may do where its event came from. A command or a button
   * press is the caller's own request, so its reply is free; a reader of
   * messages, joins or reactions speaks only with the `notify` permission.
   */
  const eventContext = (target: PluginChat, signal: AbortSignal, at: { free: boolean; replyTo?: string; threadId?: string }): PluginEventContext => {
    const defaults = { ...(at.replyTo ? { replyTo: at.replyTo } : {}), ...(at.threadId ? { threadId: at.threadId } : {}) };
    // The destination is fixed here: a handler that changes its context does not move its reply elsewhere.
    const chat = Object.freeze({ ...target });
    const scopeKey = chat.scopeKey;
    return {
      chat,
      reply(markdown, options) {
        if (!at.free) allow("automation", "notify");
        return send(scopeKey, markdown, { ...defaults, ...options });
      },
      replyMedia(media, options) {
        if (!at.free) allow("automation", "notify");
        return sendMedia(scopeKey, media, { ...defaults, ...options });
      },
      storage: storageFor(scopeKey, "chat"),
      signal,
    };
  };
  /** Runs a handler with a time limit; the signal it got aborts when the time is up. */
  const bounded = async (ms: number, what: string, work: (signal: AbortSignal) => unknown): Promise<void> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(new Error("timeout"));
        reject(new PluginToolError(`${what} did not finish within ${Math.round(ms / 1000)} seconds and was stopped.`));
      }, ms);
    });
    try {
      await lifetime.track(() => Promise.race([Promise.resolve().then(() => {
        requireOpen(lifetime.signal);
        return work(AbortSignal.any([controller.signal, lifetime.signal]));
      }), timeout]));
    } finally {
      clearTimeout(timer);
    }
  };

  // Presses of this plugin's buttons. The kind is registered even without a handler, so a token stays valid across a reload.
  const actionHandlers: Array<(event: PluginActionEvent, context: PluginActionContext) => unknown> = [];
  if (host?.actions) {
    const { actions } = host;
    ctx.effect(() => actions.registerKind<{ a?: unknown; d?: unknown }>(`plugin:${pluginId}`, async (press) => {
      const scopeKey = press.scope.key;
      if (!lifetime.active() || !enabledIn(scopeKey) || actionHandlers.length === 0) return;
      const event: PluginActionEvent = {
        action: typeof press.payload?.a === "string" ? press.payload.a : "",
        data: typeof press.payload?.d === "string" ? press.payload.d : "",
        scopeKey,
        user: { id: press.fromId, name: press.fromName ?? "" },
        ...(press.messageId ? { messageId: press.messageId } : {}),
      };
      await bounded(ACTION_TIMEOUT_MS, "The button", async (signal) => {
        const context: PluginActionContext = {
          ...eventContext(chatOf(scopeKey), signal, { free: true }),
          async edit(markdown, options = {}) {
            const text = typeof markdown === "string" ? markdown.trim() : "";
            if (!text || !press.messageId || !host.port || !lifetime.active() || !enabledIn(scopeKey)) return false;
            const buttons = buttonsFor(scopeKey, options.buttons);
            try {
              await host.port.editRichMarkdown(scopeKey, press.messageId, text.slice(0, PLUGIN_MESSAGE_CHARS), { buttons: buttons ?? [] });
              return true;
            } catch (err) {
              log.debug("editing a plugin message failed", { scopeKey, err });
              return false;
            }
          },
        };
        for (const handler of actionHandlers) {
          if (signal.aborted) break;
          await handler(event, context);
        }
      });
    }), "plugin:actions");
  }

  return {
    id: pluginId,
    config,
    timeZone: ctx.appConfig.timeZone,
    log,
    storage: storageFor("", "plugin"),
    http: httpFor(true),
    secrets: createSecrets(ctx.secrets, pluginConsumer(pluginId), grant, lifetime.signal),
    webhookPath: `/webhooks/plugin/${pluginId}`,
    notify: {
      async sendMarkdown(scopeKey, markdown, options) {
        allow("automation", "notify");
        return await send(scopeKey, markdown, options);
      },
      async sendMedia(scopeKey, media, options) {
        allow("automation", "notify");
        return await sendMedia(scopeKey, media, options);
      },
    },
    goals: {
      emitWebhook(tag, context) {
        allow("automation", "webhook");
        const cleanTag = typeof tag === "string" ? tag.trim().slice(0, 120) : "";
        if (!cleanTag || !lifetime.active()) return 0;
        const cleanContext = typeof context === "string" ? context.slice(0, 4_000) : "";
        return ctx.goals?.onWebhook(cleanTag, cleanContext) ?? 0;
      },
    },

    conversations: {
      isEnabled: (scopeKey) => typeof scopeKey === "string" && parseScopeKey(scopeKey) !== null && enabledIn(scopeKey),
      list() {
        requireOpen(lifetime.signal);
        const chats = ctx.repos.settings?.listChats() ?? [];
        return chats.map((chat) => chat.scopeKey).filter((scopeKey) => enabledIn(scopeKey));
      },
    },
    llm: {
      async generate(request) {
        allow("automation", "llm");
        if (!lifetime.active()) throw new PluginToolError("The plugin is not active.");
        if (!host?.llm) throw missing("the model");
        if (request?.scopeKey !== undefined) reachable(request.scopeKey);
        const gateway = host.llm;
        const scopeKey = request?.scopeKey;
        // Asked again when the call starts: it may have waited behind others of this plugin.
        const stillAllowed = () => lifetime.active() && (scopeKey === undefined || enabledIn(scopeKey));
        return await lifetime.track(() => gateway.generate(pluginId, request, lifetime.signal, stillAllowed));
      },
      budget() {
        allow("automation", "llm");
        requireOpen(lifetime.signal);
        if (!host?.llm) throw missing("the model");
        return host.llm.budget(pluginId);
      },
    },
    history: {
      recent(scopeKey, limit = 20) {
        allow("storage", "chat-history");
        if (!lifetime.active()) throw new PluginToolError("The plugin is not active.");
        if (!host?.history) throw missing("chat history");
        reachable(scopeKey);
        return host.history(scopeKey, limit);
      },
    },
    memory: {
      async search(scopeKey, query, options = {}) {
        allow("storage", "memory");
        if (!lifetime.active()) throw new PluginToolError("The plugin is not active.");
        if (!host?.memory) throw missing("memory");
        reachable(scopeKey);
        const memory = host.memory;
        return await lifetime.track(() => memory.search(scopeKey, query, options.limit ?? 5));
      },
      async save(scopeKey, fact, options = {}) {
        allow("storage", "memory");
        if (!lifetime.active()) return { status: "refused", reason: "the plugin is not active" };
        if (!host?.memory) throw missing("memory");
        reachable(scopeKey);
        const memory = host.memory;
        return await lifetime.track(() => memory.save(pluginId, scopeKey, fact, options));
      },
    },
    learning: {
      signal(signal) {
        allow("automation", "learning-signal");
        if (!signal || typeof signal.scopeKey !== "string" || (signal.outcome !== "success" && signal.outcome !== "failure")) return false;
        conversation(signal.scopeKey);
        if (!host?.learning || !lifetime.active() || !enabledIn(signal.scopeKey)) return false;
        return host.learning.onPluginSignal({
          pluginId, scopeKey: signal.scopeKey, outcome: signal.outcome,
          ...(typeof signal.turnId === "string" ? { turnId: signal.turnId } : {}),
          ...(typeof signal.messageId === "string" ? { messageId: signal.messageId } : {}),
          ...(typeof signal.note === "string" ? { note: signal.note } : {}),
        });
      },
    },

    command(spec) {
      requireOpen(lifetime.signal);
      const name = typeof spec?.name === "string" ? spec.name : "";
      const where = `plugin ${pluginId}: command /${name || String(spec?.name)}`;
      if (!COMMAND_NAME_RE.test(name) || RESERVED_COMMANDS.includes(name)) throw new Error(`${where}: invalid or reserved name`);
      allow("automation", `command:${name}`);
      if (!host) throw missing("commands");
      validateCommand(spec, where);
      const timeoutMs = Math.min(Math.max(spec.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS, 1_000), MAX_TOOL_TIMEOUT_MS);
      const run = async (call: CommandInvocation): Promise<void> => {
        if (!lifetime.active() || !enabledIn(call.scope.key)) throw new PluginToolError(`/${name} is currently unavailable.`);
        const chat: PluginChat = { scopeKey: call.scope.key, type: call.scope.type, instanceId: call.scope.instanceId, chatId: call.scope.chatId, title: call.chatTitle };
        await bounded(timeoutMs, `/${name}`, (signal) => {
          const context: PluginCommandContext = {
            ...eventContext(chat, signal, { free: true, replyTo: call.messageId, threadId: call.threadId }),
            command: call.command,
            args: call.args,
            caller: { id: call.caller.id, name: call.caller.name, isOwner: call.caller.isOwner, capabilities: [...call.caller.caps] },
            isOwnerDm: call.isOwnerDm,
            messageId: call.messageId,
            ...(call.threadId ? { threadId: call.threadId } : {}),
            http: httpFor(call.caller.isOwner),
          };
          return spec.handler(context);
        });
      };
      ctx.effect(() => host.hooks.registerCommand({
        pluginId,
        name,
        description: oneLine(spec.description, 100),
        ...(spec.descriptions ? { descriptions: Object.fromEntries(Object.entries(spec.descriptions).filter(([, text]) => typeof text === "string" && text.trim()).map(([locale, text]) => [locale, oneLine(text!, 100)])) } : {}),
        ...(typeof spec.usage === "string" && spec.usage.trim() ? { usage: oneLine(spec.usage, 60) } : {}),
        anyOf: [...spec.anyOf],
        scopes: [...(spec.scopes ?? (["chat", "dm"] as const))],
        ownerDmOnly: Boolean(spec.ownerDmOnly) || spec.anyOf.includes("system"),
        run,
      }), `command:${name}`);
      contributions.commands.push(name);
    },

    on(event: string, handler: (...args: never[]) => unknown) {
      requireOpen(lifetime.signal);
      if (typeof handler !== "function") throw new Error(`plugin ${pluginId}: on("${event}") needs a handler`);
      const handle = handler as (event: unknown, context: unknown) => unknown;
      if (event === "action") {
        if (!host?.actions) throw missing("buttons");
        actionHandlers.push(handle);
        ctx.effect(() => () => {
          const at = actionHandlers.indexOf(handle);
          if (at >= 0) actionHandlers.splice(at, 1);
        }, "plugin:on:action");
      } else if (event === "message" || event === "member" || event === "reaction") {
        allow("automation", event === "message" ? "observe:message" : `event:${event}`);
        if (!host) throw missing("events");
        ctx.effect(() => host.hooks.on(event, pluginId, async (payload, signal) => {
          // Checked again right before the handler: the mount may have stopped, or the conversation been switched off.
          if (!lifetime.active()) return HOOK_DROPPED;
          if (!enabledIn(payload.scopeKey)) return HOOK_SKIPPED;
          const threadId = event === "message" ? (payload as { threadId?: string }).threadId : undefined;
          const context = eventContext(chatOf(payload.scopeKey), AbortSignal.any([signal, lifetime.signal]), { free: false, ...(threadId ? { threadId } : {}) });
          await lifetime.track(async () => handle(payload, context));
        }, (signal) => {
          // Subscribed during set-up: an event may arrive before set-up finished. The hooks bound this wait by the
          // event's deadline and count an event this mount never takes (set-up failed, or the mount was stopped) as dropped.
          if (lifetime.active()) return true;
          return lifetime.waitReady(signal);
        }), `plugin:on:${event}`);
      } else {
        throw new Error(`plugin ${pluginId}: unknown event ${String(event)}`);
      }
      if (!contributions.events.includes(event)) contributions.events.push(event);
    },

    skill(spec) {
      requireOpen(lifetime.signal);
      allow("automation", "skills");
      if (!host?.skills) throw missing("skills");
      const skills = host.skills;
      ctx.effect(() => skills.registerPluginSkill(pluginId, spec, enabledIn), `plugin:skill:${String(spec?.id)}`);
      contributions.skills.push(`${pluginId}-${spec.id}`);
    },

    provide(kind: string, provider: unknown) {
      requireOpen(lifetime.signal);
      if (kind === "search") {
        allow("automation", "provider:search");
        if (!host?.search) throw missing("web search");
        const backend = provider as { name?: unknown; search?: unknown };
        if (typeof backend?.name !== "string" || !backend.name.trim() || typeof backend.search !== "function") {
          throw new Error(`plugin ${pluginId}: a search provider needs a name and a search function`);
        }
        const search = backend.search as (query: unknown, context: { http: PluginHttp; signal: AbortSignal }) => Promise<never[]>;
        const registry = host.search;
        ctx.effect(() => registry.registerProvider(pluginId, {
          name: oneLine(backend.name as string, 60),
          enabledIn,
          search: (query, signal) => {
            if (!lifetime.active()) throw new PluginToolError("The search plugin is not active.");
            // The operator chose this plugin as the search backend: it uses the credentials released to it.
            return lifetime.track(() => search({ ...query }, { http: httpFor(true), signal: AbortSignal.any([signal, lifetime.signal]) }));
          },
        }), "provider:search");
        contributions.providers.push("search");
      } else if (kind === "kb-importer") {
        allow("automation", "provider:kb-import");
        if (!host?.kbImporters) throw missing("knowledge-base import");
        const importer = provider as { id?: unknown; name?: unknown; description?: unknown; sourceSchema?: z.ZodType; fetch?: unknown };
        if (typeof importer?.fetch !== "function") throw new Error(`plugin ${pluginId}: a knowledge-base importer needs a fetch function`);
        const fetch = importer.fetch as (source: unknown, context: unknown) => Promise<never>;
        const registry = host.kbImporters;
        ctx.effect(() => registry.registerImporter({
          pluginId,
          id: importer.id as string,
          name: importer.name as string,
          ...(typeof importer.description === "string" ? { description: importer.description } : {}),
          sourceSchema: importer.sourceSchema as z.ZodType,
          fetch: (config, run) => {
            if (!lifetime.active()) throw new PluginToolError("The import plugin is not active.");
            return lifetime.track(() => fetch(config, {
              http: httpFor(true),
              signal: AbortSignal.any([run.signal, lifetime.signal]),
              storage: storageFor("", "plugin"),
              previous: run.previous,
              log,
            }));
          },
        }), `provider:kb-importer:${String(importer.id)}`);
        contributions.providers.push(`kb-importer:${String(importer.id)}`);
      } else if (kind === "tts" || kind === "stt" || kind === "image") {
        mediaProvider(kind, provider);
      } else {
        throw new Error(`plugin ${pluginId}: unknown provider kind ${String(kind)}`);
      }
    },

    ttsProvider(provider) {
      mediaProvider("tts", provider);
    },
    sttProvider(provider) {
      mediaProvider("stt", provider);
    },
    imageProvider(provider) {
      mediaProvider("image", provider);
    },

    webhook(handler) {
      requireOpen(lifetime.signal);
      allow("automation", "webhook");
      if (typeof handler !== "function") throw new Error(`plugin ${pluginId}: webhook handler must be a function`);
      const registry = ctx.pluginWebhooks;
      if (!registry) throw new Error(`plugin ${pluginId}: plugin webhooks are not available in this runtime`);
      ctx.effect(
        () => registry.register(pluginId, async (req) => {
          if (!lifetime.active()) return Response.json({ error: "Plugin is not active" }, { status: 503 });
          return await lifetime.track(async () => await handler(req));
        }),
        "plugin:webhook",
      );
    },

    tool(spec) {
      requireOpen(lifetime.signal);
      if (typeof spec?.name !== "string") throw new Error(`plugin ${pluginId}: a tool needs a name`);
      checkToolName(spec.name, "tool");
      allow("tools", spec.name);
      const internal = wrapPluginTool(spec as PluginToolSpec, pluginId, { ...lifetime, enabledIn }, { storageFor: (scopeKey) => storageFor(scopeKey, "chat"), httpFor });
      ctx.tools.registerOn(ctx, internal);
      contributions.tools.push(internal.name);
    },

    playbook(def) {
      requireOpen(lifetime.signal);
      if (typeof def?.id !== "string" || !PLAYBOOK_ID_RE.test(def.id)) throw new Error(`plugin ${pluginId}: invalid playbook id ${String(def?.id)}`);
      allow("automation", `playbook:${def.id}`);
      const scoped = <P>(run: PlaybookContext<P>, analyze: boolean): PluginPlaybookContext<P> => {
        const requireRun = () => {
          requireOpen(lifetime.signal);
          const stage = playbookStage.getStore();
          if (!stage?.active || stage.run !== run) throw new PluginToolError("Playbook run has ended");
        };
        const signal = combineSignals(lifetime.signal, run.signal);
        let used = false;
        return {
          params: run.params, byOwner: run.byOwner, now: run.now, signal, timeZone: run.timeZone,
          lastSuccessfulRunAt: run.lastSuccessfulRunAt,
          addGap(gap) { requireRun(); run.addGap(gap); },
          storage: storageFor(run.job.scopeKey, "chat"),
          http: createHttp({ client: run.http, vault: run.vault, pluginId, byOwner: run.byOwner, grant, signal }),
          instructionPrompt: run.job.instructionPrompt,
          analysis: async ({ messages, tools, maxIterations = 1 }) => {
            requireRun();
            if (!analyze || used || !Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > 15)
              throw new PluginToolError("Invalid playbook analysis request");
            used = true;
            const { text, hitIterationLimit } = await runAgentLoop(run.llm, { slot: "planner", purpose: "job", scopeKey: run.job.scopeKey, sessionKey: `playbook:${run.job.id}`,
              messages, tools, maxIterations, signal, log: run.log });
            return { text, hitIterationLimit };
          },
          githubReaders: ({ secretName, apiBase = GITHUB_API_BASE, osvApiBase, nvdApiBase, kevUrl }) => {
            requireRun();
            const base = new URL(apiBase).href.replace(/\/+$/, "");
            const checked = <T extends { url: string; signal?: AbortSignal }>(input: T): T => {
              requireRun();
              allow("network", new URL(input.url).hostname);
              return { ...input, signal: combineSignals(signal, input.signal) };
            };
            const http: Pick<ReadOnlyHttpClient, "paginateRest" | "requestJson"> = {
              requestJson: (input) => run.http.requestJson(checked(input)),
              paginateRest: (input) => run.http.paginateRest(checked(input)),
            };
            let token: string | undefined;
            if (secretName) {
              if (!run.byOwner) throw new PluginToolError("Only the owner may bind credentials");
              if (!run.vault?.configured) throw new PluginToolError("Secrets vault is unavailable");
              const resolved = run.vault.resolveForPlugin(secretName, pluginId, { url: base, header: "authorization" });
              allow("secrets", resolved.kind);
              token = resolved.value;
            }
            return {
              github: new GitHubReadOnlyClient(http, { token, apiBase: base, byOwner: run.byOwner }),
              advisory: new AdvisoryLookupClient(http, { githubToken: token, githubApiBase: base, osvApiBase, nvdApiBase, kevUrl, byOwner: run.byOwner }),
            };
          },
        };
      };
      const stage = async <P, R>(run: PlaybookContext<P>, fn: (ctx: PluginPlaybookContext<P>) => R | Promise<R>, analyze = false): Promise<R> => {
        requireOpen(lifetime.signal);
        const stage = { run, byOwner: run.byOwner, dryRun: run.dryRun, active: true };
        try { return await playbookStage.run(stage, () => fn(scoped(run, analyze))); }
        finally { stage.active = false; }
      };
      ctx.effect(() => ctx.playbooks.register({
        ...def, secretConsumer: pluginConsumer(pluginId),
        collect: (run, prev) => stage(run, (ctx) => def.collect(ctx, prev)),
        analyze: def.analyze && ((run, collected, prev) => stage(run, (ctx) => def.analyze!(ctx, collected, prev), true)),
        render: (run, input) => stage(run, (ctx) => def.render(ctx, input)),
      }, pluginId), `playbook:${def.id}`);
      contributions.playbooks.push(def.id);
    },

    channel(driver) {
      requireOpen(lifetime.signal);
      if (typeof driver?.platform !== "string" || !PLATFORM_ID_RE.test(driver.platform)) {
        throw new Error(`plugin ${pluginId}: invalid channel platform ${String(driver?.platform)}`);
      }
      allow("channel", driver.platform);
      if (typeof driver.createInstance !== "function" || typeof driver.instanceConfigSchema?.safeParse !== "function") {
        throw new Error(`plugin ${pluginId}: channel driver ${driver.platform} needs createInstance and instanceConfigSchema`);
      }
      const registry = ctx.channelDrivers;
      if (!registry) throw new Error(`plugin ${pluginId}: channel drivers are not available in this runtime`);
      lifetime.disposers.push(registry.register({
        pluginId,
        driver,
        hosts: grant.permissions.network,
        secretKinds: grant.permissions.secrets,
        ...(descriptions && grant.permissions.channel.length === 1 ? { descriptions } : {}),
        toolPermissions: grant.permissions.tools,
        context: (base) => createInstanceContext(ctx, pluginId, grant, base, lifetime),
        // A channel tool lives as long as both the plugin and its instance.
        wrapTool: (spec, base) => {
          checkToolName(spec?.name, `channel ${driver.platform} tool`);
          const signal = combineSignals(lifetime.signal, base.signal);
          return wrapPluginTool(spec, pluginId, {
            signal, active: () => lifetime.active() && !signal.aborted, track: lifetime.track, enabledIn,
          }, {
            storageFor: (scopeKey) => storageFor(scopeKey, "chat", signal),
            httpFor: (owner, name) => httpFor(owner, name, signal),
          });
        },
      }));
      contributions.channels.push(driver.platform);
    },

    every(ms, fn, options = {}) {
      requireOpen(lifetime.signal);
      allow("automation", "interval");
      if (!Number.isFinite(ms) || ms < MIN_INTERVAL_MS) {
        throw new Error(`plugin ${pluginId}: every() needs at least ${MIN_INTERVAL_MS} ms`);
      }
      ctx.effect(() => {
        let running = false;
        const tick = () => {
          if (running || !lifetime.active()) return;
          running = true;
          const started = ctx.tasks.spawn(
            async () => {
              try {
                if (lifetime.active()) await lifetime.track(async () => fn(lifetime.signal));
              } finally {
                running = false;
              }
            },
            (err) => log.error("plugin interval failed", { err }),
          );
          if (!started) running = false;
        };
        let timer: ReturnType<typeof setInterval> | undefined;
        void lifetime.ready.then(() => {
          if (!lifetime.active()) return;
          timer = setInterval(tick, ms);
          if (options.immediate) tick();
        });
        return () => {
          clearInterval(timer);
        };
      }, "plugin:every");
      contributions.intervals++;
    },

    onDispose(fn) {
      requireOpen(lifetime.signal);
      lifetime.disposers.push(fn);
    },
  };
}

/** A kernel service that may not be provided at all (a minimal kernel): Cordis throws on such a read. */
function optionalService<K extends "pluginHost" | "actionPort">(ctx: Context, name: K): Context[K] | undefined {
  try {
    return ctx[name];
  } catch {
    return undefined;
  }
}

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Shape checks of a slash command; throws with a message naming the plugin and the command. */
function validateCommand(spec: PluginCommandSpec, where: string): void {
  if (typeof spec.description !== "string" || !spec.description.trim()) throw new Error(`${where}: a description is required`);
  if (!Array.isArray(spec.anyOf) || !spec.anyOf.length) throw new Error(`${where}: anyOf needs at least one capability`);
  if (spec.scopes !== undefined && (!Array.isArray(spec.scopes) || !spec.scopes.length || spec.scopes.some((scope) => scope !== "chat" && scope !== "dm"))) {
    throw new Error(`${where}: scopes may hold "chat" and "dm"`);
  }
  if (typeof spec.handler !== "function") throw new Error(`${where}: handler must be a function`);
}

/** Everything one channel instance gets: its own log, storage namespace, vault consumer and platform HTTP. */
function createInstanceContext(ctx: Context, pluginId: string, grant: PermissionGrant, base: InstanceBase, mount: MountLifetime): ChannelInstanceContext {
  const { instance } = base;
  const signal = combineSignals(mount.signal, base.signal);
  const disposed = combineSignals(mount.disposed, base.disposed);
  requireOpen(signal);
  const consumer = channelConsumer(instance.id);
  const secrets: ChannelSecrets = {
    ...createSecrets(ctx.secrets, consumer, grant, signal),
    resolve(name) {
      requireOpen(signal);
      const vault = ctx.secrets;
      if (!vault?.configured) throw new Error("the secrets vault is not available");
      const resolved = vault.resolveForChannel(name, instance.id);
      if (!permits("secrets", grant.permissions.secrets, resolved.kind)) throw new PluginPermissionError(pluginId, "secrets", resolved.kind);
      return resolved.value;
    },
  };
  return Object.freeze<ChannelInstanceContext>({
    instanceId: instance.id,
    platform: instance.platform,
    name: instance.name,
    config: base.config,
    proxyMode: instance.proxyMode,
    log: pluginLog(ctx.log.child({ plugin: pluginId, channel: instance.id }), disposed),
    // `channel` can never be an instance id, so this namespace cannot collide with a chat scope key.
    storage: createStorage(ctx.repos.pluginKv, pluginId, `channel:${instance.id}`, disposed, () => {
      if (!permits("storage", grant.permissions.storage, "plugin")) throw new PluginPermissionError(pluginId, "storage", "plugin");
    }),
    secrets,
    http: {
      fetch: (input, init) => requestWhileOpen(signal, init?.signal, (signal) => base.http.fetch(input, { ...init, signal })),
    },
    ws: {
      connect(url, options) {
        requireOpen(signal);
        const socket = base.ws.connect(url, options);
        const close = () => socket.close();
        signal.addEventListener("abort", close, { once: true });
        socket.addEventListener("close", () => signal.removeEventListener("abort", close), { once: true });
        return socket;
      },
    },
    signal,
    webhookPath: base.webhookPath,
    wsPath: base.wsPath,
    inbound: { dispatch: async (event) => !signal.aborted && base.inbound.dispatch(event) },
    actions: { lookup(token) { requireOpen(signal); return base.actions.lookup(token); } },
    verification: { isPending(scope, user) { requireOpen(signal); return base.verification.isPending(scope, user); } },
    reportStatus(status) { if (!signal.aborted) base.reportStatus(status); },
  });
}

function createStorage(repo: PluginKvRepo, pluginId: string, scopeKey: string, signal: AbortSignal, checkPermission: () => void): PluginStorage {
  const allow = () => {
    if (signal.aborted) throw new PluginStorageError("The plugin is not active.");
    checkPermission();
  };
  const preview = playbookStage.getStore()?.dryRun;
  const requireWritable = () => {
    if (preview || playbookStage.getStore()?.dryRun) throw new PluginStorageError(msg("plugins.storage.readOnlyPreview"));
  };
  const checkKey = (key: string) => {
    if (typeof key !== "string" || key.length === 0 || key.length > STORAGE_LIMITS.keyChars) {
      throw new PluginStorageError(`storage key must be 1–${STORAGE_LIMITS.keyChars} characters`);
    }
  };
  return {
    get<T>(key: string): T | undefined {
      allow();
      checkKey(key);
      const raw = repo.get(pluginId, scopeKey, key);
      if (raw === null) return undefined;
      try {
        return JSON.parse(raw) as T;
      } catch {
        return undefined;
      }
    },
    set(key, value) {
      allow();
      requireWritable();
      checkKey(key);
      const json = JSON.stringify(value);
      if (json === undefined) throw new PluginStorageError("storage values must be JSON-serializable");
      if (Buffer.byteLength(json, "utf8") > STORAGE_LIMITS.valueBytes) {
        throw new PluginStorageError(`storage values are limited to ${STORAGE_LIMITS.valueBytes / 1024} KiB`);
      }
      if (!repo.has(pluginId, scopeKey, key) && repo.count(pluginId) >= STORAGE_LIMITS.entries) {
        throw new PluginStorageError(`plugin storage is limited to ${STORAGE_LIMITS.entries} entries`);
      }
      repo.set(pluginId, scopeKey, key, json);
    },
    delete(key) {
      allow();
      requireWritable();
      checkKey(key);
      return repo.delete(pluginId, scopeKey, key);
    },
    keys(prefix = "") {
      allow();
      return repo.keys(pluginId, scopeKey, prefix);
    },
  };
}

/** Readiness checks against vault metadata; never decrypts anything. */
function createSecrets(vault: Vault | undefined, consumer: string, grant: PermissionGrant, signal: AbortSignal): PluginSecrets {
  return {
    consumer,
    has(name) {
      requireOpen(signal);
      if (!vault?.configured || !vault.list) return false;
      const secret = vault.list().find((item) => item.name === name);
      return Boolean(secret) && isSecretConsumerAllowed(secret!.allowedConsumers, consumer) && permits("secrets", grant.permissions.secrets, secret!.kind);
    },
  };
}

function combineSignals(owner: AbortSignal, caller?: AbortSignal | null): AbortSignal {
  return caller ? AbortSignal.any([owner, caller]) : owner;
}

async function requestWhileOpen<T>(owner: AbortSignal, caller: AbortSignal | null | undefined, request: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (owner.aborted) throw new PluginHttpError("The plugin is not active.");
  const signal = combineSignals(owner, caller);
  try {
    const result = await request(signal);
    if (!owner.aborted) return result;
  } catch (err) {
    if (!owner.aborted) throw err;
  }
  throw new PluginHttpError("The plugin stopped during the request.");
}

export interface PluginHttpOptions {
  client: ReadOnlyHttpClient;
  signal: AbortSignal;
  vault: Vault | undefined;
  pluginId: string;
  byOwner: boolean;
  /** Lets an owner call fall back to a secret released to `tool:<name>`. */
  toolName?: string;
  grant: PermissionGrant;
}

export function createHttp({ client, vault, pluginId, byOwner, toolName, grant, signal: owner }: PluginHttpOptions): PluginHttp {
  const boundStage = playbookStage.getStore();
  const hosts = grant.permissions.network;
  const allowUrl = (url: string): void => {
    if (owner.aborted) throw new PluginHttpError("The plugin is not active.");
    const host = URL.parse(url)?.hostname;
    if (!host || !hostAllowed(hosts, host)) throw new PluginPermissionError(pluginId, "network", host || url);
  };
  /** A redirect may have left the permitted hosts: such a response is never handed to the plugin. */
  const arrived = <T extends { url: string }>(response: T): T => {
    allowUrl(response.url);
    return response;
  };
  /** Asked before every redirect is followed: a permitted host cannot send the request on to another one. */
  const allowRedirect = (next: URL): void => {
    if (owner.aborted) throw new PluginHttpError("The plugin is not active.");
    if (!hostAllowed(hosts, next.hostname)) throw new PluginPermissionError(pluginId, "network", next.hostname);
  };
  const credentialFor = (url: string, auth: PluginRequestOptions["auth"]): RequestCredential | undefined => {
    if (!auth) return undefined;
    const current = playbookStage.getStore();
    if (boundStage?.byOwner === false || current?.byOwner === false || current?.active === false || (boundStage && boundStage.run !== current?.run)) {
      throw new PluginToolError(msg("plugins.secrets.ownerOnly"));
    }
    if (!vault?.configured) throw new PluginToolError(msg("plugins.secrets.vaultOff"));
    const header = auth.header ?? "Authorization";
    const scheme = auth.scheme ?? "Bearer";
    const target = { url, header };
    const denied = () => new PluginToolError(msg("plugins.secrets.denied", { secret: auth.secret, plugin: pluginId }));
    let resolved: { kind: string; value: string } | undefined;
    try {
      resolved = vault.resolveForPlugin(auth.secret, pluginId, target);
    } catch (err) {
      const bindingMismatch = err instanceof SecretVaultError && err.code === "BINDING_MISMATCH";
      if (!bindingMismatch && toolName && byOwner && vault.resolveForTool) {
        try {
          resolved = vault.resolveForTool(auth.secret, toolName, target);
        } catch { /* Use the same error for all denied credential requests. */ }
      }
    }
    // The kind is checked after the vault's own consumer check, so a denial never reveals which rule failed.
    if (!resolved || !permits("secrets", grant.permissions.secrets, resolved.kind)) throw denied();
    return { header, scheme, value: resolved.value };
  };
  return {
    async getText(url, options = {}) {
      allowUrl(url);
      const { bytes, ...res } = arrived(await requestWhileOpen(owner, options.signal, (signal) => client.getBytes({
        url, headers: options.headers, credential: credentialFor(url, options.auth), signal, byOwner, maxBytes: options.maxBytes, allowRedirect,
      })));
      return { ...res, text: redact(new TextDecoder().decode(bytes)) };
    },
    async getJson<T>(url: string, options: PluginRequestOptions = {}) {
      allowUrl(url);
      const res = arrived(await requestWhileOpen(owner, options.signal, (signal) => client.requestJson<T>({
        url, method: "GET", headers: options.headers, credential: credentialFor(url, options.auth),
        signal, byOwner, maxBytes: options.maxBytes, allowRedirect,
      })));
      return { status: res.status, ok: res.ok, url: res.url, headers: res.headers, data: res.data, rawText: res.rawText };
    },
    async head(url, options = {}) {
      allowUrl(url);
      const res = arrived(await requestWhileOpen(owner, options.signal, (signal) => client.requestJson({
        url, method: "HEAD", headers: options.headers, credential: credentialFor(url, options.auth), signal, byOwner, allowRedirect,
      })));
      return { status: res.status, ok: res.ok, url: res.url, headers: res.headers };
    },
    async graphql<T>(url: string, query: string, variables?: Record<string, unknown>, options: PluginRequestOptions = {}) {
      allowUrl(url);
      let finalUrl = url;
      const data = await requestWhileOpen(owner, options.signal, (signal) => client.graphqlQuery<T>({
        url, query, variables, headers: options.headers, credential: credentialFor(url, options.auth),
        signal, byOwner, maxBytes: options.maxBytes,
        allowRedirect: (next) => {
          allowRedirect(next);
          finalUrl = next.href;
        },
      }));
      arrived({ url: finalUrl });
      return data;
    },
  };
}
