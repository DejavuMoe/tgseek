export type Protocol = "openai" | "openai-responses" | "anthropic" | "gemini";
/** Music and video generation (v0.6.26): owners only until a group lets its members (`allowMemberMusic` / `allowMemberVideo`). */
export type GenerationSlotName = "music" | "video";
export type MultimodalSlotName = "stt" | "tts" | "image" | GenerationSlotName | "embedding";
export type TextSlotName = "chat" | "guard" | "digest" | "planner" | "fast" | "agent";
/** `decision`: a model on the Decisions endpoint; while empty, the text slot of whoever asks decides. */
export type SlotName = TextSlotName | "decision" | MultimodalSlotName;
export type MemoryCategory = "fact" | "preference" | "rule" | "event";

export interface UsageTotals {
  calls: number; failures: number; fallbackCalls: number;
  inputTokens: number; outputTokens: number; cachedTokens: number; latencyMs: number;
  /** Millionths of a US dollar spent on the priced calls; absent from a service older than v0.6.5. */
  costMicroUsd?: number;
  /** Tokens of calls whose model has no known price, which the cost leaves out. */
  unpricedTokens?: number;
}
export interface ModelUsage extends UsageTotals { providerId: string; modelId: string }
/** `purpose`: what the calls were for (`chat`, `extract`, `goal`, `plugin:<id>`, …; `other` when unknown). */
export interface PurposeUsage extends UsageTotals { purpose: string }
export interface UsageSummary extends UsageTotals { byModel: ModelUsage[]; byPurpose?: PurposeUsage[] }
/** `usageTrend`: one point per local day of the service (`timeZone`), the same days the budget counts; `usageTrendHourly`: UTC hours. */
export interface TrendPoint { date: string; calls: number; tokens: number; latencyMs: number; costMicroUsd?: number }
/** What the model gateway spent in one conversation (`usageByChat`: the last 7 days, most expensive first). */
export interface ChatSpend {
  scopeKey: string; title: string; calls: number; tokens: number; costMicroUsd: number;
  /** `global` and a person's profile are not conversations: the console names them for what they are. */
  scopeKind?: "chat" | "global" | "profile";
}
/** Failed model calls of one model for one purpose: only the class of each failure is kept, never a provider's text. */
export interface UsageFailure {
  providerId: string; modelId: string; purpose: string;
  calls: number; failures: number; lastAt: number; lastClass: string; byClass: Record<string, number>;
}
export interface BudgetLimit { usd: number; tokens: number }
/** `limits` and `spent` are for the local day that began at `dayStart`; a limit of 0 means none. */
export interface BudgetView {
  limits: Record<"global" | "chat" | "member", BudgetLimit>;
  spent: { tokens: number; costMicroUsd: number };
  dayStart: number;
}
/** A provider whose API keys are resting after a refusal or a rate limit. */
export interface KeyCooldown { providerId: string; resting: number; keys: number; until: number; reasons?: Record<string, number> }
export interface Cooldown { until: number; reason?: string }

export interface Overview {
  version: string; revision: string;
  uptimeSec: number;
  memory: { rss: number; heapUsed: number; heapTotal: number };
  /** Connection state of every channel instance; null when the runtime does not report it. */
  channels: ChannelsHealth | null;
  counts: { chats: number; messages: number; memories: number; jobs: number; providers: number; channels: number; owners: number };
  usage24h: UsageSummary; usage7d: UsageSummary; usage30d: UsageSummary;
  usageTrend: TrendPoint[];
  usageTrendHourly?: TrendPoint[];
  windowStart?: number;
  windowEnd?: number;
  fallback: null | {
    mode: "auto" | "manual" | "off"; allowTraining: boolean; refreshing: boolean;
    providerId: string | null; modelId: string | null;
    backups: Array<{ providerId: string; modelId: string }>;
    checkedAt: number | null; selectedAt: number | null; note: string;
    /** What the last discovery run tried, in order; `result` is the probe's outcome with secrets masked. */
    candidates?: Array<{ providerId: string; modelId: string; training: boolean | null; result: string }>;
  };
  cooldowns: Array<Cooldown & { target: string }>;
  usageByChat?: ChatSpend[];
  usageFailures24h?: UsageFailure[];
  usageFailures7d?: UsageFailure[];
  /** The service's time zone: the days of `usageTrend` and of the budget. */
  timeZone?: string;
  /** Null when the service keeps no budget. */
  budget?: BudgetView | null;
  keyCooldowns?: KeyCooldown[];
}

export interface ProviderModel {
  cooldown: Cooldown | null;
  usage7d: { calls: number; failures: number; inputTokens: number; cachedTokens: number; outputTokens: number; costMicroUsd: number; cacheRate: number | null } | null;
  providerId: string; modelId: string; displayName: string;
  protocol: Protocol | null; baseUrl: string | null; supportsVision: boolean | null; enabled: boolean;
  effectiveProtocol: Protocol; effectiveBaseUrl: string; effectiveVision: boolean;
  /** Tokens; null = the built-in family default (32 000 for an unknown model). */
  contextWindow: number | null; maxOutputTokens: number | null;
  /** Learned calibration of the token estimate (read-only). */
  tokenRatio: number | null;
  /** What the model can do; null = not stated, the built-in catalog or the model's name answers (see `effective`). */
  supportsTools: boolean | null; supportsStreaming: boolean | null; supportsDocuments: boolean | null;
  supportsReasoning: boolean | null; supportsJsonSchema: boolean | null; nativeSearch: boolean | null;
  /** US dollars per million tokens; null = not stated. */
  priceIn: number | null; priceOut: number | null; priceCached: number | null;
  /** What the model is for; null = not stated, its name decides (see `effective.kind`). */
  kind: ModelKind | null;
  /** US dollars per million characters a speech model reads aloud; null = not stated. */
  pricePerMChars: number | null;
  /** Where the stored values came from: typed in here, read from the provider's own listing, or a built-in preset. */
  metaSource: MetaSource;
  /** What the gateway assumes now: the model's row, then the built-in catalog, then its name. */
  /** What clearing the saved overrides restores. */
  defaults: EffectiveCapabilities;
  effective: EffectiveCapabilities;
  /** Multimodal abilities stated for this model; a key left out was never stated (v0.6.25; missing before). */
  capabilities?: ModelExtendedCaps;
  /** When the model last answered a live test, and whether it passed; null before the first one (v0.6.25). */
  lastProbedAt?: number | null;
  lastProbeOk?: boolean | null;
  /** How the row can be tested (v0.6.27; missing before: the console works it out, `modelTestMode`). */
  testMode?: "live" | "presence" | "none" | "unsupported";
}
/** The stated multimodal abilities the console edits (`extendedSchema` in src/db/repo/providers.ts). */
export type ExtendedCap = "audioIn" | "videoIn" | "interactions" | "multiTurnImage";
export type ModelExtendedCaps = Partial<Record<ExtendedCap, boolean>>;
/** What a save sends for them: true or false states one, null takes a stated one back. */
export type ModelExtendedCapsPatch = Partial<Record<ExtendedCap, boolean | null>>;
/** A provider's sub-endpoints the console shows (`endpointSchema` in src/db/repo/providers.ts, without chat completions). */
export type ProviderEndpoint = "responses" | "decisions" | "interactions" | "files" | "audioSpeech" | "audioTranscriptions" | "images" | "embeddings" | "models";
/** The stored answers: true or false pins one, null or a missing key leaves it to the service. */
export type EndpointCaps = Partial<Record<ProviderEndpoint | "chatCompletions", boolean | null>>;
/** `POST /api/providers/<id>/probe-endpoints`: the stored and effective answers after it, and what stayed undecided. */
/**
 * The sub-endpoint fields of a provider as the service sends them (`endpointView` in src/web-admin/routes.ts, v0.6.27):
 * the operator's pins (a cleared pin is left out), fresh probe observations, the sub-endpoints of the protocol, those a
 * probe can ask, and what applies now. Each is missing on an older service.
 */
export interface EndpointView {
  endpointCaps?: EndpointCaps;
  detectedEndpointCaps?: EndpointCaps;
  applicableEndpointCaps?: readonly string[] | Partial<Record<string, boolean | null>>;
  probeableEndpointCaps?: readonly string[];
  effectiveEndpointCaps?: EndpointCaps;
}
/**
 * `POST /api/providers/<id>/probe-endpoints`: the provider's endpoint fields after the probe, what the probe itself
 * answered (`probed`) and what stayed undecided. `caps` and `effective` repeat the pins and what applies, as an older
 * service named them.
 */
export interface EndpointProbeReport extends EndpointView {
  probed?: EndpointCaps;
  caps?: EndpointCaps; effective?: EndpointCaps;
  /** Fixed English reasons from the service, by endpoint; never a provider's own text. */
  errors: Partial<Record<ProviderEndpoint | "chatCompletions", string>>;
}
export type MetaSource = "manual" | "provider" | "preset";
/**
 * What a model is for. A text model answers chats; the others have endpoints of their own. `realtime` and
 * `moderation` models are listed and labelled, and no slot takes them.
 */
