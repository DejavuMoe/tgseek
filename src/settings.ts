import { z } from "zod";
import { CONTEXT_BUDGET_PRESETS, DEFAULT_CONTEXT_BUDGET } from "./agent/context";
import type { SettingsRepo } from "./db/repo/settings";
import { FALLBACK_LOCALE, LocalizedError, LOCALES } from "./i18n";
import { containsRegisteredSecret, log, registerSecret, type LogLevel } from "./logger";
import { parseProxyUrl, ProxyConfigError, type ProxySetting } from "./web/socks";
import { isSandboxHostname } from "./web/sandbox-proxy";

/** `kv_settings` key of the runtime settings document. */
export const RUNTIME_SETTINGS_KEY = "runtime_settings";

/**
 * Operational settings that used to be environment variables in v0.3.x. They
 * live in `kv_settings` and are edited in the Web Admin Console. Log level,
 * rate limits, sensitive values and the dangerous-plugin switch for compiled
 * plugins apply at once. The web proxy, direct-access policy and proxy routing
 * are applied at once by the `ProxyRouter` (no restart); public-IP detection
 * is read when the process starts. Every field has a safe default, so an empty
 * database works.
 */
export const PROXY_POLICIES = ["inherit", "proxy", "direct"] as const;
export type ProxyPolicy = (typeof PROXY_POLICIES)[number];
const proxyPolicy = z.enum(PROXY_POLICIES);

/**
 * Which traffic uses the web proxy. `inherit` uses it when one is configured,
 * `proxy` requires it (fails closed without one), `direct` never uses it.
 */
export const proxyRoutingSchema = z.strictObject({
  /** Web fetching, read-only connectors, plugin HTTP and marketplace downloads. */
  webAndPlugins: proxyPolicy.default("inherit"),
  /** Model providers (default direct: providers bypass the web proxy unless told otherwise). */
  llm: proxyPolicy.default("direct"),
  /** Channel instances whose own `proxy_mode` is `inherit`. */
  channelsDefault: proxyPolicy.default("inherit"),
  /**
   * Network access of sandbox commands. Through the proxy, a command reaches the network only via a
   * local forwarder (`HTTP_PROXY`); the proxy's address and credentials never enter the sandbox.
   */
  sandbox: proxyPolicy.default("inherit"),
  /** Per-provider override of `llm` (provider id → policy; `inherit` follows `llm`). */
  providers: z.record(z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/), proxyPolicy).default({}),
});
export type ProxyRouting = z.output<typeof proxyRoutingSchema>;
/**
 * Web search (`web_search`). `off` offers no search; `backend` uses the
 * configured search service; `native` asks the chat model's provider to search;
 * `auto` uses the backend when one is configured, else the provider's search
 * where the chat model is known to have it.
 */
export const SEARCH_MODES = ["off", "auto", "native", "backend"] as const;
export type SearchMode = (typeof SEARCH_MODES)[number];
export const SEARCH_BACKENDS = ["searxng", "brave", "tavily", "plugin"] as const;
export type SearchBackend = (typeof SEARCH_BACKENDS)[number];
export const SEARCH_MAX_RESULTS_DEFAULT = 5;
export const searchSettingsSchema = z.strictObject({
  mode: z.enum(SEARCH_MODES).default("off"),
  backend: z.enum(SEARCH_BACKENDS).nullable().default(null),
  /** Address of the SearXNG instance (`https://search.example.org`); unused by the other backends. */
  baseUrl: z.string().trim().max(2048).regex(/^https?:\/\/[^\s]+$/i).nullable().default(null),
  /** The SearXNG address is on a private network: reached directly, without the public-address check. */
  allowPrivateNetwork: z.boolean().default(false),
  /** Name of the vault secret with the API key; it must be released to the consumer `tool:web_search`. */
  secret: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,47}$/).nullable().default(null),
  /** The plugin that searches when `backend` is `plugin` (it registered a search provider). */
  plugin: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/).nullable().default(null),
  /** Results a search returns unless the model asks for fewer. */
  maxResults: z.number().int().min(1).max(10).default(SEARCH_MAX_RESULTS_DEFAULT),
  /** Who may search: everyone who may talk to the bot, or owners only. */
  access: z.enum(["all", "owner"]).default("all"),
});
export type SearchSettings = z.output<typeof searchSettingsSchema>;

