/**
 * `@tgseek/sdk/testing`: a mock host for plugin tests.
 *
 * `createTestHost(plugin)` runs a plugin's `setup` against an in-memory host
 * that keeps the rules of the real one that matter to plugin code: every call
 * is checked against the permissions the plugin declares, a plugin that reads
 * conversations acts only where it was switched on, HTTP is read-only and
 * limited to the declared hosts, model calls are metered against a daily
 * budget, and messages are collected instead of sent. Nothing here talks to a
 * network, a database or a model.
 *
 * It is a test double, not a second implementation: the real host adds
 * redaction, RBAC through its tool executor, quotas, time limits and the
 * operator's approval. A plugin that passes here still has to be installed
 * and approved to run.
 *
 * This folder imports only the contract, so it ships inside the npm package.
 */
import type { z } from "zod";
import {
  hostAllowed,
  needsConversationOptIn,
  normalizePermissions,
  permits,
  COMMAND_NAME_RE,
  isValidPluginToolName,
  RESERVED_COMMANDS,
  type PermissionDomain,
  type PluginPermissions,
} from "../contract/manifest";
import { ConnectorTooLargeError, PluginBudgetError, PluginHttpError, PluginPermissionError, PluginScopeError, PluginStorageError, PluginToolError, ReadOnlyViolationError } from "../contract/errors";
import { BUTTONS_PER_ROW, STORAGE_KEY_CHARS } from "../contract/plugin";
import type { CoverageGap } from "../contract/connectors";
import type { ChannelIdentity, ChatAction, InboundEvent, OutboundMedia, OutboundMessage, OutboundOptions } from "../contract/channel";
import type {
  AnyChannelDriver,
  ChannelAdapter,
  ChannelInstanceContext,
  ChannelMessagePort,
  ChannelProxyMode,
  AnyKbImporter,
  AnyPlugin,
  PluginActionContext,
  PluginActionEvent,
  PluginApi,
  PluginButton,
  PluginCaller,
  PluginChat,
  PluginCommandContext,
  PluginCommandSpec,
  PluginEventContext,
  PluginHttp,
  PluginHttpAuth,
  PluginImageProvider,
  PluginImageRequest,
  PluginImageResult,
  PluginKbFetchResult,
  PluginLearningSignal,
  PluginLlmBudget,
  PluginLlmRequest,
  PluginLogger,
  PluginMedia,
  PluginMemberEvent,
  PluginMemoryEntry,
  PluginMessage,
  PluginPlaybookContext,
  PluginPlaybookDefinition,
  PluginReactionEvent,
  PluginSearchProvider,
  PluginSearchQuery,
  PluginSearchResult,
  PluginSendOptions,
  PluginSkillSpec,
  PluginStorage,
  PluginSttProvider,
  PluginSttRequest,
  PluginSttResult,
  PluginToolContext,
  PluginToolSpec,
  PluginTtsProvider,
  PluginTtsRequest,
  PluginTtsResult,
  PluginUser,
  PluginWebhookHandler,
  PluginWebSocket,
} from "../contract/plugin";
import type { Capability, ScopeType } from "../contract/scope";

export type { PluginWebSocket, PluginWebSocketOptions } from "../contract/plugin";

/** A conversation the tests can use without thinking about scope keys. */
export const TEST_CHAT = "test:chat:1";
export const TEST_DM = "test:dm:100";
export const TEST_USER: PluginUser = { id: "100", name: "Tester" };

export interface TestHttpRequest {
  /** `POST` only for a GraphQL query. */
  method: "GET" | "HEAD" | "POST";
  url: string;
  headers: Record<string, string>;
  /** The vault secret the plugin attached; the mock never has a plaintext. */
  auth?: PluginHttpAuth;
  /** Set for `graphql`. */
  graphql?: { query: string; variables?: Record<string, unknown> };
}

/** What a test answers a request with: a `Response`, a body (JSON for an object), or status and body. */
export type TestHttpReply = Response | string | { status?: number; headers?: Record<string, string>; json?: unknown; text?: string };

export interface TestHostOptions {
  /** Raw settings, validated by the plugin's `configSchema`. */
  config?: unknown;
  /** Default `UTC`. */
  timeZone?: string;
  now?: () => number;
  /**
   * Conversations where the plugin is switched on. A plugin that reads
   * messages, events, history or memory is on nowhere by default, as in the
   * real host; any other plugin is on everywhere.
   */
  enabledIn?: string[];
  /** Vault secrets released to the plugin: name → kind. */
  secrets?: Record<string, string>;
  /** Answers the plugin's read-only HTTP. Without it every request fails. */
  http?: (request: TestHttpRequest) => TestHttpReply | Promise<TestHttpReply>;
  /** Opens a fake media socket. Without a factory every connection fails. */
  wsConnect?: PluginWebSocket["connect"];
  /** Answers `api.llm.generate`. Without it the call fails. */
  llm?: (request: PluginLlmRequest) => string | { text: string; inputTokens?: number; outputTokens?: number } | Promise<string | { text: string; inputTokens?: number; outputTokens?: number }>;
  /** Daily model budget in tokens; default 200 000. */
  llmBudget?: number;
  /** `confirm`: a saved fact waits for the operator (`status: "pending"`). Default `auto`. */
  memoryMode?: "auto" | "confirm";
}

export interface SentMessage {
  scopeKey: string;
  /** Markdown of a text message; the caption of a media message. */
  markdown: string;
  media?: PluginMedia;
  buttons: PluginButton[][];
  replyTo?: string;
  threadId?: string;
  silent?: boolean;
  /** Set when an `action` handler rewrote this message with `ctx.edit`. */
  edited?: boolean;
  /** The id the mock gave the message; a button press refers to it. */
  messageId: string;
}

export interface LogEntry {
  level: "debug" | "info" | "warn" | "error";
  message: string;
  fields?: Record<string, unknown>;
}

export interface CallOptions {
  /** Default `TEST_CHAT`. */
  scopeKey?: string;
  /** Default `TEST_USER` with the `chat` capability. */
  caller?: Partial<PluginCaller>;
  isOwnerDm?: boolean;
  chatTitle?: string;
  threadId?: string;
  messageId?: string;
  /** Facts about the trigger message of a tool call. */
  turn?: PluginToolContext["turn"];
  signal?: AbortSignal;
  /** How many images a tool call may attach (`ctx.images`); default 4, and 0 stands for a model that cannot see images. */
  images?: number;
}

export interface TestChannelOptions {
  /** Default: the first driver the plugin registered. */
  platform?: string;
  /** Default `test`: the first segment of the instance's scope keys. */
  instanceId?: string;
  name?: string;
  /** Raw settings of the instance, validated by the driver's `instanceConfigSchema`. */
  config?: unknown;
  /** Vault secrets released to the instance: name → plaintext (test values only). */
  secrets?: Record<string, string>;
  /** Answers the driver's requests to the platform. Without it every request fails. */
  http?: (request: Request) => Response | Promise<Response>;
  proxyMode?: ChannelProxyMode;
  /** Default true: `adapter.start()` is called before the instance is returned. */
  start?: boolean;
}