export type ModelKind = "chat" | "decision" | "embedding" | "stt" | "tts" | "image" | "music" | "video" | "realtime" | "moderation";
/** One model of a provider's own listing (`GET /api/providers/<id>/models`), labelled by the service. */
export interface UpstreamModel {
  id: string;
  kind: ModelKind;
  /** False when the kind is only assumed (a name that says nothing). */
  kindKnown: boolean;
  supportsVision: boolean;
  /** The listing itself said whether the model reads images. */
  visionStated: boolean;
  contextWindow: number | null; maxOutputTokens: number | null;
  /** Capabilities and prices the listing states, and the kind it names itself (a Gemini listing does); sent back as they came on import. */
  meta?: Partial<Pick<ProviderModel, "supportsTools" | "supportsStreaming" | "supportsDocuments" | "supportsReasoning" | "supportsJsonSchema" | "nativeSearch" | "priceIn" | "priceOut" | "priceCached" | "kind" | "pricePerMChars">>;
  /** The model a dated snapshot belongs to (its own id when it is none), and the date at the end of its name. */
  baseId: string; snapshotTag: string | null;
}
export interface UpstreamListing {
  saved: Array<{ modelId: string }>;
  upstream: UpstreamModel[];
  /** How many models the provider listed; `truncated` when that is more than the service passes on. */
  totalCount: number; truncated: boolean;
  /** Saved models a whole listing no longer carries. */
  removedSaved: string[];
  upstreamError?: string;
}
export interface ModelBatchRemoval { deleted: string[]; skippedInUse: Array<{ modelId: string; slots: string[] }> }
/** One model of a batch health check. `reason` is a code the console words; `detail` is the provider's own answer. */
export interface BatchProbeResult {
  modelId: string; kind: ModelKind; ok: boolean;
  /** `live`: a real request; `presence`: nothing billed was sent; `unsupported`: no test reaches this kind. */
  mode: "live" | "presence" | "unsupported";
  latencyMs: number; skippedExpensive?: boolean;
  reason?: "provider_disabled" | "not_listed" | "listing_failed" | "unverified" | "no_live_probe" | "unsupported_kind" | "timeout";
  detail?: string;
}
export interface EffectiveCapabilities {
  vision: boolean; documents: boolean; tools: boolean; streaming: boolean; reasoning: boolean; jsonSchema: boolean;
  /** Takes audio or video as it is (v0.6.25; missing before). */
  audioIn?: boolean; videoIn?: boolean;
  /** Asked over the Interactions endpoint; edits an image over several turns (v0.6.27; missing before). */
  interactions?: boolean; multiTurnImage?: boolean;
  fixedSampling: boolean;
  /** Null: not stated, the protocol decides. */
  nativeSearch: boolean | null;
  priceIn: number | null; priceOut: number | null; priceCached: number | null;
  contextWindow: number | null; maxOutputTokens: number | null;
  kind: ModelKind; pricePerMChars: number | null;
  /** False when the kind is only assumed (an unlisted name that says nothing): such a model is offered to every slot. */
  kindKnown: boolean;
  /** The built-in catalog lists this exact model. */
  listed: boolean;
}
export type ReasoningEffort = "off" | "low" | "medium" | "high";
export interface ModelRef { providerId: string; modelId: string }
export interface Provider {
  id: string; protocol: Protocol; baseUrl: string; apiKey: string;
  /** The further keys, masked (first and last four characters); sending a masked entry back keeps the stored key. */
  apiKeys: string[];
  apiKeyRefs?: string[];
  headerNames: string[];
  enabled: boolean; updatedAt: number; models: ProviderModel[];
  /** The pinned sub-endpoint answers and what applies with the defaults of the protocol and address (v0.6.25; missing before). */
  endpointCaps?: EndpointCaps;
  effectiveEndpointCaps?: EndpointCaps;
  /** What a probe found, kept apart from the pins (v0.6.27; missing before: the console then shows no source). */
  detectedEndpointCaps?: EndpointCaps;
  /** The sub-endpoints that mean anything on this provider's protocol (v0.6.27; missing before: the console's own table). */
  applicableEndpointCaps?: readonly string[] | Partial<Record<string, boolean | null>>;
  /** The sub-endpoints a probe can ask on this protocol (v0.6.27). */
  probeableEndpointCaps?: readonly string[];
}
export interface Slot {
  slot: SlotName; providerId: string; modelId: string;
  temperature: number; maxTokens: number; timeoutMs: number;
  /** How hard a reasoning model thinks on this slot; null leaves it to the model. */
  reasoningEffort: ReasoningEffort | null;
  /** The slot's own backup models, tried in order before the shared chain. */
  fallbacks: ModelRef[];
  effectiveProtocol: string; supportsVision: boolean;
}
/**
 * `GET /api/providers`. `serving`: for each text slot, the slot whose model answers it right now (itself, a
 * stand-in while it is empty, or null when none is assigned).
 */
export interface ProvidersResponse {
  providers: Provider[]; slots: Slot[];
  serving?: Partial<Record<TextSlotName, SlotName | null>>;
  /** Running plugins that registered a speech, transcription or image backend (v0.6.22); absent on an older service. */
  pluginMediaProviders?: PluginMediaProviders;
  /** The kinds a model row can state on this service; absent on an older one. */
  modelKinds?: ModelKind[];
}
export interface Preset {
  id: string; name: string; protocol: Protocol; baseUrl: string;
  requiresApiKey: boolean; defaultVision: boolean; note: string;
}

export interface CatalogStatus {
  bundledDate: string;
  bundledCount: number;
  overlayDate: string | null;
  overlayCount: number;
  sourceUrl: string;
}

/** What the session endpoints (`auth/me`, `auth/login`, `auth/complete-setup`) answer. */
export interface AuthState {
  authenticated: boolean;
  /** `setup_only`: signed in with the one-time token, the admin account does not exist yet. */
  scope?: "setup_only" | "admin";
  csrfToken?: string;
  setupRequired?: boolean;
  username?: string;
  totpEnabled?: boolean;
  recoveryCodesLeft?: number;
  /** Shown once, right after an authenticator was enabled. */
  recoveryCodes?: string[];
}

export type ProxyMode = "inherit" | "proxy" | "direct";
export type ProxyPolicy = ProxyMode;
export interface ChannelHealth { instanceId: string; platform: string; running: boolean; lastError?: string; lastInboundAt?: number }
export interface ChannelsHealth { ok: boolean; running: number; total: number; channels: ChannelHealth[] }
/** `reconnecting`: the driver lost its connection and is dialling again; the instance is up but not online. */
export type ChannelState = "running" | "registered" | "stopped" | "disabled" | "unavailable" | "error" | "starting" | "awaiting_qr" | "reconnecting";
/** One configured connection (one bot account) of a chat platform, with its live state. */
export interface ChannelInstance {
  id: string; pluginId: string; platform: string; name: string; enabled: boolean;
  config: Record<string, unknown>; proxyMode: ProxyMode; updatedAt: number;
  status?: Record<string, unknown>;
  state: ChannelState; running: boolean; driverAvailable: boolean;
  health: ChannelHealth | null;
  webhookPath: string; wsPath: string;
}
export interface ChannelCapabilities {
  richFormat: "html" | "markdown" | "plain"; maxMessageLength: number;
  supportsThreads: boolean; supportsEdit: boolean; supportsDelete: boolean; supportsFiles: boolean;
  supportsTyping: boolean; supportsButtons: boolean; supportsModeration: boolean;
}
/** JSON Schema subset the console renders as a form. */
export type JsonSchema = Record<string, unknown>;
/** A channel driver registered by a channel plugin. */
export interface DriverInfo {
  platform: string; pluginId: string; name: string; description: string;
  /** The plugin's description in other languages (DU-103). */
  descriptions?: Partial<Record<Locale, string>>;
  capabilities: ChannelCapabilities; configSchema: JsonSchema | null;
  /** Vault secret kinds the driver's plugin may read. */
  secretKinds?: string[];
}
/** A platform account that owns this installation on one channel instance. */
export interface OwnerIdentity {
  channelInstanceId: string; platform: string; platformUserId: string; displayName: string;
  verifiedVia: string; createdAt: number;
}
export interface PairingCode { code: string; expiresAt: number }
export type LogLevel = "debug" | "info" | "warn" | "error";
/** `openaiVideoReadMode`: upload with a local fallback, upload only, a local preview only, or no video at all. */
export type VideoReadMode = "auto" | "server" | "client" | "off";
export interface LogEntry { seq: number; ts: string; level: LogLevel; msg: string; mod?: string; fields: Record<string, unknown> }
/** `sandbox` is missing from a service before v0.6.6 (it then behaves as `inherit`). */
export interface ProxyRouting { webAndPlugins: ProxyPolicy; llm: ProxyPolicy; channelsDefault: ProxyPolicy; sandbox?: ProxyPolicy; providers: Record<string, ProxyPolicy> }
export interface ProxyStatus {
  kind: "none" | "socks5" | "socks5h" | "http"; endpoint: string | null; broken: boolean; error: string | null;
  generation: number; routing: ProxyRouting; directAccess: "owner" | "all" | "none";
}
/** `GET /api/sandbox/status`: what the kernel enforces for the sandbox and how its network leaves the host. */
export interface SandboxEnvironment {
  available: boolean; landlockAbi: number; procVisible: boolean; proxyKernelEnforced: boolean; signalScope: boolean;
  network: "direct" | "proxy" | "blocked";
}
export interface SnapshotInfo {
  name: string; note: string; sizeBytes: number; fileCount: number; createdAt: string;
}
export interface WorkspaceSnapshots {
  snapshots: SnapshotInfo[]; totalBytes: number; maxBytes: number; maxSnapshots: number; busy: boolean;
}
/** One installed tool of the shared sandbox toolbox (`GET /api/sandbox/toolbox`). */
export interface ToolboxTool {
  id: string; name: string; version: string; kind: "deb" | "npm" | "uv" | "binary" | "browser" | "other";
  source: string; installCmd: string; sizeBytes: number; installedAt: string; lastUsedAt: string | null;
  /** A dependency installed for another tool. */
  auto: boolean; dependents: string[];
}
/** Sandbox → Activity (SB-8): one recorded command, long-running job or file sent. Output is redacted and bounded. */
export type SandboxRunKind = "command" | "job" | "artifact";
export type SandboxRunStatus = "running" | "done" | "failed" | "timeout" | "limit" | "cancelled" | "interrupted";
export type SandboxRunOrigin = "live" | "goal" | "job" | "bg";
export interface SandboxRun {
  id: number; kind: SandboxRunKind; scopeKey: string; scopeTitle: string | null; callerId: string | null; callerIsOwner: boolean;
  runOrigin: SandboxRunOrigin; command: string; exitCode: number | null; status: SandboxRunStatus; limitExceeded: string | null;
  durationMs: number; stdoutHead: string; stdoutTail: string; stderrHead: string; stderrTail: string;
  artifactPath: string | null; artifactBytes: number | null; jobId: string | null; createdAt: number;
  /** The files a command created or changed in its workspace; null where they were not compared. */
  changes: { files: Array<{ path: string; bytes: number; change: "created" | "changed" }>; more: number; unknown?: boolean } | null;
}
/** A long-running sandbox job (SB-7). */
export interface SandboxJob {
  id: string; title: string; command: string; status: BackgroundTaskStatus | "timeout"; scopeKey: string; scopeTitle: string | null;
  callerId: string | null; timeoutSec: number; outputPath: string; exitCode: number | null; limitExceeded: string | null;
  durationMs: number | null; startedAt: number | null; finishedAt: number | null;
}
export interface ToolboxSnapshot {
  totalBytes: number; maxBytes: number; over: boolean;
  /** Bytes in the toolbox that no listed tool owns (caches, temporary files). */
  otherBytes: number;
  tools: ToolboxTool[];
  /** What was removed, with the command that installs it again. */
  history: Array<{ id: string; name: string; version: string; kind: string; installCmd: string; removedAt: string }>;
  scannedAt: string | null;
}
/** One route of `POST /api/proxy/test`. */
export type EgressProbe =
  | { status: "ok"; ms: number; ownIp: boolean; warp?: string; colo?: string }
  | { status: "failed"; reason: "unavailable" | "timeout" | "error"; detail: string }
  | { status: "skipped"; reason: "notConfigured" | "notAllowed" };