/** A plugin chosen for a media slot: its id, or none. */
const mediaPluginChoice = z.string().regex(/^[a-z][a-z0-9-]{1,31}$/).nullable().default(null);
/**
 * The plugin that serves the `tts`, `stt` or `image` slot instead of a model (DU-31): it must have registered a
 * provider of that kind (`api.ttsProvider`, …). While the chosen plugin is not running the slot's model, if any, serves.
 */
export const mediaPluginsSchema = z.strictObject({
  tts: mediaPluginChoice,
  stt: mediaPluginChoice,
  image: mediaPluginChoice,
});
/**
 * Whether one model provider's own web search may be used (DU-36): `auto` follows the model's capabilities
 * and what a real search found, `on` trusts the provider like `native` mode does, `off` never asks it to search,
 * not even as a backup.
 */
export const NATIVE_SEARCH_POLICIES = ["auto", "on", "off"] as const;
export type NativeSearchPolicy = (typeof NATIVE_SEARCH_POLICIES)[number];
/** Most providers one installation names a search policy for. */
export const NATIVE_SEARCH_PROVIDERS_MAX = 64;
export const nativeSearchProvidersSchema = z
  .record(z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/), z.enum(NATIVE_SEARCH_POLICIES))
  .refine((map) => Object.keys(map).length <= NATIVE_SEARCH_PROVIDERS_MAX, { message: `at most ${NATIVE_SEARCH_PROVIDERS_MAX} providers` });
/** The search policy of one provider; a provider nobody named is `auto`. */
export function nativeSearchPolicy(map: Readonly<Record<string, NativeSearchPolicy>>, providerId: string): NativeSearchPolicy {
  return Object.hasOwn(map, providerId) ? map[providerId]! : "auto";
}
export const SANDBOX_MODES = ["off", "owner_dm", "owner_anywhere"] as const;
export const EPISODE_MODES = ["summary", "outline", "off"] as const;
export type EpisodeMode = (typeof EPISODE_MODES)[number];
/** How skill changes the agent writes land; `off` also stops it from proposing any by itself. */
export const LEARNING_MODES = ["auto", "confirm", "off"] as const;
export type LearningMode = (typeof LEARNING_MODES)[number];
/** One mode per kind of learned item: never, only after the owner approves, or at once. */
export const LEARN_MODES = ["off", "confirm", "auto"] as const;
export type LearnMode = (typeof LEARN_MODES)[number];
export const LEARNING_DAILY_TOKENS_DEFAULT = 200_000;
export const SANDBOX_TIMEOUT_MAX_SEC = 600;
export const SANDBOX_CODE_TIMEOUT_MAX_SEC = 60;
export const SANDBOX_CODE_OUTPUT_MAX_BYTES = 65_536;
/** Variables the operator adds to every sandbox command (`sandboxEnv`). */
export const SANDBOX_ENV_MAX_ENTRIES = 50;
export const SANDBOX_ENV_VALUE_MAX = 2048;
export const SANDBOX_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** Set by the sandbox itself: the search paths, the workspace and the proxy route are never the operator's to replace. */
const SANDBOX_ENV_RESERVED = new Set(["PATH", "LD_PRELOAD", "LD_AUDIT", "LD_LIBRARY_PATH", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "HOME", "TMPDIR"]);

/** Whether `key` names a variable `sandboxEnv` may not set (case-insensitive; also the loader's `LD_*` and tgseek's own `TGSEEK_*`). */
export function sandboxEnvKeyReserved(key: string): boolean {
  const upper = key.toUpperCase();
  return SANDBOX_ENV_RESERVED.has(upper) || upper.startsWith("LD_") || upper.startsWith("TGSEEK_");
}

const sandboxEnvSchema = z.record(z.string().regex(SANDBOX_ENV_KEY_RE), z.string().max(SANDBOX_ENV_VALUE_MAX))
  .refine((env) => Object.keys(env).length <= SANDBOX_ENV_MAX_ENTRIES, { message: `at most ${SANDBOX_ENV_MAX_ENTRIES} variables` })
  .refine((env) => !Object.keys(env).some(sandboxEnvKeyReserved), { message: "a reserved variable (search paths, home, temporary directory or proxy) cannot be set" })
  .refine((env) => !Object.values(env).some((value) => value.includes("\0")), { message: "a value may not contain a NUL character" });
