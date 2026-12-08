/**
 * Public types of the extension plugin SDK (§8.3, docs/plugin-sdk.md).
 * Everything an extension plugin sees is declared here; nothing exposes the
 * database, the channel adapters, the LLM registry or raw network access.
 */
import type { AdvisoryLookupClient, GitHubReadOnlyClient } from "../connectors";
import type { AgentLoopOptions, AgentLoopResult } from "../llm/agent-loop";
import type { z } from "zod";
import type { PlaybookDefinition as InternalDefinition, PlaybookContext as InternalContext } from "../playbooks/types";
import type { Capability, ScopeType } from "../scope";

/** Version of the SDK surface; bumped on breaking changes to these types. */
export const SDK_API_VERSION = 1;

export type PluginRisk = "safe" | "elevated" | "dangerous";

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
  /** Secret name; the secret must allow `plugin:<id>`. */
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

/** Read-only HTTP: GET/HEAD and GraphQL queries, SSRF-checked, through `WEB_PROXY` when set. */
export interface PluginHttp {
  getText(url: string, options?: Pick<PluginRequestOptions, "headers" | "signal" | "maxBytes">):
    Promise<{ status: number; ok: boolean; url: string; text: string }>;
  getJson<T = unknown>(url: string, options?: PluginRequestOptions): Promise<PluginJsonResponse<T>>;
  head(url: string, options?: Omit<PluginRequestOptions, "maxBytes">): Promise<PluginHttpResponse>;
  graphql<T = unknown>(url: string, query: string, variables?: Record<string, unknown>, options?: PluginRequestOptions): Promise<T>;
}

/** Trusted per-call context of an extension tool, built by the core from the channel event. */
export interface ExtensionToolContext {
  caller: { id: string | null; name: string; isOwner: boolean; capabilities: readonly Capability[] };
  chat: { scopeKey: string; type: ScopeType; instanceId: string; chatId: string; title: string };
  /** True only in an owner's own direct chat. */
  isOwnerDm: boolean;
  runtimeInfo?: { operation: "shell.runtime-info"; available: boolean; platform: string; arch: string };
  /** Set when a scheduled agent job runs the tool. */
  job?: { id: string; title: string };
  /** Aborts when the tool times out. */
  signal: AbortSignal;
  /** Storage bound to this plugin and this chat scope. */
  storage: PluginStorage;
  /** Read-only HTTP acting on the caller's behalf. */
  http: PluginHttp;
}

export interface ExtensionToolSpec<S extends z.ZodObject = z.ZodObject> {
  /** `^[a-z][a-z0-9_]{2,47}$`, not `sys_*`, unique across core and plugins. */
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
  execute(args: z.output<S>, ctx: ExtensionToolContext): Promise<unknown>;
}

export interface ExtensionPlaybookContext<P = unknown> extends Pick<InternalContext<P>, "params" | "now" | "signal" | "timeZone" | "lastSuccessfulRunAt" | "addGap"> {
  storage: PluginStorage;
  http: PluginHttp;
  instructionPrompt: string;
  analysis(options: Pick<AgentLoopOptions, "messages" | "tools" | "maxIterations">): Promise<Pick<AgentLoopResult, "text" | "hitIterationLimit">>;
  byOwner: boolean;
  githubReaders(options: { secretName?: string; apiBase?: string; osvApiBase?: string; nvdApiBase?: string; kevUrl?: string }): { github: GitHubReadOnlyClient; advisory: AdvisoryLookupClient };
}

export type ExtensionPlaybookDefinition<P = unknown, S = unknown, C = unknown, A = unknown> =
  Omit<InternalDefinition<P, S, C, A, ExtensionPlaybookContext<P>>, "secretConsumer">;

export interface PluginApi<C = unknown> {
  readonly id: string;
  /** Validated config (defaults applied). */
  readonly config: C;
  /** Bot-wide IANA time zone. */
  readonly timeZone: string;
  readonly log: PluginLogger;
  /** Plugin-wide storage (not bound to a chat). */
  readonly storage: PluginStorage;
  /** Read-only HTTP acting on the owner's behalf. */
  readonly http: PluginHttp;
  tool<S extends z.ZodObject>(spec: ExtensionToolSpec<S>): void;
  playbook<P, S, T, A>(def: ExtensionPlaybookDefinition<P, S, T, A>): void;
  /** Runs `fn` every `ms` (≥ 60 000) without overlap; the signal aborts when the plugin stops. */
  every(ms: number, fn: (signal: AbortSignal) => unknown, options?: { immediate?: boolean }): void;
  /** Extra cleanup when the plugin is disabled, reloaded or the process stops. */
  onDispose(fn: () => unknown): void;
}

export interface ExtensionPluginDefinition<C = Record<string, never>> {
  /** `^[a-z][a-z0-9-]{1,31}$`; also the storage namespace and vault consumer `plugin:<id>`. */
  id: string;
  name: string;
  description: string;
  /** The plugin's own version, shown in the Web Admin. */
  version: string;
  /** Default false: the owner turns extension plugins on. */
  defaultEnabled?: boolean;
  risk?: PluginRisk;
  templateIds?: readonly string[];
  config?: z.ZodType<C>;
  /** Runs on every enable and reload; registrations are undone in LIFO order on stop. */
  setup(api: PluginApi<C>): void | Promise<void>;
}

/** A plugin returned by `definePlugin`, ready for the `src/plugins/extensions.ts` manifest. */
export interface ExtensionPlugin<C = Record<string, never>> extends ExtensionPluginDefinition<C> {
  readonly sdk: typeof SDK_API_VERSION;
}

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous manifest of plugins with different configs
export type AnyExtensionPlugin = ExtensionPlugin<any>;