export interface EgressTestResult {
  testedAt: number; generation: number; proxy: EgressProbe; direct: EgressProbe;
  directDomains: Array<"webAndPlugins" | "llm" | "channelsDefault" | "sandbox">;
}
export interface RuntimeSettingsValues {
  logLevel: LogLevel;
  rateLimitChatPerMin: number; rateLimitUserPerMin: number;
  /** The password part is masked by the server. */
  webProxy: string | null;
  webDirectAccess: "owner" | "all" | "none";
  sensitiveValues: string[];
  detectPublicIp: boolean;
  allowDangerousPlugins: boolean;
  proxyRouting: ProxyRouting;
  /** Compatibility flag: true whenever `sandboxMode` is not `off`. */
  sandboxEnabled: boolean;
  /** Who may use the sandbox tools and where. */
  sandboxMode: SandboxMode;
  /** Default time limit of one owner command (5-600 s). */
  sandboxTimeoutSec: number;
  sandboxMaxOutputBytes: number;
  /** Lets owners reach the directory mounted at `/workspace`. */
  sandboxMountEnabled: boolean;
  /** Limits for non-owner members holding the `code` capability. */
  sandboxCodeTimeoutSec: number;
  sandboxCodeMaxOutputBytes: number;
  sandboxCodeAllowNetwork: boolean;
  /** Hosts (or `*.example.org`) member commands may reach while `sandboxCodeAllowNetwork` is off; needs Landlock ABI 4+ (v0.6.23; missing before). */
  sandboxCodeAllowedHosts?: string[];
  /** Variables added to every sandbox command (v0.6.6; missing before). */
  sandboxEnv?: Record<string, string>;
  /** Per-command limits of owner commands: processes and threads, CPU seconds, private memory in MiB (v0.6.6). */
  sandboxMaxProcs?: number; sandboxMaxCpuSec?: number; sandboxMaxMemMiB?: number;
  /** Size cap of the shared toolbox in GiB (v0.6.6). */
  sandboxToolboxMaxGiB?: number;
  /** Days files stay in the owner workspace's managed tmp/; 0 turns the clean-up off (v0.6.28). */
  sandboxTmpRetentionDays?: number;
  /** The same limits for member commands (v0.6.6). */
  sandboxCodeMaxProcs?: number; sandboxCodeMaxCpuSec?: number; sandboxCodeMaxMemMiB?: number;
  /** Member workspace quotas (v0.6.21): disk in MiB, and commands per member within any 60 seconds. */
  sandboxCodeDiskMiB?: number; sandboxCodeExecPerMin?: number;
  /** The plugin that serves a media slot instead of its model; null leaves the slot to the model. */
  mediaPlugins?: Record<"tts" | "stt" | "image", string | null>;
  /** How a video reaches a model on OpenAI Responses (v0.6.25; missing before). */
  openaiVideoReadMode?: VideoReadMode;
  /** Media generation jobs running at once (1-8), and how many of each kind one person may start per local day (0 = no limit). */
  mediaConcurrency?: number;
  mediaDailyLimitImage?: number; mediaDailyLimitMusic?: number; mediaDailyLimitVideo?: number;
  /** How agent-written skill changes land: at once (`auto`), as drafts the owner approves (`confirm`), or never (`off`). */
  learningMode: LearningMode;
  /** Compatibility flag: true whenever `factLearningMode` is not `off`. The console no longer sends it. */
  autoExtractEnabled: boolean;
  /** Facts and profile entries picked up after a turn. */
  factLearningMode: LearnMode;
  /** Lessons about how to work (from corrections, failures and the reflection). */
  lessonLearningMode: LearnMode;
  /** Changes to the owner-preference layer of the persona. */
  preferenceLearningMode: LearnMode;
  /** Tokens one local day may spend on learning (0 = no limit). */
  learningDailyTokens: number;
  /** What model use may cost or spend per local day, in US dollars and in tokens; 0 = no limit. */
  budgetDailyUsd: number; budgetDailyTokens: number;
  budgetChatDailyUsd: number; budgetChatDailyTokens: number;
  budgetMemberDailyUsd: number; budgetMemberDailyTokens: number;
  /** An owner's own requests are still answered when a budget is used up. */
  budgetOwnersExempt: boolean;
  /** The weekly "what I learned" message to the owner. */
  learningWeeklySummary: boolean;
  /** Goal, scheduled and background runs may propose lessons; every proposal waits for approval. */
  autonomousLearningEnabled: boolean;
  reflectionEnabled: boolean;
  /** Foreground and background tool-calling round caps. */
  chatMaxIterations: number;
  bgMaxIterations: number;
  /** Records of finished work: written by the fast model (`summary`), outlined without a model (`outline`), or none. */
  episodeMode: EpisodeMode;
  /** A turn gets the knowledge-base passages related to the message. */
  kbAutoRetrieve: boolean;
  /** Passages the knowledge-base index may hold across the installation (1 000 – 500 000). */
  kbMaxChunks: number;
  /** How much conversation one turn carries. */
  contextBudget: ContextBudget;
  /** Time limit of one reply (60-900 s). */
  chatTurnTimeoutSec: number;
  ttsVoice: string;
  /** Language of the bot's own notices in a chat that has none of its own (v0.6.3). */
  defaultLocale: Locale;
  /** Web search (v0.6.3); a change always sends the whole object. */
  search: SearchSettings;
  nativeSearchProviders: Record<string, NativeSearchPolicy>;
  /** Plugin development mode (v0.6.4): another build of an installed plugin may be uploaded with the development token. */
  pluginDevMode: boolean;
  /** Host names the console answers to; empty answers to any (an IP address and localhost always pass). */
  adminHosts?: string[];
}
/** A language the bot writes its own notices in. */
export type Locale = "zh-CN" | "en";

// ---- Web search (v0.6.3) ----------------------------------------------------------------

export type SearchMode = "off" | "auto" | "native" | "backend";
/** `plugin`: a search provider a running plugin offers (`search.plugin` names the plugin). */
export type SearchBackend = "searxng" | "brave" | "tavily" | "plugin";
/** What answers a search: a configured service, the chat model's own search, or a plugin (`plugin:<id>`). */
export type SearchProvider = Exclude<SearchBackend, "plugin"> | "native" | `plugin:${string}`;
export type NativeSearchPolicy = "auto" | "on" | "off";
/** Why search cannot run although it is switched on (`SEARCH_PROBLEMS` in src/web/search/index.ts). */
export type SearchProblem =
  | "provider_search_off"
  | "no_backend" | "no_address" | "no_key" | "no_vault" | "no_chat_model" | "no_native_search" | "native_unknown" | "nothing_available"
  | "no_plugin" | "plugin_unavailable";
