/**
 * Public types of the plugin SDK (docs/plugin-sdk.md).
 *
 * Everything a plugin sees is declared here and in the files next to this
 * one; nothing in this folder imports from the core. A plugin never receives
 * the database, the Cordis context, the LLM registry or another plugin's
 * data; a channel driver additionally receives what one chat platform
 * connection needs (its own credentials and a platform HTTP client).
 */
import type { z } from "zod";
import type {
  ChannelCapabilities,
  ChannelModeration,
  ChannelPort,
  InboundEvent,
  InboundSink,
  OutboundMedia,
} from "./channel";
import type { AdvisoryLookupClient, CoverageGap, GitHubReadOnlyClient } from "./connectors";
import type { PermissionDomain, PluginCategory, PluginPermissions, PluginRisk, PLUGIN_SCHEMA_VERSION, SDK_API_VERSION } from "./manifest";
import type { AnalysisMessage, AnalysisToolRunner, PlaybookShape } from "./playbook";
import type { Capability, Locale, PlatformId, ScopeType } from "./scope";

export const BUTTONS_PER_ROW = 8;
export const STORAGE_KEY_CHARS = 200;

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
  /** The body as text, whatever its type; `headers` tells what the server sent (`content-type`, `etag`, …). */
  getText(url: string, options?: PluginRequestOptions): Promise<PluginHttpResponse & { text: string }>;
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

/** Who is calling, as the core established it from the channel event. */
export interface PluginCaller {
  id: string | null;
  name: string;
  isOwner: boolean;
  capabilities: readonly Capability[];
}

/** The conversation a call or an event belongs to. */
export interface PluginChat {
  scopeKey: string;
  type: ScopeType;
  instanceId: string;
  chatId: string;
  title: string;
}

/** Trusted per-call context of a plugin tool, built by the core from the channel event. */
export interface PluginToolContext {
  caller: PluginCaller;
  chat: PluginChat;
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
    /** The turn this call belongs to; pass it to `api.learning.signal` to report how the work ended. */
    id?: string;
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
  /**
   * Shows images to the model beside the tool's result, for this turn only (since SDK 2.3.0). Absent when the chat
   * model or one of its backups cannot see images, the turn has no room for another image, a scheduled job runs the
   * tool, or the core is older: check before downloading anything.
   */
  images?: PluginToolImages;
}

/** Images a tool hands to the model with its result. They are never stored and are framed as untrusted material. */
export interface PluginToolImages {
  /** How many more images this call may attach (at most 4 per call, less when the turn is nearly full). */
  readonly remaining: number;
  /**
   * Attaches one image: JPEG, PNG, WebP or GIF by its content (a declared type is not asked for), at most 4 MiB.
   * Returns the number the model sees on that image ("Image 3": images of the whole turn are counted, so it need
   * not start at 1), to name it in the result. Returns false, and attaches nothing, for anything else, when no
   * room is left or after the call ended.
   */
  attach(bytes: Uint8Array): number | false;
}

