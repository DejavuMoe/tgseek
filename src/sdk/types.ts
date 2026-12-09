/**
 * Public types of the plugin SDK v2 (§8.3, docs/plugin-sdk.md).
 *
 * Everything a plugin sees is declared here. A plugin never receives the
 * database, the Cordis context, the LLM registry or another plugin's data; a
 * channel driver additionally receives what one chat platform connection
 * needs (its own credentials and a platform HTTP client).
 */
import type { z } from "zod";
import type {
  ChannelCapabilities,
  ChannelIdentity,
  ChannelModeration,
  ChannelPort,
  InboundEvent,
  InboundSink,
} from "../channels/types";
import type { AdvisoryLookupClient, GitHubReadOnlyClient } from "../connectors";
import type { AgentLoopOptions, AgentLoopResult } from "../llm/agent-loop";
import type { PlaybookContext as InternalContext, PlaybookDefinition as InternalDefinition } from "../playbooks/types";
import type { Capability, PlatformId, ScopeType } from "../scope";

/** Cross-platform media, polls and inbound files a driver may handle. */
export type { InboundAttachment, OutboundMedia, OutboundPoll } from "../channels/types";

/** Directory lookups a driver may offer (`getUserProfile` feeds profile/avatar inspection). */
export type { ChannelDirectory, ChannelUserProfile } from "../channels/types";

/** Version of the SDK surface; bumped on breaking changes to these types. */
export const SDK_API_VERSION = 2;
/** Generation of the plugin manifest (`plugin.json` / `manifest.json`) and of `definePlugin`. */
export const PLUGIN_SCHEMA_VERSION = 2;

export const PLUGIN_RISKS = ["safe", "standard", "elevated"] as const;
export type PluginRisk = (typeof PLUGIN_RISKS)[number];

export const PLUGIN_CATEGORIES = ["channel", "security", "monitoring", "productivity", "utility", "general"] as const;
export type PluginCategory = (typeof PLUGIN_CATEGORIES)[number];

/**
 * The six permission domains. Each lists what the plugin asks for; the host
 * refuses everything that is not listed (docs/plugin-sdk.md §3):
 *
 * - `channel`: platform ids the plugin registers drivers for (`telegram`).
 * - `tools`: names of the tools it registers (`notes_add`).
 * - `storage`: `plugin` (plugin-wide store) and/or `chat` (one store per conversation).
 * - `network`: hosts it talks to (`api.github.com`, `*.example.com`, or `*`).
 * - `secrets`: kinds of vault secrets it may use (`github_pat`, or `*`).
 * - `automation`: `interval` (timers) and `playbook:<id>` (schedulable templates).
 */
export const PERMISSION_DOMAINS = ["channel", "tools", "storage", "network", "secrets", "automation"] as const;
export type PermissionDomain = (typeof PERMISSION_DOMAINS)[number];
export type PluginPermissions = Record<PermissionDomain, readonly string[]>;

export type LogFields = Record<string, unknown>;

export interface PluginLogger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

/** JSON key/value store of one plugin (and, for tools, one chat scope). */
export interface PluginStorage {
  get<T = unknown>(key: string): T | undefined;
  /** `value` must be JSON-serializable; throws `PluginStorageError` beyond the limits. */
  set(key: string, value: unknown): void;
  delete(key: string): boolean;
  /** Keys in this namespace, sorted; `prefix` is matched literally. */
  keys(prefix?: string): string[];
}

/** Attaches a vault secret to the request; the plaintext never reaches plugin code. */
export interface PluginHttpAuth {
  /** Secret name; the secret must allow `plugin:<id>` and be of a kind listed in `permissions.secrets`. */
  secret: string;
  /** Default `Authorization`. */
  header?: string;
  /** Default `Bearer`; `""` sends the bare value. */
  scheme?: string;
}

export interface PluginRequestOptions {
  headers?: Record<string, string>;
  auth?: PluginHttpAuth;
  signal?: AbortSignal;
  /** Response cap in bytes (default 4 MB). */
  maxBytes?: number;
}