export interface SearchSettings {
  mode: SearchMode;
  backend: SearchBackend | null;
  /** SearXNG only. */
  baseUrl: string | null;
  /** The SearXNG address is on a private network: reached directly, without the proxy or the public-address check. */
  allowPrivateNetwork: boolean;
  /** Name of the vault secret with the API key; it must be released to `tool:web_search`. */
  secret: string | null;
  /** The plugin that searches when `backend` is `plugin`. */
  plugin: string | null;
  /** 1–10. */
  maxResults: number;
  access: "all" | "owner";
}
export interface SearchStatus {
  mode: SearchMode; provider: SearchProvider | null; problem?: SearchProblem;
  backendProblem?: SearchProblem;
  fallbackReason?: "backend_unconfigured" | "backend_unavailable";
  /** One real search can find out whether the chat model searches by itself. */
  detectable?: true;
}
/** `POST /api/search/detect`: what one real search told about the chat model's own search. */
export interface SearchDetection { result: "works" | "unsupported" | "unclear"; sources: number; answer?: string; httpStatus?: number; /** On an OpenAI-compatible API: the way of asking that returned sources. */ dialect?: string; status: SearchStatus }
/** A search provider a running plugin offers (`GET /api/search/status`). */
export interface PluginSearchProvider { pluginId: string; name: string }
export interface SearchResult { title: string; url: string; snippet: string; publishedAt?: string }
/** `POST /api/search/test`: `error` is an English diagnostic from the service, shown as it is. */
export type SearchTestResult =
  | { ok: true; source: SearchProvider; latencyMs: number; results: SearchResult[]; answer?: string }
  | { ok: false; latencyMs: number; error: string; status?: number };

// ---- Conversation behaviour and onboarding (v0.6.3) ----------------------------------------

/** `followup`: after an answer, the same member's next messages wake the bot for a while; `strict`: only a mention, a reply or a wake word. */
export type Engagement = "strict" | "followup";
export type StreamingMode = "auto" | "off";
export type BusyMode = "queue" | "steer";
export type VoiceReplyMode = "off" | "voice" | "always";
/** A group's rules that need no model (DU-92), as `GET /api/chats/<key>/rules` returns them. */
export interface GroupRules {
  flood: { enabled: boolean; messages: number; seconds: number; muteMin: number; deleteMessages: boolean };
  locks: { links: boolean; forwards: boolean; stickers: boolean; media: boolean; botCommands: boolean; warn: boolean };
  blocklist: { enabled: boolean; words: string[]; warn: boolean };
  welcome: { enabled: boolean; text: string; deleteAfterMin: number };
  noticeDeleteAfterSec: number;
  callAdmins: boolean;
  raid: { enabled: boolean; joins: number; seconds: number; muteMin: number };
  serviceMessages: string[];
  senderChats: "off" | "delete" | "ban";
  unpinChannelPosts: boolean;
}

export interface GroupRulesView {
  scopeKey: string;
  rules: GroupRules;
  /** What the channel can do for the rules; null moderation when it has no moderation actions (or is offline). */
  channel: {
    moderation: { unpin: boolean; banSenderChat: boolean } | null;
    botStatus?: "admin" | "member" | "not_member" | "unknown";
    recentFailures?: number;
  };
}

/** One thing a group rule did. */
export interface ModerationRecord {
  id: number;
  rule: string;
  action: string;
  targetId: string | null;
  targetName: string;
  messageId: string | null;
  detail: string;
  outcome: "done" | "failed" | "skipped" | string;
  error: string;
  createdAt: number;
}

export interface ConversationView {
  scopeKey: string; chatType: ChatType;
  engagement: Engagement;
  /** 30–900 s. */
  followupWindowSec: number;
  /** Null follows `defaultLocale`. */
  locale: Locale | null;
  streaming: StreamingMode;
  whileBusy: BusyMode;
  voiceReply: VoiceReplyMode;
  /** Groups: the longest mute a member may ask for themselves, in seconds (0 = members cannot; at most 86 400). */
  selfMuteMaxSec: number;
  /** Groups: members may remove themselves from the group. */
  selfKick: boolean;
  /** Groups: maximum age of a message a member may ask to delete, in minutes (0 = off, at most 2 880). */
  selfDeleteMaxMin: number;
  /** Members may ask for a reminder for themselves. */
  selfRemind: boolean;
  /** Groups: members may ask the moderators for a moderation action, which runs only once a moderator approves it. */
  allowModRequests: boolean;
  /** Groups (v0.6.26): members who may talk to the bot may generate music; off (the default) leaves it to owners. */
  allowMemberMusic: boolean;
  /** Groups (v0.6.26): members who may talk to the bot may generate video; off (the default) leaves it to owners. */
  allowMemberVideo: boolean;
  /** The model this conversation answers with; null uses the chat slot's. */
  modelOverride: ModelRef | null;
  reasoningEffort?: ReasoningEffort | null;
  defaultLocale: Locale;
}
/** Who may talk to the bot in one group: owners only, the group's admins, or every member. */
export type ChatAccess = "owner" | "chat_admin" | "everyone";
export interface OnboardingGroup {
  scopeKey: string; instanceId: string; platform: string; chatId: string; title: string;
  access: ChatAccess;
  /** Somebody chose for this group (it is open to a role, or an owner said to keep it closed). */
  decided: boolean;
}
export type HealthHint = { id: string } & (
  | { code: "low_prompt_cache"; providerId: string; modelId: string; calls: number; inputTokens: number; cachedTokens: number; rate: number }
  | { code: "rules_failing"; scopeKey: string; title: string; failures: number; windowHours: number }
  | { code: "self_service_wanted"; scopeKey: string; title: string; kind: "self_mute" | "self_kick" | "self_delete" | "self_remind"; count: number }
  | { code: "access_closed"; groups: number }
  | { code: "digest_unset" }
  /** Scheduled jobs whose last run failed, whose result is unconfirmed, or that paused after repeated failures. */
  | { code: "jobs_attention"; failed: number; uncertain: number; pausedFailed?: number }
  | { code: "search_off"; problem?: SearchProblem }
  /** `message` is English text from the channel plugin. */
  | { code: "channel_problem"; instanceId: string; problem: string; message: string }
  | { code: "model_cooling"; providerId: string; modelId: string; minutesLeft: number }
  | { code: "stale_override"; scopeKey: string; title: string; providerId: string; modelId: string }
  | { code: "slot_kind_mismatch"; slot: MultimodalSlotName; providerId: string; modelId: string; kind: ModelKind }
  | { code: "plugin_hooks_degraded"; pluginId: string; dropped: number; timedOut: number; failed: number }
  | { code: "vault_consumers_issue"; count: number }
  /** v0.6.32: the owner workspace has a `tmp/` folder the sandbox does not manage (no clean-up after the retention period). */
  | { code: "sandbox_tmp_unmanaged" }
  /** v0.6.32: model slots assigned a model whose provider is switched off. */
  | { code: "slot_provider_disabled"; slots: SlotName[] }
  /** v0.6.32: media slots whose recent calls fail, each with the model it uses. */
  | { code: "media_slot_failing"; slots: Array<{ slot: MultimodalSlotName; providerId: string; modelId: string }> }
  /** v0.6.38: installed plugins with a newer version in the marketplace. */
  | { code: "plugin_updates"; count: number; pluginIds: string[] }
);
export interface OnboardingView {
  access: OnboardingGroup[];
  hints: HealthHint[];
  dismissedHints: { count: number; ids: string[] };
  testMessage: { sentAt: number | null; owners: number };
}
export interface TestMessageResult { sent: number; failed: Array<{ instanceId: string; error: string }>; sentAt: number | null }

export type ContextBudget = "compact" | "balanced" | "generous";
export interface ChatContextView { scopeKey: string; contextBudget: ContextBudget | null; effective: ContextBudget; budgetTokens: number }
export interface SessionScope { scopeKey: string; title: string; turns: number; lastAt: number }
export type SessionEventKind = "user" | "assistant" | "tool_call" | "tool_result" | "compaction";
export interface SessionEvent {
  id: number; seq: number; kind: SessionEventKind; messageId: string | null; toolName: string | null;
  content: string; isError: boolean; tokensEst: number; createdAt: number;
  /** A tool result: how long the tool ran. A reply: how long the whole turn took. */
  ms?: number;
}
export interface SessionTurn {
  turnId: string; laneKey: string; callerId: string;
  /** The name the caller is known by, when the bot has seen one. */
  callerName?: string | null;
  startedAt: number; events: SessionEvent[]; toolAudit?: ToolAudit | null;
}
export type SandboxMode = "off" | "owner_dm" | "owner_anywhere";
export type LearningMode = "auto" | "confirm" | "off";
/** One mode per kind of learned item: never, only after an owner approves, or at once (with an undo). */
export type LearnMode = "off" | "confirm" | "auto";
export type EpisodeMode = "summary" | "outline" | "off";

/** In a `private` chat the chat id is the peer's user id. */
export type ChatType = "private" | "group" | "channel";
export interface Chat {
  /** `<instanceId>:<chat|channel|dm>:<chatId>`; identifies the conversation everywhere. */
  scopeKey: string;
  instanceId: string; platform: string;
  chatId: string; chatType: ChatType; title: string; username: string | null;
  isMember: boolean; lastMessageAt: number;
  /** Join verification of this conversation. */
  verifyEnabled?: boolean; verifyTimeoutSec?: number;
  /** Inspect a newcomer's avatar and bio for ads before the quiz (default off). */
  profileCheckEnabled?: boolean;
  spamReview?: "off" | "log" | "delete" | "ban";
}
export interface ModLimits { only?: string[]; maxMuteSec?: number; deleteWindowMin?: number }
export interface AclRule {
  limits?: { mod?: ModLimits };
  scopeKey: string; subjectType: "user" | "role";
  /** A role name, a user id, or `<instanceId>:<userId>` for a user rule in the `global` scope. */
  subjectId: string;
  capabilities: string[]; grantedBy: string; createdAt: number;
}
export interface KnowledgeNote {
  path: string;
  bytes: number;
  updatedAt: number;
}