/** An in-memory driver port that records what the core hands to a channel (SDK 2.8.0). */
export function createTestChannelPort(identity: ChannelIdentity = { platform: "test", id: "1", name: "Test" }) {
  const messages: Array<{ chatId: string; message: OutboundMessage; opts?: OutboundOptions }> = [];
  const media: Array<{ chatId: string; media: OutboundMedia; opts?: OutboundOptions }> = [];
  const chatActions: Array<{ chatId: string; action: ChatAction; threadId?: string }> = [];
  let id = 0;
  const port = {
    identity,
    async send(chatId, message, opts?: OutboundOptions) {
      messages.push({ chatId, message, opts });
      return String(++id);
    },
    async sendMedia(chatId, mediaMessage, opts?: OutboundOptions) {
      media.push({ chatId, media: mediaMessage, opts });
      return String(++id);
    },
    async sendChatAction(chatId, action, threadId?: string) {
      chatActions.push({ chatId, action, threadId });
    },
  } satisfies ChannelMessagePort;
  return { port, messages, media, chatActions };
}

/** One instance of a channel driver, running against the mock host. */
export interface TestChannel {
  readonly ctx: ChannelInstanceContext;
  readonly adapter: ChannelAdapter;
  /** Everything the driver delivered to the core, through the `start` sink or `ctx.inbound.dispatch`. */
  readonly events: InboundEvent[];
  /** Requests the driver made to the platform, in order (bodies are still readable). */
  readonly requests: Request[];
  /** What the driver reported with `ctx.reportStatus`. */
  readonly statuses: Array<Record<string, unknown>>;
  readonly logs: LogEntry[];
  storage: PluginStorage;
  stop(): Promise<void>;
}

export interface TestHost {
  readonly plugin: AnyPlugin;
  /** The permissions the plugin declares, in canonical form. */
  readonly permissions: PluginPermissions;
  readonly config: unknown;
  readonly tools: ReadonlyMap<string, PluginToolSpec>;
  readonly commands: ReadonlyMap<string, PluginCommandSpec>;
  readonly playbooks: ReadonlyMap<string, PluginPlaybookDefinition>;
  readonly skills: readonly PluginSkillSpec[];
  readonly drivers: readonly AnyChannelDriver[];
  readonly importers: ReadonlyMap<string, AnyKbImporter>;
  readonly searchProvider: PluginSearchProvider | null;
  /** The speech, transcription and image backends the plugin registered (SDK 2.6.0). */
  readonly ttsProvider: PluginTtsProvider | null;
  readonly sttProvider: PluginSttProvider | null;
  readonly imageProvider: PluginImageProvider | null;
  /** Every message the plugin posted, oldest first. */
  readonly sent: SentMessage[];
  readonly logs: LogEntry[];
  /** Outcome reports the plugin gave the learning loop. */
  readonly signals: PluginLearningSignal[];
  /** Goal webhook events the plugin emitted. */
  readonly goalEvents: Array<{ tag: string; context: string }>;
  /** Requests the plugin made, in order. */
  readonly requests: TestHttpRequest[];
  /** Model calls the plugin made, in order. */
  readonly llmCalls: PluginLlmRequest[];
  /** Images tools attached for the model (`ctx.images.attach`), in order. */
  readonly toolImages: Uint8Array[];

  /** Switches the plugin on or off in a conversation, like the operator would. */
  enable(scopeKey: string): void;
  disable(scopeKey: string): void;
  /** The plugin's storage, for arranging and asserting: plugin-wide without an argument, else of one conversation. */
  storage(scopeKey?: string): PluginStorage;
  /** Puts messages into a conversation's history (`api.history.recent`). */
  seedHistory(scopeKey: string, messages: Array<Partial<PluginMessage> & { text: string }>): void;
  /** Puts a fact into a conversation's memory (`api.memory.search`). */
  seedMemory(scopeKey: string, fact: string, extra?: Partial<Pick<PluginMemoryEntry, "category" | "about" | "source">>): PluginMemoryEntry;
  /** The facts of a conversation, including what the plugin saved. */
  memories(scopeKey: string): PluginMemoryEntry[];
  /** Facts the plugin saved while `memoryMode` is `confirm`. */
  readonly pendingMemories: Array<{ scopeKey: string; fact: string }>;
  /** Tokens the plugin used today; assign to simulate earlier use. */
  llmUsed: number;

  /** Calls a tool the way the agent would: arguments are parsed by the tool's schema, capabilities and scopes are checked. */
  callTool(name: string, args?: unknown, options?: CallOptions): Promise<unknown>;
  /** Runs `/name arguments`; resolves with the messages the command posted. A `PluginToolError` becomes the reply the caller would read. */
  command(text: string, options?: CallOptions): Promise<SentMessage[]>;
  /** Delivers a message to `on("message")` handlers; resolves with what they posted. */
  message(message: Partial<PluginMessage> & { text: string }): Promise<SentMessage[]>;
  member(event: Partial<PluginMemberEvent> & { kind: "joined" | "left" }): Promise<SentMessage[]>;
  reaction(event: Partial<PluginReactionEvent> & { messageId: string }): Promise<SentMessage[]>;
  /** Presses a button of a message the plugin sent. */
  press(message: SentMessage, button: PluginButton | string, options?: { user?: PluginUser }): Promise<SentMessage[]>;
  /** Runs the plugin's search provider. */
  search(query: string | PluginSearchQuery): Promise<PluginSearchResult[]>;
  /** Runs the plugin's speech backend (a text, or a whole request). */
  synthesize(request: string | PluginTtsRequest): Promise<PluginTtsResult>;
  /** Runs the plugin's transcription backend. */
  transcribe(request: PluginSttRequest): Promise<PluginSttResult>;
  /** Runs the plugin's image backend (a prompt, or a whole request). */
  generateImage(request: string | PluginImageRequest): Promise<PluginImageResult>;
  /** Runs a knowledge-base importer once; `source` is parsed by its `sourceSchema`. */
  fetchKb(importerId: string, source: unknown, previous?: ReadonlyMap<string, string>): Promise<PluginKbFetchResult>;
  /** Calls the plugin's inbound webhook. */
  webhook(request: Request): Promise<Response>;
  /** Creates (and starts) an instance of a channel driver the plugin registered. */
  channel(options?: TestChannelOptions): Promise<TestChannel>;
  /** Runs every function registered with `api.every` once. */
  tick(): Promise<void>;
  /** A playbook context for calling `collect`, `analyze` and `render` of a registered playbook directly. */
  playbookContext<P>(params: P, overrides?: Partial<PluginPlaybookContext<P>>): PluginPlaybookContext<P> & { gaps: CoverageGap[] };
  /** Disables the plugin: runs its disposers and aborts its signals. */
  stop(): Promise<void>;
}