export const CHAT_MAX_ITERATIONS_DEFAULT = 15;
export const CHAT_MAX_ITERATIONS_MIN = 1;
export const CHAT_MAX_ITERATIONS_MAX = 50;
export const CHAT_TURN_TIMEOUT_DEFAULT_SEC = 180;
export const CHAT_TURN_TIMEOUT_MIN_SEC = 60;
export const CHAT_TURN_TIMEOUT_MAX_SEC = 900;
export const BG_MAX_ITERATIONS_DEFAULT = 50;
export const BG_MAX_ITERATIONS_MIN = 5;
export const BG_MAX_ITERATIONS_MAX = 100;
export const BUDGET_USD_MAX = 100_000;
export const BUDGET_TOKENS_MAX = 10_000_000_000;
const budgetUsd = z.number().min(0).max(BUDGET_USD_MAX).default(0);
const budgetTokens = z.number().int().min(0).max(BUDGET_TOKENS_MAX).default(0);

export const runtimeSettingsSchema = z.strictObject({
  logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
  /** Requests per minute per conversation (0 = unlimited). */
  rateLimitChatPerMin: z.number().int().min(0).max(10_000).default(20),
  /** Requests per minute per user (0 = unlimited). */
  rateLimitUserPerMin: z.number().int().min(0).max(10_000).default(8),
  /**
   * Proxy for the bot's own web requests (`socks5://`, `socks5h://`, `http://`);
   * null fetches directly. Channel and LLM traffic never uses it.
   */
  webProxy: z.string().trim().min(1).max(2048).nullable().default(null),
  /** Without a proxy: who may make the bot fetch pages directly. */
  webDirectAccess: z.enum(["owner", "all", "none"]).default("owner"),
  /** Extra values (IPs, domains, host names) never shown outside an owner's direct chat. */
  sensitiveValues: z.array(z.string().trim().min(1).max(253)).max(200).default([]),
  /**
   * Host names the console answers to (DU-86); empty answers to any. A name not listed is refused, so a web page
   * whose name was pointed at this server (DNS rebinding) cannot use the console. An IP address and `localhost`
   * are always accepted, so a mistake here never locks the operator out. Channel webhooks are not affected.
   */
  adminHosts: z.array(z.string().trim().toLowerCase().min(1).max(253).regex(/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/, "a host name: letters, digits, dots and hyphens, no port")).max(20).default([]),
  /** Ask Cloudflare for the server's public addresses so they can be hidden. */
  detectPublicIp: z.boolean().default(true),
  /** Allows plugins and MCP tools flagged as dangerous. */
  allowDangerousPlugins: z.boolean().default(false),
  /** Per-domain proxy policy; see `proxyRoutingSchema`. */
  proxyRouting: proxyRoutingSchema.default(() => proxyRoutingSchema.parse({})),
  /** Compatibility flag for clients that predate the sandbox presets. */
  sandboxEnabled: z.boolean().optional(),
  sandboxMode: z.enum(SANDBOX_MODES).optional(),
  /** Default time limit of one sandbox command, in seconds. */
  sandboxTimeoutSec: z.number().int().min(5).max(SANDBOX_TIMEOUT_MAX_SEC).default(120),
  /** Combined stdout/stderr cap of one sandbox command, in bytes. */
  sandboxMaxOutputBytes: z.number().int().min(4096).max(262_144).default(65_536),
  sandboxMountEnabled: z.boolean().default(false),
  sandboxCodeTimeoutSec: z.number().int().min(1).max(SANDBOX_CODE_TIMEOUT_MAX_SEC).default(20),
  sandboxCodeMaxOutputBytes: z.number().int().min(1).max(SANDBOX_CODE_OUTPUT_MAX_BYTES).default(32_768),
  /** Permits unrestricted member destinations through the `sandbox` route, overriding `sandboxCodeAllowedHosts`. */
  sandboxCodeAllowNetwork: z.boolean().default(false),
  /** When full member access is off, allow only these hosts or strict subdomains (`*.example.org`). Empty or without Landlock ABI 4+ means offline. */
  sandboxCodeAllowedHosts: z.array(z.string().trim().toLowerCase().max(253).refine(
    (pattern) => isSandboxHostname(pattern.replace(/^\*\./, "")),
    "expected a public DNS hostname or *.example.org",
  )).max(100).transform((hosts) => [...new Set(hosts)]).default([]),
  /**
   * Variables added to the environment of every sandbox command, owners' and members' alike (a package
   * index, a time zone). Never a secret: a value that carries a registered secret is refused.
   */
  sandboxEnv: sandboxEnvSchema.default({}),
  /**
   * Total size cap of the toolbox (`<DATA_DIR>/sandbox/toolbox`), in GiB. An installation that would pass it is
   * refused with the largest and least used tools listed; nothing is ever removed automatically.
   */
  sandboxToolboxMaxGiB: z.number().min(0.5).max(500).default(10),
  /** Days to retain files in the owner's managed tmp/. Zero disables automatic pruning. */
  sandboxTmpRetentionDays: z.number().int().min(0).max(365).default(7),
  /** Processes and threads one owner command may have at once. */
  sandboxMaxProcs: z.number().int().min(16).max(4096).default(512),
  /** CPU time all processes of one owner command may use together, in seconds. */
  sandboxMaxCpuSec: z.number().int().min(10).max(14_400).default(1200),
  /** Private memory all processes of one owner command may hold together, in MiB. */
  sandboxMaxMemMiB: z.number().int().min(256).max(32_768).default(2048),
  /** Processes and threads one member command may have at once. */
  sandboxCodeMaxProcs: z.number().int().min(8).max(512).default(64),
  /** CPU time of one member command, in seconds. */
  sandboxCodeMaxCpuSec: z.number().int().min(5).max(600).default(60),
  /** Private memory of one member command, in MiB. */
  sandboxCodeMaxMemMiB: z.number().int().min(256).max(4096).default(512),
  /**
   * Disk quota of one member workspace, in MiB: everything a member's commands and writes keep there together. It
   * is also the largest file one member command may write.
   */
  sandboxCodeDiskMiB: z.number().int().min(10).max(1024).default(50),
  /** Commands one member may start with `sandbox_exec` within any 60 seconds; owners are never throttled. */
  sandboxCodeExecPerMin: z.number().int().min(1).max(120).default(12),
  /**
   * How skill changes written by the agent or the reflection job land:
   * `auto` applies them at once (with a revision and a revert button),
   * `confirm` keeps them as drafts until the owner approves.
   */
  learningMode: z.enum(LEARNING_MODES).default("auto"),
  /**
   * Post-turn extraction of facts and preferences into memory. Kept for
   * clients that predate `factLearningMode`: false is the same as `off`.
   */
  autoExtractEnabled: z.boolean().default(true),
  /**
   * Facts and profile entries picked up after a turn. While it is not `off`,
   * one small `fast` call per turn also tells whether the message corrects or
   * praises the turn before it.
   */
  factLearningMode: z.enum(LEARN_MODES).optional(),
  /** Lessons about how to work (from corrections, failures and the reflection). */
  lessonLearningMode: z.enum(LEARN_MODES).default("auto"),
  /** Changes to the owner-preference layer of the persona proposed from repeated corrections. */
  preferenceLearningMode: z.enum(LEARN_MODES).default("confirm"),
  /** Tokens a local day may spend on the purpose `learning` (0 = no limit); learning pauses when they are used up. */
  learningDailyTokens: z.number().int().min(0).max(100_000_000).default(LEARNING_DAILY_TOKENS_DEFAULT),
  /** The weekly "what I learned" message to the owner. */
  learningWeeklySummary: z.boolean().default(true),
  /**
   * Goal runs, scheduled agent jobs and background tasks may propose lessons and skill revisions from their own record,
   * under the authority their creator still holds. Every such proposal waits for confirmation, whatever the learning modes say.
   * Off: nothing is learned from autonomous work (its outcome is still recorded).
   */
  autonomousLearningEnabled: z.boolean().default(true),
  /**
   * Episode records of finished work (`session_search`): `summary` lets the `fast` model write the title and
   * the three summary lines, `outline` keeps only what the transcript says by itself (no model call), `off` writes none.
   */
  episodeMode: z.enum(EPISODE_MODES).default("summary"),
  /** Nightly reflection over recent traces (lessons and skill proposals). */
  reflectionEnabled: z.boolean().default(true),
  /** Foreground conversation tool-calling round limit per turn. */
  chatMaxIterations: z.number().int().min(CHAT_MAX_ITERATIONS_MIN).max(CHAT_MAX_ITERATIONS_MAX).default(CHAT_MAX_ITERATIONS_DEFAULT),
  /** Time limit of one foreground conversation turn, in seconds. At 80 % a turn that is still using tools wraps up or hands over. */
  chatTurnTimeoutSec: z.number().int().min(CHAT_TURN_TIMEOUT_MIN_SEC).max(CHAT_TURN_TIMEOUT_MAX_SEC).default(CHAT_TURN_TIMEOUT_DEFAULT_SEC),
  /**
   * The voice asked of the `tts` model when a request names none. Empty: `alloy`, the usual one of the OpenAI
   * protocol. A service with voices of its own needs its id here (an Edge voice such as `zh-CN-XiaoxiaoNeural`).
   */
  ttsVoice: z.string().trim().max(80).regex(/^[\x21-\x7e]*$/).default(""),
  /**
   * How much conversation a turn carries: `compact` 8 000, `balanced` 24 000 or
   * `generous` 64 000 tokens, never more than half of the model's window. A
   * conversation may override it.
   */
  contextBudget: z.enum(CONTEXT_BUDGET_PRESETS).default(DEFAULT_CONTEXT_BUDGET),
  /**
   * Automatic knowledge-base retrieval: a turn in a conversation that has
   * documents gets the passages related to the message as reference material.
   */
  kbAutoRetrieve: z.boolean().default(true),
  /** Chunks the knowledge-base index may hold across the installation. */
  kbMaxChunks: z.number().int().min(1_000).max(500_000).default(50_000),
  /**
   * Language of the notices the core writes when a conversation has no locale
   * of its own. A database from before `v0.6.3` keeps Chinese; a new
   * installation stores the language chosen during setup.
   */
  defaultLocale: z.enum(LOCALES).default(FALLBACK_LOCALE),
  /** Web search; see `searchSettingsSchema`. Off until the operator configures it. */
  search: searchSettingsSchema.default(() => searchSettingsSchema.parse({})),
  /**
   * Per-provider switch of the provider's own web search (provider id -> `auto` / `on` / `off`, DU-36). Kept beside
   * `search` rather than inside it, so a client that saves the whole search object does not drop it.
   */
  nativeSearchProviders: nativeSearchProvidersSchema.default({}),
  /** Video handling on OpenAI Responses. Client mode keeps the original file local. */
  openaiVideoReadMode: z.enum(["auto", "server", "client", "off"]).default("auto"),
  /** Plugins chosen to serve the speech, transcription and image slots (`plugin id` or `null`); see `mediaPluginsSchema`. */
  mediaPlugins: mediaPluginsSchema.default(() => mediaPluginsSchema.parse({})),
  mediaConcurrency: z.number().int().min(1).max(8).default(2),
  /** Per person and local day, across conversations on the same instance. Zero disables the limit. */
  mediaDailyLimitImage: z.number().int().min(0).max(1000).default(20),
  mediaDailyLimitMusic: z.number().int().min(0).max(100).default(2),
  mediaDailyLimitVideo: z.number().int().min(0).max(100).default(2),
  /**
   * Plugin development mode: another build of an installed plugin may be
   * uploaded with the development token, without a new approval, while it asks
   * for exactly the permissions the operator approved. Off by default.
   */
  pluginDevMode: z.boolean().default(false),
  /**
   * What all model use may cost per local day, in US dollars (0 = no limit). When it is used up nothing but an
   * exempt owner's own requests reaches a model until the next day. A model without a known price counts only against the tokens.
   */
  budgetDailyUsd: budgetUsd,
  /** Tokens all model use may spend per local day (0 = no limit). */
  budgetDailyTokens: budgetTokens,
  /** What one conversation may cost per local day, in US dollars (0 = no limit). */
  budgetChatDailyUsd: budgetUsd,
  /** Tokens one conversation may spend per local day (0 = no limit). */
  budgetChatDailyTokens: budgetTokens,
  /** What one person may cost per local day, in US dollars (0 = no limit). */
  budgetMemberDailyUsd: budgetUsd,
  /** Tokens one person may spend per local day (0 = no limit). */
  budgetMemberDailyTokens: budgetTokens,
  /** An owner's own requests are answered when a budget is used up. */
  budgetOwnersExempt: z.boolean().default(true),
  /** Background sub-agent (`spawn_background_task`) tool-calling round limit. */
  bgMaxIterations: z.number().int().min(BG_MAX_ITERATIONS_MIN).max(BG_MAX_ITERATIONS_MAX).default(BG_MAX_ITERATIONS_DEFAULT),
});