/** Why a memory left recall. */
export type RetireReason = "superseded" | "merged" | "evicted" | "unused" | "forgotten";
/** `scope`: a conversation memory; `private` / `everywhere` only on a person's profile. */
export type MemoryVisibility = "scope" | "private" | "everywhere";
export interface Memory {
  id: number; scopeKey: string; fact: string; category: MemoryCategory;
  pinned: boolean; expiresAt: number | null; createdAt: number; updatedAt: number;
  /** When the nightly consolidation last reviewed or merged it; null = never. */
  consolidatedAt?: number | null;
  /** Id of the older memory it absorbed during consolidation. */
  supersedesId?: number | null;
  /** Who wrote it: `tool`, `auto`, `reflection`, `admin`, `import` or `plugin:<id>`. */
  source?: string;
  /** 0–1; a fact someone asked to save is 1. */
  confidence?: number;
  useCount?: number;
  lastUsedAt?: number | null;
  visibility?: MemoryVisibility;
  /** Set once retired: no longer recalled; restorable until it is purged 30 days later. */
  supersededAt?: number | null;
  supersededBy?: number | null;
  supersededReason?: RetireReason | null;
  /** Global rules only: the persona layer that already says it (DU-96). */
  repeatsPersona?: "identity" | "rules" | "ownerPrefs" | null;
}
/** Someone the bot keeps a profile of (`<instanceId>:user:<userId>`). */
export interface PersonProfile {
  scopeKey: string; instanceId: string; platform: string | null; userId: string;
  displayName: string | null; username: string | null;
  /** Live entries, how many of them are used everywhere, and the retired ones still kept. */
  entries: number; shared: number; retired: number; updatedAt: number;
}

export type EpisodeOutcome = "done" | "partial" | "failed";
export interface Episode {
  id: number; scopeKey: string; threadId: string; callerId: string | null;
  /** The name the caller is known by, when the bot has seen one. */
  callerName?: string | null;
  title: string; request: string; actions: string; result: string; outcome: EpisodeOutcome;
  tools: Array<{ name: string; calls: number; errors: number }>;
  turnCount: number; startedAt: number; endedAt: number; useCount: number; lastUsedAt?: number | null;
}
export interface EpisodeScope { scopeKey: string; episodes: number; lastAt: number }

// ---- learning (v0.6.2) ------------------------------------------------------------

export type LearningKind = "fact" | "profile" | "lesson" | "skill" | "preference";
export type LearningAction = "add" | "update" | "supersede" | "merge" | "retire" | "create" | "disable" | "append";
/** `pending` waits for an owner, `applied` is in effect, `rejected` was declined, `undone` was taken back. */
export type LearningStatus = "pending" | "applied" | "rejected" | "undone";
export type LearningSource = "turn" | "reflection" | "skill-lifecycle" | "tool" | "admin" | "plugin" | "autonomous" | "housekeeping";
/** Whose evidence it is: `autonomous` is a goal, background or scheduled run, `untrusted` text from a tool result or a page. */
export type LearningOrigin = "owner" | "moderator" | "member" | "autonomous" | "untrusted";
export interface LearningEvidence {
  turnId?: string; turns?: string[]; traces?: number[]; episodes?: number[]; reason?: string;
  /** Derived by the console API from the ledger entry and its linked records (W2-3); bounded, never member text. */
  origin?: LearningOrigin; toolNames?: string[]; errorClasses?: string[]; conflictsWith?: number[]; signalCount?: number; confidence?: number;
}
/** One entry of the ledger (`GET /api/learning/events`). */
export interface LearningEvent {
  id: number; kind: LearningKind; action: LearningAction; status: LearningStatus;
  /** `global`, a conversation or a profile scope (`<instanceId>:user:<userId>`). */
  scopeKey: string;
  targetId: string | null;
  summary: string;
  before: Record<string, unknown> | null; after: Record<string, unknown> | null;
  evidence: LearningEvidence;
  origin: LearningOrigin; originUserId: string | null;
  /** The name the person is known by, when the bot has seen one. */
  originName: string | null;
  source: LearningSource;
  /** `auto`, `admin`, `owner:<userId>` or `expired`. */
  resolvedBy: string | null;
  createdAt: number; resolvedAt: number | null;
}
export interface LearningEventsResponse { events: LearningEvent[]; pending: number; nextBefore: number | null }

/** How far a lesson reaches: the subject is a user id (`member`), a tool name (`tool`) or a skill id (`skill`). */
export type LessonKind = "global" | "chat" | "member" | "tool" | "skill";
export type LessonSource = "turn" | "reflection" | "admin" | "file";
export type LessonRetireReason = "low-confidence" | "merged" | "replaced" | "evicted" | "removed" | "undone" | "forgotten" | "unused" | "corrected" | "tool-changed" | "contradicts" | "source-reading" | "env-changed" | "superseded";
export interface Lesson {
  id: number; kind: LessonKind; scopeKey: string; subject: string;
  /** For a `member` lesson: the member's name, when known. */
  subjectName?: string | null;
  text: string; origin: LearningOrigin; source: LessonSource;
  evidence: { turns?: string[]; traces?: number[]; episodes?: number[] };
  confidence: number; useCount: number; lastUsedAt: number | null;
  /** Times a turn that carried this lesson was corrected / praised (each turn counts once per kind). */
  correctedCount: number; praisedCount: number;
  createdAt: number; updatedAt: number;
  retiredAt: number | null; retiredReason: LessonRetireReason | null; supersededBy: number | null;
}
export interface LessonScope { scopeKey: string; live: number; retired: number }
export interface LessonsResponse {
  lessons: Lesson[]; scopes: LessonScope[]; caps: Record<LessonKind, number>; nextBefore: number | null;
  /** How many lessons of each reach the scope and view hold in all; a page carries only the newest. */
  kindCounts?: Partial<Record<LessonKind, number>>;
}

export interface LearningModes {
  factLearningMode: LearnMode; lessonLearningMode: LearnMode; preferenceLearningMode: LearnMode; learningMode: LearningMode;
  reflectionEnabled: boolean; learningDailyTokens: number; learningWeeklySummary: boolean; autonomousLearningEnabled: boolean;
}
/** One rolling 7-day window of `GET /api/learning/overview`. */
export interface LearningWeek {
  since: number; until: number;
  turns: number; failed: number; corrected: number; praised: number; retried: number; toolErrorTurns: number; hitLimit: number;
  withLessons: number; withSkills: number;
  lessonsAdded: number; lessonsRetired: number; facts: number;
  skillsCreated: number; skillsUpdated: number; skillsRetired: number; preferences: number;
  undone: number; rejected: number; tokens: number;
}
export interface LearningOverview {
  modes: LearningModes | null;
  /** Today's learning tokens; `limit` 0 = no limit. */
  budget: { used: number; limit: number; exhausted: boolean };
  pending: number;
  /** Lessons added and retired in the last 7 days, and those in use now. */
  lessons: { added: number; retired: number; live: number };
  /** Eight rolling weeks, oldest first. */
  weeks: LearningWeek[];
}
export interface LearningChatView { scopeKey: string; learningEnabled: boolean }

// ---- knowledge base ---------------------------------------------------------------

export type KbSourceKind = "note" | "upload" | "url" | "import";
export type KbDocumentStatus = "pending" | "ready" | "failed";
export interface KbDocument {
  path: string; title: string; sourceKind: KbSourceKind; sourceRef: string; bytes: number;
  status: KbDocumentStatus; error: string; chunkCount: number; createdBy: string;
  createdAt: number; updatedAt: number; indexedAt: number | null;
}
export interface KbCoverage { chunks: number; embedded: number }
/**
 * Why semantic search works or does not: `cooling` is a model resting after a failure (asked again at
 * `coolingUntil`), `provider_disabled` a model whose provider is switched off, `unconfigured` no model at all.
 */
export interface KbEmbeddingStatus {
  state: "ready" | "cooling" | "provider_disabled" | "unconfigured";
  model: string | null; coolingUntil: number | null;
}
/** A shared (`global`) document or folder (ending in `/`) one conversation may read. */
export interface KbBinding { id?: number; path: string; scopeKey: string; createdBy?: string; createdAt?: number }
export interface KbDocumentsResponse {
  documents: KbDocument[]; coverage: KbCoverage; embeddingModel: string | null; bindings: KbBinding[];
  embeddingStatus?: KbEmbeddingStatus;
}
export interface KbOverview {
  scopes: Array<{ scopeKey: string; documents: number } & KbCoverage>;
  chunks: number; maxChunks: number | null; embeddingModel: string | null; indexing: boolean;
  embeddingStatus?: KbEmbeddingStatus;
  /** What one conversation's knowledge base may hold; the global one is bounded by `maxChunks` alone. */
  conversationMaxChunks?: number | null;
}
export interface KbChunk { id: number; seq: number; headingPath: string; text: string; tokensEst: number }
export interface KbSearchHit {
  chunkId: number; scopeKey: string; path: string; title: string; headingPath: string; text: string;
  /** `lexical`: the passage matched the words of the question (not only by meaning). */
  score: number; lexical: boolean; similarity: number | null;
}
export type KbAnswerMode = "assist" | "strict";
export interface KbChatView { scopeKey: string; kbAnswerMode: KbAnswerMode; documents: number; boundPaths: string[] }
export interface KbImportResult { document: KbDocument; kind: string; replaced: boolean }

// ---- knowledge-base sources (v0.6.4) ----------------------------------------------------