export interface PluginToolSpec<S extends z.ZodObject = z.ZodObject> {
  /**
   * `^[a-z][a-z0-9_]{2,47}$`, unique across core and plugins, listed in `permissions.tools`, and not starting with a
   * prefix of `RESERVED_TOOL_PREFIXES` (`sys_`, `mod_`, `memory_`, … since SDK 2.6.0).
   */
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

export interface PluginPlaybookContext<P = unknown> {
  params: P;
  /** Run start (epoch ms); every stage sees the same clock. */
  now: number;
  signal?: AbortSignal;
  /** Bot-wide time zone; a playbook may override it with its own param. */
  timeZone: string;
  /** Previous successful commit time, null on the very first run. */
  lastSuccessfulRunAt: number | null;
  /** Records a coverage gap found after collection; it reaches the report and the run record. */
  addGap(gap: CoverageGap): void;
  storage: PluginStorage;
  http: PluginHttp;
  /** The owner's instructions for this job. */
  instructionPrompt: string;
  /** One bounded model analysis per run, in the `analyze` stage only. */
  analysis(options: { messages: AnalysisMessage[]; tools?: AnalysisToolRunner; maxIterations?: number }): Promise<{ text: string; hitIterationLimit: boolean }>;
  byOwner: boolean;
  githubReaders(options: { secretName?: string; apiBase?: string; osvApiBase?: string; nvdApiBase?: string; kevUrl?: string }): { github: GitHubReadOnlyClient; advisory: AdvisoryLookupClient };
}

export type PluginPlaybookDefinition<P = unknown, S = unknown, C = unknown, A = unknown> =
  Omit<PlaybookShape<P, S, C, A, PluginPlaybookContext<P>>, "secretConsumer">;

// ---------------------------------------------------------------- conversations, events, commands (SDK 2.2)

/** A person in an event: the platform's id and display name. */
export interface PluginUser {
  id: string;
  name: string;
  isBot?: boolean;
}

/**
 * A message as a plugin may read it: text and metadata. Registered secrets are
 * masked in `text`; the bytes of attachments are never available.
 */
export interface PluginMessage {
  scopeKey: string;
  messageId: string;
  /** Thread / forum topic, when the platform has threads. */
  threadId?: string;
  /** `id` is null for an anonymous administrator or a post made as the chat itself. */
  sender: { id: string | null; name: string; isBot?: boolean };
  text: string;
  replyToMessageId?: string;
  /** Author of the replied-to message, when the platform reports one. */
  replyToUserId?: string;
  attachments: Array<{ kind: string; filename?: string; mime?: string; size?: number }>;
  /** Epoch milliseconds. */
  at: number;
}

/** Someone joined (after join verification, where it is on) or left a group. */
export interface PluginMemberEvent {
  kind: "joined" | "left";
  scopeKey: string;
  user: PluginUser;
  /** Epoch milliseconds. */
  at: number;
}

/** Someone changed their reactions on a recorded message. */
export interface PluginReactionEvent {
  scopeKey: string;
  messageId: string;
  user: PluginUser;
  added: string[];
  removed: string[];
  /** Epoch milliseconds. */
  at: number;
}

/** A press of a button this plugin put under one of its messages. */
export interface PluginActionEvent {
  /** The `action` of the pressed button. */
  action: string;
  /** The `data` of the pressed button (`""` when it had none). */
  data: string;
  scopeKey: string;
  user: PluginUser;
  /** The message the button is under, when the platform reports it. */
  messageId?: string;
}

/**
 * A button under a plugin message. `action` comes back as an `action` event
 * of this plugin, in the same conversation; `url` opens a link instead.
 */
export interface PluginButton {
  text: string;
  /** `^[a-z][a-z0-9_-]{0,31}$`. */
  action?: string;
  /** Up to 256 characters handed back with the press. */
  data?: string;
  url?: string;
  /** Only this user may press the button; others are told it is not for them. */
  onlyFor?: string;
}

export interface PluginSendOptions {
  /** Rows of buttons under the message. */
  buttons?: PluginButton[][];
  /** Message id to reply to. */
  replyTo?: string;
  /** Thread / forum topic to post into. */
  threadId?: string;
  /** Send without a notification sound, where supported. */
  silent?: boolean;
}

/** One file a plugin sends; the core scrubs the caption and caps the size. */
export type PluginMedia = Pick<OutboundMedia, "kind" | "bytes" | "filename" | "mime" | "caption">;

/** What a hook handler may do in the conversation its event came from. */
export interface PluginEventContext {
  chat: PluginChat;
  /** Sends scrubbed Markdown to this conversation. Outside a command it needs `automation`: `notify`. */
  reply(markdown: string, options?: PluginSendOptions): Promise<boolean>;
  /** Sends one media message to this conversation (same permission as `reply`). */
  replyMedia(media: PluginMedia, options?: Omit<PluginSendOptions, "buttons">): Promise<boolean>;
  /** Storage bound to this plugin and this conversation (`permissions.storage`: `chat`). */
  storage: PluginStorage;
  /** Aborts when the handler's time is up or the plugin stops. */
  signal: AbortSignal;
}

/** The context of an `action` event: it can also rewrite the message that carries the button. */
export interface PluginActionContext extends PluginEventContext {
  /** Replaces the text (and buttons) of the message the button is under; false when the platform cannot edit. */
  edit(markdown: string, options?: Pick<PluginSendOptions, "buttons">): Promise<boolean>;
}

/** The context of a slash command. */
export interface PluginCommandContext extends PluginEventContext {
  /** The command as typed, without `/` and without a bot suffix. */
  command: string;
  /** Everything after the command name, trimmed. */
  args: string;
  caller: PluginCaller;
  /** True only in an owner's own direct chat. */
  isOwnerDm: boolean;
  /** The message that carried the command. */
  messageId: string;
  threadId?: string;
  /** Read-only HTTP acting on the caller's behalf. */
  http: PluginHttp;
}

export interface PluginCommandSpec {
  /** `^[a-z][a-z0-9_]{0,31}$`; listed in `permissions.automation` as `command:<name>`; not one of the core's own commands. */
  name: string;
  /** One line shown by `/help` and in the platform's command menu. */
  description: string;
  /** The same line in other languages; the reader's language is used when it is given. */
  descriptions?: Partial<Record<Locale, string>>;
  /** Argument hint shown by `/help`, such as `<text>`. */
  usage?: string;
  /** The caller needs at least one of these capabilities. `system` implies owner-DM-only. */
  anyOf: readonly [Capability, ...Capability[]];
  /** Where the command works: groups (`chat`) and direct chats (`dm`); default both. */
  scopes?: readonly ("chat" | "dm")[];
  ownerDmOnly?: boolean;
  /** Default 30 000 ms, at most 120 000 ms. */
  timeoutMs?: number;
  /** Throw `PluginToolError` for a failure the caller should read. */
  handler(ctx: PluginCommandContext): unknown;
}

/** The conversations this plugin is switched on for. */
export interface PluginConversations {
  /** Whether the plugin may act in `scopeKey`. */
  isEnabled(scopeKey: string): boolean;
  /** Scope keys of the known conversations where the plugin is enabled. */
  list(): string[];
}

// ---------------------------------------------------------------- model, history, memory, learning (SDK 2.2)

export interface PluginLlmBudget {
  /** Tokens (input plus output) the plugin may use per day; set by the operator. */
  limit: number;
  /** Tokens used since midnight in the service's time zone. */
  used: number;
  remaining: number;
}

export interface PluginLlmRequest {
  /** A short label for logs: `^[a-z][a-z0-9-]{0,31}$`. */
  purpose: string;
  system?: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  /** A conversation the call is made for; recorded with its usage. The plugin must be enabled there. */
  scopeKey?: string;
  signal?: AbortSignal;
}

export interface PluginLlmResult {
  text: string;
  usage: { inputTokens: number; outputTokens: number };
  budget: PluginLlmBudget;
}

/**
 * Model calls for a plugin (`permissions.automation`: `llm`): the service's
 * fast model, without tools, metered against the plugin's daily budget.
 * Registered secrets are masked in what is sent and in what comes back.
 */
export interface PluginLlm {
  /** Throws `PluginBudgetError` once the daily budget is used up. */
  generate(request: PluginLlmRequest): Promise<PluginLlmResult>;
  budget(): PluginLlmBudget;
}

/** Recent messages of a conversation (`permissions.storage`: `chat-history`). */
export interface PluginHistory {
  /** The newest `limit` messages (default 20, at most 50), oldest first. */
  recent(scopeKey: string, limit?: number): PluginMessage[];
}

export const PLUGIN_MEMORY_CATEGORIES = ["fact", "preference", "event"] as const;
export type PluginMemoryCategory = (typeof PLUGIN_MEMORY_CATEGORIES)[number];

export interface PluginMemoryEntry {
  id: number;
  fact: string;
  category: string;
  /** The user the fact is about, when it is about one person. */
  about: string | null;
  /** Who wrote it: `tool`, `auto`, `plugin:<id>`, … */
  source: string;
  /** Epoch milliseconds. */
  createdAt: number;
}

export interface PluginMemorySave {
  category?: PluginMemoryCategory;
  /** The user the fact is about. */
  about?: string;
  /** Forget the fact after this many days (1 to 365). */
  expiresInDays?: number;
}

export interface PluginMemorySaveResult {
  /** `pending`: the operator reviews facts before they are kept. `refused`: the text was not accepted. */
  status: "saved" | "duplicate" | "pending" | "refused";
  id?: number;
  reason?: string;
}

/**
 * The memory of the conversations a plugin is enabled in
 * (`permissions.storage`: `memory`). A person's own profile, the owner's
 * global rules and every other conversation are out of reach.
 */
export interface PluginMemory {
  search(scopeKey: string, query: string, options?: { limit?: number }): Promise<PluginMemoryEntry[]>;
  /** Saves a fact through the core's write path, tagged `plugin:<id>` and listed in the learning ledger. */
  save(scopeKey: string, fact: string, options?: PluginMemorySave): Promise<PluginMemorySaveResult>;
}

export interface PluginLearningSignal {
  scopeKey: string;
  /** How the work ended. */
  outcome: "success" | "failure";
  /** The turn the work belongs to (`ctx.turn.id` of a tool call), or … */
  turnId?: string;
  /** … a message of that turn: the trigger message or one of the agent's replies. */
  messageId?: string;
  /** One line of what happened, at most 300 characters. */
  note?: string;
}

/**
 * Outcome reports for a turn (`permissions.automation`: `learning-signal`).
 * A report is kept with the turn as evidence from untrusted content: the
 * operator sees it among the turn's traces, and it never changes a lesson, a
 * skill or a memory.
 */
export interface PluginLearning {
  /** False when the turn is unknown, belongs to another conversation or the plugin is switched off there. */
  signal(signal: PluginLearningSignal): boolean;
}

/** A `SKILL.md` a plugin ships: prompt text that teaches the agent to use the plugin's tools. */
export interface PluginSkillSpec {
  /** `^[a-z][a-z0-9-]{0,31}$`; the skill is listed as `<pluginId>-<id>`. */
  id: string;
  name: string;
  /** One line for the skill catalog: when the skill helps. */
  description: string;
  /** The Markdown body the agent reads through `skill_read` (no frontmatter). */
  content: string;
  /** Words that make the skill relevant to a message. */
  triggers?: readonly string[];
}

// ---------------------------------------------------------------- providers (SDK 2.2)

export interface PluginSearchQuery {
  query: string;
  /** How many results the caller wants (1 to 10). */
  count: number;
  freshness?: "day" | "week" | "month" | "year";
  /** Restrict the search to this domain (`example.com`). */
  site?: string;
}

export interface PluginSearchResult {
  title: string;
  url: string;
  snippet?: string;
  /** ISO date, when the source gives one. */
  publishedAt?: string;
}

/** An extra `web_search` backend (`permissions.automation`: `provider:search`). */
export interface PluginSearchProvider {
  /** Shown in the console where the operator picks the backend. */
  name: string;
  search(query: PluginSearchQuery, ctx: { http: PluginHttp; signal: AbortSignal }): Promise<PluginSearchResult[]>;
}

// ---------------------------------------------------------------- media providers (SDK 2.6.0, DU-31)

export interface PluginWebSocketOptions {
  headers?: Record<string, string>;
  protocols?: string | string[];
}

/**
 * Guarded outbound WebSockets for media providers only (SDK 2.7.0). The host accepts only `wss:` to
 * `permissions.network` hosts, rejects internal names and non-public IP literals, and follows the
 * `webAndPlugins` proxy route. Up to four sockets per plugin, closed on request abort or plugin stop.
 */
export interface PluginWebSocket {
  connect(url: string, options?: PluginWebSocketOptions): WebSocket;
}

/** Audio formats a speech provider may answer with. */
export type PluginAudioFormat = "mp3" | "opus" | "wav";

/** What the core asks a speech provider for. The text has registered secrets masked. */
export interface PluginTtsRequest {
  text: string;
  /** A voice the provider listed in `voices`, or the operator's voice; absent: the provider's default. */
  voice?: string;
  /** Default `mp3`. The provider may answer with another of the three formats and say so in `format`. */
  format?: PluginAudioFormat;
  /** Speaking rate, 1 being normal. */
  speed?: number;
}

export interface PluginTtsResult {
  /** The audio itself: at most 16 MiB, and the bytes must really be of `format`. */
  bytes: Uint8Array;
  /** `audio/mpeg`, `audio/ogg` or `audio/wav`. */
  mime: string;
  format: PluginAudioFormat;
}

/**
 * A speech backend (`permissions.automation`: `provider:tts`): the operator may choose it for the `tts` slot. Like a
 * search provider it has the plugin's read-only HTTP and no tools; the core meters each call and checks what comes back.
 */
export interface PluginTtsProvider {
  /** `^[a-z][a-z0-9-]{0,31}$`, recorded as the model of the call; default `default`. */
  id?: string;
  /** Shown in the console where the operator picks the backend. */
  name: string;
  /** Voices the provider has; a request names one of them or none. */
  voices?: readonly string[];
  synthesize(request: PluginTtsRequest, ctx: { http: PluginHttp; ws: PluginWebSocket; signal: AbortSignal }): Promise<PluginTtsResult>;
}

/** What the core asks a transcription provider for: one voice message or audio file, at most 10 MiB. */
export interface PluginSttRequest {
  bytes: Uint8Array;
  /** `audio/ogg`, `audio/mpeg`, … */
  mime: string;
  filename?: string;
  /** The language of the audio when it is known (`en`, `zh`). */
  language?: string;
}

export interface PluginSttResult {
  /** The transcript; registered secrets are masked in it before anyone reads it. */
  text: string;
  /** The language the provider heard. */
  language?: string;
}

/** A transcription backend (`permissions.automation`: `provider:stt`) the operator may choose for the `stt` slot. */
export interface PluginSttProvider {
  /** `^[a-z][a-z0-9-]{0,31}$`, recorded as the model of the call; default `default`. */
  id?: string;
  name: string;
  transcribe(request: PluginSttRequest, ctx: { http: PluginHttp; ws: PluginWebSocket; signal: AbortSignal }): Promise<PluginSttResult>;
}

/** What the core asks an image provider for. The prompt has registered secrets masked. */
export interface PluginImageRequest {
  prompt: string;
  /** `1024x1024`, when the caller named a size. */
  size?: string;
  /** `16:9`, when the caller named a shape. */
  aspectRatio?: string;
}

export interface PluginImageResult {
  /** A GIF, JPEG, PNG or WebP image of at most 16 MiB; `mime` must match its bytes. */
  bytes: Uint8Array;
  mime: string;
  /** The prompt the provider actually used, when it rewrote it. */
  revisedPrompt?: string;
}

/** An image backend (`permissions.automation`: `provider:image`) the operator may choose for the `image` slot. */
export interface PluginImageProvider {
  /** `^[a-z][a-z0-9-]{0,31}$`, recorded as the model of the call; default `default`. */
  id?: string;
  name: string;
  generate(request: PluginImageRequest, ctx: { http: PluginHttp; ws: PluginWebSocket; signal: AbortSignal }): Promise<PluginImageResult>;
}

export interface PluginKbDocument {
  /** Path inside the source's folder: `guide/install.md`. Letters, digits, `._-/`; no `..`. */
  path: string;
  title?: string;
  /** The document itself; the core converts HTML and plain text to Markdown. */
  content: string;
  /** Default `markdown`. */
  format?: "markdown" | "html" | "text";
  /** Where the document came from, shown with citations. */
  sourceUrl?: string;
}

export interface PluginKbFetchContext {
  /** Read-only HTTP acting on the owner's behalf (the operator configured the source). */
  http: PluginHttp;
  signal: AbortSignal;
  /** Storage of this plugin, for cursors and validators such as ETags. */
  storage: PluginStorage;
  /** Paths the last successful run delivered, with the SHA-256 of their content. */
  previous: ReadonlyMap<string, string>;
  log: PluginLogger;
}

export interface PluginKbFetchResult {
  /** Documents that are new or may have changed. */
  documents: PluginKbDocument[];
  /** Paths that still exist and were not downloaded again. */
  unchanged?: string[];
  /**
   * True when `documents` and `unchanged` together are everything the source
   * holds: the core then removes what is missing. False keeps older documents.
   */
  complete: boolean;
}

/**
 * A source of knowledge-base documents (`permissions.automation`:
 * `provider:kb-import`). The plugin only fetches and returns documents; the
 * core checks, converts, chunks and indexes them into the collection the
 * operator bound, and removes documents that are gone.
 */
export interface PluginKbImporter<S = unknown> {
  /** `^[a-z][a-z0-9-]{0,31}$`, unique inside the plugin. */
  id: string;
  name: string;
  description?: string;
  /** Settings of one source, a `z.object`; the console renders a form from it. Credentials are vault secret names. */
  sourceSchema: z.ZodType<S>;
  fetch(source: S, ctx: PluginKbFetchContext): Promise<PluginKbFetchResult>;
}

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous registry of importers with different settings
export type AnyKbImporter = PluginKbImporter<any>;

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
  | "sendChatAction" | "sendMedia" | "react" | "sendPoll" | "stopPoll" | "setCommands"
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

/** Proactive messages sent through the core ActionPort (`permissions.automation`: `notify`). */
export interface PluginNotify {
  /**
   * Sends a scrubbed rich-Markdown message to a chat scope
   * (`<instanceId>:<chat|channel|dm>:<chatId>`). Resolves false when nothing
   * was sent, for example because the plugin is switched off there.
   */
  sendMarkdown(scopeKey: string, markdown: string, options?: PluginSendOptions): Promise<boolean>;
  /** Sends one media message (photo, document, …) to a chat scope. */
  sendMedia(scopeKey: string, media: PluginMedia, options?: Omit<PluginSendOptions, "buttons">): Promise<boolean>;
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
  /** The conversations the plugin is switched on for. */
  readonly conversations: PluginConversations;
  /** Metered model calls (`permissions.automation`: `llm`). */
  readonly llm: PluginLlm;
  /** Recent messages of a conversation (`permissions.storage`: `chat-history`). */
  readonly history: PluginHistory;
  /** Facts of a conversation (`permissions.storage`: `memory`). */
  readonly memory: PluginMemory;
  /** Outcome reports for the learning loop (`permissions.automation`: `learning-signal`). */
  readonly learning: PluginLearning;
  tool<S extends z.ZodObject>(spec: PluginToolSpec<S>): void;
  playbook<P, S, T, A>(def: PluginPlaybookDefinition<P, S, T, A>): void;
  /** Registers a channel driver; the host starts every enabled instance of its platform. */
  channel<IC>(driver: ChannelDriver<IC>): void;
  /** Registers an inbound HTTP webhook at `/webhooks/plugin/<id>[/<sub-path>]` (`permissions.automation`: `webhook`). */
  webhook(handler: PluginWebhookHandler): void;
  /** Registers a slash command (`permissions.automation`: `command:<name>`). */
  command(spec: PluginCommandSpec): void;
  /**
   * Reads messages of the conversations the plugin is enabled in, after the
   * core stored them (`permissions.automation`: `observe:message`). A handler
   * has 2 seconds, runs off the turn path and cannot block or change a
   * message; under backlog the oldest waiting events are dropped.
   */
  on(event: "message", handler: (message: PluginMessage, ctx: PluginEventContext) => unknown): void;
  /** Joins (after verification) and leaves of a group (`permissions.automation`: `event:member`). */
  on(event: "member", handler: (event: PluginMemberEvent, ctx: PluginEventContext) => unknown): void;
  /** Reactions on recorded messages (`permissions.automation`: `event:reaction`). */
  on(event: "reaction", handler: (event: PluginReactionEvent, ctx: PluginEventContext) => unknown): void;
  /** Presses of the plugin's own buttons; needs no permission of its own. */
  on(event: "action", handler: (event: PluginActionEvent, ctx: PluginActionContext) => unknown): void;
  /** Ships a skill with the plugin (`permissions.automation`: `skills`): offered where the plugin is enabled, gone when it stops. */
  skill(spec: PluginSkillSpec): void;
  /** Registers an extra `web_search` backend (`permissions.automation`: `provider:search`). */
  provide(kind: "search", provider: PluginSearchProvider): void;
  /** Registers a source of knowledge-base documents (`permissions.automation`: `provider:kb-import`). */
  provide<S>(kind: "kb-importer", importer: PluginKbImporter<S>): void;
  /** Same as `ttsProvider` (since SDK 2.6.0). */
  provide(kind: "tts", provider: PluginTtsProvider): void;
  /** Same as `sttProvider` (since SDK 2.6.0). */
  provide(kind: "stt", provider: PluginSttProvider): void;
  /** Same as `imageProvider` (since SDK 2.6.0). */
  provide(kind: "image", provider: PluginImageProvider): void;
  /** Registers a speech backend the operator may choose for the `tts` slot (`permissions.automation`: `provider:tts`). Since SDK 2.6.0. */
  ttsProvider(provider: PluginTtsProvider): void;
  /** Registers a transcription backend for the `stt` slot (`permissions.automation`: `provider:stt`). Since SDK 2.6.0. */
  sttProvider(provider: PluginSttProvider): void;
  /** Registers an image backend for the `image` slot (`permissions.automation`: `provider:image`). Since SDK 2.6.0. */
  imageProvider(provider: PluginImageProvider): void;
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
  /**
   * `name` and `description` in other languages (`{ "zh-CN": "…" }`), written into the manifest by the build; the
   * console shows the one of its language. A core before 0.6.9 refuses a manifest that carries them, so the build
   * raises `minCoreVersion` to `0.6.9` for a plugin that declares them.
   */
  names?: Partial<Record<Locale, string>>;
  descriptions?: Partial<Record<Locale, string>>;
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

export type { PermissionDomain };