const OWNER_CAPS: readonly Capability[] = ["chat", "mod", "acl", "task", "code", "system"];
const DEFAULT_BUDGET = 200_000;

function parseScope(scopeKey: string): { instanceId: string; type: Exclude<ScopeType, "global">; chatId: string } | null {
  if (typeof scopeKey !== "string") return null;
  const first = scopeKey.indexOf(":");
  const second = scopeKey.indexOf(":", first + 1);
  if (first <= 0 || second <= first + 1 || second === scopeKey.length - 1) return null;
  const type = scopeKey.slice(first + 1, second);
  if (type !== "chat" && type !== "channel" && type !== "dm") return null;
  return { instanceId: scopeKey.slice(0, first), type, chatId: scopeKey.slice(second + 1) };
}

class MemoryStorage implements PluginStorage {
  private readonly values = new Map<string, string>();

  constructor(private readonly guard: () => void = () => {}) {}

  private checkKey(key: string): void {
    this.guard();
    if (typeof key !== "string" || !key || key.length > STORAGE_KEY_CHARS) {
      throw new PluginStorageError(`storage key must be 1–${STORAGE_KEY_CHARS} characters`);
    }
  }

  get<T = unknown>(key: string): T | undefined {
    this.checkKey(key);
    const raw = this.values.get(key);
    return raw === undefined ? undefined : (JSON.parse(raw) as T);
  }

  set(key: string, value: unknown): void {
    this.checkKey(key);
    let raw: string | undefined;
    try {
      raw = JSON.stringify(value);
    } catch {
      raw = undefined;
    }
    if (raw === undefined) throw new PluginStorageError("A stored value must be JSON-serializable.");
    this.values.set(key, raw);
  }

  delete(key: string): boolean {
    this.checkKey(key);
    return this.values.delete(key);
  }

  keys(prefix = ""): string[] {
    this.guard();
    return [...this.values.keys()].filter((key) => key.startsWith(prefix)).sort();
  }
}