/** What one pull of a source did; `notes`: the reasons of the first few skipped documents (English, from the service). */
export interface KbSourceStats { added: number; updated: number; unchanged: number; removed: number; skipped: number; notes: string[] }
export type KbSourceStatus = "never" | "ok" | "error";
/** A place a plugin's importer pulls documents from into `sources/<folder>/` of a collection. */
export interface KbSourceView {
  id: number; pluginId: string; importerId: string; name: string;
  /** `global` or one conversation. */
  scopeKey: string;
  folder: string;
  config: Record<string, unknown>;
  intervalMinutes: number; enabled: boolean;
  lastRunAt: number | null; lastOkAt: number | null; lastStatus: KbSourceStatus;
  /** A code (`KB_SOURCE_TIMEOUT`, …) the console words; an unknown one shows as it is. */
  lastError: string | null;
  lastStats: KbSourceStats | null;
  createdBy: string; createdAt: number; updatedAt: number;
  /** The importer's plugin is running. */
  available: boolean;
  running: boolean;
  documents: number;
  /** Null while the source is off or its importer is unavailable. */
  nextRunAt: number | null;
}
export interface KbImporterView {
  pluginId: string; id: string; name: string; description: string;
  /** JSON Schema of one source's settings. */
  schema: JsonSchema;
}
export interface KbSourceLimits {
  minIntervalMinutes: number; maxIntervalMinutes: number; defaultIntervalMinutes: number; maxSources: number; maxDocuments: number;
}
export interface KbSourcesResponse { sources: KbSourceView[]; importers: KbImporterView[]; limits: KbSourceLimits }
export interface Summary {
  scopeKey: string; threadId: string; summary: string; lastMsgId: string; msgCount: number; updatedAt: number;
}

export type JobStatus = "scheduled" | "disabled" | "blocked" | "ended";
export interface Job {
  id: string; title: string; scopeKey: string; jobKind: string; playbookId: string | null;
  cronExpr: string | null; runAt: number | null; enabled: boolean; channelInstanceId: string;
  lastRunAt: number | null; lastError: string | null; failCount: number;
  /** Null while paused or blocked. */
  nextRunAt: number | null;
  params?: Record<string, unknown>;
  /** `blocked`: still enabled, but the plugin providing its template is off. */
  effectiveStatus: JobStatus;
  /** When a one-time job ended (it ran, was missed or was closed); null while it may still run. */
  endedAt: number | null;
  /** Ended more than a week ago: shown only under Archived. */
  archived: boolean;
  blockedReason: null | "template_unavailable";
  /** What an agent job runs each time (other kinds: extra wishes, or empty). */
  instructionPrompt: string;
  /** What the job's model calls used in the last seven days. */
  spend7d: JobSpend;
  /** Agent jobs: where results are posted; null means the conversation the job runs in (`scopeKey`). */
  deliveryScopeKey: string | null;
  /** Where a failed or unconfirmed run is reported: null is the creator's private chat, "off" is the console only. */
  failureScopeKey: string | null;
  /** Tools a run must use; each is one of `allowedTools`. */
  requires: JobRequirement[];
  /** The tools an agent job was given. */
  allowedTools: string[];
  lastRun: { status: RunStatus; outcome: string; at: number } | null;
  lastRepair: { at: number } | null;
  /** Whether the job's creator is an owner: only such a job may post or tell its failures elsewhere. */
  creatorIsOwner?: boolean;
}
export type RunStatus = "success" | "skipped" | "failed" | "uncertain";
export interface JobRequirement { tool: string; args?: Record<string, string | number | boolean> }
export type ReviewSeverity = "error" | "warning" | "info";
export type ReviewFindingCode =
  | "creator_lost_task" | "execution_unknown" | "delivery_unknown" | "delivery_other_instance" | "delivery_owner_only"
  | "delivery_not_member" | "missing_dependency" | "tools_unregistered" | "tools_hidden" | "inferred_unavailable"
  | "inferred_not_required" | "last_run_uncertain" | "last_run_failed";
export interface ReviewFinding {
  code: ReviewFindingCode; severity: ReviewSeverity; tools?: string[];
  /** Tool to why it cannot be used. */
  reasons?: Record<string, string>;
  inferred?: true; outcome?: string;
}
export interface JobShape { scopeKey: string; deliveryScopeKey: string | null; allowedTools: string[]; requires: JobRequirement[] }
export interface RepairProposal {
  reason: "move_execution" | "add_tools"; before: JobShape; after: JobShape;
  addedTools: string[]; removedTools: string[]; fingerprint: string;
}
export interface JobReviewPage {
  reviews: JobReview[];
  hasMore?: boolean;
  nextCursor?: string | null;
}

export interface JobReview {
  jobId: string; title: string; kind: string; executionScopeKey: string; deliveryScopeKey: string;
  creatorRole: "owner" | "console" | "member";
  findings: ReviewFinding[]; suggestedRequires: Array<JobRequirement & { why: "names_file" | "names_url" }>;
  lastRun: { status: RunStatus; outcome: string; at: number } | null;
  proposal: RepairProposal | null;
}
/** The tool record of one turn or run: names, codes and counts only. */
export interface ToolAudit {
  v: 1; runKind: "live" | "job" | "goal" | "bg"; initiator: string;
  identity: { callerId: string | null; role: "owner" | "moderator" | "member" | "none" };
  executionScope: string; deliveryScope?: string; slot: string; jobTools?: number;
  availability: { offered: string[]; deferred: Array<{ group: string; tools: string[] }>; excluded: Record<string, string[]>; missing: string[] };
  warmed?: string[];
  offeredSets: string[][];
  requests: Array<{ set: number; toolChoice?: "auto" | "none"; model?: string; fallback?: boolean; toolsDropped?: boolean; toolCalls: number; ok: boolean }>;
  moreRequests?: number;
  loaded: string[];
  calls: Array<{ name: string; status: "ok" | "error" | "refused" | "skipped"; ms?: number }>;
  moreCalls?: number;
  correction?: { groups: string[]; tools: string[] };
  verdict?: { status: string; outcome: string; basis: string[] };
}
export interface JobSpend { calls: number; tokens: number; costMicroUsd: number; unpricedTokens: number }
export interface TaskRun {
  id: string; startedAt: number; finishedAt: number; status: RunStatus;
  summary: string; coverageGaps: Array<{ area?: string; reason?: string }>; error: string | null;
  /** Why the run ended as it did (a code; empty on old records). */
  outcome?: string; turnId?: string | null;
  detail?: {
    executionScopeKey?: string; deliveryScopeKey?: string;
    delivery?: "sent" | "not_sent" | "uncertain" | "by_tool" | "none";
    notice?: "sent" | "failed" | "suppressed" | "none"; noticeScopeKey?: string;
    requirements?: Array<{ tool: string; met: boolean; attempted: boolean }>;
    sideEffects?: string[]; llmCalls?: number; toolCalls?: number; toolErrors?: number; modelSaid?: string;
  };
  audit?: ToolAudit | null;
  /** What the run's model calls used. */
  spend?: JobSpend;
}
export interface TemplateField {
  key: string; label: string; type: "text" | "url" | "list" | "number" | "boolean" | "secret"; required: boolean;
  hint?: string; placeholder?: string; default?: unknown; min?: number; max?: number;
  /** Fixed options of a list field, shown as checkboxes. */
  choices?: string[];
}
export interface TemplateSecret {
  param: string; kind: string; label: string; hint: string; optional: boolean; candidates: string[];
}
export interface Playbook {
  id: string; title: string; description: string; defaultCron: string;
  fields: TemplateField[]; secrets: TemplateSecret[]; ready: boolean; missing: string[];
  /** Always true: the API lists live (registered) templates only. */
  registered: boolean;
  /** Id and display name of the plugin that registered it. */
  pluginId: string;
  plugin: string;
}
/** The template shape the console works with; same as the API's `TemplateView`. */
export type TemplateView = Playbook;

export interface PluginContributions {
  tools: string[]; playbooks: string[]; channels: string[]; intervals: number;
  /** Slash commands, without the slash (v0.6.4). */
  commands?: string[];
  /** Kinds of events it reads: `message`, `member`, `reaction`, `action`. */
  events?: string[];
  /** Ids of the skills it ships. */
  skills?: string[];
  /** Providers it registered: `search`, `kb-importer:<id>`. */
  providers?: string[];
}
export type PluginRisk = "safe" | "standard" | "elevated";
export type PluginCategory = "channel" | "security" | "monitoring" | "productivity" | "utility" | "general";
export type PermissionDomain = "channel" | "tools" | "storage" | "network" | "secrets" | "automation";
/** What a plugin may use, per domain. An empty list asks for nothing. */
export type PluginPermissions = Record<PermissionDomain, string[]>;
export type PluginState = "registered" | "mounting" | "active" | "reloading" | "draining" | "disabled" | "error";
/** `compiled`: built into the binary; `installed`: an ES module bundle under /data/plugins. */
export type PluginSource = "compiled" | "installed";
export interface PluginView {
  id: string; name: string; description?: string; kind?: "builtin" | "extension"; version?: string;
  /** `name` and `description` in other languages, from the manifest (DU-103). */
  names?: Partial<Record<Locale, string>>; descriptions?: Partial<Record<Locale, string>>;
  contributes?: PluginContributions; enabled: boolean; active: boolean;
  config?: Record<string, unknown>;
  /** JSON Schema of the settings; null when the plugin has none to show. */
  configSchema?: Record<string, unknown> | null;
  error?: string;
  /** The tier the plugin runs at; null for built-ins that declare none. */
  risk?: PluginRisk | null;
  category?: PluginCategory;
  permissions?: PluginPermissions | null;
  /** Templates the plugin registers while it runs. */
  templateIds?: string[];
  /** Runtime tools registered by running channel instances of a channel-driver plugin. */
  dynamicTools?: string[];
  /** Cordis lifecycle state and how many times it has been mounted. */
  state?: PluginState;
  generation?: number;
  stateSince?: number;
  lastMountedAt?: number | null;
  lastStoppedAt?: number | null;
  lastError?: { code: string; message: string; at: number } | null;
  source?: PluginSource;
  /** True when it can be upgraded and uninstalled from the console (installed bundles). */
  removable?: boolean;
  /** The official marketplace no longer maintains it; it keeps working until the operator removes it. */
  retired?: Retirement | null;
  /** Its marketplace source still offers it but asks operators to move on (`replacedBy`: the plugin to use instead). */
  deprecated?: Deprecation | null;
  installed?: {
    sha256: string; sourceId: string | null; author: string; minCoreVersion: string;
    permissionsHash: string; installedAt: number; updatedAt: number;
  } | null;
}