export interface PluginHttpResponse {
  status: number;
  ok: boolean;
  /** Final URL after redirects. */
  url: string;
  headers: Headers;
}

export interface PluginJsonResponse<T> extends PluginHttpResponse {
  /** Parsed JSON body; null for empty or non-JSON bodies. */
  data: T | null;
  rawText: string;
}

/**
 * Read-only HTTP for feature plugins: GET/HEAD and GraphQL queries to the
 * hosts in `permissions.network`, SSRF-checked, through the web proxy when one
 * is configured (never falling back to a direct connection).
 */
export interface PluginHttp {
  getText(url: string, options?: Pick<PluginRequestOptions, "headers" | "signal" | "maxBytes">):
    Promise<{ status: number; ok: boolean; url: string; text: string }>;
  getJson<T = unknown>(url: string, options?: PluginRequestOptions): Promise<PluginJsonResponse<T>>;
  head(url: string, options?: Omit<PluginRequestOptions, "maxBytes">): Promise<PluginHttpResponse>;
  graphql<T = unknown>(url: string, query: string, variables?: Record<string, unknown>, options?: PluginRequestOptions): Promise<T>;
}

/**
 * The plugin's view of the Secrets Vault. It acts as one vault consumer
 * (`plugin:<id>`): a secret is usable only when its owner released it to that
 * consumer and its kind is listed in `permissions.secrets`. Feature plugins
 * never read a plaintext; they attach a secret to a request with
 * `http` → `auth: { secret }`.
 */
export interface PluginSecrets {
  /** `plugin:<id>` or, inside a channel instance, `channel:<instanceId>`. */
  readonly consumer: string;
  /** Whether the named secret exists, is released to this consumer and is of a permitted kind. */
  has(name: string): boolean;
}

/** Trusted per-call context of a plugin tool, built by the core from the channel event. */
export interface PluginToolContext {
  caller: { id: string | null; name: string; isOwner: boolean; capabilities: readonly Capability[] };
  chat: { scopeKey: string; type: ScopeType; instanceId: string; chatId: string; title: string };
  /** True only in an owner's own direct chat. */
  isOwnerDm: boolean;
  /** Set when a scheduled agent job runs the tool. */
  job?: { id: string; title: string };
  /**
   * Facts about the live trigger message, taken from the channel event (never
   * from model output): lets a tool act on the replied-to message or user
   * without asking for raw ids. Absent in scheduled jobs.
   */
  turn?: {
    /** Author of the message the trigger replies to, when it is a user. */
    replyToUserId?: string;
    /** Message the trigger replies to. */
    replyToMessageId?: string;
    /** The trigger message itself. */
    triggerMessageId?: string;
    /** Thread / forum topic the trigger was posted in. */
    threadId?: string;
  };
  /** Aborts when the tool times out, the plugin stops or (for a channel tool) its instance stops. */
  signal: AbortSignal;
  /** Storage bound to this plugin and this chat scope (`permissions.storage`: `chat`). */
  storage: PluginStorage;
  /** Read-only HTTP acting on the caller's behalf. */
  http: PluginHttp;
}

export interface PluginToolSpec<S extends z.ZodObject = z.ZodObject> {
  /** `^[a-z][a-z0-9_]{2,47}$`, not `sys_*`, unique across core and plugins, listed in `permissions.tools`. */
  name: string;
  description: string;
  /** Arguments the model must send; unknown keys are stripped. */
  schema: S;
  /** The caller needs at least one of these capabilities. `system` implies owner-DM-only. */
  anyOf: readonly [Capability, ...Capability[]];
  /** Default `["chat", "dm"]`. */
  scopes?: readonly ScopeType[];
  ownerDmOnly?: boolean;
  /** Default 30 000 ms, at most 120 000 ms. */
  timeoutMs?: number;
  execute(args: z.output<S>, ctx: PluginToolContext): Promise<unknown>;
}