function normalizeRuntimeSettings(values: z.output<typeof runtimeSettingsSchema>) {
  const sandboxMode = values.sandboxMode ?? (values.sandboxEnabled ? "owner_dm" : "off");
  const factLearningMode: LearnMode = values.factLearningMode ?? (values.autoExtractEnabled ? "auto" : "off");
  return { ...values, sandboxMode, sandboxEnabled: sandboxMode !== "off", factLearningMode, autoExtractEnabled: factLearningMode !== "off" };
}

export type RuntimeSettingsValues = ReturnType<typeof normalizeRuntimeSettings>;
export type RuntimeSettingsPatch = Partial<RuntimeSettingsValues>;

export const DEFAULT_RUNTIME_SETTINGS: RuntimeSettingsValues = normalizeRuntimeSettings(runtimeSettingsSchema.parse({}));
const FAIL_CLOSED_RUNTIME_SETTINGS: RuntimeSettingsValues = {
  ...DEFAULT_RUNTIME_SETTINGS,
  webDirectAccess: "none",
  webProxy: null,
  proxyRouting: { ...DEFAULT_RUNTIME_SETTINGS.proxyRouting, webAndPlugins: "proxy", sandbox: "proxy", llm: "proxy", channelsDefault: "proxy" },
};

export class RuntimeSettingsError extends LocalizedError {
  override name = "RuntimeSettingsError";
}