export interface Deprecation { replacedBy: string | null }

/** One conversation where a plugin was switched on or off against its default. */
export interface PluginScopeOverride {
  pluginId: string; scopeKey: string; enabled: boolean;
  /** A user id, or `admin` for the console. */
  updatedBy: string; updatedAt: number;
  /** The conversation's title, its type, and whether the bot still knows it. */
  title: string; chatType: ChatType | null; known: boolean;
}
export interface PluginCommandView {
  name: string; description: string;
  /** The description per language, when the plugin gave one. */
  descriptions: Partial<Record<Locale, string>>;
  usage: string;
  /** Who may use it: at least one of these capabilities. */
  anyOf: string[];
  /** Where: `chat`, `channel`, `dm`. */
  scopes: string[];
  ownerDmOnly: boolean;
}
export interface PluginSkillView { id: string; pluginId: string; name: string; description: string; triggers: string[]; bytes: number }
export interface PluginEventStats { delivered: number; failed: number; timedOut: number; dropped: number }
/** Tokens a plugin may spend on model calls a day; `custom`: the operator set the limit. */
export interface PluginLlmBudget { limit: number; used: number; remaining: number; custom: boolean; defaultLimit: number; max: number }
/** `GET /api/plugins/<id>/runtime`. */
export interface PluginRuntimeView {
  running: boolean;
  conversations: {
    /** The plugin acts nowhere until it is switched on in a conversation. */
    optIn: boolean;
    byDefault: boolean;
    overrides: PluginScopeOverride[];
  };
  commands: PluginCommandView[];
  skills: PluginSkillView[];
  importers: Array<{ id: string; name: string; description: string }>;
  searchProvider: string | null;
  events: PluginEventStats;
  /** Event hook kinds the plugin currently subscribes to (`message`, `member`, `reaction`). */
  subscribed?: Array<"message" | "member" | "reaction">;
  /** Runtime tools contributed by running channel instances of this plugin. */
  dynamicTools?: string[];
  /** Null when the plugin may not call a model. */
  llm: PluginLlmBudget | null;
}
/** `GET /api/plugin-dev`: development mode and its upload token (the token itself is shown once, when it is made). */
export interface PluginDevStatus { enabled: boolean; tokenSet: boolean; tokenCreatedAt: number | null; uploadPath: string }

/** What a new version adds to, or removes from, the installed permissions. */
export interface PermissionDiff {
  requiresApproval: boolean;
  riskEscalated: boolean;
  addedDomains: PermissionDomain[];
  addedNetworkDomains: string[];
  addedSecrets: string[];
  addedTools: string[];
  added: PluginPermissions;
  removed: PluginPermissions;
  risk: { from: PluginRisk | null; to: PluginRisk };
  summary: string[];
}
export type PluginAction = "install" | "upgrade" | "downgrade" | "reinstall" | "current";
/** The server's review of a plugin before it is installed or upgraded. */
export interface PluginPreview {
  action: PluginAction;
  id: string; name: string; version: string; installedVersion: string | null;
  risk: PluginRisk; category: PluginCategory;
  permissions: PluginPermissions;
  /** Sent back with `approved: true`: the approval covers exactly these permissions. */
  permissionsHash: string;
  requiresApproval: boolean;
  minCoreVersion: string; compatible: boolean;
  diff: PermissionDiff;
  /** SHA-256 of the bundle. */
  sha256?: string;
}

export interface MarketplaceSource {
  id: string; name: string; url: string; builtin: boolean; enabled: boolean;
  /** Last fetch failure, if any. */
  error?: string;
  fetchedAt?: number;
  /** Entries of the old declarative format, which this version cannot install. */
  legacy?: number;
  /** Entries the server refused as invalid. */
  skipped?: number;
}
export type MarketplaceCategory = PluginCategory;
interface MarketplaceItemBase {
  sourceId: string; schemaVersion: 2; id: string; name: string; description: string;
  /** The name and description in other languages (DU-103). */
  names?: Partial<Record<Locale, string>>; descriptions?: Partial<Record<Locale, string>>;
  version: string; minCoreVersion: string; risk: PluginRisk; category: MarketplaceCategory; author: string;
  permissions: PluginPermissions;
  installedVersion: string | null; updateAvailable: boolean; compatible: boolean;
  /** False for kinds this version cannot install, or when the core is too old. */
  installable: boolean;
  /** Still offered, but its maintainers ask operators to move on (`replacedBy`: the item to install instead). */
  deprecated?: boolean;
  replacedBy?: string;
}
export interface MarketplacePluginItem extends MarketplaceItemBase {
  kind: "plugin" | "template";
  /** The manifest and its SHA-256. */
  manifestUrl: string; sha256: string;
  /** The ES module bundle and its SHA-256. */
  bundleUrl: string; bundleSha256: string;
}
/** A `SKILL.md` pack: prompt text only, no permissions to review. */
export interface MarketplaceSkillItem extends MarketplaceItemBase {
  kind: "skill";
  skillUrl: string; skillSha256: string;
}
export type MarketplaceItem = MarketplacePluginItem | MarketplaceSkillItem;
/** v0.6.38: an official item that is no longer offered, and what replaces it (absent on older services). */
export interface MarketplaceRetiredItem {
  id: string;
  kind: "plugin" | "skill";
  reason: "discontinued" | "merged" | "builtin";
  replacedBy?: string;
}
export interface MarketplaceResponse { sources: MarketplaceSource[]; items: MarketplaceItem[]; retired?: MarketplaceRetiredItem[] }

export interface SecretBinding { consumer: string; origin: string; header?: string }
export interface Secret {
  name: string; kind: string;
  /** Consumers allowed to read it: `template:<id>`, `plugin:<id>`, `tool:<name>`, `mcp:<id>`, `channel:<instanceId>`, or `*` (templates only). */
  allowedConsumers: string[];
  updatedAt: number;
  description?: string; headerHint?: string; bindings?: SecretBinding[];
  /** Saved consumers that no longer exist (a deleted channel, an uninstalled plugin, a removed tool, MCP server or template). */
  missingConsumers?: string[];
}
export type ConsumerType = "template" | "plugin" | "tool" | "mcp" | "channel";
export interface SecretConsumer {
  id: string; type: ConsumerType; label: string;
  /** False for marketplace suggestions that are not installed yet. */
  installed?: boolean;
  /** Where the suggestion comes from, e.g. `marketplace`. */
  source?: string;
  /** Secret kinds a plugin or a channel driver declares (`*` for any); the vault releases no other kind to it. */
  kinds?: string[];
}
export interface GithubPatGuidance {
  fineGrained: {
    createUrl: string; repositoryAccess: string; permissionPath: string;
    repositoryPermissions: Array<{ name: string; access: string }>;
    notificationsSupported: boolean; docsUrl: string;
  };
  classic: { createUrl: string; scopes: string[]; notificationsSupported: boolean; docsUrl: string };
}
export interface SecretConsumers {
  consumers: SecretConsumer[];
  customConsumerTypes: ConsumerType[];
  guidance: { github_pat: GithubPatGuidance };
}

export type RoleSubject = "everyone" | "chat_admin";
/** Who a rule is about: a role, or a user of one channel instance. */
export type PermissionSubject =
  | { kind: "role"; role: RoleSubject }
  | { kind: "user"; instanceId: string; userId: string };
export interface KnownUser {
  platform: string; userId: string; displayName: string; username: string | null; isBot: boolean;
  /** Scope key of the conversation the user was last seen in. */
  lastSeenScope: string | null; updatedAt: number;
}

export interface ScopeStats {
  nightlyEligible: boolean;
  scopeKey: string; active: number; expired: number; pinned: number; unreviewed: number;
  /** Retired memories still waiting to be restored or purged. */
  retired?: number;
  summaryThreads: Array<{ threadId: string; msgCount: number; updatedAt: number }>;
}
export type ConsolidationMode = "deterministic" | "full";
export interface ConsolidationReport {
  scopes: number; expired: number; deduplicated: number; merged: number; failedScopes?: number;
  /** Why a conversation could not be tidied, by scope key; absent from a service that does not report it. */
  failureReasons?: Record<string, string>;
}
export interface ConsolidationRun {
  runId: string; source: "manual" | "nightly"; mode: ConsolidationMode; scopeKey: string | null;
  status: "running" | "success" | "failed"; startedAt: number; finishedAt: number | null;
  report: ConsolidationReport | null;
}
export interface PurgeResult {
  ok: true;
  deleted: { memories: number; summaries: number; messages: number; acl: number; jobs: number; sessionEvents: number; chatRemoved: boolean };
}