export interface PluginPlaybookContext<P = unknown> extends Pick<InternalContext<P>, "params" | "now" | "signal" | "timeZone" | "lastSuccessfulRunAt" | "addGap"> {
  storage: PluginStorage;
  http: PluginHttp;
  instructionPrompt: string;
  analysis(options: Pick<AgentLoopOptions, "messages" | "tools" | "maxIterations">): Promise<Pick<AgentLoopResult, "text" | "hitIterationLimit">>;
  byOwner: boolean;
  githubReaders(options: { secretName?: string; apiBase?: string; osvApiBase?: string; nvdApiBase?: string; kevUrl?: string }): { github: GitHubReadOnlyClient; advisory: AdvisoryLookupClient };
}

export type PluginPlaybookDefinition<P = unknown, S = unknown, C = unknown, A = unknown> =
  Omit<InternalDefinition<P, S, C, A, PluginPlaybookContext<P>>, "secretConsumer">;

// ---------------------------------------------------------------- channel drivers

/**
 * A tool a channel instance offers next to the core tools (`tg_manage_topic`,
 * `discord_manage_thread`, …). Declared on the adapter `createInstance`
 * returns, so it closes over that instance's authenticated platform client.
 *
 * The name must be listed in `permissions.tools`. The host registers the tool
 * while the instance runs and offers it only in conversations of that very
 * instance (`ctx.chat.instanceId`); several instances of one driver may
 * declare the same name, and each call is routed to the instance of the
 * conversation. Standard RBAC applies (`anyOf`, `scopes`, `ownerDmOnly`,
 * timeout, output redaction).
 */
export type ChannelToolSpec<S extends z.ZodObject = z.ZodObject> = PluginToolSpec<S>;

/** Sending, editing and looking things up on one platform account. */
export type ChannelMessagePort = Pick<
  ChannelPort,
  | "identity" | "send" | "edit" | "deleteMessage" | "sendDocument" | "sendTyping" | "messageLink" | "directory"
  | "sendMedia" | "react" | "sendPoll" | "stopPoll"
>;
/** Ephemeral streaming previews (the core shows "typing…" without it). */
export interface ChannelStreamPort {
  sendDraft: NonNullable<ChannelPort["sendDraft"]>;
}
/** Acknowledging button presses. */
export interface ChannelInteractionPort {
  answerAction: NonNullable<ChannelPort["answerAction"]>;
}

/** A server-side WebSocket connection accepted by `handleWebSocketUpgrade`. */
export interface ChannelSocket {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}
export interface ChannelSocketHandlers {
  open?(socket: ChannelSocket): void;
  message(socket: ChannelSocket, data: string | Uint8Array): void;
  close?(socket: ChannelSocket, code: number, reason: string): void;
}

/**
 * One running connection of a platform, created by `ChannelDriver.createInstance`.
 * The host turns it into a core channel: it adds the instance id, the platform
 * and the driver's capabilities, and stops it when the instance or the plugin
 * is disabled.
 */
export interface ChannelAdapter {
  /** Connects (polling, gateway, …) and delivers normalized events to `sink`. */
  start(sink: InboundSink): Promise<void>;
  stop(): Promise<void>;
  /** Default: between a resolved `start()` and `stop()`. */
  isRunning?(): boolean;
  /**
   * Handles `POST`, `PUT` and `GET /webhooks/channel/<instanceId>[/<sub-path>]`
   * (bodies up to 1 MiB). The route has no admin session: authenticate the
   * request yourself (signature, secret token).
   */
  handleWebhook?(req: Request): Response | Promise<Response>;
  /** Handles `GET /ws/channel/<instanceId>` upgrades: return handlers to accept the socket, or null to refuse it. */
  handleWebSocketUpgrade?(req: Request): ChannelSocketHandlers | null | Promise<ChannelSocketHandlers | null>;
  readonly port: ChannelMessagePort;
  readonly streamPort?: ChannelStreamPort;
  readonly interactionPort?: ChannelInteractionPort;
  readonly modPort?: ChannelModeration;
  /** Native tools of this instance (see `ChannelToolSpec`); registered on start, removed on stop. */
  readonly tools?: readonly ChannelToolSpec[];
}

