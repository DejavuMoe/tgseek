export type Protocol = "openai" | "openai-responses" | "anthropic" | "gemini";
export type SlotName = "chat" | "guard" | "digest" | "planner";
export type MemoryCategory = "fact" | "preference" | "rule" | "event";

export interface UsageTotals {
  calls: number; failures: number; fallbackCalls: number;
  inputTokens: number; outputTokens: number; cachedTokens: number; latencyMs: number;
}
export interface ModelUsage extends UsageTotals { providerId: string; modelId: string }
export interface UsageSummary extends UsageTotals { byModel: ModelUsage[] }
export interface TrendPoint { date: string; calls: number; tokens: number; latencyMs: number }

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
  fallback: null | {
    mode: "auto" | "manual" | "off";
    providerId: string | null; modelId: string | null;
    backups: Array<{ providerId: string; modelId: string }>;
    checkedAt: number | null; selectedAt: number | null; note: string;
  };
  cooldowns: Array<{ target: string; until: number }>;
}

export interface ProviderModel {
  providerId: string; modelId: string; displayName: string;
  protocol: Protocol | null; baseUrl: string | null; supportsVision: boolean | null; enabled: boolean;
  effectiveProtocol: Protocol; effectiveBaseUrl: string; effectiveVision: boolean;
}
export interface Provider {
  id: string; protocol: Protocol; baseUrl: string; apiKey: string; headerNames: string[];
  enabled: boolean; updatedAt: number; models: ProviderModel[];
}
export interface Slot {
  slot: SlotName; providerId: string; modelId: string;
  temperature: number; maxTokens: number; timeoutMs: number;
  effectiveProtocol: string; supportsVision: boolean;
}
export interface Preset {
  id: string; name: string; protocol: Protocol; baseUrl: string;
  requiresApiKey: boolean; defaultVision: boolean; note: string;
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

export interface ChannelHealth { instanceId: string; platform: string; running: boolean; lastError?: string; lastInboundAt?: number }
export interface ChannelsHealth { ok: boolean; running: number; total: number; channels: ChannelHealth[] }
/** One configured connection (one bot account) of a chat platform. */
export interface ChannelInstance {
  id: string; pluginId: string; platform: string; name: string; enabled: boolean;
  config: Record<string, unknown>; proxyMode: string; updatedAt: number;
  health: ChannelHealth | null;
}
/** A platform account that owns this installation on one channel instance. */
export interface OwnerIdentity {
  channelInstanceId: string; platform: string; platformUserId: string; displayName: string;
  verifiedVia: string; createdAt: number;
}
export interface RuntimeSettingsValues {
  logLevel: "debug" | "info" | "warn" | "error";
  rateLimitChatPerMin: number; rateLimitUserPerMin: number;
  /** The password part is masked by the server. */
  webProxy: string | null;
  webDirectAccess: "owner" | "all" | "none";
  sensitiveValues: string[];
  detectPublicIp: boolean;
  allowDangerousPlugins: boolean;
}

/** In a `private` chat the chat id is the peer's user id. */
export type ChatType = "private" | "group" | "channel";
export interface Chat {
  /** `<instanceId>:<chat|channel|dm>:<chatId>`; identifies the conversation everywhere. */
  scopeKey: string;
  instanceId: string; platform: string;
  chatId: string; chatType: ChatType; title: string; username: string | null;
  isMember: boolean; lastMessageAt: number;
}
export interface AclRule {
  scopeKey: string; subjectType: "user" | "role";
  /** A role name, a user id, or `<instanceId>:<userId>` for a user rule in the `global` scope. */
  subjectId: string;
  capabilities: string[]; grantedBy: string; createdAt: number;
}
export interface Memory {
  id: number; scopeKey: string; fact: string; category: MemoryCategory;
  pinned: boolean; expiresAt: number | null; createdAt: number; updatedAt: number;
  /** When the nightly consolidation last reviewed or merged it; null = never. */
  consolidatedAt?: number | null;
  /** Id of the older memory it absorbed during consolidation. */
  supersedesId?: number | null;
}
export interface Summary {
  scopeKey: string; threadId: string; summary: string; lastMsgId: string; msgCount: number; updatedAt: number;
}

export type JobStatus = "scheduled" | "disabled" | "blocked";
export interface Job {
  id: string; title: string; scopeKey: string; jobKind: string; playbookId: string | null;
  cronExpr: string | null; runAt: number | null; enabled: boolean; channelInstanceId: string;
  lastRunAt: number | null; lastError: string | null; failCount: number;
  /** Null while paused or blocked. */
  nextRunAt: number | null;
  params?: Record<string, unknown>;
  /** `blocked`: still enabled, but the plugin providing its template is off. */
  effectiveStatus: JobStatus;
  blockedReason: null | "template_unavailable";
}
export interface TaskRun {
  id: string; startedAt: number; finishedAt: number; status: "success" | "failed" | "skipped";
  summary: string; coverageGaps: Array<{ area?: string; reason?: string }>; error: string | null;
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

export interface PluginContributions { tools: string[]; playbooks: string[]; channels: string[]; intervals: number }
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
  installed?: {
    sha256: string; sourceId: string | null; author: string; minCoreVersion: string;
    permissionsHash: string; installedAt: number; updatedAt: number;
  } | null;
}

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
export type MarketplaceKind = "plugin" | "template" | "skill";
export type MarketplaceCategory = PluginCategory;
export interface MarketplaceItem {
  sourceId: string; schemaVersion: 2; id: string; kind: MarketplaceKind; name: string; description: string;
  version: string; minCoreVersion: string; risk: PluginRisk; category: MarketplaceCategory; author: string;
  permissions: PluginPermissions;
  /** The manifest and its SHA-256. */
  manifestUrl: string; sha256: string;
  /** The ES module bundle and its SHA-256. */
  bundleUrl: string; bundleSha256: string;
  installedVersion: string | null; updateAvailable: boolean; compatible: boolean;
  /** False for kinds this version cannot install, or when the core is too old. */
  installable: boolean;
}
export interface MarketplaceResponse { sources: MarketplaceSource[]; items: MarketplaceItem[] }

export interface SecretBinding { consumer: string; origin: string; header?: string }
export interface Secret {
  name: string; kind: string;
  /** Consumers allowed to read it: `template:<id>`, `plugin:<id>`, `tool:<name>`, `mcp:<id>`, `channel:<instanceId>`, or `*` (templates only). */
  allowedConsumers: string[];
  updatedAt: number;
  description?: string; headerHint?: string; bindings?: SecretBinding[];
}
export type ConsumerType = "template" | "plugin" | "tool" | "mcp";
export interface SecretConsumer {
  id: string; type: ConsumerType; label: string;
  /** False for marketplace suggestions that are not installed yet. */
  installed?: boolean;
  /** Where the suggestion comes from, e.g. `marketplace`. */
  source?: string;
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
export type PermissionPreset = "viewer" | "moderator" | "automation" | "admin";
export interface PermissionDirectory<T> {
  directory: "users" | "chats"; items: T[]; total: number;
  presets: Record<PermissionPreset, string[]>; grantableCapabilities: string[];
}
export type PermissionSource = { kind: "owner" } | { kind: "rule"; rule: AclRule };
export interface PermissionInspection {
  explicitRule: AclRule | null;
  effective: string[];
  sources: PermissionSource[];
  /** `partial`: the platform could not confirm whether the user is a group admin. */
  previewStatus: "complete" | "partial";
}

export interface ScopeStats {
  nightlyEligible: boolean;
  scopeKey: string; active: number; expired: number; pinned: number; unreviewed: number;
  summaryThreads: Array<{ threadId: string; msgCount: number; updatedAt: number }>;
}
export type ConsolidationMode = "deterministic" | "full";
export interface ConsolidationReport { scopes: number; expired: number; deduplicated: number; merged: number; failedScopes?: number }
export interface ConsolidationRun {
  runId: string; source: "manual" | "nightly"; mode: ConsolidationMode; scopeKey: string | null;
  status: "running" | "success" | "failed"; startedAt: number; finishedAt: number | null;
  report: ConsolidationReport | null;
}
export interface PurgeResult {
  ok: true;
  deleted: { memories: number; summaries: number; messages: number; acl: number; jobs: number; chatRemoved: boolean };
}

/** Capability names a remote MCP server can require of its callers. */
export type Capability = "chat" | "mod" | "acl" | "task" | "system";
export interface McpToolView {
  /** Name the tool is registered under in tgseek. */
  name: string;
  /** Name the remote server announced. */
  remoteName: string;
  description: string;
  readOnly: boolean; destructive: boolean;
  /** True when the owner allowed this non-read-only tool to be called. */
  writeAllowed: boolean;
  registered: boolean;
}
export type McpServerStatus = "idle" | "connected" | "error" | "disabled";
export type McpTransport = "streamable-http" | "sse" | "stdio";
export interface McpServerView {
  id: string; name: string; url: string; enabled: boolean; allowPrivateNetwork: boolean;
  /** `stdio` servers have no URL (the console shows the command instead). */
  transport?: McpTransport; command?: string | null; args?: string[];
  allowedDestructiveTools?: string[]; disabledTools?: string[];
  secretName?: string; headerName?: string; headerScheme?: string;
  capabilities: Capability[]; scopes: string[]; ownerDmOnly: boolean;
  allowedWriteTools: string[]; timeoutMs: number;
  status: McpServerStatus;
  lastSyncAt: number | null; lastError: string | null;
  tools: McpToolView[];
}
/** Body of `POST /api/mcp/servers` and `PATCH /api/mcp/servers/:id`. */
export interface McpServerInput {
  id?: string; name?: string; url?: string; enabled?: boolean; allowPrivateNetwork?: boolean;
  secretName?: string | null; headerName?: string | null; headerScheme?: string | null;
  capabilities?: Capability[]; scopes?: string[]; ownerDmOnly?: boolean;
  allowedWriteTools?: string[]; timeoutMs?: number;
}