type Listener = (next: RuntimeSettingsValues, previous: RuntimeSettingsValues) => void;

export class RuntimeSettings {
  private current: RuntimeSettingsValues;
  private readonly listeners = new Set<Listener>();

  constructor(private readonly store: Pick<SettingsRepo, "get" | "set">) {
    this.current = this.load();
    registerSecret(this.current.webProxy);
  }

  private load(): RuntimeSettingsValues {
    const raw = this.store.get(RUNTIME_SETTINGS_KEY);
    if (raw === null) return { ...DEFAULT_RUNTIME_SETTINGS };
    try {
      return normalizeRuntimeSettings(runtimeSettingsSchema.parse(JSON.parse(raw)));
    } catch (error) {
      log.error("corrupt persisted runtime settings, failing closed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return { ...FAIL_CLOSED_RUNTIME_SETTINGS, proxyRouting: { ...FAIL_CLOSED_RUNTIME_SETTINGS.proxyRouting } };
    }
  }

  get values(): RuntimeSettingsValues {
    return this.current;
  }

  get logLevel(): LogLevel {
    return this.current.logLevel;
  }

  /** The parsed proxy, or undefined for direct egress. Throws `RuntimeSettingsError` on a stored value that no longer parses. */
  get proxy(): ProxySetting | undefined {
    return parseProxy(this.current.webProxy);
  }

  /** Validates and stores a partial change, then notifies listeners. */
  update(patch: RuntimeSettingsPatch): RuntimeSettingsValues {
    const merged = { ...this.current, ...patch };
    if (patch.sandboxEnabled === false) merged.sandboxMode = "off";
    if (patch.sandboxEnabled === true && patch.sandboxMode === undefined && this.current.sandboxMode === "off") {
      merged.sandboxMode = "owner_dm";
    }
    // The old switch still works: it turns fact learning off, or back on in the mode it had.
    if (patch.autoExtractEnabled !== undefined && patch.factLearningMode === undefined) {
      merged.factLearningMode = patch.autoExtractEnabled ? (this.current.factLearningMode === "off" ? "auto" : this.current.factLearningMode) : "off";
    }
    const parsed = runtimeSettingsSchema.safeParse(merged);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new RuntimeSettingsError(`Invalid runtime setting${issue ? ` ${issue.path.join(".")}: ${issue.message}` : ""}`);
    }
    const next = normalizeRuntimeSettings(parsed.data);
    parseProxy(next.webProxy);
    // Every command sees these values, a member's included: a vault secret or the proxy's credentials never go there.
    const sensitive = next.sensitiveValues.filter((secret) => secret.length >= 6).map((secret) => secret.toLowerCase());
    for (const [key, value] of Object.entries(next.sandboxEnv)) {
      const lower = value.toLowerCase();
      if (containsRegisteredSecret(value) || sensitive.some((secret) => lower.includes(secret))) {
        throw new RuntimeSettingsError(`Invalid runtime setting sandboxEnv.${key}: the value carries a secret`);
      }
    }
    const previous = this.current;
    this.store.set(RUNTIME_SETTINGS_KEY, JSON.stringify(next));
    this.current = next;
    registerSecret(next.webProxy);
    for (const value of next.sensitiveValues) registerSecret(value);
    for (const listener of this.listeners) listener(this.current, previous);
    return this.current;
  }

  /** Calls `listener` after every successful update; returns the unsubscribe function. */
  onChange(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

function parseProxy(raw: string | null): ProxySetting | undefined {
  if (!raw) return undefined;
  try {
    return parseProxyUrl(raw);
  } catch (err) {
    if (err instanceof ProxyConfigError) throw new RuntimeSettingsError(err.msg ?? err.message);
    throw err;
  }
}