/** Vault access of one channel instance, as consumer `channel:<instanceId>`. */
export interface ChannelSecrets extends PluginSecrets {
  /**
   * The plaintext of a secret released to this instance (a bot token, a
   * signing key). The value is registered with the log and chat redactors;
   * keep it in memory only and send it nowhere but the platform.
   */
  resolve(name: string): string;
}

/** HTTP for a platform API: any method, to the hosts in `permissions.network`, honouring the instance's proxy mode. */
export interface ChannelHttp {
  fetch(input: string | URL, init?: RequestInit): Promise<Response>;
}

/** Options of an outbound WebSocket opened through `ChannelInstanceContext.ws`. */
export interface ChannelWebSocketOptions {
  /** Extra handshake headers (e.g. `Authorization`). */
  headers?: Record<string, string>;
  /** Requested subprotocols. */
  protocols?: string | string[];
}

/**
 * Outbound WebSockets for a platform gateway: `ws:`/`wss:` only, to the hosts
 * in `permissions.network`, through the proxy the instance's mode asks for
 * (fails closed instead of falling back to a direct connection).
 */
export interface ChannelWebSocket {
  connect(url: string, options?: ChannelWebSocketOptions): WebSocket;
}

export type ChannelProxyMode = "inherit" | "direct" | "proxy";

export interface ChannelInboundDispatcher {
  dispatch(event: InboundEvent): Promise<boolean>;
}

export interface ChannelActionLookup {
  /** The token's kind and scope, or null when it is unknown, expired or belongs to another instance. */
  lookup(token: string): { kind: string; scopeKey: string; expiresAt: number } | null;
}

export interface ChannelVerificationView {
  /** True while `userId` still has to answer the join verification in `scopeKey` (a scope of this instance). */
  isPending(scopeKey: string, userId: string): boolean;
}

export interface ChannelInstanceContext<IC = unknown> {
  /** Also the first segment of every scope key of this instance. */
  readonly instanceId: string;
  readonly platform: PlatformId;
  /** Operator-chosen display name. */
  readonly name: string;
  /** Validated by `instanceConfigSchema` (defaults applied). Credentials are vault secret names, never values. */
  readonly config: IC;
  readonly proxyMode: ChannelProxyMode;
  readonly log: PluginLogger;
  /** Storage of this instance (needs `permissions.storage`: `plugin`). */
  readonly storage: PluginStorage;
  readonly secrets: ChannelSecrets;
  readonly http: ChannelHttp;
  /** Outbound WebSockets (same host and proxy rules as `http`). */
  readonly ws: ChannelWebSocket;
  /** Aborts when the instance is stopped. */
  readonly signal: AbortSignal;
  /** Path of this instance's webhook on the console listener: `/webhooks/channel/<instanceId>` (sub-paths reach it too). */
  readonly webhookPath: string;
  /** Path of this instance's WebSocket endpoint: `/ws/channel/<instanceId>` (e.g. OneBot v11 reverse WS). */
  readonly wsPath: string;
  /**
   * Feeds a normalized event into the core pipeline outside the `start` sink
   * (a webhook or socket handler). Only events of this instance are accepted;
   * resolves false while the instance is not running.
   */
  readonly inbound: ChannelInboundDispatcher;
  /** Read-only lookup of a button token the core issued for a chat of this instance. */
  readonly actions: ChannelActionLookup;
  /** Join-verification state of members of this instance's chats. */
  readonly verification: ChannelVerificationView;
  /** Saves a small status object shown in the console (`{ state: "connected", … }`). */
  reportStatus(status: Record<string, unknown>): void;
}

/** A reusable driver for one chat platform; the operator creates any number of instances of it. */
export interface ChannelDriver<IC = unknown> {
  /** Platform family (`telegram`); listed in `permissions.channel`. */
  platform: PlatformId;
  name: string;
  description: string;
  capabilities: ChannelCapabilities;
  /** Settings of one instance; a `z.object`. */
  instanceConfigSchema: z.ZodType<IC>;
  createInstance(ctx: ChannelInstanceContext<IC>): ChannelAdapter | Promise<ChannelAdapter>;
}

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous registry of drivers with different configs
export type AnyChannelDriver = ChannelDriver<any>;