/** Capability names a remote MCP server can require of its callers. */
export type Capability = "chat" | "mod" | "acl" | "task" | "code" | "system";
export interface McpToolView {
  /** Name the tool is registered under in tgseek. */
  name: string;
  /** Name the remote server announced. */
  remoteName: string;
  description: string;
  readOnly: boolean; destructive: boolean;
  /** False when the operator switched the tool off. */
  enabled: boolean;
  /** Approved to be offered: a read-only tool by the operator (or a trusted server), any other by "allow write". */
  writeAllowed: boolean; destructiveAllowed: boolean;
  /** Every call waits for an operator's Approve button (the tool is on the server's `askTools`). */
  askRequired?: boolean;
  registered: boolean;
}
/** How a stdio server's child process is confined; `network`: `proxy`, `direct` or `offline` where the service says. */
export interface McpConfinement { confined: boolean; network: string | null }
export type McpServerStatus = "idle" | "connected" | "error" | "disabled";
export type McpTransport = "streamable-http" | "sse" | "stdio";
export type McpScope = "chat" | "channel" | "dm" | "global";
export interface McpServerView {
  id: string; name: string; transport: McpTransport;
  url: string | null; command: string | null; args: string[];
  env: Record<string, string>; envSecrets: Record<string, string>; headers: Record<string, string>;
  enabled: boolean; allowPrivateNetwork: boolean;
  secretName: string | null; headerName: string; headerScheme: string;
  capabilities: Capability[]; scopes: McpScope[]; ownerDmOnly: boolean;
  /** Trusts the server's own read-only hints: its read-only tools need no approval. */
  trusted: boolean;
  /** Approved read-only tools; `null` on a server stored before approvals, until its first sync. */
  allowedReadTools: string[] | null;
  allowedWriteTools: string[]; allowedDestructiveTools: string[]; disabledTools: string[];
  /** Tools that are offered, but whose every call waits for an operator's approval by button. */
  askTools: string[];
  /** stdio only, where the service reports it: whether the child process runs confined by the launcher (Landlock). */
  confinement?: McpConfinement | null;
  /** Its resources may be read by the knowledge-base source "MCP resources". */
  resources: boolean;
  proxyMode: ProxyMode; timeoutMs: number;
  status: McpServerStatus; lastSyncAt: number | null; lastError: string | null;
  tools: McpToolView[];
}
/** Body of `POST /api/mcp/servers` and `PATCH /api/mcp/servers/:id`. */
export type McpServerInput = Partial<Omit<McpServerView, "id" | "status" | "lastSyncAt" | "lastError" | "tools" | "confinement">> & { id?: string };

/** What waits for an Approve / Decline button in a chat: an MCP tool call, or a member's request to the moderators. */
export type ApprovalKind = "mcp_tool" | "mod_action";
export interface PendingApproval {
  approvalId: string;
  kind: ApprovalKind | string;
  scopeKey: string;
  requesterId: string; requesterName: string;
  /** What is asked for, as plain text (already masked by the service). */
  summary: string;
  createdAt: number; expiresAt: number;
}

export interface PersonaLayers { identity: string; rules: string; ownerPrefs: string }
export interface PersonaOverride { identity?: string; rules?: string; ownerPrefs?: string }
export interface PersonaResponse { persona: PersonaLayers; defaults: PersonaLayers; rendered: string; maxLayerChars: number }
export interface PersonaScopeView { scopeKey: string; override: PersonaOverride | null; effective: PersonaLayers; rendered: string }

/** A script file of a skill as lists show it: never its text. */
export interface SkillFileInfo { path: string; bytes: number }
export interface SkillView {
  id: string; name: string; description: string; triggers: string[]; scopes: string[];
  enabled: boolean; sourceUrl: string | null; bytes: number; updatedAt: number;
  /** How often the skill was read for a turn, and when last (absent on a service before v0.6.22). */
  useCount?: number; lastUsedAt?: number | null;
  /** Script files the skill carries (read-only in the sandbox). */
  scripts: SkillFileInfo[];
  /** An official skill pack the marketplace dropped. */
  retired?: Retirement | null;
}
/** Why an installed marketplace item is no longer maintained (`replacedBy`: the item to use instead). */
export interface Retirement { reason: "discontinued" | "merged" | "builtin"; replacedBy?: string }
export interface SkillDetail extends SkillView { content: string; files: Record<string, string> }
export type SkillRevisionSource = "admin" | "agent" | "reflection" | "rollback";
export interface SkillRevision {
  id: number; skillId: string; content: string; files: Record<string, string>; scopes: string[]; source: SkillRevisionSource; note: string; createdAt: number;
}
export interface SkillDraft {
  id: string; skillId: string; action: "create" | "update"; content: string; files: Record<string, string>; scopes: string[]; reason: string;
  status: "pending" | "approved" | "rejected"; createdAt: number; resolvedAt: number | null;
}

// ---- goals and background tasks ---------------------------------------------------

export type GoalStatus = "active" | "paused" | "completed" | "cancelled";
export type GoalRunStatus = "acted" | "skipped" | "completed" | "failed";
export type GoalRunTrigger = "heartbeat" | "followup" | "event" | "manual";
export interface GoalEventTrigger { keywords?: string[]; onMemberJoin?: boolean; webhookTag?: string }
export interface GoalRun {
  id: number; goalId: string; trigger: GoalRunTrigger; status: GoalRunStatus; summary: string; startedAt: number; finishedAt: number;
}
export interface Goal {
  id: string; scopeKey: string; ownerId: string; byOwner: boolean;
  title: string; objective: string; successCriteria: string;
  /** Heartbeat interval in minutes; 0 is a one-shot or event-only goal. */
  cadenceMin: number;
  eventTrigger: GoalEventTrigger;
  /** `activeHours`: the daily window (service time zone) in which the goal wakes on its own. */
  settings: { activeHours?: { start: string; end: string } };
  status: GoalStatus; stateMd: string;
  nextWakeAt: number | null; lastRunAt: number | null; createdAt: number; updatedAt: number;
  running: boolean; latestRun: GoalRun | null;
  /** When a completed or cancelled goal ended; null otherwise. */
  endedAt: number | null;
  /** Ended more than a week ago: shown only under Archived. */
  archived: boolean;
}

export type BackgroundTaskStatus = "queued" | "running" | "done" | "failed" | "cancelled" | "interrupted";
export interface BackgroundTask {
  id: string; scopeKey: string; instanceId: string; chatId: string; title: string; prompt: string;
  status: BackgroundTaskStatus; steps: string[];
  startedAt: number | null; finishedAt: number | null; resultSummary: string | null; error: string | null;
  /** The kind of stored task a restart may interrupt (`DURABLE_TASK_KINDS`); missing means a background task. */
  kind?: DurableTaskKind | string;
  /** Whether Cancel can stop it now (a media job only while its live request runs); missing on older builds. */
  cancellable?: boolean;
}
/** `DURABLE_TASK_KINDS` in src/db/repo/durable-tasks.ts. */
export type DurableTaskKind = "background" | "sandbox_job" | "scheduled_job" | "media_job";

// ---- Console workbench (v0.6.22) ----

/** Why a conversation may stay silent (`GET /api/chats/<scopeKey>/diagnose`): states and counts, never a keyword or a message. */
export interface ChatDiagnosis {
  scopeKey: string; chatType: Chat["chatType"];
  /** The bot left the group or channel, or was removed. */
  left: boolean;
  /** Who may talk in a group; null for a direct chat and a channel. */
  accessMode: ChatAccess | null;
  wakeMode: "strict" | "followup"; wakeKeywordsCount: number;
  /** `missing`: the channel instance was deleted. */
  channelState: ChannelState | "missing"; channelRunning: boolean;
  /** `provider/model` that answers here; null when no chat model is assigned. */
  chatModel: string | null; chatModelOverride?: boolean; chatModelCooling: boolean;
  budgetBlocked: boolean; groupRulesEnabled: boolean; lastInboundAt: number;
}

/** Where a capability comes from: being an owner, a rule for group admins, a rule of the person's own, or the rule for everyone. */
export interface PermissionSource {
  kind: "owner" | "chat_admin" | "acl" | "everyone";
  /** `global` or the conversation the rule belongs to; absent for an owner. */
  scopeKey?: string; capabilities?: string[];
  /** The rule limits a capability to some tools or bounds. */
  limited?: boolean;
}

/** What one person may do in one conversation (`GET /api/chats/<scopeKey>/effective-permissions?userId=`). */
export interface EffectivePermissions {
  scopeKey: string; userId: string; isOwner: boolean;
  /** Null: the platform did not say whether this person administers the group. */
  isAdmin: boolean | null; verified: boolean;
  capabilities: string[];
  modLimited: boolean; modTools: string[];
  /** Null: no bound. */
  modBounds: { maxMuteSec: number | null; deleteWindowMin: number | null };
  selfService: { available: boolean; muteMaxSec: number; kick: boolean; deleteMaxMin: number; remind: boolean };
  sourceSummary: PermissionSource[];
}

/** One memory a question brought back (`GET /api/chats/<scopeKey>/recall?q=`), best first. */
export interface RecallHit {
  id: number; scopeKey: string; fact: string; category: string; pinned: boolean; targetUserId: string | null;
  confidence: number; useCount: number; score: number; lexical: boolean;
}
export interface RecallResult { scopeKey: string; query: string; mode: "lexical"; hits: RecallHit[] }

/** A speech, transcription or image backend a running plugin offers (`GET /api/providers`). */
export interface PluginMediaProvider { pluginId: string; providerId: string; id: string; name: string; voices?: string[] }
export type PluginMediaKind = "tts" | "stt" | "image";
export type PluginMediaProviders = Record<PluginMediaKind, PluginMediaProvider[]>;
