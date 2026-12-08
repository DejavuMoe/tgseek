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
  polling: boolean | null;
  heartbeatAt: number | null;
  counts: { chats: number; messages: number; memories: number; jobs: number; providers: number };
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

export interface Chat {
  chatId: number; chatType: string; title: string; username: string | null;
  isMember: boolean; lastMessageAt: number; scopeKey?: string;
}
export interface AclRule {
  scopeKey: string; subjectType: "user" | "role"; subjectId: string;
  capabilities: string[]; grantedBy: number; createdAt: number;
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
  chatId: number; threadId: number; summary: string; lastMsgId: number; msgCount: number; updatedAt: number;
}

export type JobStatus = "scheduled" | "disabled" | "blocked";
export interface Job {
  id: string; title: string; scopeKey: string; jobKind: string; playbookId: string | null;
  cronExpr: string | null; runAt: number | null; enabled: boolean; targetChatId: number;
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
export interface PluginContributions { tools: string[]; playbooks: string[]; intervals: number }
export type PluginRisk = "safe" | "elevated" | "dangerous";
export type PluginState = "registered" | "mounting" | "active" | "reloading" | "draining" | "disabled" | "error";
export interface PluginView {
  id: string; name: string; description?: string; kind?: "builtin" | "extension"; version?: string;
  contributes?: PluginContributions; enabled: boolean; active: boolean;
  /** Built-ins expose a few known switches; extensions expose their whole config. */
  config?: Record<string, unknown> & { polling?: boolean; runner?: boolean; disabled?: string[] };
  error?: string;
  /** Null for built-ins that declare no tier. */
  risk?: PluginRisk | null;
  /** Templates the plugin registers while it runs. */
  templateIds?: string[];
  /** False while `blockedReason` keeps it from being enabled. */
  available?: boolean;
  blockedReason?: string | null;
  /** Cordis lifecycle state and how many times it has been mounted. */
  state?: PluginState;
  generation?: number;
  stateSince?: number;
  lastMountedAt?: number | null;
  lastStoppedAt?: number | null;
  lastError?: { code: string; message: string; at: number } | null;
}

export interface SecretBinding { consumer: string; origin: string; header?: string }
export interface Secret {
  name: string; kind: string;
  /** Consumers allowed to read it: `template:<id>`, `plugin:<id>`, `tool:<name>`, a legacy bare template id, or `*`. */
  allowedPlaybooks: string[];
  updatedAt: number;
  description?: string; headerHint?: string; bindings?: SecretBinding[];
}
export type ConsumerType = "template" | "plugin" | "tool";
export interface SecretConsumer { id: string; type: ConsumerType; label: string }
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

export type RoleSubject = "everyone" | "tg_admin";
export type PermissionSubject = number | RoleSubject;
export interface KnownUser {
  tgId: number; displayName: string; username: string | null; isBot: boolean;
  lastSeenChatId: number | null; updatedAt: number;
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
  /** `partial`: Telegram could not confirm whether the user is a group admin. */
  previewStatus: "complete" | "partial";
}

export interface ScopeStats {
  nightlyEligible: boolean;
  scopeKey: string; active: number; expired: number; pinned: number; unreviewed: number;
  summaryThreads: Array<{ chatId: number; threadId: number; msgCount: number; updatedAt: number }>;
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