// ---------------------------------------------------------------- plugin

/** Inbound HTTP webhook handler for a feature plugin (`/webhooks/plugin/<pluginId>[/<sub-path>]`). */
export type PluginWebhookHandler = (req: Request) => Response | Promise<Response>;

/** Proactive Markdown notifications sent through the core ActionPort (`permissions.automation`: `notify`). */
export interface PluginNotify {
  /** Sends a scrubbed rich-Markdown message to a chat scope (`<instanceId>:<chat|channel|dm>:<chatId>`). */
  sendMarkdown(scopeKey: string, markdown: string): Promise<boolean>;
}

/** Goal event emission (`permissions.automation`: `webhook`). */
export interface PluginGoals {
  /** Wakes active goals listening for `webhookTag`; returns how many goals were woken. */
  emitWebhook(tag: string, context: string): number;
}

export interface PluginApi<C = unknown> {
  readonly id: string;
  /** Validated config (defaults applied). */
  readonly config: C;
  /** Bot-wide IANA time zone. */
  readonly timeZone: string;
  readonly log: PluginLogger;
  /** Plugin-wide storage, not bound to a chat (`permissions.storage`: `plugin`). */
  readonly storage: PluginStorage;
  /** Read-only HTTP acting on the owner's behalf. */
  readonly http: PluginHttp;
  readonly secrets: PluginSecrets;
  /** Path of this plugin's inbound webhook on the console listener: `/webhooks/plugin/<id>`. */
  readonly webhookPath: string;
  /** Proactive chat notifications (`permissions.automation`: `notify`). */
  readonly notify: PluginNotify;
  /** Goal webhook event emitter (`permissions.automation`: `webhook`). */
  readonly goals: PluginGoals;
  tool<S extends z.ZodObject>(spec: PluginToolSpec<S>): void;
  playbook<P, S, T, A>(def: PluginPlaybookDefinition<P, S, T, A>): void;
  /** Registers a channel driver; the host starts every enabled instance of its platform. */
  channel<IC>(driver: ChannelDriver<IC>): void;
  /** Registers an inbound HTTP webhook at `/webhooks/plugin/<id>[/<sub-path>]` (`permissions.automation`: `webhook`). */
  webhook(handler: PluginWebhookHandler): void;
  /** Runs `fn` every `ms` (≥ 60 000) without overlap; the signal aborts when the plugin stops. */
  every(ms: number, fn: (signal: AbortSignal) => unknown, options?: { immediate?: boolean }): void;
  /** Extra cleanup when the plugin is disabled, reloaded, upgraded or the process stops. */
  onDispose(fn: () => unknown): void;
}

/** What `definePlugin` takes. */
export interface PluginSpec<C = Record<string, never>> {
  schemaVersion?: typeof PLUGIN_SCHEMA_VERSION;
  /** `^[a-z][a-z0-9-]{1,31}$`; also the storage namespace and the vault consumer `plugin:<id>`. */
  id: string;
  name: string;
  description: string;
  /** `MAJOR.MINOR.PATCH`. */
  version: string;
  /** Default `safe`. An installed bundle must agree with its manifest. */
  risk?: PluginRisk;
  /** Default `general`. */
  category?: PluginCategory;
  /** Domains left out ask for nothing. An installed bundle must agree with its manifest. */
  permissions?: Partial<PluginPermissions>;
  /** Operator-editable settings; default: no settings. */
  configSchema?: z.ZodType<C>;
  /** Runs on every enable and reload; registrations are undone in LIFO order on stop. */
  setup(api: PluginApi<C>): void | Promise<void>;
}

/** A plugin returned by `definePlugin`: the default export of a plugin bundle. */
export interface Plugin<C = Record<string, never>> extends PluginSpec<C> {
  readonly schemaVersion: typeof PLUGIN_SCHEMA_VERSION;
  readonly sdk: typeof SDK_API_VERSION;
}

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous list of plugins with different configs
export type AnyPlugin = Plugin<any>;