/** Runs `plugin.setup` against a mock host and returns the handle a test drives it with. */
export async function createTestHost(plugin: AnyPlugin, options: TestHostOptions = {}): Promise<TestHost> {
  if (!plugin || typeof plugin.setup !== "function" || typeof plugin.id !== "string") throw new Error("createTestHost needs the result of definePlugin");
  const pluginId = plugin.id;
  const permissions = normalizePermissions(plugin.permissions);
  const now = options.now ?? Date.now;
  const config = plugin.configSchema ? (plugin.configSchema as z.ZodType).parse(options.config ?? {}) : (options.config ?? {});
  const lifetime = new AbortController();
  const disposed = new AbortController();
  let active = true;
  const requireActive = (signal = lifetime.signal) => {
    if (signal.aborted) throw new PluginToolError("The plugin is not active.");
  };
  const requireHttp = (signal = lifetime.signal) => {
    if (signal.aborted) throw new PluginHttpError("The plugin is not active.");
  };

  const allow = (domain: PermissionDomain, entry: string) => {
    if (!permits(domain, permissions[domain], entry)) throw new PluginPermissionError(pluginId, domain, entry);
  };

  // ---------------------------------------------------------------- conversations
  const optIn = needsConversationOptIn(permissions);
  const switches = new Map<string, boolean>((options.enabledIn ?? []).map((scopeKey) => [scopeKey, true]));
  const enabledIn = (scopeKey: string) => active && (switches.get(scopeKey) ?? !optIn);
  const conversation = (scopeKey: string) => {
    const scope = parseScope(scopeKey);
    if (!scope) throw new PluginToolError(`Invalid scopeKey: ${String(scopeKey)}`);
    return scope;
  };
  const reachable = (scopeKey: string) => {
    conversation(scopeKey);
    if (!enabledIn(scopeKey)) throw new PluginScopeError(pluginId, scopeKey);
  };
  const titles = new Map<string, string>();
  const chatOf = (scopeKey: string, title?: string): PluginChat => {
    const scope = conversation(scopeKey);
    if (title !== undefined) titles.set(scopeKey, title);
    return { scopeKey, type: scope.type, instanceId: scope.instanceId, chatId: scope.chatId, title: titles.get(scopeKey) ?? "" };
  };

  // ---------------------------------------------------------------- storage, logs
  const stores = new Map<string, MemoryStorage>();
  const rawStore = (scopeKey: string) => {
    let store = stores.get(scopeKey);
    if (!store) stores.set(scopeKey, (store = new MemoryStorage()));
    return store;
  };
  /** The same data behind the permission the plugin needs for it. */
  const guarded = (scopeKey: string, scope: "plugin" | "chat", closed = scope === "plugin" ? disposed.signal : lifetime.signal): PluginStorage => {
    const store = rawStore(scopeKey);
    const guard = () => {
      if (closed.aborted) throw new PluginStorageError("The plugin is not active.");
      allow("storage", scope);
    };
    return {
      get: (key) => (guard(), store.get(key)),
      set: (key, value) => (guard(), store.set(key, value)),
      delete: (key) => (guard(), store.delete(key)),
      keys: (prefix) => (guard(), store.keys(prefix)),
    };
  };
  const logs: LogEntry[] = [];
  const logger = (closed: AbortSignal): PluginLogger => {
    const write = (level: LogEntry["level"]): PluginLogger["info"] => (message, fields) => {
      if (!closed.aborted) logs.push({ level, message, ...(fields ? { fields } : {}) });
    };
    return { debug: write("debug"), info: write("info"), warn: write("warn"), error: write("error") };
  };
  const log = logger(disposed.signal);

  // ---------------------------------------------------------------- HTTP
  const requests: TestHttpRequest[] = [];
  const secretKinds = new Map(Object.entries(options.secrets ?? {}));
  const hasSecret = (name: string) => {
    requireActive();
    const kind = secretKinds.get(name);
    return kind !== undefined && permits("secrets", permissions.secrets, kind);
  };
  const answer = async (request: TestHttpRequest): Promise<Response> => {
    requireHttp();
    let host: string;
    try {
      const url = new URL(request.url);
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("not http");
      host = url.hostname;
    } catch {
      throw new PluginToolError(`Invalid URL: ${request.url}`);
    }
    if (!hostAllowed(permissions.network, host)) throw new PluginPermissionError(pluginId, "network", host);
    if (request.auth && !hasSecret(request.auth.secret)) throw new PluginPermissionError(pluginId, "secrets", request.auth.secret);
    requests.push(request);
    if (!options.http) throw new Error(`createTestHost: no http handler for ${request.method} ${request.url}`);
    const reply = await options.http(request);
    requireHttp();
    if (reply instanceof Response) return reply;
    if (typeof reply === "string") return new Response(reply);
    const headers = new Headers(reply.headers);
    if (reply.json !== undefined) {
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
      return new Response(JSON.stringify(reply.json), { status: reply.status ?? 200, headers });
    }
    return new Response(reply.text ?? "", { status: reply.status ?? 200, headers });
  };
  const ws: PluginWebSocket = {
    connect(raw, init) {
      requireActive();
      const url = URL.parse(raw);
      if (url?.protocol !== "wss:" || url.username || url.password) throw new PluginToolError("Expected a wss: URL without credentials.");
      allow("network", url.hostname);
      if (!options.wsConnect) throw new PluginToolError("createTestHost: no wsConnect mock configured");
      return options.wsConnect(url.href, init);
    },
  };
  const http: PluginHttp = {
    async getText(url, opts = {}) {
      const response = await answer({ method: "GET", url, headers: { ...opts.headers }, ...(opts.auth ? { auth: opts.auth } : {}) });
      const text = await response.text();
      requireHttp();
      // As the host does: a successful answer over the cap is refused, not cut.
      const cap = typeof opts.maxBytes === "number" && Number.isFinite(opts.maxBytes) && opts.maxBytes >= 1 ? opts.maxBytes : 4 * 1024 * 1024;
      if (response.ok && new TextEncoder().encode(text).byteLength > cap) throw new ConnectorTooLargeError(`The answer of ${url} is larger than ${cap} bytes.`);
      return { status: response.status, ok: response.ok, url: response.url || url, headers: response.headers, text };
    },
    async getJson<T>(url: string, opts: { headers?: Record<string, string>; auth?: PluginHttpAuth } = {}) {
      const response = await answer({ method: "GET", url, headers: { ...opts.headers }, ...(opts.auth ? { auth: opts.auth } : {}) });
      const rawText = await response.text();
      requireHttp();
      let data: T | null = null;
      try {
        data = rawText ? (JSON.parse(rawText) as T) : null;
      } catch {
        data = null;
      }
      return { status: response.status, ok: response.ok, url: response.url || url, headers: response.headers, data, rawText };
    },
    async head(url, opts = {}) {
      const response = await answer({ method: "HEAD", url, headers: { ...opts.headers }, ...(opts.auth ? { auth: opts.auth } : {}) });
      return { status: response.status, ok: response.ok, url: response.url || url, headers: response.headers };
    },
    async graphql<T>(url: string, query: string, variables?: Record<string, unknown>, opts: { headers?: Record<string, string>; auth?: PluginHttpAuth } = {}) {
      requireHttp();
      if (/^\s*(mutation|subscription)\b/i.test(query)) throw new ReadOnlyViolationError("Only GraphQL queries are allowed.");
      const response = await answer({ method: "POST", url, headers: { ...opts.headers }, ...(opts.auth ? { auth: opts.auth } : {}), graphql: { query, ...(variables ? { variables } : {}) } });
      const body = (await response.json()) as { data?: T; errors?: unknown };
      requireHttp();
      if (body.errors) throw new Error(`GraphQL errors: ${JSON.stringify(body.errors).slice(0, 300)}`);
      return body.data as T;
    },
  };

  // ---------------------------------------------------------------- messages
  const sent: SentMessage[] = [];
  let nextMessage = 1;
  const checkButtons = (rows: PluginButton[][] | undefined): PluginButton[][] => {
    if (rows === undefined) return [];
    if (!Array.isArray(rows) || rows.length > 8 || rows.some((row) => !Array.isArray(row) || row.length === 0 || row.length > BUTTONS_PER_ROW)) {
      throw new PluginToolError(`A message takes at most 8 rows of ${BUTTONS_PER_ROW} buttons.`);
    }
    for (const button of rows.flat()) {
      if (typeof button?.text !== "string" || !button.text.trim()) throw new PluginToolError("A button needs a text.");
      if (button.url !== undefined) {
        if (!/^https?:\/\//i.test(String(button.url))) throw new PluginToolError("A button link must be an http(s) address.");
      } else if (typeof button.action !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(button.action)) {
        throw new PluginToolError("A button needs a url or an action such as \"confirm\".");
      } else if ((button.data ?? "").length > 256) {
        throw new PluginToolError("Button data is limited to 256 characters.");
      }
    }
    return rows.map((row) => row.map((button) => ({ ...button })));
  };
  const send = async (scopeKey: string, markdown: string, opts: PluginSendOptions = {}, media?: PluginMedia): Promise<boolean> => {
    conversation(scopeKey);
    const text = typeof markdown === "string" ? markdown.trim() : "";
    if ((!text && !media) || !enabledIn(scopeKey)) return false;
    if (media && (!(media.bytes instanceof Uint8Array) || typeof media.filename !== "string")) throw new PluginToolError("Media needs bytes and a file name.");
    sent.push({
      scopeKey,
      markdown: text,
      buttons: checkButtons(opts.buttons),
      messageId: `m${nextMessage++}`,
      ...(media ? { media } : {}),
      ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
      ...(opts.threadId ? { threadId: opts.threadId } : {}),
      ...(opts.silent ? { silent: true } : {}),
    });
    return true;
  };
  const eventContext = (chat: PluginChat, signal: AbortSignal, at: { free: boolean; replyTo?: string; threadId?: string }): PluginEventContext => {
    const defaults = { ...(at.replyTo ? { replyTo: at.replyTo } : {}), ...(at.threadId ? { threadId: at.threadId } : {}) };
    return {
      chat,
      reply(markdown, opts) {
        if (!at.free) allow("automation", "notify");
        return send(chat.scopeKey, markdown, { ...defaults, ...opts });
      },
      replyMedia(media, opts) {
        if (!at.free) allow("automation", "notify");
        return send(chat.scopeKey, media?.caption ?? "", { ...defaults, ...opts }, media);
      },
      storage: guarded(chat.scopeKey, "chat"),
      signal,
    };
  };
  /** Runs `work` and returns the messages posted meanwhile. */
  const collect = async (work: () => unknown): Promise<SentMessage[]> => {
    const from = sent.length;
    await work();
    return sent.slice(from);
  };

  // ---------------------------------------------------------------- model, history, memory, learning
  const llmCalls: PluginLlmRequest[] = [];
  const toolImages: Uint8Array[] = [];
  const budgetLimit = options.llmBudget ?? DEFAULT_BUDGET;
  const state = { llmUsed: 0 };
  const budget = (): PluginLlmBudget => ({ limit: budgetLimit, used: state.llmUsed, remaining: Math.max(0, budgetLimit - state.llmUsed) });
  let llmLane: Promise<unknown> = Promise.resolve();
  const estimate = (text: string) => Math.ceil(text.length / 4);
  const history = new Map<string, PluginMessage[]>();
  const memory = new Map<string, PluginMemoryEntry[]>();
  const pendingMemories: Array<{ scopeKey: string; fact: string }> = [];
  let nextMemory = 1;
  const signals: PluginLearningSignal[] = [];
  const goalEvents: Array<{ tag: string; context: string }> = [];

  // ---------------------------------------------------------------- registrations
  const tools = new Map<string, PluginToolSpec>();
  const commands = new Map<string, PluginCommandSpec>();
  const playbooks = new Map<string, PluginPlaybookDefinition>();
  const skills: PluginSkillSpec[] = [];
  const drivers: AnyChannelDriver[] = [];
  const importers = new Map<string, AnyKbImporter>();
  let searchProvider: PluginSearchProvider | null = null;
  const media: { tts: PluginTtsProvider | null; stt: PluginSttProvider | null; image: PluginImageProvider | null } = { tts: null, stt: null, image: null };
  /** As the host does: the permission, a name, the backend's function, and one backend of a kind per plugin. */
  const registerMedia = (kind: "tts" | "stt" | "image", provider: unknown) => {
    requireActive();
    allow("automation", `provider:${kind}`);
    const method = kind === "tts" ? "synthesize" : kind === "stt" ? "transcribe" : "generate";
    const backend = provider as { id?: unknown; name?: unknown } & Record<string, unknown>;
    if (typeof backend?.name !== "string" || !backend.name.trim() || typeof backend[method] !== "function") {
      throw new Error(`plugin ${pluginId}: a ${kind} provider needs a name and a ${method} function`);
    }
    if (backend.id !== undefined && (typeof backend.id !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(backend.id))) {
      throw new Error(`plugin ${pluginId}: invalid ${kind} provider id ${String(backend.id)}`);
    }
    if (media[kind]) throw new Error(`plugin ${pluginId}: a ${kind} provider is already registered`);
    (media as Record<string, unknown>)[kind] = provider;
  };
  let webhook: PluginWebhookHandler | null = null;
  const timers: Array<(signal: AbortSignal) => unknown> = [];
  const disposers: Array<() => unknown> = [];
  const handlers = {
    message: [] as Array<(event: PluginMessage, ctx: PluginEventContext) => unknown>,
    member: [] as Array<(event: PluginMemberEvent, ctx: PluginEventContext) => unknown>,
    reaction: [] as Array<(event: PluginReactionEvent, ctx: PluginEventContext) => unknown>,
    action: [] as Array<(event: PluginActionEvent, ctx: PluginActionContext) => unknown>,
  };

  const api: PluginApi = {
    id: pluginId,
    config,
    timeZone: options.timeZone ?? "UTC",
    log,
    storage: guarded("", "plugin"),
    http,
    secrets: { consumer: `plugin:${pluginId}`, has: hasSecret },
    webhookPath: `/webhooks/plugin/${pluginId}`,
    notify: {
      async sendMarkdown(scopeKey, markdown, opts) {
        allow("automation", "notify");
        return send(scopeKey, markdown, opts);
      },
      async sendMedia(scopeKey, media, opts) {
        allow("automation", "notify");
        return send(scopeKey, media?.caption ?? "", opts, media);
      },
    },
    goals: {
      emitWebhook(tag, context) {
        allow("automation", "webhook");
        if (active) goalEvents.push({ tag, context });
        return 0;
      },
    },
    conversations: {
      isEnabled: (scopeKey) => parseScope(scopeKey) !== null && enabledIn(scopeKey),
      list() {
        requireActive();
        return [...new Set([...switches.keys(), ...history.keys(), ...titles.keys()])].filter((scopeKey) => parseScope(scopeKey) !== null && enabledIn(scopeKey)).sort();
      },
    },
    llm: {
      async generate(request) {
        allow("automation", "llm");
        requireActive();
        if (request?.scopeKey !== undefined) reachable(request.scopeKey);
        if (!/^[a-z][a-z0-9-]{0,31}$/.test(String(request?.purpose))) throw new PluginToolError("purpose must be a short lower-case label such as \"summary\".");
        if (!Array.isArray(request.messages) || request.messages.length === 0) throw new PluginToolError("messages must not be empty.");
        // As the host does: one call of a plugin at a time, so two cannot both slip under the limit.
        const run = llmLane.catch(() => undefined).then(async () => {
          requireActive();
          if (state.llmUsed >= budgetLimit) throw new PluginBudgetError(pluginId, budgetLimit, state.llmUsed);
          llmCalls.push(request);
          if (!options.llm) throw new Error("createTestHost: no llm handler");
          const reply = await options.llm(request);
          const text = typeof reply === "string" ? reply : reply.text;
          const input = (request.system ?? "") + request.messages.map((message) => message.content).join("\n");
          const usage = {
            inputTokens: typeof reply === "string" ? estimate(input) : reply.inputTokens ?? estimate(input),
            outputTokens: typeof reply === "string" ? estimate(text) : reply.outputTokens ?? estimate(text),
          };
          state.llmUsed += usage.inputTokens + usage.outputTokens;
          return { text, usage, budget: budget() };
        });
        llmLane = run;
        return run;
      },
      budget() {
        allow("automation", "llm");
        requireActive();
        return budget();
      },
    },
    history: {
      recent(scopeKey, limit = 20) {
        allow("storage", "chat-history");
        requireActive();
        reachable(scopeKey);
        const count = Math.min(Math.max(Math.trunc(limit) || 20, 1), 50);
        return (history.get(scopeKey) ?? []).slice(-count);
      },
    },
    memory: {
      async search(scopeKey, query, opts = {}) {
        allow("storage", "memory");
        requireActive();
        reachable(scopeKey);
        const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
        return (memory.get(scopeKey) ?? [])
          .filter((entry) => words.length === 0 || words.some((word) => entry.fact.toLowerCase().includes(word)))
          .slice(0, Math.min(Math.max(opts.limit ?? 5, 1), 20));
      },
      async save(scopeKey, fact, opts = {}) {
        allow("storage", "memory");
        if (!active) return { status: "refused", reason: "the plugin is not active" };
        reachable(scopeKey);
        const text = typeof fact === "string" ? fact.replace(/\s+/g, " ").trim() : "";
        if (!text || text.length > 500) return { status: "refused", reason: "a fact is 1 to 500 characters" };
        const entries = memory.get(scopeKey) ?? [];
        const same = entries.find((entry) => entry.fact === text);
        if (same) return { status: "duplicate", id: same.id };
        if (options.memoryMode === "confirm") {
          pendingMemories.push({ scopeKey, fact: text });
          return { status: "pending" };
        }
        const entry: PluginMemoryEntry = { id: nextMemory++, fact: text, category: opts.category ?? "fact", about: opts.about ?? null, source: `plugin:${pluginId}`, createdAt: now() };
        memory.set(scopeKey, [...entries, entry]);
        return { status: "saved", id: entry.id };
      },
    },
    learning: {
      signal(signal) {
        allow("automation", "learning-signal");
        if (!signal || typeof signal.scopeKey !== "string" || (signal.outcome !== "success" && signal.outcome !== "failure")) return false;
        conversation(signal.scopeKey);
        if (!enabledIn(signal.scopeKey) || (signal.turnId === undefined && signal.messageId === undefined)) return false;
        signals.push({ ...signal });
        return true;
      },
    },
    tool(spec) {
      requireActive();
      if (typeof spec?.name !== "string") throw new Error(`plugin ${pluginId}: a tool needs a name`);
      if (!isValidPluginToolName(spec.name)) throw new Error(`plugin ${pluginId}: tool ${spec.name}: invalid name or a prefix reserved for core tools`);
      allow("tools", spec.name);
      if (tools.has(spec.name)) throw new Error(`plugin ${pluginId}: tool ${spec.name} is registered twice`);
      tools.set(spec.name, spec as unknown as PluginToolSpec);
    },
    playbook(def) {
      requireActive();
      allow("automation", `playbook:${def.id}`);
      playbooks.set(def.id, def as unknown as PluginPlaybookDefinition);
    },
    channel(driver) {
      requireActive();
      allow("channel", driver.platform);
      drivers.push(driver);
    },
    webhook(handler) {
      requireActive();
      allow("automation", "webhook");
      if (webhook) throw new Error(`plugin ${pluginId}: webhook handler is already registered`);
      webhook = handler;
    },
    command(spec) {
      requireActive();
      const name = typeof spec?.name === "string" ? spec.name : "";
      if (!COMMAND_NAME_RE.test(name) || RESERVED_COMMANDS.includes(name)) throw new Error(`plugin ${pluginId}: command /${name}: invalid or reserved name`);
      allow("automation", `command:${name}`);
      if (commands.has(name)) throw new Error(`plugin ${pluginId}: command /${name} is registered twice`);
      if (typeof spec.handler !== "function" || !Array.isArray(spec.anyOf) || spec.anyOf.length === 0 || typeof spec.description !== "string" || !spec.description.trim()) {
        throw new Error(`plugin ${pluginId}: command /${name}: description, anyOf and handler are required`);
      }
      commands.set(name, spec);
    },
    on(event: string, handler: (...args: never[]) => unknown) {
      requireActive();
      if (typeof handler !== "function") throw new Error(`plugin ${pluginId}: on("${event}") needs a handler`);
      if (event === "message") allow("automation", "observe:message");
      else if (event === "member" || event === "reaction") allow("automation", `event:${event}`);
      else if (event !== "action") throw new Error(`plugin ${pluginId}: unknown event ${String(event)}`);
      (handlers[event as keyof typeof handlers] as unknown[]).push(handler);
    },
    skill(spec) {
      requireActive();
      allow("automation", "skills");
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(String(spec?.id)) || !spec.name?.trim() || !spec.description?.trim() || !spec.content?.trim()) {
        throw new Error(`plugin ${pluginId}: skill ${String(spec?.id)}: id, name, description and content are required`);
      }
      skills.push(spec);
    },
    provide(kind: string, provider: unknown) {
      requireActive();
      if (kind === "search") {
        allow("automation", "provider:search");
        if (searchProvider) throw new Error(`plugin ${pluginId}: a search provider is already registered`);
        searchProvider = provider as PluginSearchProvider;
      } else if (kind === "kb-importer") {
        allow("automation", "provider:kb-import");
        const importer = provider as AnyKbImporter;
        if (!/^[a-z][a-z0-9-]{0,31}$/.test(String(importer?.id)) || typeof importer.fetch !== "function" || typeof importer.sourceSchema?.safeParse !== "function") {
          throw new Error(`plugin ${pluginId}: knowledge-base importer ${String(importer?.id)}: id, sourceSchema and fetch are required`);
        }
        if (importers.has(importer.id)) throw new Error(`plugin ${pluginId}: knowledge-base importer ${importer.id} is registered twice`);
        importers.set(importer.id, importer);
      } else if (kind === "tts" || kind === "stt" || kind === "image") {
        registerMedia(kind, provider);
      } else {
        throw new Error(`plugin ${pluginId}: unknown provider kind ${String(kind)}`);
      }
    },
    ttsProvider(provider) {
      registerMedia("tts", provider);
    },
    sttProvider(provider) {
      registerMedia("stt", provider);
    },
    imageProvider(provider) {
      registerMedia("image", provider);
    },
    every(ms, fn) {
      requireActive();
      allow("automation", "interval");
      if (!Number.isFinite(ms) || ms < 60_000) throw new Error(`plugin ${pluginId}: an interval is at least 60 000 ms`);
      timers.push(fn);
    },
    onDispose(fn) {
      requireActive();
      disposers.push(fn);
    },
  };

  let stopping: Promise<void> | undefined;
  const stopHost = () => stopping ??= (async () => {
    active = false;
    lifetime.abort(new Error("plugin stopped"));
    const results = await Promise.allSettled(disposers.reverse().map(async (dispose) => dispose()));
    disposed.abort();
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  })();

  try { await plugin.setup(api as never); }
  catch (err) {
    await stopHost().catch(() => undefined);
    throw err;
  }

  const callerOf = (input: Partial<PluginCaller> | undefined): PluginCaller => {
    const isOwner = input?.isOwner ?? false;
    return {
      id: input?.id === undefined ? TEST_USER.id : input.id,
      name: input?.name ?? TEST_USER.name,
      isOwner,
      capabilities: input?.capabilities ?? (isOwner ? OWNER_CAPS : ["chat"]),
    };
  };
  /** The checks the core's tool executor and command router make before plugin code runs. */
  const admit = (what: string, spec: { anyOf: readonly Capability[]; scopes?: readonly string[]; ownerDmOnly?: boolean }, chat: PluginChat, caller: PluginCaller, isOwnerDm: boolean) => {
    if (!enabledIn(chat.scopeKey)) throw new PluginScopeError(pluginId, chat.scopeKey);
    if (!(spec.scopes ?? ["chat", "dm"]).includes(chat.type)) throw new PluginToolError(`${what} is not available in this kind of conversation.`);
    if ((spec.ownerDmOnly || spec.anyOf.includes("system")) && !isOwnerDm) throw new PluginToolError(`${what} works only in the owner's direct chat.`);
    if (!spec.anyOf.some((capability) => caller.capabilities.includes(capability))) throw new PluginToolError(`${what}: the caller lacks the capability (${spec.anyOf.join(" or ")}).`);
  };
  const signalOf = (extra?: AbortSignal) => (extra ? AbortSignal.any([extra, lifetime.signal]) : lifetime.signal);

  const host: TestHost = {
    plugin,
    permissions,
    config,
    tools,
    commands,
    playbooks,
    skills,
    drivers,
    importers,
    get searchProvider() {
      return searchProvider;
    },
    get ttsProvider() {
      return media.tts;
    },
    get sttProvider() {
      return media.stt;
    },
    get imageProvider() {
      return media.image;
    },
    sent,
    logs,
    signals,
    goalEvents,
    requests,
    llmCalls,
    toolImages,
    pendingMemories,
    get llmUsed() {
      return state.llmUsed;
    },
    set llmUsed(value: number) {
      state.llmUsed = value;
    },
    enable: (scopeKey) => void (conversation(scopeKey), switches.set(scopeKey, true)),
    disable: (scopeKey) => void (conversation(scopeKey), switches.set(scopeKey, false)),
    storage: (scopeKey = "") => rawStore(scopeKey),
    seedHistory(scopeKey, messages) {
      conversation(scopeKey);
      const list = history.get(scopeKey) ?? [];
      for (const message of messages) {
        list.push({ scopeKey, messageId: `h${list.length + 1}`, sender: { ...TEST_USER }, attachments: [], at: now(), ...message });
      }
      history.set(scopeKey, list);
    },
    seedMemory(scopeKey, fact, extra = {}) {
      conversation(scopeKey);
      const entry: PluginMemoryEntry = { id: nextMemory++, fact, category: extra.category ?? "fact", about: extra.about ?? null, source: extra.source ?? "tool", createdAt: now() };
      memory.set(scopeKey, [...(memory.get(scopeKey) ?? []), entry]);
      return entry;
    },
    memories: (scopeKey) => [...(memory.get(scopeKey) ?? [])],

    async callTool(name, args = {}, opts = {}) {
      const spec = tools.get(name);
      if (!spec) throw new Error(`createTestHost: no tool named ${name}`);
      const chat = chatOf(opts.scopeKey ?? TEST_CHAT, opts.chatTitle);
      const caller = callerOf(opts.caller);
      const isOwnerDm = opts.isOwnerDm ?? (caller.isOwner && chat.type === "dm");
      admit(`Tool ${name}`, spec, chat, caller, isOwnerDm);
      const parsed = spec.schema.safeParse(args);
      if (!parsed.success) throw new PluginToolError(`Invalid arguments for ${name}: ${parsed.error.issues[0]?.message ?? "check the schema"}`);
      const room = Math.min(4, Math.max(0, opts.images ?? 4));
      let attached = 0;
      let open = true;
      // The four kinds the host takes, by their first bytes.
      const isImage = (b: Uint8Array) => {
        const head = String.fromCharCode(...b.subarray(0, 12));
        return head.startsWith("\xff\xd8\xff") || head.startsWith("\x89PNG\r\n\x1a\n") || head.startsWith("GIF87a") || head.startsWith("GIF89a") || (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP");
      };
      try {
        return await spec.execute(parsed.data, {
        caller,
        chat,
        isOwnerDm,
        ...(opts.turn ? { turn: opts.turn } : {}),
        signal: signalOf(opts.signal),
        storage: guarded(chat.scopeKey, "chat"),
        http,
          ...(room > 0 ? { images: {
            get remaining() { return open ? room - attached : 0; },
            attach(bytes: Uint8Array): number | false {
              if (!open || attached >= room || !(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > 4 * 1024 * 1024 || !isImage(bytes)) return false;
              toolImages.push(bytes.slice());
              return ++attached;
            },
          } } : {}),
        });
      } finally {
        open = false;
      }
    },

    command(text, opts = {}) {
      const match = /^\/([a-z][a-z0-9_]{0,31})(?:@\S+)?(?:\s+([\s\S]*))?$/i.exec(text.trim());
      if (!match) throw new Error(`createTestHost: not a command: ${text}`);
      const name = match[1]!.toLowerCase();
      const spec = commands.get(name);
      if (!spec) throw new Error(`createTestHost: no command /${name}`);
      const chat = chatOf(opts.scopeKey ?? TEST_CHAT, opts.chatTitle);
      const caller = callerOf(opts.caller);
      const isOwnerDm = opts.isOwnerDm ?? (caller.isOwner && chat.type === "dm");
      const messageId = opts.messageId ?? "c1";
      return collect(async () => {
        try {
          admit(`/${name}`, spec, chat, caller, isOwnerDm);
          const context: PluginCommandContext = {
            ...eventContext(chat, signalOf(opts.signal), { free: true, replyTo: messageId, ...(opts.threadId ? { threadId: opts.threadId } : {}) }),
            command: name,
            args: (match[2] ?? "").trim(),
            caller,
            isOwnerDm,
            messageId,
            ...(opts.threadId ? { threadId: opts.threadId } : {}),
            http,
          };
          await spec.handler(context);
        } catch (err) {
          // The caller reads a `PluginToolError`; anything else is a bug the test should see.
          if (!(err instanceof PluginToolError)) throw err;
          sent.push({ scopeKey: chat.scopeKey, markdown: err.message, buttons: [], replyTo: messageId, messageId: `m${nextMessage++}` });
        }
      });
    },

    message(input) {
      const scopeKey = input.scopeKey ?? TEST_CHAT;
      const message: PluginMessage = { scopeKey, messageId: `u${nextMessage++}`, sender: { ...TEST_USER }, attachments: [], at: now(), ...input };
      const list = history.get(scopeKey) ?? [];
      list.push(message);
      history.set(scopeKey, list);
      return collect(async () => {
        if (!enabledIn(scopeKey)) return;
        const context = eventContext(chatOf(scopeKey), lifetime.signal, { free: false, ...(message.threadId ? { threadId: message.threadId } : {}) });
        for (const handler of handlers.message) await handler(message, context);
      });
    },
    member(input) {
      const event: PluginMemberEvent = { scopeKey: TEST_CHAT, user: { ...TEST_USER }, at: now(), ...input };
      return collect(async () => {
        if (!enabledIn(event.scopeKey)) return;
        const context = eventContext(chatOf(event.scopeKey), lifetime.signal, { free: false });
        for (const handler of handlers.member) await handler(event, context);
      });
    },
    reaction(input) {
      const event: PluginReactionEvent = { scopeKey: TEST_CHAT, user: { ...TEST_USER }, added: [], removed: [], at: now(), ...input };
      return collect(async () => {
        if (!enabledIn(event.scopeKey)) return;
        const context = eventContext(chatOf(event.scopeKey), lifetime.signal, { free: false });
        for (const handler of handlers.reaction) await handler(event, context);
      });
    },
    press(message, button, opts = {}) {
      const pressed = typeof button === "string" ? message.buttons.flat().find((candidate) => candidate.action === button || candidate.text === button) : button;
      if (!pressed?.action) throw new Error("createTestHost: this message has no such action button");
      const user = opts.user ?? TEST_USER;
      return collect(async () => {
        if (!enabledIn(message.scopeKey)) return;
        // The real host answers "not for you" itself; the plugin never sees the press.
        if (pressed.onlyFor && pressed.onlyFor !== user.id) return;
        const event: PluginActionEvent = { action: pressed.action!, data: pressed.data ?? "", scopeKey: message.scopeKey, user, messageId: message.messageId };
        const context: PluginActionContext = {
          ...eventContext(chatOf(message.scopeKey), lifetime.signal, { free: true }),
          async edit(markdown, editOptions = {}) {
            const text = typeof markdown === "string" ? markdown.trim() : "";
            if (!text || !enabledIn(message.scopeKey)) return false;
            message.markdown = text;
            message.buttons = checkButtons(editOptions.buttons);
            message.edited = true;
            return true;
          },
        };
        for (const handler of handlers.action) await handler(event, context);
      });
    },

    async search(query) {
      requireActive();
      if (!searchProvider) throw new Error("createTestHost: the plugin registered no search provider");
      return searchProvider.search(typeof query === "string" ? { query, count: 5 } : query, { http, signal: lifetime.signal });
    },
    async synthesize(request) {
      requireActive();
      if (!media.tts) throw new Error("createTestHost: the plugin registered no tts provider");
      return media.tts.synthesize(typeof request === "string" ? { text: request, format: "mp3" } : request, { http, ws, signal: lifetime.signal });
    },
    async transcribe(request) {
      requireActive();
      if (!media.stt) throw new Error("createTestHost: the plugin registered no stt provider");
      return media.stt.transcribe(request, { http, ws, signal: lifetime.signal });
    },
    async generateImage(request) {
      requireActive();
      if (!media.image) throw new Error("createTestHost: the plugin registered no image provider");
      return media.image.generate(typeof request === "string" ? { prompt: request } : request, { http, ws, signal: lifetime.signal });
    },
    async fetchKb(importerId, source, previous = new Map()) {
      requireActive();
      const importer = importers.get(importerId);
      if (!importer) throw new Error(`createTestHost: no knowledge-base importer named ${importerId}`);
      return importer.fetch(importer.sourceSchema.parse(source), { http, signal: lifetime.signal, storage: guarded("", "plugin"), previous, log });
    },
    async webhook(request) {
      requireActive();
      if (!webhook) throw new Error("createTestHost: the plugin registered no webhook");
      return webhook(request);
    },
    async channel(opts = {}) {
      requireActive();
      const driver = opts.platform === undefined ? drivers[0] : drivers.find((candidate) => candidate.platform === opts.platform);
      if (!driver) throw new Error(`createTestHost: the plugin registered no channel driver${opts.platform ? ` for ${opts.platform}` : ""}`);
      const instanceId = opts.instanceId ?? "test";
      if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(instanceId)) throw new Error(`createTestHost: invalid instance id ${instanceId}`);
      const secrets = new Map(Object.entries(opts.secrets ?? {}));
      const stopper = new AbortController();
      const finished = new AbortController();
      const closed = AbortSignal.any([finished.signal, disposed.signal]);
      const signal = AbortSignal.any([stopper.signal, lifetime.signal]);
      const events: InboundEvent[] = [];
      const channelRequests: Request[] = [];
      const statuses: Array<Record<string, unknown>> = [];
      let running = false;
      const accept = (event: InboundEvent) => {
        const from = event.type === "message" ? event.message.instanceId : event.type === "member" ? event.event.instanceId : event.type === "action" ? event.action.instanceId : event.type === "reaction" ? event.reaction.instanceId : event.service.instanceId;
        // The real host refuses an event that names another instance.
        if (from !== instanceId) throw new Error(`createTestHost: the driver delivered an event of instance ${from} from instance ${instanceId}`);
        events.push(event);
      };
      const store = rawStore(`channel:${instanceId}`);
      const ctx: ChannelInstanceContext = {
        instanceId,
        platform: driver.platform,
        name: opts.name ?? instanceId,
        config: (driver.instanceConfigSchema as z.ZodType).parse(opts.config ?? {}),
        proxyMode: opts.proxyMode ?? "inherit",
        log: logger(closed),
        storage: guarded(`channel:${instanceId}`, "plugin", closed),
        secrets: {
          consumer: `channel:${instanceId}`,
          has(name) { requireActive(signal); return secrets.has(name); },
          resolve(name) {
            requireActive(signal);
            const value = secrets.get(name);
            if (value === undefined) throw new PluginPermissionError(pluginId, "secrets", name);
            return value;
          },
        },
        http: {
          async fetch(input, init) {
            requireHttp(signal);
            const request = new Request(String(input), { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
            const url = new URL(request.url);
            if (url.protocol !== "https:" && url.protocol !== "http:") throw new PluginToolError(`Invalid URL: ${request.url}`);
            if (!hostAllowed(permissions.network, url.hostname)) throw new PluginPermissionError(pluginId, "network", url.hostname);
            // `clone()` is typed by the fetch implementation, not as the global `Request`.
            channelRequests.push(request.clone() as unknown as Request);
            if (!opts.http) throw new Error(`createTestHost: no http handler for ${request.method} ${request.url}`);
            const response = await opts.http(request);
            requireHttp(signal);
            return response;
          },
        },
        ws: {
          connect() {
            requireActive(signal);
            throw new Error("createTestHost: the mock host opens no WebSocket; test the driver's frame handling directly");
          },
        },
        signal,
        webhookPath: `/webhooks/channel/${instanceId}`,
        wsPath: `/ws/channel/${instanceId}`,
        inbound: {
          async dispatch(event) {
            if (!running || signal.aborted) return false;
            accept(event);
            return true;
          },
        },
        actions: { lookup() { requireActive(signal); return null; } },
        verification: { isPending() { requireActive(signal); return false; } },
        reportStatus(status) { if (!signal.aborted) statuses.push({ ...status }); },
      };
      const adapter = await driver.createInstance(ctx);
      for (const tool of adapter.tools ?? []) allow("tools", tool.name);
      let stopping: Promise<void> | undefined;
      const stop = () => stopping ??= (async () => {
        const started = running;
        running = false;
        stopper.abort(new Error("instance stopped"));
        try { if (started) await adapter.stop(); }
        finally { finished.abort(); }
      })();
      if (opts.start !== false) {
        await adapter.start(accept);
        running = true;
      }
      disposers.push(stop);
      return { ctx, adapter, events, requests: channelRequests, statuses, logs, storage: store, stop };
    },
    async tick() {
      requireActive();
      for (const fn of timers) await fn(lifetime.signal);
    },
    playbookContext<P>(params: P, overrides: Partial<PluginPlaybookContext<P>> = {}) {
      const gaps: CoverageGap[] = [];
      return {
        params,
        now: now(),
        signal: lifetime.signal,
        timeZone: options.timeZone ?? "UTC",
        lastSuccessfulRunAt: null,
        addGap: (gap: CoverageGap) => void gaps.push(gap),
        storage: guarded(TEST_CHAT, "chat"),
        http,
        instructionPrompt: "",
        analysis: async () => {
          throw new Error("createTestHost: pass `analysis` in the overrides to answer a playbook's model call");
        },
        byOwner: true,
        githubReaders: () => {
          throw new Error("createTestHost: pass `githubReaders` in the overrides to give a playbook its GitHub clients");
        },
        ...overrides,
        gaps,
      };
    },
    stop: stopHost,
  };
  return host;
}
