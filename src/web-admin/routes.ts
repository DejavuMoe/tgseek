import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { inspectPermissions, type OwnerDirectory, type PermissionSubject } from "../auth";
import { chatAccess } from "../auth/chat-access";
import { BOUND_TOOLS, boundOf, LIMITABLE_CAPABILITIES, ruleLimitsSchema, type BoundName, type RuleLimits } from "../auth/limits";
import type { OwnerPairing } from "../auth/pairing";
import type { ActionPort } from "../channels/action-port";
import type { RegistryHealth } from "../channels/registry";
import { APP_REVISION, APP_VERSION, SLOT_DEFAULTS } from "../config";
import type { Repos } from "../db/repo";
import type { UsageTrendStep } from "../db/repo/usage";
import { localDate } from "../util/time";
import { defaultLocale, errorParam, errorText, joinList, LocalizedError, LOCALES, msg, t, type Locale, type Msg } from "../i18n";
import type { Learning } from "../learning/wiring";
import type { VerifyPool } from "../features/verify-pool";
import { collectHealthHints, cooldownEntries, dismissedHints, dismissHint, isHintId, restoreAllHints, restoreHint, RULES_FAILING_WINDOW_MS, type HealthDeps } from "../features/health";
import { anyRuleOn, groupRulesSchema, readGroupRules } from "../features/group-rules";
import { purgeDepartedChat } from "../db/repo/chat-purge";
import { ENDED_ARCHIVE_MS, FAILURE_NOTICES_OFF, jobEndedAt, MAX_JOB_REQUIREMENTS, type JobPatch, type JobRequirement, type ScheduledJob } from "../db/repo/jobs";
import type { TaskRunRecord } from "../db/repo/task-states";
import { JobRepairError, type JobReviewer, type StoredRepair } from "../scheduler/review";
import { mayHavePosted } from "../scheduler/completion";
import { MEMORY_CATEGORIES } from "../db/repo/memories";
import { EMPTY_MODEL_META, maskedModel, maskedUrl, ProviderUrlKeyError, MAX_EXTRA_API_KEYS, MAX_SLOT_FALLBACKS, MODEL_SLOTS, MULTIMODAL_SLOTS, PROTOCOLS, REASONING_EFFORTS, TEXT_MODEL_SLOTS, MODEL_KINDS, type ModelKind, type ModelMeta, type ModelSlotName, type Provider } from "../db/repo/providers";
import type { ApprovalKind } from "../agent/approvals";
import { chatBudget, CONTEXT_BUDGET_PRESETS, DEFAULT_CONTEXT_BUDGET } from "../agent/context";
import { SPAM_REVIEW_MODES, ENGAGEMENT_MODES, FOLLOWUP_WINDOW_MAX_SEC, FOLLOWUP_WINDOW_MIN_SEC, SELF_DELETE_LIMIT_MIN, BUSY_MODES, SELF_MUTE_LIMIT_SEC, STREAMING_MODES, VOICE_REPLY_MODES, type ChatConfig } from "../db/repo/settings";
import type { BudgetService } from "../llm/budget";
import { DecisionClient } from "../llm/decisions";
import { applicableEndpointCaps, detectedEndpointCaps, effectiveEndpointCaps, endpointKey, probeableEndpointCaps, probeProviderEndpoints } from "../llm/endpoint-caps";
import { endpointSchema, extendedSchema } from "../db/repo/providers";
import { catalogStatus, kindMismatch, modelTestMode, modelCapabilities, modelSnapshotInfo, refreshModelCatalog, resetCatalogOverlay, slotKind } from "../llm/model-catalog";
import type { ActionTokenStore } from "../format/action-tokens";
import { ChannelDriverError, type ChannelDriverRegistry } from "../channels/drivers";
import { type ChannelManager, withLiveChannelStates } from "../channels/manager";
import type { PluginManager } from "../kernel/plugin-manager";
import type { KbSyncService } from "../kb/sync";
import type { PluginEngine, PluginView } from "../plugins/engine";
import type { PluginHooks } from "../plugins/hooks";
import type { PluginLlmGateway } from "../plugins/host";
import type { PluginScopes } from "../plugins/scopes";
import { PluginOperationError } from "../plugins/errors";
import { inspectBundle, MAX_BUNDLE_BYTES, MAX_MANIFEST_BYTES } from "../plugins/esm-loader";
import type { MarketplaceService } from "../plugins/marketplace";
import { PluginApprovalError, pluginIdSchema, type PluginApproval } from "../plugins/permissions";
import type { PluginWebhookRegistry } from "../plugins/webhooks";
import { backupAllowed, loadFallbackState, MAX_MANUAL_FALLBACKS, type FallbackManager } from "../llm/fallback";
import { effectiveProvider, modelSupportsVision, OPENCODE_GO_BASE_URLS, PROVIDER_PRESETS } from "../llm/presets";
import { LLM_CONSOLIDATION_MIN } from "../memory/consolidator";
import { personaRepeat } from "../memory/rule-merge";
import { recallMemories } from "../memory/search";
import { loadPersona } from "../llm/persona";
import type { LlmRegistry, ModelCooldown } from "../llm/registry";
import { LlmError } from "../llm/types";
import { MEDIA_PROBE_SLOTS, type MultimodalClient } from "../llm/multimodal";
import { PLUGIN_MEDIA_KINDS } from "../llm/plugin-media";
import { log, redact, registerSecret } from "../logger";
import { describeTemplate, PlaybookRunner, type PlaybookRunnerDeps, type PlaybookRegistry, TemplateError, validateTemplateParams } from "../playbooks";
import { type JobControl, JobRunningError } from "../scheduler/jobs";
import { CurfewLockedError } from "../scheduler/schedule";
import { inspectCron, MIN_CRON_GAP_MS, ScheduleError } from "../scheduler/schedule";
import {
  ADMIN_ACTOR,
  GLOBAL_SCOPE_KEY,
  GRANTABLE_CAPABILITIES,
  globalSubjectId,
  instanceIdOfScope,
  isProfileScopeKey,
  isValidInstanceId,
  isValidRawId,
  isValidScopeKey,
  parseScopeKey,
  ROLE_SUBJECTS,
  type Capability,
  type GrantableCapability,
  type RoleSubject,
} from "../scope";
import { FileOperationError } from "../sandbox/files";
import { SANDBOX_VIEW_AREAS, SandboxError, type SandboxRunner } from "../sandbox/runner";
import { ToolboxError } from "../sandbox/toolbox";
import { MAX_SNAPSHOT_NOTE, MAX_SNAPSHOTS, SnapshotError } from "../sandbox/snapshots";
import { runtimeSettingsSchema, RuntimeSettingsError, type RuntimeSettings, type RuntimeSettingsValues } from "../settings";
import { crossPlatformUserMismatch } from "../tools/acl";
import { activationRefusal, MAX_JOBS_TOTAL } from "../tools/jobs";
import { ToolError } from "../tools/types";
import { mcpConsumer, pluginConsumer, secretWriteSchema, SecretVaultError, templateConsumer, toolConsumer, type SecretsVault } from "../secrets/vault";
import { McpManagerError, type McpManager } from "../mcp/manager";
import type { Playground } from "../llm/playground";
import { skillIdSchema, type SkillManager } from "../skills/manager";
import type { ProxyRouter } from "../web/proxy-router";
import type { SearchService } from "../web/search";
import { requestLocale } from "./auth";
import { handleLearningApi } from "./learning-routes";
import { handleMemoryApi } from "./memory-routes";
import { handleOnboardingApi } from "./onboarding-routes";
import { handlePluginRuntimeApi } from "./plugin-routes";
import { handleAgentApi, type AgentApiDeps } from "./agent-routes";
import type { EmbeddingStatusView } from "./kb-routes";

export interface AdminSummary {
  scopeKey: string;
  /** `""` is the main conversation. */
  threadId: string;
  summary: string;
  lastMsgId: string;
  msgCount: number;
  updatedAt: number;
}

/**
 * A request that waits for its Approve / Decline buttons, as the console lists it (`/api/approvals`). Text only:
 * the button tokens and the frozen arguments a request runs with never leave the approval gate.
 */
export interface PendingApprovalView {
  approvalId: string;
  kind: ApprovalKind;
  /** The conversation the card was posted in. */
  scopeKey: string;
  requesterId: string;
  requesterName: string;
  /** What is asked for, as plain text: scrubbed and cut by the gate, masked again here. */
  summary: string;
  createdAt: number;
  expiresAt: number;
}

export interface WebAdminDeps extends Pick<AgentApiDeps, "kb" | "kbIndex" | "kbImport" | "embeddingModel" | "kbMaxChunks" | "background" | "mediaJobs" | "sandboxJobs" | "goals" | "reflection" | "proxyTest"> {
  fetchCatalogText?: (url: string) => Promise<string>;
  repos: Pick<Repos, "db" | "usage" | "settings" | "providers" | "acl" | "memories" | "jobs" | "taskStates" | "channels" | "owners"> & Partial<Pick<Repos, "episodes" | "learningEvents" | "lessons" | "outcomes" | "plugins" | "moderation" | "toolAudits">> & {
    summaries?: {
      list(limit?: number, scopeKey?: string): AdminSummary[];
      get?(scopeKey: string, threadId?: string | null): AdminSummary | null;
      upsert?(summary: Omit<AdminSummary, "updatedAt">): AdminSummary;
      delete?(scopeKey: string, threadId?: string | null): boolean;
    };
  };
  /** The learning ledger, the lessons and the daily learning budget (`/api/learning/*`). */
  learning?: Pick<Learning, "ledger" | "lessons" | "budget">;
  /** Installs, upgrades, removes and switches plugins. */
  pluginEngine?: PluginEngine;
  /** Where each plugin is switched on (`/api/plugins/<id>/scopes`). */
  pluginScopes?: PluginScopes;
  /** Commands and event readers of running plugins, for the plugin's detail view. */
  pluginHooks?: Pick<PluginHooks, "allCommands" | "stats"> & Partial<Pick<PluginHooks, "subscribedKinds">>;
  /** The daily model budget of a plugin and what it used today. */
  pluginLlm?: Pick<PluginLlmGateway, "budget">;
  /** Knowledge-base sources pulled through plugin importers (`/api/kb-sources*`). */
  kbSync?: KbSyncService;
  /** Inbound HTTP webhooks registered by feature plugins (`/webhooks/plugin/<id>`). */
  pluginWebhooks?: PluginWebhookRegistry;
  marketplace?: MarketplaceService;
  /** Channel drivers registered by channel plugins, and the instances they run. */
  channelDrivers?: ChannelDriverRegistry;
  /** Lifecycle of channel instances (CRUD, start/stop/restart, unified ingress). */
  channelManager?: ChannelManager;
  /** `SKILL.md` skills. */
  skills?: SkillManager;
  /** Single-turn model test runs. */
  playground?: Pick<Playground, "run">;
  /** Egress routing status. */
  proxyRouter?: Pick<ProxyRouter, "status">;
  /** Owner identities per channel instance; the console itself acts as `ADMIN_ACTOR`. */
  owners: Pick<OwnerDirectory, "isOwner"> & Partial<Pick<OwnerDirectory, "dmScopes">>;
  /** Web search: its status and the console's test search. */
  search?: Pick<SearchService, "status" | "search"> & Partial<Pick<SearchService, "pluginProviders">>;
  /** Issues one-time owner pairing codes. */
  pairing?: Pick<OwnerPairing, "issue">;
  /** Operator settings that used to be environment variables. */
  runtimeSettings?: RuntimeSettings;
  consolidation?: import("../memory/consolidator").ConsolidationCoordinator;
  /** Console "record now": writes the episodes of every lane at rest. */
  recordEpisodes?: () => Promise<{ lanes: number; written: number; summarized: number }>;
  llm: Pick<LlmRegistry, "probe" | "clearCooldown" | "cooldowns"> & Partial<Pick<LlmRegistry, "effectiveProvider" | "listModels" | "listModelInfo" | "servingSlot" | "keyCooldowns">>;
  /** Daily model budgets, for the dashboard; absent: none are kept. */
  budget?: Pick<BudgetService, "limits" | "spent" | "dayStart"> & Partial<Pick<BudgetService, "check">>;
  /** The tool registry: what each capability includes, and what a limited rule may name. */
  tools?: { bundle(capability: Capability): string[]; has?(name: string): boolean };
  /**
   * `embeddingStatus` is read where the client offers it: why semantic search works or does not (DEF-01).
   * `listPluginProviders`: the speech, transcription and image backends running plugins offer (the slot picker).
   */
  multimodal?: Pick<MultimodalClient, "probe"> & Partial<Pick<MultimodalClient, "listPluginProviders">> & { embeddingStatus?: () => EmbeddingStatusView };
  fallback?: Pick<FallbackManager, "status"> & Partial<Pick<FallbackManager, "pin" | "setChain" | "disable" | "setAuto" | "refresh" | "refreshing">>;
  runtimeInfo?: { startedAt: number; channels?(): RegistryHealth };
  /** The library of join-verification questions (`/api/verification/pool`): counts and ages only, never a question. */
  verifyPool?: Pick<VerifyPool, "status" | "generate" | "rotate">;
  /** Live plugin status, for views that only name plugins (vault consumers, templates). */
  plugins?: Pick<PluginManager, "status">;
  jobs: Pick<JobControl, "runNow" | "setEnabled" | "nextRun"> & Partial<Pick<JobControl, "create" | "update" | "remove" | "isRunning">> & {
    detachPurgedJob?(id: string): void;
  };
  /** Reviews jobs read-only and applies a fix a person confirmed (DU-111). */
  jobReview?: Pick<JobReviewer, "review" | "repair" | "undo">;
  /** Live lookups on connected channels (bot membership, chat administrators). */
  port?: Pick<ActionPort, "directory" | "identity"> & Partial<Pick<ActionPort, "sendHtml" | "moderation" | "isAvailable">>;
  actions?: Pick<ActionTokenStore, "forgetScope">;
  /** Bot time zone for cron validation of jobs created here. */
  timeZone?: string;
  previewJob?: (job: ScheduledJob, signal: AbortSignal) => Promise<unknown>;
  playbooks: Pick<PlaybookRegistry, "list" | "get">;
  secrets: Pick<SecretsVault, "configured" | "list" | "set" | "delete">;
  mcp?: McpManager;
  /**
   * The approval gate's open requests (`/api/approvals`): the console lists them and may close one. Closing runs
   * nothing and grants nothing; absent, the list is empty.
   */
  approvals?: {
    listPending(): readonly PendingApprovalView[];
    /** Closes an open request without running it; false when it is being decided right now or is gone. */
    cancel(approvalId: string, by?: string): Promise<boolean>;
  };
  /** Owner sandbox workspace (`<DATA_DIR>/sandbox`) and what the kernel enforces for it. */
  sandbox?: Pick<SandboxRunner, "resetWorkspace"> & Partial<Pick<SandboxRunner, "environment" | "currentEnvironment" | "tools" | "snapshots" | "files" | "browse" | "peek" | "fetchFile">>;
}

/** Preview through the normal collector without delivering or advancing the stored baseline. */
export function createPlaybookPreview(deps: PlaybookRunnerDeps): NonNullable<WebAdminDeps["previewJob"]> {
  return async (job, signal) => {
    let markdown: string | undefined;
    const runner = new PlaybookRunner({
      ...deps,
      dryRun: true,
      actions: undefined,
      taskStates: {
        getState: (id) => deps.taskStates.getState(id),
        commitSuccess: () => {},
        recordFailure: () => {},
        recordSkipped: () => {},
      },
      port: {
        sendRichMarkdown: async (_scopeKey, text) => { markdown = text; return []; },
        sendHtml: async () => [],
        sendDocumentBuffer: async () => "",
      },
    });
    const result = await runner.run(job, { signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) });
    return {
      status: result.status,
      summary: redact(result.summary),
      coverageGaps: result.coverageGaps.map(({ area, reason, coverage }) => ({
        area: redact(area), reason: redact(reason),
        ...(coverage ? { coverage: coverage.map(({ check, checked, requested }) => ({ check: redact(check), checked, requested })) } : {}),
      })),
      ...(markdown ? { markdown: redact(markdown) } : {}),
    };
  };
}

/** Open approval requests answered at once; the gate's requests lapse after minutes, so more means something is wrong. */
const APPROVALS_LISTED = 200;

/** One open request as the console reads it: the named fields only, text masked and cut. */
function approvalView(item: PendingApprovalView): PendingApprovalView {
  const text = (value: unknown, max: number) => redact(String(value ?? "")).slice(0, max);
  return {
    approvalId: String(item.approvalId),
    kind: item.kind,
    scopeKey: String(item.scopeKey),
    requesterId: text(item.requesterId, 128),
    requesterName: text(item.requesterName, 200),
    summary: text(item.summary, 600),
    createdAt: Number(item.createdAt) || 0,
    expiresAt: Number(item.expiresAt) || 0,
  };
}

/** An API failure; its message is worded for the console's language when the answer is sent. */
class ApiError extends LocalizedError {
  constructor(readonly status: number, message: string | Msg, readonly code?: string, readonly field?: string) { super(message); }
}

/** Another module's error as the message of an `ApiError`: a localized one keeps its key. */
function passOn(err: unknown): string | Msg {
  const param = errorParam(err);
  return typeof param === "number" ? String(param) : param;
}

/** Dotted path of the first invalid input field, so the console can name it. */
function issueField(error: z.ZodError): string {
  return error.issues[0]?.path.map(String).join(".") ?? "";
}

function found<T>(value: T | null | undefined, message: Msg = msg("api.common.notFound")): T {
  if (value === null || value === undefined) throw new ApiError(404, message);
  return value;
}

function requireChat<T>(value: T | null | false): T {
  if (!value) throw new ApiError(404, msg("api.common.chatNotFound"), "CHAT_NOT_FOUND");
  return value;
}

function available<T>(value: T | undefined): T {
  if (value === undefined) throw new ApiError(503, msg("api.common.unavailable"));
  return value;
}

function validate<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ApiError(400, msg("api.common.invalidInput"), "INVALID_INPUT", issueField(parsed.error));
  return parsed.data;
}

async function read<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
  if (req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") {
    throw new ApiError(415, msg("api.common.jsonRequired"));
  }
  return validate(schema, await req.json().catch(() => null));
}

/** Like `read`, for requests whose body is optional: no content type means no body. */
async function readOptional<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
  return req.headers.has("content-type") ? read(req, schema) : validate(schema, {});
}

/** Like `readOptional`, for a route that took no body before: an empty body means none, whatever its headers say. */
async function readIfSent<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
  const text = await req.text().catch(() => "");
  if (!text.trim()) return validate(schema, {});
  if (req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") {
    throw new ApiError(415, msg("api.common.jsonRequired"));
  }
  let data: unknown = null;
  try {
    data = JSON.parse(text);
  } catch {
    // Not JSON: refused by the schema below.
  }
  return validate(schema, data);
}

const name = z.string().trim().min(1).max(128);
const integer = z.int();
const scopeKey = z.string().refine(isValidScopeKey);
const platformIdInput = z.union([z.string().trim().min(1).max(128), z.int()]).transform((v) => String(v)).refine(isValidRawId);
/** A role name (`chat_admin`, `everyone`) or a platform user id. */
const permissionSubject = platformIdInput;
const instanceIdInput = z.string().refine(isValidInstanceId);
const isRole = (subject: string): subject is RoleSubject => (ROLE_SUBJECTS as readonly string[]).includes(subject);

/**
 * Resolves the subject of an ACL request. A user id belongs to one channel
 * instance: the instance of the scope, or `instanceId` for the `global` scope
 * (where the rule is stored as `<instanceId>:<userId>`).
 */
function aclSubject(scopeKey: string, subject: string, instance: string | undefined, subjectType?: "role" | "user"):
  { type: "user" | "role"; storedId: string; who: PermissionSubject } {
  if (subjectType === "role" && !isRole(subject)) throw new ApiError(400, msg("api.common.invalidInput"));
  if (subjectType !== "user" && isRole(subject)) return { type: "role", storedId: subject, who: { type: "role", role: subject } };
  const owning = parseScopeKey(scopeKey)?.instanceId ?? instance;
  if (!owning) throw new ApiError(400, msg("api.acl.instanceRequired"));
  return {
    type: "user",
    storedId: scopeKey === GLOBAL_SCOPE_KEY ? globalSubjectId(owning, subject) : subject,
    who: { type: "user", instanceId: owning, userId: subject },
  };
}
const threadIdInput = z.union([z.literal(""), platformIdInput]);
const capabilities = z.array(z.enum(GRANTABLE_CAPABILITIES)).min(1);

/**
 * The limits of a rule as the console sends them, checked against the tools the capability really has.
 * Without the tool registry a tool list cannot be checked, so it is refused.
 */
function checkedLimits(deps: Pick<WebAdminDeps, "tools">, granted: readonly GrantableCapability[], limits: RuleLimits | undefined): RuleLimits {
  const out: RuleLimits = {};
  for (const capability of LIMITABLE_CAPABILITIES) {
    const entry = limits?.[capability];
    if (!entry) continue;
    if (!granted.includes(capability)) throw new ApiError(400, msg("api.acl.limitsWithoutCapability", { capability }), "INVALID_INPUT", "limits");
    const bundle = deps.tools?.bundle(capability);
    const unknown = (entry.only ?? []).filter((name) => !bundle?.includes(name));
    if (unknown.length) throw new ApiError(400, msg("api.acl.limitsUnknownTool", { tools: unknown.join(", ") }), "INVALID_INPUT", "limits");
    for (const bound of Object.keys(BOUND_TOOLS) as BoundName[]) {
      if (entry[bound] !== undefined && entry.only && !BOUND_TOOLS[bound].some((tool) => entry.only!.includes(tool))) {
        throw new ApiError(400, msg("api.acl.limitsBoundWithoutTool", { bound }), "INVALID_INPUT", "limits");
      }
    }
    out[capability] = entry;
  }
  return out;
}
const presets = { viewer: ["chat"], moderator: ["chat", "mod"], automation: ["chat", "task"], admin: ["chat", "mod", "task", "acl"] } as const;
const jsonObject = z.record(z.string(), z.unknown());
const ownerArea = { area: z.literal("owner") };
const fileBatch = { ...ownerArea, paths: z.array(z.string().min(1).max(1024)).min(1).max(100) };
const sandboxFileQuery = z.object({ area: z.enum(SANDBOX_VIEW_AREAS).default("owner"), path: z.string().max(1024).default("") });
const enabledPatch = z.object({ enabled: z.boolean(), confirmSelfDisable: z.boolean().optional() });
const memoryPatch = z.object({
  fact: z.string().trim().min(1).max(16_000),
  category: z.enum(MEMORY_CATEGORIES),
  pinned: z.boolean(),
  expiresAt: integer.positive().nullable(),
});
const chatPurgeInput = z.strictObject({
  /** Must repeat the chat id of the conversation being purged. */
  confirmChatId: z.string(),
  memories: z.boolean().optional(),
  summaries: z.boolean().optional(),
  history: z.boolean().optional(),
  acl: z.boolean().optional(),
  deleteJobs: z.boolean().optional(),
  removeChat: z.boolean().optional(),
});
const providerInput = z.object({
  endpointCaps: endpointSchema.strict().optional(),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
  protocol: z.enum(PROTOCOLS),
  baseUrl: z.url({ protocol: /^https?$/ }).max(2048).refine((value) => {
    const url = URL.parse(value);
    return Boolean(url && !url.username && !url.password && !url.search && !url.hash);
  }),
  apiKey: z.string().trim().min(1).max(4096).optional(),
  /** Further keys of the same account or plan, used in turn when one is refused or rate limited. A masked entry keeps the stored key. */
  apiKeyRefs: z.array(z.string().length(32).nullable()).max(MAX_EXTRA_API_KEYS).optional(),
  apiKeys: z.array(z.string().trim().min(1).max(4096)).max(MAX_EXTRA_API_KEYS).optional(),
  extraHeaders: z.record(z.string().regex(/^[!#$%&'*+.^_~0-9A-Za-z|-]+$/), z.string().max(4096).regex(/^[^\r\n\0]*$/)).optional(),
  enabled: z.boolean().optional(),
});
const optionalCleanUrl = z
  .url({ protocol: /^https?$/ })
  .max(2048)
  .refine((value) => {
    const url = URL.parse(value);
    return Boolean(url && !url.username && !url.password && !url.search && !url.hash);
  });
const modelPrice = z.number().min(0).max(100_000);
const providerModelInput = z.object({
  capabilities: extendedSchema.strict().optional(),
  modelId: name,
  displayName: z.string().trim().max(128).optional(),
  protocol: z.enum(PROTOCOLS).nullable().optional(),
  baseUrl: optionalCleanUrl.nullable().optional(),
  supportsVision: z.boolean().nullable().optional(),
  enabled: z.boolean().optional(),
  /** Tokens of the model's whole window; null clears it (the built-in family default applies). */
  contextWindow: z.number().int().min(1_000).max(100_000_000).nullable().optional(),
  maxOutputTokens: z.number().int().min(1).max(10_000_000).nullable().optional(),
  /** What the model can do; null clears a statement (the bundled catalog answers then). */
  supportsTools: z.boolean().nullable().optional(),
  supportsStreaming: z.boolean().nullable().optional(),
  supportsDocuments: z.boolean().nullable().optional(),
  supportsReasoning: z.boolean().nullable().optional(),
  supportsJsonSchema: z.boolean().nullable().optional(),
  nativeSearch: z.boolean().nullable().optional(),
  /** USD per million tokens; null clears a price (the bundled catalog answers then). */
  priceIn: modelPrice.nullable().optional(),
  priceOut: modelPrice.nullable().optional(),
  priceCached: modelPrice.nullable().optional(),
  /** What the model is for; null clears it (its name decides then). */
  kind: z.enum(MODEL_KINDS).nullable().optional(),
  /** USD per million characters a speech model reads aloud; null clears it. */
  pricePerMChars: modelPrice.nullable().optional(),
});
const modelRefInput = z.strictObject({ providerId: name, modelId: name });
const slotInput = z.object({
  providerId: name,
  modelId: name,
  temperature: z.number().min(0).max(2),
  maxTokens: integer.positive(),
  timeoutMs: integer.min(100).max(600_000),
  /** How hard a reasoning model thinks on this slot; null leaves it to the model. */
  reasoningEffort: z.enum(REASONING_EFFORTS).nullable().optional(),
  /** The slot's own backup models, tried in order before the shared chain. */
  fallbacks: z.array(modelRefInput).max(MAX_SLOT_FALLBACKS).optional(),
});
const optionalSlotInput = slotInput.partial({ temperature: true, maxTokens: true, timeoutMs: true });
const generationSlotInput = optionalSlotInput.extend({ maxTokens: integer.nonnegative().optional() });
const multimodalSlot = z.enum(MULTIMODAL_SLOTS);

const MASK_SHORT = "••••";
const MASK_GAP = "…";
const maskKey = (key: string) => (key.length > 12 ? key.slice(0, 4) + MASK_GAP + key.slice(-4) : MASK_SHORT);
/** A value that is a mask, not a key (no API key carries these characters). */
const looksMasked = (value: string) => value === MASK_SHORT || value.includes(MASK_GAP);

// Opaque row identity is valid only for this service process. No credential hashes leave the host.
const maskSalt = randomBytes(32);
function keyRef(id: string, key: string): string {
  return createHmac("sha256", maskSalt).update(JSON.stringify([id, key])).digest("hex").slice(0, 32);
}

function endpointView(provider: Pick<Provider, "id" | "protocol" | "baseUrl" | "endpointCaps">) {
  return {
    endpointCaps: provider.endpointCaps ?? {},
    detectedEndpointCaps: detectedEndpointCaps(provider),
    applicableEndpointCaps: applicableEndpointCaps(provider.protocol),
    probeableEndpointCaps: probeableEndpointCaps(provider.protocol),
    effectiveEndpointCaps: effectiveEndpointCaps(provider),
  };
}

function maskProvider({ apiKey, apiKeys, extraHeaders, ...provider }: Provider) {
  const baseUrl = maskedUrl({ apiKey, apiKeys }, provider.baseUrl);
  return {
    ...provider,
    baseUrl,
    ...endpointView(provider),
    apiKey: maskKey(apiKey),
    apiKeys: apiKeys.map(maskKey),
    apiKeyRefs: apiKeys.map((key) => keyRef(provider.id, key)),
    headerNames: Object.keys(extraHeaders),
  };
}

const sha256Input = z.string().regex(/^[a-fA-F0-9]{64}$/).transform((value) => value.toLowerCase());
/** The operator's answer to a permission review: approving always names the reviewed permission set. */
const approvalFields = { approved: z.boolean().optional(), permissionsHash: sha256Input.optional() };
function approvalOf(input: { approved?: boolean; permissionsHash?: string }): PluginApproval | undefined {
  if (input.approved === undefined && input.permissionsHash === undefined) return undefined;
  if (input.approved === true && input.permissionsHash === undefined) {
    throw new ApiError(400, msg("api.plugins.hashRequired"), "APPROVAL_HASH_REQUIRED");
  }
  return { approved: input.approved, permissionsHash: input.permissionsHash };
}

/** A manifest and a bundle sent as `multipart/form-data` (`manifest` and `bundle` parts). */
async function readUpload(req: Request) {
  if (req.headers.get("content-type")?.split(";")[0]?.trim() !== "multipart/form-data") {
    throw new ApiError(415, msg("api.plugins.multipartRequired"));
  }
  const form = await req.formData().catch(() => null);
  const manifestPart = form?.get("manifest");
  const bundlePart = form?.get("bundle");
  if (!form || manifestPart === null || manifestPart === undefined || !(bundlePart instanceof Blob)) {
    throw new ApiError(400, msg("api.plugins.partsRequired"));
  }
  const manifestSize = typeof manifestPart === "string" ? Buffer.byteLength(manifestPart, "utf8") : manifestPart.size;
  if (bundlePart.size > MAX_BUNDLE_BYTES || manifestSize > MAX_MANIFEST_BYTES) throw new ApiError(413, msg("api.common.tooLarge"));
  let manifest: unknown;
  try {
    manifest = JSON.parse(typeof manifestPart === "string" ? manifestPart : await manifestPart.text());
  } catch {
    throw new ApiError(400, msg("api.plugins.manifestInvalid"));
  }
  const text = (key: string) => {
    const value = form.get(key);
    return typeof value === "string" && value !== "" ? value : undefined;
  };
  const fields = validate(z.strictObject({ approved: z.enum(["true", "false"]).optional(), permissionsHash: sha256Input.optional(), bundleSha256: sha256Input.optional() }),
    { approved: text("approved"), permissionsHash: text("permissionsHash"), bundleSha256: text("bundleSha256") });
  return {
    manifest,
    bundle: new Uint8Array(await bundlePart.arrayBuffer()),
    bundleSha256: fields.bundleSha256,
    approval: approvalOf({ approved: fields.approved === undefined ? undefined : fields.approved === "true", permissionsHash: fields.permissionsHash }),
  };
}

const customConsumerTypes = ["template", "plugin", "tool", "mcp"] as const;
export interface Consumer {
  id: string;
  type: typeof customConsumerTypes[number];
  label: string;
  installed?: boolean;
  /** Secret kinds a plugin declares in its `secrets` permission (`*` for any); the vault releases no other kind to it. */
  kinds?: string[];
}

const githubPatGuidance = {
  fineGrained: {
    createUrl: "https://github.com/settings/personal-access-tokens/new",
    repositoryAccess: "Select the repositories to monitor under Repository access.",
    permissionPath: "Permissions → Repository permissions",
    repositoryPermissions: [
      { name: "Dependabot alerts", access: "Read-only" },
      { name: "Code scanning alerts", access: "Read-only" },
      { name: "Secret scanning alerts", access: "Read-only" },
      { name: "Issues", access: "Read-only" },
    ],
    notificationsSupported: false,
    docsUrl: "https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens",
  },
  classic: {
    createUrl: "https://github.com/settings/tokens/new",
    scopes: ["notifications"],
    notificationsSupported: true,
    docsUrl: "https://docs.github.com/en/rest/activity/notifications",
  },
};
export type GithubPatGuidance = typeof githubPatGuidance;

/** The `secrets` entries of a permission object, or an empty list. */
function secretKindsOf(permissions: unknown): string[] {
  const kinds = (permissions as { secrets?: unknown } | null | undefined)?.secrets;
  return Array.isArray(kinds) ? kinds.filter((kind): kind is string => typeof kind === "string") : [];
}

function secretConsumers({ playbooks, plugins, marketplace, mcp, repos }: WebAdminDeps) {
  const granted = new Map((repos.plugins?.list() ?? []).map((plugin) => [plugin.id, secretKindsOf(plugin.permissions)]));
  const consumers: Consumer[] = playbooks.list()
    .filter((def) => !def.secretConsumer || def.secretConsumer === templateConsumer(def.id))
    .map(({ id, title }) => ({ id: templateConsumer(id), type: "template", label: title }));
  for (const plugin of plugins?.status() ?? []) {
    if (plugin.kind !== "extension") continue;
    const kinds = granted.get(plugin.id);
    consumers.push({ id: pluginConsumer(plugin.id), type: "plugin", label: plugin.name, installed: true, ...(kinds ? { kinds } : {}) });
    // A plugin's tool reads a secret through the plugin's grant, so the same declared kinds apply to it.
    for (const tool of plugin.contributes.tools) {
      consumers.push({ id: toolConsumer(tool), type: "tool", label: tool, ...(kinds ? { kinds } : {}) });
    }
  }
  const used = new Set(consumers.map((consumer) => consumer.id));
  for (const item of marketplace?.cachedItems() ?? []) {
    const id = pluginConsumer(item.id);
    // A listing describes a plugin that is not installed. For an installed one, also one that failed to load and so
    // is not among the running, only the approved permissions count: the listing's kinds are not shown for it.
    if (used.has(id) || granted.has(item.id)) continue;
    used.add(id);
    consumers.push({ id, type: "plugin", label: item.name, installed: false, kinds: secretKindsOf(item.permissions) });
  }
  for (const { id, name } of mcp?.list() ?? []) {
    consumers.push({ id: mcpConsumer(id), type: "mcp", label: name, installed: true });
  }
  return { consumers, customConsumerTypes, guidance: { github_pat: githubPatGuidance } };
}

/**
 * Whether a vault consumer names something that no longer exists (DU-100): a channel instance, an installed plugin,
 * a tool of the core or of an installed plugin, an MCP server or a template. A disabled plugin still exists, and so
 * do its tools and templates. `*` and a kind the console cannot check are never reported gone.
 */
export function consumerPresence(deps: Pick<WebAdminDeps, "repos" | "plugins" | "playbooks" | "mcp" | "tools">): (consumer: string) => boolean {
  const statuses = deps.plugins?.status() ?? [];
  const installed = new Set([...statuses.map((plugin) => plugin.id), ...(deps.repos.plugins?.list().map((plugin) => plugin.id) ?? [])]);
  const pluginTools = new Set([
    ...statuses.flatMap((plugin) => plugin.contributes.tools),
    ...(deps.repos.plugins?.list().flatMap((plugin) => {
      const tools = (plugin.permissions as { tools?: unknown }).tools;
      return Array.isArray(tools) ? tools.filter((tool): tool is string => typeof tool === "string") : [];
    }) ?? []),
  ]);
  // A plugin that failed to load has no live definition; its approved `playbook:` entries still name its templates.
  const templates = new Set([
    ...statuses.flatMap((plugin) => plugin.templateIds),
    ...(deps.repos.plugins?.list().flatMap((plugin) => {
      const automation = (plugin.permissions as { automation?: unknown }).automation;
      return Array.isArray(automation)
        ? automation.filter((entry): entry is string => typeof entry === "string" && entry.startsWith("playbook:")).map((entry) => entry.slice(9))
        : [];
    }) ?? []),
  ]);
  const servers = deps.mcp ? new Set(deps.mcp.list().map((server) => server.id)) : null;
  return (consumer) => {
    if (consumer === "*") return false;
    const at = consumer.indexOf(":");
    // An entry without a type (an old bare template id) matches no consumer in the vault: it grants nothing, so it is a dead grant.
    if (at < 0) return true;
    const type = consumer.slice(0, at);
    const name = consumer.slice(at + 1);
    switch (type) {
      case "channel": return deps.repos.channels.get(name) === null;
      case "plugin": return !installed.has(name);
      case "tool": return deps.tools?.has ? !deps.tools.has(name) && !pluginTools.has(name) : false;
      case "mcp": return servers ? !servers.has(name) : false;
      case "template": return !deps.playbooks.get(name) && !templates.has(name);
      default: return false;
    }
  };
}

/**
 * Whether a consumer that still exists declares the secret kinds it reads and `kind` is not among them (OPS-03): the
 * vault releases no such secret to it, so the grant is dead. Decided only from what the operator approved on this
 * installation: an installed plugin's approved `secrets` permission (loaded or not; the tools of a running plugin
 * read through it) and, for a channel instance, the kinds of its loaded driver. A marketplace listing is remote text
 * and never decides this. A consumer that declares nothing is never reported.
 */
export function consumerRefusal(deps: Pick<WebAdminDeps, "repos" | "plugins" | "channelDrivers">): (consumer: string, kind: string) => boolean {
  const granted = new Map((deps.repos.plugins?.list() ?? []).map((plugin) => [plugin.id, secretKindsOf(plugin.permissions)]));
  const declared = new Map<string, readonly string[]>();
  for (const [id, kinds] of granted) declared.set(pluginConsumer(id), kinds);
  for (const plugin of deps.plugins?.status() ?? []) {
    const kinds = plugin.kind === "extension" ? granted.get(plugin.id) : undefined;
    if (!kinds) continue;
    for (const tool of plugin.contributes.tools) declared.set(toolConsumer(tool), kinds);
  }
  const drivers = new Map((deps.channelDrivers?.list() ?? []).map((driver) => [driver.pluginId, driver.secretKinds]));
  return (consumer, kind) => {
    let kinds = declared.get(consumer);
    if (!kinds && consumer.startsWith("channel:")) {
      const instance = deps.repos.channels.get(consumer.slice("channel:".length));
      kinds = instance ? drivers.get(instance.pluginId) : undefined;
    }
    return Array.isArray(kinds) && !kinds.includes("*") && !kinds.includes(kind);
  };
}

function templateViews({ playbooks, secrets, plugins }: WebAdminDeps, locale: Locale) {
  const names = new Map(plugins?.status().map((plugin) => [plugin.id, plugin.name]));
  return playbooks.list().map((def) => ({
    ...describeTemplate(def, secrets, locale), registered: true,
    pluginId: def.pluginId, plugin: names.get(def.pluginId) ?? def.pluginId,
  }));
}

/** `scheme://user:password@host` with the password replaced; the stored URL never leaves the server. */
export function maskProxyPassword(url: string | null): string | null {
  return url === null ? null : url.replace(/^([a-z][a-z0-9+.-]*:\/\/[^:@/]*):[^@/]*@/i, "$1:***@");
}

function verificationView(scopeKey: string, chat: Pick<ChatConfig, "verifyEnabled" | "verifyTimeoutSec" | "profileCheckEnabled" | "spamReview">) {
  return { scopeKey, verifyEnabled: chat.verifyEnabled, verifyTimeoutSec: chat.verifyTimeoutSec, profileCheckEnabled: chat.profileCheckEnabled, spamReview: chat.spamReview };
}

function settingsView(values: RuntimeSettingsValues): RuntimeSettingsValues {
  return { ...values, webProxy: maskProxyPassword(values.webProxy) };
}

function jobView(deps: WebAdminDeps, job: ScheduledJob, now = Date.now()) {
  const blocked = job.enabled && job.jobKind === "playbook" && !deps.playbooks.get(job.playbookId ?? "");
  // A one-time job that ran is ended, not paused (DU-95); a week later it is archived.
  const endedAt = jobEndedAt(job, now);
  return {
    ...job, effectiveStatus: endedAt !== null ? "ended" : !job.enabled ? "disabled" : blocked ? "blocked" : "scheduled",
    endedAt,
    archived: endedAt !== null && now - endedAt >= ENDED_ARCHIVE_MS,
    blockedReason: blocked ? "template_unavailable" : null,
    nextRunAt: job.enabled && !blocked ? deps.jobs.nextRun(job.id) : null,
    lastRun: lastRunView(deps.repos.taskStates.lastRun(job.id)),
    lastRepair: lastRepairView(job.state.lastRepair),
    // Whether the console may point the job's result or failure notices elsewhere (an owner's job, DU-108, DU-114).
    creatorIsOwner: deps.owners.isOwner(job.channelInstanceId, job.createdBy),
  };
}

/** A one-time job in the middle of its run is not moved (BUG-09); anything else passes through. */
function jobChangeError(err: unknown): unknown {
  return err instanceof JobRunningError ? new ApiError(409, msg("api.jobs.running"), "JOB_RUNNING") : err;
}

/** A repair that could not be applied or undone, as the console words it. */
function repairError(err: unknown): unknown {
  if (!(err instanceof JobRepairError)) return err;
  switch (err.code) {
    case "not_found": return new ApiError(404, msg("api.common.notFound"));
    case "no_proposal": return new ApiError(409, msg("api.jobs.repairNone"), "REPAIR_NONE");
    case "stale": return new ApiError(409, msg("api.jobs.repairStale"), "REPAIR_STALE");
    case "no_repair": return new ApiError(409, msg("api.jobs.repairUndoNone"), "REPAIR_UNDO_NONE");
    case "changed": return new ApiError(409, msg("api.jobs.repairUndoChanged"), "REPAIR_UNDO_CHANGED");
  }
}

function lastRunView(run: TaskRunRecord | null) {
  return run ? { status: run.status, outcome: run.outcome, at: run.startedAt } : null;
}

function lastRepairView(stored: unknown) {
  const repair = stored as StoredRepair | undefined;
  return repair?.before && repair.after ? { at: repair.at } : null;
}

const DAY = 86_400_000;

/** The fallback status with upstream text redacted, as the console shows it. */
function fallbackView(fallback: WebAdminDeps["fallback"]) {
  const status = fallback?.status();
  if (!status) return null;
  return {
    ...status, note: redact(status.note), refreshing: fallback?.refreshing ?? false,
    candidates: status.candidates.map((item) => ({ ...item, result: redact(item.result) })),
  };
}

const fallbackInput = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("auto"), allowTraining: z.boolean().optional() }),
  // One model (`providerId` + `modelId`, always probed), or the whole ordered chain in `chain`.
  z.object({
    mode: z.literal("manual"), providerId: name.optional(), modelId: name.optional(),
    chain: z.array(z.strictObject({ providerId: name, modelId: name })).min(1).max(MAX_MANUAL_FALLBACKS).optional(),
  }),
  z.object({ mode: z.literal("off") }),
]);

/** The last `days` local days in `timeZone`, oldest first, each with the usage of its 15-minute steps. */
export function localDailyTrend(steps: readonly UsageTrendStep[], now: number, timeZone: string, days: number) {
  // Treat the local date as a UTC calendar key, independent of the length of that local day.
  const today = Date.parse(localDate(now, timeZone));
  const dates = Array.from({ length: days }, (_, i) => new Date(today - (days - 1 - i) * DAY).toISOString().slice(0, 10));
  const byDate = new Map(dates.map((date) => [date, { date, calls: 0, tokens: 0, latencyMs: 0, costMicroUsd: 0, latencySum: 0 }]));
  for (const step of steps) {
    const day = byDate.get(localDate(step.at, timeZone));
    if (!day) continue;
    day.calls += step.calls;
    day.tokens += step.tokens;
    day.latencySum += step.latencyMs;
    day.costMicroUsd += step.costMicroUsd;
  }
  return [...byDate.values()].map(({ latencySum, ...day }) => ({ ...day, latencyMs: day.calls ? Math.round(latencySum / day.calls) : 0 }));
}

/**
 * How the console names a conversation key (DU-99): a chat by its title, `global` and a person's profile
 * (`<instanceId>:user:<userId>`) by what they are, never as if they were conversations.
 */
export function scopeNaming(repos: Pick<Repos, "acl" | "channels" | "settings">, scopeKey: string): { title: string; scopeKind: "chat" | "global" | "profile" } {
  if (scopeKey === "global") return { title: "", scopeKind: "global" };
  const profile = /^([^:]+):user:(.+)$/.exec(scopeKey);
  if (profile) {
    const platform = repos.channels.platformOf(profile[1]!);
    const user = platform ? repos.acl.getUser(platform, profile[2]!) : null;
    return { title: user?.displayName || (user?.username ? `@${user.username}` : profile[2]!), scopeKind: "profile" };
  }
  return { title: repos.settings.getChat(scopeKey)?.title ?? "", scopeKind: "chat" };
}

/** Cooldown entries whose `(providerId, modelId)` is still referenced by a slot, fallback chain, catalog model or active chat override. */
function activeCooldowns(deps: Pick<WebAdminDeps, "repos" | "llm" | "fallback">): ModelCooldown[] {
  const raw = deps.llm?.cooldowns?.() ?? [];
  if (!raw.length) return [];
  const { repos } = deps;
  const known = new Set<string>();
  for (const slot of repos.providers.listSlots()) {
    known.add(`${slot.providerId}/${slot.modelId}`);
    for (const ref of slot.fallbacks) known.add(`${ref.providerId}/${ref.modelId}`);
  }
  const fb = deps.fallback?.status() ?? loadFallbackState(repos as Repos);
  if (fb.mode !== "off") {
    for (const backup of fb.backups) {
      if (backupAllowed(fb, backup)) known.add(`${backup.providerId}/${backup.modelId}`);
    }
    if (fb.providerId && fb.modelId && backupAllowed(fb, { training: fb.training })) {
      known.add(`${fb.providerId}/${fb.modelId}`);
    }
  }
  for (const chat of repos.settings.listChats()) {
    if (chat.chatType !== "private" && !chat.isMember) continue;
    if (chat.modelOverride) known.add(`${chat.modelOverride.providerId}/${chat.modelOverride.modelId}`);
  }
  return raw.filter((entry) => {
    if (known.has(entry.target)) return true;
    const slash = entry.target.indexOf("/");
    if (slash <= 0 || slash >= entry.target.length - 1) return false;
    return repos.providers.getModel(entry.target.slice(0, slash), entry.target.slice(slash + 1)) !== null;
  });
}

/** The speech, transcription and image backends of running plugins, per slot; empty where no client offers them. */
function pluginMediaProviders(deps: Pick<WebAdminDeps, "multimodal">) {
  return Object.fromEntries(PLUGIN_MEDIA_KINDS.map((kind) => [
    kind,
    (deps.multimodal?.listPluginProviders?.(kind) ?? []).map(({ pluginId, providerId, id, name, voices }) => ({
      pluginId, providerId, id, name, ...(voices ? { voices } : {}),
    })),
  ])) as Record<(typeof PLUGIN_MEDIA_KINDS)[number], Array<{ pluginId: string; providerId: string; id: string; name: string; voices?: string[] }>>;
}

/** Whether today's installation or conversation budget is used up for this conversation. */
function budgetUsedUp(budget: WebAdminDeps["budget"], scopeKey: string): boolean {
  if (!budget) return false;
  if (budget.check) return budget.check({ scopeKey }) !== null;
  const limits = budget.limits();
  const over = (limit: { usd: number; tokens: number }, spend: { tokens: number; costMicroUsd: number }) =>
    (limit.tokens > 0 && spend.tokens >= limit.tokens) || (limit.usd > 0 && spend.costMicroUsd >= limit.usd * 1_000_000);
  return over(limits.global, budget.spent()) || over(limits.chat, budget.spent({ scopeKey }));
}

/** The live state of a conversation's channel instance, as the channel list words it; `missing` once it was deleted. */
function channelStateOf(deps: Pick<WebAdminDeps, "repos" | "channelDrivers">, instanceId: string): { state: string; running: boolean } {
  const row = deps.repos.channels.get(instanceId);
  if (!row) return { state: "missing", running: false };
  const live = deps.channelDrivers?.isRunning(instanceId) ?? false;
  const stored = typeof row.status.state === "string" ? row.status.state : null;
  const state = !row.enabled ? "disabled"
    : stored === "awaiting_qr" || stored === "reconnecting" || stored === "error" ? stored
    : live ? "running" : "registered";
  return { state, running: live && state === "running" };
}

function healthDeps(deps: WebAdminDeps): HealthDeps {
  return {
    repos: deps.repos,
    search: deps.search,
    ...(deps.marketplace ? { pluginUpdates: () => deps.marketplace!.cachedPluginUpdates().map((u) => u.id) } : {}),
    cooldowns: () => cooldownEntries(activeCooldowns(deps)),
    ...(deps.channelDrivers ? { channelRunning: (instanceId: string) => deps.channelDrivers!.isRunning(instanceId) } : {}),
    ...(deps.runtimeSettings && deps.sandbox?.files?.tmpState ? {
      sandbox: {
        enabled: deps.runtimeSettings.values.sandboxMode !== "off",
        tmpState: () => deps.sandbox!.files!.tmpState(),
      },
    } : {}),
    hookStats: deps.pluginHooks && (deps.pluginEngine || deps.plugins)
      ? () => {
        const activeIds = deps.pluginEngine
          ? deps.pluginEngine.list().filter((p) => p.active).map((p) => p.id)
          : (deps.plugins?.status() ?? []).filter((p) => p.active).map((p) => p.id);
        return activeIds.map((pluginId) => ({ pluginId, stats: deps.pluginHooks!.stats(pluginId) }));
      }
      : undefined,
    vaultIssues: () => {
      if (!deps.secrets.configured) return 0;
      const gone = consumerPresence(deps);
      const refuses = consumerRefusal(deps);
      let issues = 0;
      for (const secret of deps.secrets.list()) {
        if (secret.allowedConsumers.some((c) => gone(c) || refuses(c, secret.kind))) issues++;
      }
      return issues;
    },
  };
}

function enrichPluginView(plugin: PluginView, deps: Pick<WebAdminDeps, "repos" | "channelDrivers">): PluginView {
  if (!plugin.active || !deps.channelDrivers) return plugin;
  const extra: string[] = [];
  for (const instance of deps.repos.channels.list()) {
    if (instance.pluginId !== plugin.id) continue;
    extra.push(...deps.channelDrivers.toolsOf(instance.id));
  }
  if (!extra.length) return plugin;
  const dynamicTools = [...new Set([...(plugin.dynamicTools ?? []), ...extra])].sort();
  const tools = [...new Set([...plugin.contributes.tools, ...dynamicTools])].sort();
  return { ...plugin, dynamicTools, contributes: { ...plugin.contributes, tools } };
}

async function overview(deps: WebAdminDeps) {
  const { repos, runtimeInfo, fallback } = deps;
  const count = (table: string) => repos.db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM " + table).get()!.count;
  const now = Date.now();
  const activeMemories = repos.db
    .query<{ count: number }, { now: number }>(
      "SELECT COUNT(*) AS count FROM memories WHERE superseded_at IS NULL AND (expires_at IS NULL OR expires_at > $now)",
    )
    .get({ now })!.count;
  const { rss, heapUsed, heapTotal } = process.memoryUsage();
  const windowStart = now - DAY;
  const usage24h = repos.usage.summarize(windowStart);
  const usage7d = repos.usage.summarize(now - 7 * DAY);
  const usage30d = repos.usage.summarize(now - 30 * DAY);
  // Days are the service's local days, the same the daily budget counts (DU-99): one entry for each of the last 30.
  const timeZone = deps.timeZone ?? "UTC";
  const usageTrend = localDailyTrend(repos.usage.trendSteps(now - 31 * DAY), now, timeZone, 30);
  const hourly = repos.db.query<{ date: string; calls: number; tokens: number; latencyMs: number; costMicroUsd: number }, [number]>(
    "SELECT strftime('%Y-%m-%d %H:00', created_at / 1000, 'unixepoch') AS date, COUNT(*) AS calls, " +
    "SUM(input_tokens + output_tokens) AS tokens, ROUND(AVG(latency_ms)) AS latencyMs, COALESCE(SUM(cost_micro_usd), 0) AS costMicroUsd " +
    "FROM usage_events WHERE created_at >= ? GROUP BY date ORDER BY date",
  ).all(windowStart);
  const byHour = new Map(hourly.map((row) => [row.date, row]));
  const hour = 3_600_000;
  const usageTrendHourly = [];
  for (let at = Math.floor(windowStart / hour) * hour; at <= now; at += hour) {
    const date = new Date(at).toISOString().slice(0, 13).replace("T", " ") + ":00";
    usageTrendHourly.push(byHour.get(date) ?? { date, calls: 0, tokens: 0, latencyMs: 0, costMicroUsd: 0 });
  }
  const backup = fallbackView(fallback);
  return {
    version: APP_VERSION, revision: APP_REVISION,
    uptimeSec: Math.floor(runtimeInfo ? (now - runtimeInfo.startedAt) / 1000 : process.uptime()),
    memory: { rss, heapUsed, heapTotal },
    // The registry's health with each instance's live state: a channel that is reconnecting is not "running".
    channels: runtimeInfo?.channels ? withLiveChannelStates(runtimeInfo.channels(), repos.channels.list()) : null,
    counts: {
      chats: count("chat_configs"), messages: count("messages"), memories: activeMemories,
      jobs: count("scheduled_jobs"), providers: repos.providers.count(),
      channels: repos.channels.count(), owners: repos.owners.list().length,
    },
    usage24h, usage7d, usage30d, usageTrend, usageTrendHourly, windowStart, windowEnd: now,
    // The conversations that spent most in a week, by title.
    usageByChat: repos.usage.byScope(now - 7 * DAY, 8).map((row) => ({ ...row, ...scopeNaming(repos, row.scopeKey) })),
    // Failed calls by model and purpose with the class of the last failure, for the chosen range (DU-99).
    usageFailures24h: repos.usage.failures(now - DAY, 20),
    usageFailures7d: repos.usage.failures(now - 7 * DAY, 20),
    timeZone,
    budget: deps.budget ? { limits: deps.budget.limits(), spent: deps.budget.spent(), dayStart: deps.budget.dayStart() } : null,
    fallback: backup,
    // `reason` of each: the class of the failure that sent the model to rest (DU-33), never the provider's text.
    cooldowns: activeCooldowns(deps),
    keyCooldowns: deps.llm.keyCooldowns?.() ?? [],
    // Health hints without the dismissed ones (DU-42); `dismissedCount` / `dismissedIds`: those hidden that apply now.
    healthHints: collectHealthHints(healthDeps(deps)),
  };
}

/** What a model did in seven days, with the share of its prompt read from the provider's cache (DU-35); null without calls. */
function modelUsageView(row: { calls: number; failures: number; inputTokens: number; cachedTokens: number; outputTokens: number; costMicroUsd: number } | undefined) {
  if (!row || row.calls === 0) return null;
  const { calls, failures, inputTokens, cachedTokens, outputTokens, costMicroUsd } = row;
  return { calls, failures, inputTokens, cachedTokens, outputTokens, costMicroUsd, cacheRate: inputTokens > 0 ? Math.round((cachedTokens / inputTokens) * 10_000) / 10_000 : null };
}

export async function handleAdminApi(req: Request, url: URL, deps: WebAdminDeps): Promise<Response> {
  try {
    return await dispatch(req, url, deps);
  } catch (err) {
    // The console sends its language with each request; errors are worded for it.
    const locale = requestLocale(req);
    const error = errorText(err, locale);
    if (err instanceof ProviderUrlKeyError) return Response.json({ error: t(locale, "api.common.invalidInput"), code: "INVALID_INPUT", field: "baseUrl" }, { status: 400 });
    if (err instanceof z.ZodError) return Response.json({ error: t(locale, "api.common.invalidInput"), code: "INVALID_INPUT", field: issueField(err) }, { status: 400 });
    if (err instanceof PluginOperationError) return Response.json({ error, code: err.code }, { status: err.status });
    if (err instanceof PluginApprovalError) return Response.json({ error, code: err.code }, { status: 409 });
    if (err instanceof ChannelDriverError) return Response.json({ error }, { status: 400 });
    if (err instanceof ApiError) return Response.json({ error, code: err.code, ...(err.field ? { field: err.field } : {}) }, { status: err.status });
    if (err instanceof McpManagerError) return Response.json({ error }, { status: err.status });
    if (err instanceof RuntimeSettingsError) return Response.json({ error }, { status: 400 });
    log.warn("web admin operation failed", { method: req.method, errorType: err instanceof Error ? err.name : "unknown" });
    return Response.json({ error: t(locale, "api.common.internal"), code: "INTERNAL" }, { status: 500 });
  }
}

/** The name of each model kind in an API error (DU-98). */
const KIND_NAMES = {
  chat: "api.kind.chat", decision: "api.kind.decision", embedding: "api.kind.embedding", stt: "api.kind.stt", tts: "api.kind.tts",
  image: "api.kind.image", music: "api.kind.music", video: "api.kind.video", realtime: "api.kind.realtime", moderation: "api.kind.moderation",
} as const satisfies Record<ModelKind, string>;

// ---- v0.6.24 V24-3: a provider's own model listing, batch import and removal, the batch health check ----

/** The most models one listing answers with; a longer one is cut and says so (`truncated`). */
const UPSTREAM_LIST_MAX = 2_000;
/** Models one batch import or removal names. */
const MODEL_BATCH_MAX = 200;
/** Models one health check names, how many are asked at a time, and how long one may take. */
const PROBE_BATCH_MAX = 30;
const PROBE_BATCH_CONCURRENCY = 3;
const PROBE_BATCH_TIMEOUT_MS = 45_000;
/** The whole check ends here, inside the 150 s a slow route is given (`SLOW_ROUTES`): what is not done by then says `timeout`. */
const PROBE_BATCH_DEADLINE_MS = 140_000;
/** How long the provider's listing may take when a presence check needs it; never past the batch's own end. */
const PROBE_LISTING_TIMEOUT_MS = 15_000;
/** How long one test of a decision model may take: what the decision slot itself waits by default. */
const DECISION_PROBE_TIMEOUT_MS = SLOT_DEFAULTS.decision.timeoutMs;
/** A window below this is not a chat model's (an embedding model's input limit): it is listed, never stored. */
const MIN_STORED_WINDOW = 1_000;

const isModelKind = (value: string): value is ModelKind => (MODEL_KINDS as readonly string[]).includes(value);
/** Kinds whose live test produces or reads media and is billed for it: tested live only when the operator asks. */
const EXPENSIVE_KINDS: readonly ModelKind[] = ["image", "music", "video", "tts", "stt"];
/** What some listings call a kind (`type`), beside the kind names themselves. */
const TYPE_KINDS: Readonly<Record<string, ModelKind>> = {
  embeddings: "embedding", transcribe: "stt", transcription: "stt", "speech-to-text": "stt", "text-to-speech": "tts",
  images: "image", "image-generation": "image", "text-to-image": "image", "text-to-video": "video", "video-generation": "video",
};

/** A video or music model that `mediaKindOf` does not know by name; null when the name says neither. */
function extendedKindOf(modelId: string): ModelKind | null {
  const id = modelId.toLowerCase();
  if (/(?:^|[^a-z])kling(?:[^a-z]|$)|text-?to-?video|video-generation|(?:^|[^a-z0-9])[ti]2v(?:[^a-z0-9]|$)/.test(id)) return "video";
  if (/(?:^|[^a-z])(?:music|musicgen|suno)(?:[^a-z]|$)|text-?to-?music/.test(id)) return "music";
  return null;
}

/**
 * What a model is for, as the console labels it: the operator's word, else what the listing says (its own kind, then
 * what it calls the model), else its name, else a chat model. `kindKnown` is false only for that last assumption.
 */
function listedKind(
  provider: { id: string; protocol: string },
  modelId: string,
  row?: Parameters<typeof modelCapabilities>[2],
  listing?: { type?: string | null; kind?: ModelKind | null },
): { kind: ModelKind; kindKnown: boolean } {
  if (row?.kind) return { kind: row.kind, kindKnown: true };
  // The listing's own word about its methods (a Gemini model that answers chats though its name says embeddings).
  if (listing?.kind) return { kind: listing.kind, kindKnown: true };
  const said = listing?.type?.trim().toLowerCase() ?? "";
  const typed = Object.hasOwn(TYPE_KINDS, said) ? TYPE_KINDS[said]! : isModelKind(said) ? said : null;
  // A listing that files everything under "chat" does not outweigh a name that says speech or images.
  if (typed && typed !== "chat") return { kind: typed, kindKnown: true };
  const caps = modelCapabilities(provider, modelId, row);
  if (caps.kind !== "chat") return { kind: caps.kind, kindKnown: true };
  const named = extendedKindOf(modelId);
  if (named) return { kind: named, kindKnown: true };
  return { kind: "chat", kindKnown: typed === "chat" || caps.kindKnown };
}

/**
 * One real request to a provider's Decisions endpoint with this model: a single yes-or-no question about a fixed
 * sentence. Nothing stands in for it here: an endpoint that is missing, refuses or answers badly is a failed test.
 * The provider's own answer is never passed on, only its status.
 */
async function probeDecision(
  { llm, repos }: WebAdminDeps,
  saved: Provider,
  modelId: string,
  opts: { timeoutMs: number; signal?: AbortSignal; locale: Locale; snapshot?: ProviderSnapshot },
): Promise<{ ok: boolean; latencyMs: number; detail?: string }> {
  const row = repos.providers.getModel(saved.id, modelId);
  const provider = llm.effectiveProvider?.(saved, modelId) ?? { ...saved, ...effectiveProvider(saved, row) };
  const { priceIn, priceCached } = modelCapabilities(provider, modelId, row);
  const started = performance.now();
  const took = () => Math.round(performance.now() - started);
  if (provider.protocol !== "openai" && provider.protocol !== "openai-responses") {
    return { ok: false, latencyMs: 0, detail: t(opts.locale, "api.providers.decisionProtocol") };
  }
  let status: number | undefined;
  let unreachable = false;
  const client = new DecisionClient({
    // A probe has no stand-in: the structured fallback is refused below and never reaches a chat model.
    llm: { generate: async () => { throw new LlmError("Decision probe has no fallback"); } },
    // Like the test of a chat model, this asks a provider that is switched off too.
    resolveTarget: () => ({ provider: { ...provider, enabled: true }, modelId, timeoutMs: opts.timeoutMs, priceIn, priceCached }),
    fetch: async (url, init) => {
      try {
        const response = await fetch(url, init);
        status = response.status;
        return response;
      } catch (err) {
        unreachable = true;
        throw err;
      }
    },
    recordUsage: (event) => repos.usage.record(event),
  });
  try {
    const result = await client.decide({
      input: "The sky is blue on a clear day.",
      questions: [{ type: "predicate", name: "probe", instructions: "Is the text about the sky?" }],
      purpose: "probe",
      signal: opts.signal,
    }, () => false);
    if (result.engine === "decisions_api") {
      if (!opts.snapshot || providerSnapshotCurrent(repos, saved.id, opts.snapshot)) repos.providers.recordModelProbe(provider.id, modelId, true);
      return { ok: true, latencyMs: took() };
    }
  } catch (err) {
    if (!(err instanceof LlmError)) throw err;
  }
  if ((status !== undefined || unreachable) && (!opts.snapshot || providerSnapshotCurrent(repos, saved.id, opts.snapshot))) {
    repos.providers.recordModelProbe(provider.id, modelId, false);
  }
  const detail = unreachable ? t(opts.locale, "api.providers.decisionUnreachable")
    : status !== undefined && (status < 200 || status >= 300) ? t(opts.locale, "api.providers.decisionStatus", { status })
    : t(opts.locale, "api.providers.decisionNoAnswer");
  return { ok: false, latencyMs: took(), detail };
}

function mediaProbeSkipped(err: unknown) {
  return err instanceof ToolError && ["llm.media.providerUnavailable", "llm.media.protocolUnsupported", "llm.media.wrongKind"].includes(err.msg?.key ?? "");
}

const uniqueIds = (ids: readonly string[]) => new Set(ids).size === ids.length;
const listedWindow = z.number().int().min(1).max(100_000_000).nullable().optional();
const listedFlag = z.boolean().nullable().optional();
const listedPrice = z.number().min(0).max(100_000).nullable().optional();
/** One model of a batch import: what the listing said about it, nothing the operator has to type. */
const batchModelInput = z.strictObject({
  modelId: z.string().trim().min(1).max(128),
  displayName: z.string().trim().max(128).optional(),
  kind: z.enum(MODEL_KINDS).nullable().optional(),
  supportsVision: listedFlag,
  contextWindow: listedWindow,
  maxOutputTokens: z.number().int().min(1).max(10_000_000).nullable().optional(),
  meta: z.strictObject({
    supportsTools: listedFlag, supportsStreaming: listedFlag, supportsDocuments: listedFlag, supportsReasoning: listedFlag,
    supportsJsonSchema: listedFlag, nativeSearch: listedFlag, priceIn: listedPrice, priceOut: listedPrice, priceCached: listedPrice,
    // A listing may state these itself (a Gemini listing names the kind from the model's methods): they are what
    // `ModelInfo.meta` carries, so the picker can send a listed model back as it came.
    kind: z.enum(MODEL_KINDS).nullable().optional(), pricePerMChars: listedPrice,
  }).optional(),
  /** `provider` (the default): read from the listing, so it never replaces what the row already states. */
  metaSource: z.enum(["manual", "provider"]).optional(),
});
const modelBatchInput = z.strictObject({
  models: z.array(batchModelInput).min(1).max(MODEL_BATCH_MAX).refine((models) => uniqueIds(models.map((model) => model.modelId))),
});
const modelIdsInput = (max: number) => z.strictObject({
  modelIds: z.array(z.string().trim().min(1).max(128)).min(1).max(max).refine(uniqueIds),
});

type ProviderSnapshot = Pick<Provider, "updatedAt" | "protocol" | "baseUrl">;

function providerSnapshotCurrent(repos: WebAdminDeps["repos"], providerId: string, snapshot: ProviderSnapshot): boolean {
  const current = repos.providers.get(providerId);
  return current !== null && current.updatedAt === snapshot.updatedAt && current.protocol === snapshot.protocol && current.baseUrl === snapshot.baseUrl;
}

function modelProbe(repos: WebAdminDeps["repos"], provider: Provider, modelId: string) {
  const row = repos.providers.getModel(provider.id, modelId);
  const target = { ...provider, ...effectiveProvider(provider, row) };
  const { kind } = listedKind(target, modelId, row);
  const mode = modelTestMode(kind, target.protocol);
  return { modelId, kind, mode, target, saved: !!row };
}

async function probeListing(llm: WebAdminDeps["llm"], provider: Provider, signal: AbortSignal, locale: Locale) {
  try {
    const ids = llm.listModelInfo ? (await llm.listModelInfo(provider, signal)).map((m) => m.id) : await llm.listModels?.(provider, signal);
    return { ids: ids?.length ? new Set(ids) : null };
  } catch (err) {
    return { ids: null, error: redact(errorText(err, locale)).slice(0, 300) };
  }
}

/** One model of the batch health check. `reason` is a code the console words; `detail` is the provider's own answer, masked. */
interface BatchProbeResult {
  modelId: string;
  kind: ModelKind;
  ok: boolean;
  /** `live` sends a real request. `presence` only checks the listing. */
  mode: "live" | "presence" | "unsupported";
  latencyMs: number;
  skippedExpensive?: true;
  reason?: "provider_disabled" | "not_listed" | "listing_failed" | "unverified" | "no_live_probe" | "unsupported_kind" | "timeout" | "provider_changed";
  stale?: true;
  detail?: string;
}

async function dispatch(req: Request, url: URL, deps: WebAdminDeps): Promise<Response> {
  const { repos, llm, jobs, secrets, pluginEngine, marketplace } = deps;
  const locale = requestLocale(req);
  /** Refuses a model whose kind (stated, else read from its name) may not serve `slot` (DU-98). */
  const assertKind = (ref: { providerId: string; modelId: string }, slot: ModelSlotName, field: string) => {
    const provider = repos.providers.get(ref.providerId);
    if (!provider) return;
    const kind = kindMismatch(provider, ref.modelId, repos.providers.getModel(provider.id, ref.modelId), slot);
    if (kind) {
      throw new ApiError(400, msg("api.slots.wrongKind", {
        model: ref.providerId + "/" + ref.modelId, kind: msg(KIND_NAMES[kind]), wanted: msg(KIND_NAMES[slotKind(slot)]),
      }), "MODEL_KIND", field);
    }
  };
  const channelManager = deps.channelManager?.withSettingsFallback?.(repos.settings) ?? deps.channelManager;
  const agent = await handleAgentApi(req, url, { ...deps, channelManager, retiredSkill: (skill) => marketplace?.retirements.forSkill(skill) ?? null });
  if (agent) return agent;
  const memory = await handleMemoryApi(req, url, { repos, recordEpisodes: deps.recordEpisodes });
  if (memory) return memory;
  const learned = await handleLearningApi(req, url, { repos, learning: deps.learning, settings: deps.runtimeSettings ? () => deps.runtimeSettings!.values : undefined });
  if (learned) return learned;
  const { port } = deps;
  const hintsDeps = healthDeps(deps);
  const onboarding = await handleOnboardingApi(req, url, {
    repos,
    search: deps.search,
    cooldowns: hintsDeps.cooldowns,
    hookStats: hintsDeps.hookStats,
    vaultIssues: hintsDeps.vaultIssues,
    pluginUpdates: hintsDeps.pluginUpdates,
    channelRunning: hintsDeps.channelRunning,
    sandbox: hintsDeps.sandbox,
    // A minimal runtime (some tests) has no owner directory at all.
    ownerDms: deps.owners?.dmScopes ? () => deps.owners.dmScopes!() : undefined,
    send: port?.sendHtml ? (scopeKey, html) => port.sendHtml!(scopeKey, html, { record: false }) : undefined,
  });
  if (onboarding) return onboarding;
  const pluginRuntime = await handlePluginRuntimeApi(req, url, {
    repos,
    engine: pluginEngine,
    scopes: deps.pluginScopes,
    hooks: deps.pluginHooks,
    channelDrivers: deps.channelDrivers,
    llm: deps.pluginLlm,
    skills: deps.skills,
    search: deps.search,
    kbSync: deps.kbSync,
    devMode: deps.runtimeSettings ? () => deps.runtimeSettings!.values.pluginDevMode : undefined,
  });
  if (pluginRuntime) return pluginRuntime;
  const [, , section, first, second, third, ...rest] = url.pathname.split("/");
  const llmSlots = section === "llm" && first === "slots";
  const [resource, rawId, action, extra] = llmSlots ? ["slots", second, third, rest[0]] : [section, first, second, third];
  const restoreSnapshot = resource === "sandbox" && rawId === "snapshots" && extra === "restore" && !rest.length && req.method === "POST";
  const modelTest = resource === "providers" && action === "models" && !!extra && rest.length === 1 && rest[0] === "test" && req.method === "POST";
  const modelBatch = resource === "providers" && action === "models" && (extra === "batch" || extra === "probe-batch") && !rest.length;
  if ((extra !== undefined && !restoreSnapshot && !modelBatch && !modelTest) || rawId === "" || action === "") throw new ApiError(404, msg("api.common.pageNotFound"));
  let id: string | undefined;
  try {
    id = rawId === undefined ? undefined : decodeURIComponent(rawId);
  } catch {
    throw new ApiError(400, msg("api.common.badId"));
  }
  const method = req.method;
  const json = Response.json;
  if (resource === "models" && id === "catalog") {
    if (!action && method === "GET") return json(catalogStatus());
    if (!action && method === "DELETE") {
      resetCatalogOverlay(repos.settings);
      return json(catalogStatus());
    }
    if (action === "refresh" && method === "POST") {
      const fetchText = available(deps.fetchCatalogText);
      try {
        return json(await refreshModelCatalog({ fetchText, settings: repos.settings }));
      } catch (err) {
        const reason = err instanceof SyntaxError || err instanceof z.ZodError ? "Invalid catalog data" : redact(errorText(err, locale)).slice(0, 200);
        log.warn("model catalog refresh failed", { reason });
        throw new ApiError(503, msg("api.server.unavailable"), "CATALOG_REFRESH_FAILED");
      }
    }
  }
  const query = url.searchParams;
  const scope = () => validate(scopeKey, query.get("scope") ?? "global");
  const limit = () => validate(z.coerce.number().int().min(1).max(200), query.get("limit") ?? 50);

  if (!id && method === "GET") {
    switch (resource) {
      case "overview": return json(await overview(deps));
      case "plugins":
        // `retired`: the official marketplace dropped this plugin; the console suggests uninstalling it.
        // `deprecated`: its marketplace source still offers it but names a successor.
        return json({ plugins: (pluginEngine?.list() ?? []).map((plugin) => ({
          ...enrichPluginView(plugin, deps),
          retired: marketplace?.retirements.forPlugin(plugin) ?? null,
          deprecated: marketplace?.deprecationFor(plugin) ?? null,
        })) });
      case "providers": {
        const allModels = repos.providers.listModels();
        // DU-35 / DU-33: seven days of use per model, and why a model rests now.
        const usage7d = new Map(repos.usage.summarize(Date.now() - 7 * DAY).byModel.map((row) => [`${row.providerId}/${row.modelId}`, row]));
        const resting = new Map(llm.cooldowns().map((rest) => [rest.target, rest]));
        const cooldownView = (target: string) => {
          const rest = resting.get(target);
          return rest ? { until: rest.until, ...(rest.reason ? { reason: rest.reason } : {}) } : null;
        };
        const byProvider = new Map<string, typeof allModels>();
        for (const model of allModels) {
          const list = byProvider.get(model.providerId) ?? [];
          list.push(model);
          byProvider.set(model.providerId, list);
        }
        return json({
          providers: repos.providers.list().map((p) => {
            const models = (byProvider.get(p.id) ?? []).map((m) => {
              const { protocol, baseUrl } = effectiveProvider(p, m);
              const target = { id: p.id, protocol };
              const effective = modelCapabilities(target, m.modelId, m);
              return {
                ...maskedModel(p, m),
                effectiveProtocol: protocol,
                effectiveBaseUrl: maskedUrl(p, baseUrl),
                effectiveVision: effective.vision,
                defaults: modelCapabilities(target, m.modelId),
                effective,
                testMode: modelTestMode(listedKind(target, m.modelId, m).kind, protocol),
                usage7d: modelUsageView(usage7d.get(`${p.id}/${m.modelId}`)),
                cooldown: cooldownView(`${p.id}/${m.modelId}`),
              };
            });
            return { ...maskProvider(p), models };
          }),
          slots: repos.providers.listSlots().map((slot) => {
            const provider = repos.providers.get(slot.providerId);
            const saved = provider ? repos.providers.getModel(provider.id, slot.modelId) : null;
            const effectiveProtocol = saved?.protocol ?? provider?.protocol ?? "";
            return {
              ...slot,
              effectiveProtocol,
              supportsVision: modelSupportsVision(
                Object.hasOwn(PROVIDER_PRESETS, slot.providerId) ? slot.providerId : effectiveProtocol,
                slot.modelId,
                saved?.supportsVision ?? undefined,
              ),
            };
          }),
          // Which slot answers a request on each text slot right now (itself, its stand-in, or null).
          serving: Object.fromEntries(TEXT_MODEL_SLOTS.map((slot) => [slot, llm.servingSlot?.(slot) ?? null])),
          // The plugin backends a media slot may be handed to (`mediaPlugins`): ids and names, never a credential.
          pluginMediaProviders: pluginMediaProviders(deps),
          // The kinds a model row can state: the console offers these and no other.
          modelKinds: MODEL_KINDS,
        });
      }
      case "presets": return json({ presets: Object.values(PROVIDER_PRESETS), opencodeGoBaseUrls: OPENCODE_GO_BASE_URLS });
      case "health-hints": return json(collectHealthHints(healthDeps(deps)));
      case "chats": return json({
        chats: repos.settings.listChats().map(({ scopeKey, instanceId, platform, chatId, chatType, title, username, isMember, lastMessageAt, verifyEnabled, verifyTimeoutSec, profileCheckEnabled, spamReview }) => ({
          scopeKey, instanceId, platform, chatId, chatType, title, username, isMember, lastMessageAt, verifyEnabled, verifyTimeoutSec, profileCheckEnabled, spamReview,
        })),
        acl: repos.acl.list(),
      });
      case "channels": {
        // Without a channel manager (minimal runtimes): stored rows only. `config` holds plain settings; credentials live in the vault.
        const health = new Map(deps.runtimeInfo?.channels?.().channels.map((c) => [c.instanceId, c]));
        const latestByInstance = new Map<string, number>();
        for (const chat of repos.settings.listChats()) {
          if (chat.lastMessageAt > (latestByInstance.get(chat.instanceId) ?? 0)) latestByInstance.set(chat.instanceId, chat.lastMessageAt);
        }
        return json({
          channels: repos.channels.list().map((c) => {
            const raw = health.get(c.id) ?? null;
            const fallbackAt = raw?.lastInboundAt ? null : (latestByInstance.get(c.id) ?? null);
            const merged = raw
              ? (fallbackAt ? { ...raw, lastInboundAt: fallbackAt } : raw)
              : (fallbackAt ? { instanceId: c.id, platform: c.platform, running: false, lastInboundAt: fallbackAt } : null);
            return { ...c, health: merged };
          }),
          drivers: deps.channelDrivers?.list() ?? [],
          owners: repos.owners.list(),
        });
      }
      case "owners": return json({ owners: repos.owners.list() });
      case "settings": return json({ settings: settingsView(available(deps.runtimeSettings).values) });
      case "memories": {
        const category = validate(z.enum(MEMORY_CATEGORIES).optional(), query.get("category") ?? undefined);
        const offset = validate(z.coerce.number().int().nonnegative(), query.get("offset") ?? 0);
        const list = repos.memories.listFiltered(scope(), { category, limit: limit(), offset, includeExpired: true });
        if (scope() !== GLOBAL_SCOPE_KEY) return json({ memories: list });
        // A global rule the persona already says is pointed out, so the operator can drop one of them (DU-96).
        const persona = loadPersona(repos.settings);
        return json({ memories: list.map((m) => ({ ...m, repeatsPersona: personaRepeat(persona, m.fact) })) });
      }
      case "summaries": {
        const summaries = repos.summaries;
        return json({
          available: Boolean(summaries),
          editable: Boolean(summaries?.get && summaries.upsert),
          deletable: Boolean(summaries?.delete),
          // `?scope=` keeps one conversation; without it the newest summaries of every conversation.
          summaries: summaries?.list(limit(), query.has("scope") ? scope() : undefined) ?? [],
        });
      }
      // `timeZone`: the zone cron expressions run in, so the console can say "09:00 Asia/Shanghai".
      case "jobs": {
        // What each job's model calls used in the last seven days (DU-94).
        const now = Date.now();
        const spend = repos.usage.spendByJob(now - 7 * DAY);
        const none = { calls: 0, tokens: 0, costMicroUsd: 0, unpricedTokens: 0 };
        return json({ jobs: repos.jobs.list().map((job) => ({ ...jobView(deps, job, now), spend7d: spend.get(job.id) ?? none })), timeZone: deps.timeZone ?? "UTC" });
      }
      case "marketplace": return json(await available(marketplace).fetchCatalog({ force: query.get("refresh") === "1" }));
      case "playbooks": return json({ playbooks: templateViews(deps, locale) });
      case "secrets": {
        // A consumer that no longer exists is marked (DU-100), never removed without the operator.
        const gone = consumerPresence(deps);
        return json({ configured: secrets.configured, secrets: secrets.list().map((secret) => ({ ...secret, missingConsumers: secret.allowedConsumers.filter(gone) })) });
      }
    }
  }

  if (resource === "marketplace") {
    const service = available(marketplace);
    if (id === "sources" && !action && method === "POST") {
      const { name, url } = await read(req, z.strictObject({ name: z.string(), url: z.string() }));
      return json({ sources: await service.addSource(name, url) });
    }
    if (id === "sources" && action && method === "DELETE") return json({ sources: service.removeSource(action) });
    if (id === "sources" && action && method === "PATCH") {
      const { enabled } = await read(req, z.strictObject({ enabled: z.boolean() }));
      return json({ sources: service.setSourceEnabled(action, enabled) });
    }
    const target = { sourceId: z.string().max(64), itemId: pluginIdSchema.or(skillIdSchema) };
    // What installing or upgrading would change: the permission diff and the hash an approval must repeat.
    if (id === "preview" && !action && method === "POST") {
      const { sourceId, itemId } = await read(req, z.strictObject(target));
      return json(await service.inspect(sourceId, itemId));
    }
    if (id === "install" && !action && method === "POST") {
      const { sourceId, itemId, ...approval } = await read(req, z.strictObject({ ...target, ...approvalFields }));
      // A skill is prompt text only: nothing to approve, and it starts disabled.
      if (await service.kindOf(sourceId, itemId) === "skill") return json({ skill: await service.installSkill(sourceId, itemId) });
      return json({ plugin: await service.install(sourceId, itemId, approvalOf(approval)) });
    }
  }

  if (resource === "plugins" && id) {
    const engine = available(pluginEngine);
    // Direct HTTPS URLs: a manifest and the bundle it describes.
    const urls = { manifestUrl: z.string().max(2_048), bundleUrl: z.string().max(2_048) };
    if (id === "preview" && !action && method === "POST") {
      return json({ preview: await available(marketplace).previewUrl(await read(req, z.strictObject(urls))) });
    }
    if (id === "install" && !action && method === "POST") {
      const { manifestUrl, bundleUrl, bundleSha256, ...approval } = await read(req, z.strictObject({ ...urls, bundleSha256: sha256Input, ...approvalFields }));
      return json({ plugin: await available(marketplace).installUrl({ manifestUrl, bundleUrl, bundleSha256 }, approvalOf(approval)) });
    }
    // Manual upload; `?preview=1` only reports what the upload would change.
    if (id === "upload" && !action && method === "POST") {
      const upload = await readUpload(req);
      if (query.get("preview") === "1") {
        const manifest = engine.parseManifest(upload.manifest);
        return json({ preview: engine.preview(manifest, inspectBundle(upload.bundle).sha256) });
      }
      return json({ plugin: await engine.install(
        { manifest: upload.manifest, bundle: upload.bundle, expectedSha256: upload.bundleSha256, sourceId: null }, { approval: upload.approval },
      ) });
    }
    if (!["preview", "install", "upload"].includes(id)) {
      if (!action && method === "GET") return json({ plugin: enrichPluginView(found(engine.get(id)), deps) });
      if (!action && method === "DELETE") {
        const body = await readOptional(req, z.strictObject({ purgeData: z.boolean().optional() }));
        const rawPurge = query.get("purgeData");
        const purge = rawPurge === null ? undefined : validate(z.enum(["1", "0", "true", "false"]), rawPurge);
        return json(await engine.uninstall(id, { purgeData: body.purgeData ?? (purge === "1" || purge === "true") }));
      }
      // The newer version a marketplace source offers, with its permission diff; null when there is none.
      if (action === "upgrade" && method === "GET") return json({ upgrade: await available(marketplace).upgradeFor(id) });
      if (action === "upgrade" && method === "POST") {
        const approval = await readOptional(req, z.strictObject(approvalFields));
        const upgrade = await available(marketplace).upgradeFor(id);
        if (!upgrade) throw new ApiError(409, msg("api.plugins.noUpgrade"), "NO_UPGRADE");
        return json({ plugin: await available(marketplace).install(upgrade.sourceId, id, approvalOf(approval)) });
      }
      if (action === "enable" && method === "POST") return json({ plugin: await engine.enable(id) });
      if (action === "disable" && method === "POST") return json({ plugin: await engine.disable(id) });
      if (action === "reload" && method === "POST") return json({ plugin: await engine.reload(id) });
      if (action === "config" && method === "PUT") {
        return json({ plugin: await engine.configure(id, (await read(req, z.strictObject({ config: jsonObject }))).config) });
      }
    }
  }

  if (resource === "settings" && !id && method === "PUT") {
    const runtime = available(deps.runtimeSettings);
    const body = await read(req, jsonObject);
    const patch = validate(runtimeSettingsSchema.partial(), body);
    // The schema fills in defaults: only what the request named may change.
    for (const key of Object.keys(patch) as Array<keyof typeof patch>) if (!Object.hasOwn(body, key)) delete patch[key];
    // The console only ever saw the masked proxy URL; sending it back unchanged keeps the stored one.
    if (patch.webProxy !== undefined && patch.webProxy === maskProxyPassword(runtime.values.webProxy)) delete patch.webProxy;
    return json({ settings: settingsView(runtime.update(patch)) });
  }

  if (resource === "sandbox" && id === "status" && !action && method === "GET") {
    // Kernel features (Landlock ABI, /proc for owners, the proxy route enforced or not) and the route in effect.
    const sandbox = available(deps.sandbox);
    return json({ sandbox: sandbox.currentEnvironment ? await sandbox.currentEnvironment() : sandbox.environment?.() ?? null });
  }

  if (resource === "sandbox" && id === "snapshots") {
    const snapshots = available(deps.sandbox?.snapshots);
    try {
      if (!action && method === "GET") {
        return json({
          snapshots: snapshots.list(), totalBytes: snapshots.totalBytes, maxBytes: available(deps.sandbox?.tools).maxBytes,
          maxSnapshots: MAX_SNAPSHOTS, busy: snapshots.workspaceBusy,
        });
      }
      if (!action && method === "POST") {
        const { name, note, overwrite } = await read(req, z.strictObject({
          name: z.string().max(48), note: z.string().max(MAX_SNAPSHOT_NOTE).optional(), overwrite: z.boolean().optional(),
        }));
        const snapshot = await snapshots.create(name, { note, overwrite });
        return json({ snapshot, totalBytes: snapshots.totalBytes }, { status: 201 });
      }
      if (action && (restoreSnapshot || method === "DELETE")) {
        const name = decodeURIComponent(action);
        if (restoreSnapshot) {
          await snapshots.restore(name);
          return json({ ok: true, restored: name });
        }
        await snapshots.delete(name);
        return json({ ok: true, totalBytes: snapshots.totalBytes });
      }
    } catch (err) {
      if (err instanceof URIError) throw new ApiError(400, msg("api.common.badId"));
      if (!(err instanceof SnapshotError)) throw err;
      switch (err.code) {
        case "not_found": throw new ApiError(404, msg("api.sandbox.snapshotNotFound"), "SNAPSHOT_NOT_FOUND");
        case "busy": throw new ApiError(409, msg("api.sandbox.snapshotBusy"), "SNAPSHOT_BUSY");
        case "exists": throw new ApiError(409, msg("api.sandbox.snapshotExists"), "SNAPSHOT_EXISTS");
        case "limit": throw new ApiError(409, msg("api.sandbox.snapshotLimit", { limit: MAX_SNAPSHOTS }), "SNAPSHOT_LIMIT");
        case "cap": throw new ApiError(409, msg("api.sandbox.snapshotCap"), "SNAPSHOT_CAP");
        case "changed": throw new ApiError(409, msg("api.sandbox.snapshotChanged"), "SNAPSHOT_CHANGED");
        case "invalid_name": throw new ApiError(400, msg("api.sandbox.snapshotInvalidName"), "SNAPSHOT_INVALID_NAME");
        case "links": throw new ApiError(409, msg("api.sandbox.snapshotLinks"), "SNAPSHOT_LINKS");
        case "incomplete": throw new ApiError(409, msg("api.sandbox.snapshotIncomplete"), "SNAPSHOT_INCOMPLETE");
        case "invalid": throw new ApiError(400, msg("api.sandbox.snapshotInvalid"), "SNAPSHOT_INVALID");
        default: {
          const _: never = err.code;
          throw err;
        }
      }
    }
    throw new ApiError(404, msg("api.common.pageNotFound"));
  }

  // The shared toolbox (`<DATA_DIR>/sandbox/toolbox`): what is installed, how much room it uses, removal. A tool's id
  // is `kind:name`; it arrives as the last path segment and is decoded here (only the first segment is decoded above).
  if (resource === "sandbox" && id === "toolbox") {
    const toolbox = available(deps.sandbox?.tools);
    if (!action && method === "GET") return json({ toolbox: await toolbox.list() });
    if (action === "scan" && method === "POST") return json({ toolbox: await toolbox.scan() });
    if (action && action !== "scan" && method === "DELETE") {
      let toolId: string;
      try {
        toolId = decodeURIComponent(action);
      } catch {
        throw new ApiError(400, msg("api.common.badId"));
      }
      try {
        const removed = await toolbox.remove(toolId, { force: query.get("force") === "1" });
        return json({ removed: { id: removed.id, name: removed.name, installCmd: removed.installCmd }, toolbox: await toolbox.list() });
      } catch (err) {
        if (!(err instanceof ToolboxError)) throw err;
        if (err.code === "not_found") throw new ApiError(404, msg("api.common.notFound"));
        if (err.code === "busy") throw new ApiError(409, msg("api.sandbox.toolboxBusy"));
        if (err.code === "dependents") throw new ApiError(409, msg("api.sandbox.toolboxDependents", { names: err.dependents.join(", ") }), "TOOLBOX_DEPENDENTS");
        throw new ApiError(400, msg("api.sandbox.toolboxProtected"));
      }
    }
    throw new ApiError(404, msg("api.common.pageNotFound"));
  }

  if (resource === "sandbox" && id === "files" && method === "POST") {
    const files = available(deps.sandbox?.files);
    try {
      switch (action) {
        case "delete": return json(files.delete(await read(req, z.strictObject({
          ...fileBatch, expectedEtags: z.record(z.string(), z.string()).optional(), allowNonEmptyDirs: z.boolean().optional(),
        }))));
        case "move": return json(files.move(await read(req, z.strictObject({
          ...fileBatch, destination: z.enum(["temp", "persistent"]),
        }))));
        case "clean-temp": return json(files.clean(await read(req, z.strictObject({
          ...ownerArea, mode: z.enum(["expired", "all"]), dryRun: z.boolean().optional(),
        }))));
        case "adopt-tmp":
          await read(req, z.strictObject(ownerArea));
          return json(files.adopt());
        default: throw new ApiError(404, msg("api.common.pageNotFound"));
      }
    } catch (err) {
      if (err instanceof ApiError) throw err;
      if (err instanceof FileOperationError) {
        switch (err.code) {
          case "busy": throw new ApiError(409, msg("api.sandbox.fileBusy"), "SANDBOX_BUSY");
          case "conflict": throw new ApiError(409, msg("api.sandbox.fileConflict"), "SANDBOX_FILE_CONFLICT");
          case "invalid": throw new ApiError(400, msg("api.common.invalidInput"), "INVALID_INPUT");
          case "audit": throw new ApiError(500, msg("api.sandbox.auditFailed"), "SANDBOX_AUDIT_FAILED");
        }
      }
      throw new ApiError(500, msg("api.sandbox.fileFailed"), "SANDBOX_FILE_FAILED");
    }
  }

  if (resource === "sandbox" && id === "files" && method === "GET") {
    const sandbox = available(deps.sandbox);
    if (action === "audit") {
      const limit = Math.min(200, Math.max(1, Math.floor(Number(query.get("limit") ?? 50) || 1)));
      const entries = available(sandbox.files).readSandboxAdminAudit(limit);
      return json({ entries, totalReturned: entries.length });
    }
    const q = sandboxFileQuery.parse(Object.fromEntries(query));
    try {
      if (!action) return json(available(sandbox.browse).call(sandbox, q.area, q.path || "."));
      if (action === "preview") return json(available(sandbox.peek).call(sandbox, q.area, q.path));
      if (action === "download") {
        const file = available(sandbox.fetchFile).call(sandbox, q.area, q.path);
        return new Response(new Uint8Array(file.bytes), {
          headers: {
            "content-type": "application/octet-stream",
            "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
            "x-content-type-options": "nosniff",
            "cache-control": "no-store",
          },
        });
      }
    } catch (err) {
      if (err instanceof SandboxError) throw new ApiError(/not found/i.test(err.message) ? 404 : 400, msg("api.sandbox.fileUnavailable"));
      throw err;
    }
    throw new ApiError(404, msg("api.common.pageNotFound"));
  }

  if (resource === "sandbox" && id === "reset" && !action && method === "POST") {
    try {
      available(deps.sandbox).resetWorkspace();
    } catch (err) {
      if (err instanceof SandboxError && /workspace.*(?:busy|running)|running command|snapshot operation/i.test(err.message)) {
        throw new ApiError(409, msg("api.sandbox.fileBusy"), "SANDBOX_BUSY");
      }
      throw err;
    }
    return json({ ok: true });
  }

  if (resource === "owners") {
    // One-time code the operator sends to the bot in a direct message to become an owner there.
    if (id === "pairing-code" && !action && method === "POST") return json(available(deps.pairing).issue(), { status: 201 });
    // Manual binding by platform user id: the console is the root of trust, so no pairing code is needed.
    if (!id && method === "POST") {
      const input = await read(req, z.strictObject({ instanceId: instanceIdInput, userId: platformIdInput, displayName: z.string().trim().max(128).optional() }));
      const channel = found(repos.channels.get(input.instanceId), msg("api.common.channelNotFound"));
      const owner = repos.owners.add({
        channelInstanceId: channel.id, platform: channel.platform, platformUserId: input.userId,
        displayName: input.displayName ?? "", verifiedVia: "web_admin",
      });
      return json({ owner }, { status: 201 });
    }
    if (id && action && method === "DELETE") {
      let userId: string;
      try {
        userId = decodeURIComponent(action);
      } catch {
        throw new ApiError(400, msg("api.common.badId"));
      }
      if (!repos.owners.remove(validate(instanceIdInput, id), validate(platformIdInput, userId))) throw new ApiError(404, msg("api.owners.notFound"));
      return json({ deleted: true });
    }
  }

  // The approval gate's open requests (V23-4): what waits for a button in a chat, and closing one from the console.
  // Only the listed text fields are answered: never a button token, never the arguments a request would run with.
  if (resource === "approvals") {
    if (!id && method === "GET") {
      return json({ items: (deps.approvals?.listPending() ?? []).slice(0, APPROVALS_LISTED).map(approvalView) });
    }
    if (id && action === "cancel" && method === "POST") {
      const approvalId = validate(z.string().regex(/^[A-Za-z0-9_-]{16,64}$/), id);
      const gate = deps.approvals;
      if (!gate) throw new ApiError(409, msg("api.common.unavailable"), "APPROVALS_UNAVAILABLE");
      if (!gate.listPending().some((item) => item.approvalId === approvalId)) throw new ApiError(404, msg("api.common.notFound"));
      // Listed but not closed: somebody is pressing a button on it right now.
      if (!(await gate.cancel(approvalId, "console"))) throw new ApiError(409, msg("api.common.unavailable"), "APPROVAL_BUSY");
      return json({ cancelled: true });
    }
  }

  // How the assistant behaves in one conversation: engagement, the language of its notices, streaming, self-mute.
  if (resource === "chats" && id && (action === "conversation" || action === "config") && (method === "GET" || method === "PUT")) {
    const chatKey = validate(scopeKey.refine((key) => key !== GLOBAL_SCOPE_KEY), id);
    const input = method === "PUT" ? await read(req, z.strictObject({
      engagement: z.enum(ENGAGEMENT_MODES).optional(),
      followupWindowSec: z.number().int().min(FOLLOWUP_WINDOW_MIN_SEC).max(FOLLOWUP_WINDOW_MAX_SEC).optional(),
      locale: z.enum(LOCALES).nullable().optional(),
      streaming: z.enum(STREAMING_MODES).optional(),
      whileBusy: z.enum(BUSY_MODES).optional(),
      voiceReply: z.enum(VOICE_REPLY_MODES).optional(),
      selfMuteMaxSec: z.number().int().min(0).max(SELF_MUTE_LIMIT_SEC).optional(),
      selfKick: z.boolean().optional(),
      selfDeleteMaxMin: z.number().int().min(0).max(SELF_DELETE_LIMIT_MIN).optional(),
      selfRemind: z.boolean().optional(),
      /** Groups only (AD-6): members may ask the moderators for a moderation action; stored for a group, ignored elsewhere. */
      allowModRequests: z.boolean().optional(),
      allowMemberMusic: z.boolean().optional(),
      allowMemberVideo: z.boolean().optional(),
      /** The model this conversation answers with; null goes back to the chat slot's. */
      modelOverride: modelRefInput.nullable().optional(),
      reasoningEffort: z.enum(REASONING_EFFORTS).nullable().optional(),
    })) : null;
    let chat = requireChat(repos.settings.getChat(chatKey));
    if (input) {
      if (input.modelOverride) {
        found(repos.providers.get(input.modelOverride.providerId));
        // A conversation answers with a chat model (DU-98); the model it already uses is not judged again.
        const held = chat.modelOverride;
        if (held?.providerId !== input.modelOverride.providerId || held?.modelId !== input.modelOverride.modelId) assertKind(input.modelOverride, "chat", "modelOverride");
      }
      chat = requireChat(repos.settings.updateChatConfig(chatKey, input));
    }
    return json({
      scopeKey: chatKey,
      chatType: chat.chatType,
      engagement: chat.engagement,
      followupWindowSec: chat.followupWindowSec,
      locale: chat.locale,
      streaming: chat.streaming,
      whileBusy: chat.whileBusy,
      voiceReply: chat.voiceReply,
      selfMuteMaxSec: chat.selfMuteMaxSec,
      selfKick: chat.selfKick,
      selfDeleteMaxMin: chat.selfDeleteMaxMin,
      selfRemind: chat.selfRemind,
      allowModRequests: chat.allowModRequests === true,
      allowMemberMusic: chat.allowMemberMusic === true,
      allowMemberVideo: chat.allowMemberVideo === true,
      modelOverride: chat.modelOverride,
      reasoningEffort: chat.reasoningEffort,
      defaultLocale: deps.runtimeSettings?.values.defaultLocale ?? defaultLocale(),
    });
  }

  // A group's rules that need no model (DU-92): edited here only, never by a model.
  if (resource === "chats" && id && action === "rules" && (method === "GET" || method === "PUT")) {
    const chatKey = validate(scopeKey.refine((key) => key !== GLOBAL_SCOPE_KEY), id);
    const store = repos.moderation;
    const input = method === "PUT" ? await read(req, groupRulesSchema) : null;
    requireChat(repos.settings.getChat(chatKey));
    const parsed = parseScopeKey(chatKey);
    if (parsed?.type !== "chat") throw new ApiError(400, msg("api.rules.groupOnly"));
    if (input) requireChat(found(store).saveRulesJson(chatKey, JSON.stringify(input)));
    // What the channel can do for the rules: without moderation actions they can only report.
    let moderation: { unpin: boolean; banSenderChat: boolean } | null = null;
    try {
      const actions = deps.port?.moderation?.(chatKey).moderation;
      if (actions) moderation = { unpin: typeof actions.unpin === "function", banSenderChat: typeof actions.banSenderChat === "function" };
    } catch {
      moderation = null;
    }
    const rules = readGroupRules(store?.rulesJson(chatKey));
    const now = Date.now();
    const recentFailures = store?.failureSummary(chatKey, now - RULES_FAILING_WINDOW_MS, now).failures ?? 0;
    if (method === "PUT") return json({ scopeKey: chatKey, rules, channel: { moderation, recentFailures } });
    let botStatus: "admin" | "member" | "not_member" | "unknown" = "unknown";
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (moderation && port && port.isAvailable?.(chatKey) !== false) {
        const directory = port.directory(parsed.instanceId);
        const id = port.identity(parsed.instanceId)?.id;
        if (directory?.getMember && id) {
          const controller = new AbortController();
          const { signal } = controller;
          timer = setTimeout(() => controller.abort(), 2000);
          // A driver may ignore cancellation. Bound the wait in the console too.
          const member = await Promise.race([
            directory.getMember(parsed.chatId, id, signal),
            new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
          ]);
          const role = member && "role" in member ? member.role : member?.status;
          if (member === null || role === "left" || role === "banned") botStatus = "not_member";
          else if (role === "owner" || role === "admin") botStatus = "admin";
          else botStatus = "member";
        }
      }
    } catch {
      // A failed lookup says nothing about membership.
    } finally {
      clearTimeout(timer);
    }
    return json({ scopeKey: chatKey, rules, channel: { moderation, botStatus, recentFailures } });
  }

  // What the group's rules did there, newest first (DU-92).
  if (resource === "chats" && id && action === "moderation" && method === "GET") {
    const chatKey = validate(scopeKey.refine((key) => key !== GLOBAL_SCOPE_KEY), id);
    const store = found(repos.moderation);
    found(repos.settings.getChat(chatKey));
    const before = query.has("before") ? validate(z.coerce.number().int().positive(), query.get("before")) : undefined;
    return json({ items: store.list(chatKey, limit(), before) });
  }

  // Context budget of one conversation: its own preset, or null to follow the runtime setting.
  if (resource === "chats" && id && action === "context" && (method === "GET" || method === "PUT")) {
    const chatKey = validate(scopeKey.refine((key) => key !== GLOBAL_SCOPE_KEY), id);
    const chat = requireChat(method === "PUT"
      ? repos.settings.updateChatConfig(chatKey, await read(req, z.strictObject({ contextBudget: z.enum(CONTEXT_BUDGET_PRESETS).nullable() })))
      : repos.settings.getChat(chatKey));
    const fallback = deps.runtimeSettings?.values.contextBudget ?? DEFAULT_CONTEXT_BUDGET;
    return json({
      scopeKey: chatKey,
      contextBudget: chat.contextBudget,
      effective: chat.contextBudget ?? fallback,
      budgetTokens: chatBudget(repos.providers, chat.contextBudget, fallback, chat.modelOverride).budgetTokens,
    });
  }

  // Why the bot may not have answered here (W3-2): the facts the console's check list reads. Switches, states and
  // counts only: never a wake keyword, a message or a credential.
  if (resource === "chats" && id && action === "diagnose" && method === "GET") {
    const chatKey = validate(scopeKey.refine((key) => key !== GLOBAL_SCOPE_KEY), id);
    const chat = requireChat(repos.settings.getChat(chatKey));
    const group = chat.chatType === "group";
    const channel = channelStateOf(deps, chat.instanceId);
    const model = chat.modelOverride ?? repos.providers.getSlot("chat");
    const chatModel = model ? `${model.providerId}/${model.modelId}` : null;
    const now = Date.now();
    return json({
      scopeKey: chatKey,
      chatType: chat.chatType,
      left: chat.chatType !== "private" && !chat.isMember,
      // Who may talk in a group; a direct chat and a channel have no such choice.
      accessMode: group ? chatAccess(repos.acl, chatKey) : null,
      wakeMode: chat.engagement,
      wakeKeywordsCount: chat.wakeKeywords.length,
      channelState: channel.state,
      channelRunning: channel.running,
      chatModel,
      chatModelOverride: chat.modelOverride !== null,
      chatModelCooling: chatModel !== null && llm.cooldowns().some((rest) => rest.target === chatModel && rest.until > now),
      budgetBlocked: budgetUsedUp(deps.budget, chatKey),
      groupRulesEnabled: group && anyRuleOn(readGroupRules(repos.moderation?.rulesJson(chatKey))),
      lastInboundAt: chat.lastMessageAt,
    });
  }

  // What one person may do in one conversation (W3-2): the capabilities the rules give them together, where each
  // comes from, the bounds of a limited moderator and the group's self-service switches. It reads and grants nothing.
  if (resource === "chats" && id && action === "effective-permissions" && method === "GET") {
    const chatKey = validate(scopeKey.refine((key) => key !== GLOBAL_SCOPE_KEY), id);
    const chat = requireChat(repos.settings.getChat(chatKey));
    const userId = validate(platformIdInput, query.get("userId") ?? "");
    const group = chat.chatType === "group";
    const isOwner = deps.owners.isOwner(chat.instanceId, userId);
    // The platform's word on whether this person administers the group; null when it gave none.
    let isAdmin: boolean | null = group ? null : false;
    if (group) {
      try {
        const member = await deps.port?.directory(chat.instanceId)?.getMember?.(chat.chatId, userId, AbortSignal.timeout(5000));
        if (member) isAdmin = member.status === "owner" || member.status === "admin";
      } catch { /* Left unverified: the view says so. */ }
    }
    const view = inspectPermissions(repos.acl, deps.owners, chatKey, { type: "user", instanceId: chat.instanceId, userId }, isAdmin);
    const rules = view.sources.flatMap((source) => source.kind === "rule" ? [source.rule] : []);
    const modWhole = view.effective.includes("mod");
    const modNamed = view.tools.mod ?? [];
    const moderates = !isOwner && (modWhole || modNamed.length > 0);
    return json({
      scopeKey: chatKey,
      userId,
      isOwner,
      isAdmin,
      verified: view.previewStatus === "complete",
      capabilities: view.effective,
      // The moderation tools within reach: every one of the capability, or the ones a limited rule names.
      modLimited: !modWhole && modNamed.length > 0,
      modTools: modWhole ? [...(deps.tools?.bundle("mod") ?? [])].sort() : modNamed,
      // Null: no bound. An owner has none; so has a moderator one of whose rules states none.
      modBounds: {
        maxMuteSec: moderates ? boundOf(rules, "mod", "mod_restrict", "maxMuteSec") : null,
        deleteWindowMin: moderates ? boundOf(rules, "mod", "mod_delete_batch", "deleteWindowMin") : null,
      },
      // What members may ask the bot to do to themselves here (groups only).
      selfService: {
        available: group,
        muteMaxSec: group ? chat.selfMuteMaxSec : 0,
        kick: group && chat.selfKick,
        deleteMaxMin: group ? chat.selfDeleteMaxMin : 0,
        remind: group && chat.selfRemind,
      },
      sourceSummary: view.sources.map((source) => source.kind === "owner" ? { kind: "owner" as const } : {
        kind: source.rule.subjectType === "user" ? "acl" as const : source.rule.subjectId === "chat_admin" ? "chat_admin" as const : "everyone" as const,
        scopeKey: source.rule.scopeKey,
        capabilities: source.rule.capabilities,
        limited: LIMITABLE_CAPABILITIES.some((capability) => source.rule.limits[capability] !== undefined),
      }),
    });
  }

  // The recall test of structured memory (W3-2): what a question brings back from one conversation and from the
  // owner's global rules, ranked as a turn ranks it by words (no embedding call is made here). It reads only that
  // scope and `global`, changes no use count, and masks registered secrets.
  if (resource === "chats" && id && action === "recall" && method === "GET") {
    const key = validate(scopeKey, id);
    if (key !== GLOBAL_SCOPE_KEY) requireChat(repos.settings.getChat(key));
    const q = validate(z.string().trim().min(1).max(200), query.get("q") ?? "");
    const max = validate(z.coerce.number().int().min(1).max(20), query.get("limit") ?? 8);
    const scopes = key === GLOBAL_SCOPE_KEY ? [key] : [key, GLOBAL_SCOPE_KEY];
    const hits = (await Promise.all(scopes.map((scope) => recallMemories(repos, { scopeKey: scope, query: q, limit: max, related: true }))))
      .flat()
      .sort((a, b) => b.score - a.score || b.memory.id - a.memory.id)
      .slice(0, max);
    return json({
      scopeKey: key,
      query: redact(q),
      mode: "lexical",
      hits: hits.map(({ memory, score, lexical }) => ({
        id: memory.id,
        scopeKey: memory.scopeKey,
        fact: redact(memory.fact),
        category: memory.category,
        pinned: memory.pinned,
        targetUserId: memory.targetUserId,
        confidence: memory.confidence,
        useCount: memory.useCount,
        score: Math.round(score * 1e6) / 1e6,
        lexical,
      })),
    });
  }

  // The question library of join verification (DU-93): counts and ages per language, never a question or an answer.
  if (resource === "verification" && id === "pool" && !action && method === "GET") {
    if (!deps.verifyPool) throw new ApiError(404, msg("api.verifyPool.unavailable"));
    return json({ libraries: deps.verifyPool.status() });
  }
  if (resource === "verification" && id === "pool" && !action && method === "POST") {
    const pool = deps.verifyPool;
    if (!pool) throw new ApiError(404, msg("api.verifyPool.unavailable"));
    const input = await read(req, z.strictObject({
      action: z.enum(["generate", "rotate"]),
      count: z.number().int().min(1).max(50),
      language: z.enum(LOCALES).optional(),
    }));
    const before = pool.status();
    if (!before[0]?.modelReady) throw new ApiError(409, msg("api.verifyPool.noModel"));
    const locale = input.language ?? defaultLocale();
    // Asked from the console: written on the installation's account, like the library's own top-ups.
    const library = before.find((item) => item.locale === locale);
    const base = Math.max(library?.target ?? 0, library?.size ?? 0);
    const result = input.action === "generate" ? pool.generate(locale, input.count) : pool.rotate(locale, input.count);
    return json({
      ok: true, action: input.action, language: locale, requested: input.count,
      addedTarget: input.action === "generate" ? Math.min(input.count, Math.max(0, result.target - base)) : 0,
      removed: "removed" in result ? result.removed : 0,
      size: result.size, target: result.target, pausedUntil: result.pausedUntil, libraries: pool.status(),
    });
  }

  // Join verification of one conversation (the console is the only place to change it).
  if (resource === "chats" && id && action === "verification" && method === "PUT") {
    const chatKey = validate(scopeKey.refine((key) => key !== GLOBAL_SCOPE_KEY), id);
    const input = await read(
      req,
      z.strictObject({
        enabled: z.boolean().optional(),
        timeoutSec: z.number().int().min(10).max(3600).optional(),
        profileCheckEnabled: z.boolean().optional(),
        spamReview: z.enum(SPAM_REVIEW_MODES).optional(),
      }),
    );
    if (input.spamReview !== undefined && parseScopeKey(chatKey)?.type !== "chat") throw new ApiError(400, msg("api.rules.groupOnly"));
    const patch = {
      ...(input.spamReview === undefined ? {} : { spamReview: input.spamReview }),
      ...(input.enabled === undefined ? {} : { verifyEnabled: input.enabled }),
      ...(input.timeoutSec === undefined ? {} : { verifyTimeoutSec: input.timeoutSec }),
      ...(input.profileCheckEnabled === undefined ? {} : { profileCheckEnabled: input.profileCheckEnabled }),
    };
    const saved = requireChat(repos.settings.updateChatConfig(chatKey, patch));
    return json(verificationView(chatKey, saved));
  }

  if (resource === "chats" && id && action === "verification" && method === "GET") {
    const chatKey = validate(scopeKey.refine((key) => key !== GLOBAL_SCOPE_KEY), id);
    return json(verificationView(chatKey, requireChat(repos.settings.getChat(chatKey))));
  }

  if (resource === "chats" && id && action === "purge" && method === "POST") {
    const chatKey = validate(scopeKey.refine((key) => key !== GLOBAL_SCOPE_KEY), id);
    const { confirmChatId, ...options } = await read(req, chatPurgeInput);
    const chat = found(repos.settings.getChat(chatKey));
    if (confirmChatId !== chat.chatId) throw new ApiError(400, msg("api.chats.confirmMismatch"));
    let liveMembership: boolean | undefined;
    const me = deps.port?.identity(chat.instanceId);
    const chatDirectory = deps.port?.directory(chat.instanceId);
    if (me && chatDirectory?.getMember) {
      try {
        const member = await chatDirectory.getMember(chat.chatId, me.id, AbortSignal.timeout(5_000));
        liveMembership = member !== null && ["owner", "admin", "member", "restricted"].includes(member.status);
      } catch {
        // An unavailable probe is never proof that the bot left.
      }
    }
    const current = found(repos.settings.getChat(chatKey));
    if ((liveMembership ?? current.isMember) ||
        (current.isMember && (current.updatedAt !== chat.updatedAt ||
          current.lastMessageAt !== chat.lastMessageAt || current.sessionUuid !== chat.sessionUuid))) {
      throw new ApiError(409, msg("api.chats.stillMember"), "CHAT_STILL_MEMBER");
    }
    const result = purgeDepartedChat(repos.db, chatKey, options);
    if (!result) throw new ApiError(409, msg("api.chats.hasJobs"), "CHAT_HAS_JOBS");
    for (const job of result.removedJobs) jobs.detachPurgedJob?.(job.id);
    if (result.deleted.chatRemoved) {
      deps.actions?.forgetScope(chatKey);
      deps.pluginScopes?.forgetScope(chatKey);
    }
    return json({ ok: true, deleted: result.deleted });
  }

  if (resource === "providers") {
    if ((!id && method === "POST") || (!action && method === "PUT")) {
      const body = await read(req, providerInput.partial());
      if (id && body.id && body.id !== id) throw new ApiError(400, msg("api.common.badId"));
      const providerId = validate(providerInput.shape.id, id ?? body.id);
      const existing = repos.providers.get(providerId);
      const defaults = method === "PUT" ? found(existing) : undefined;
      const input = validate(providerInput, { protocol: defaults?.protocol, baseUrl: defaults?.baseUrl, ...body, id: providerId });
      // The console only ever saw the address with the key masked out: sending that back unchanged keeps the stored one.
      if (existing && input.baseUrl !== existing.baseUrl && input.baseUrl === maskProvider(existing).baseUrl) input.baseUrl = existing.baseUrl;
      const apiKey = existing && input.apiKey === maskKey(existing.apiKey) ? existing.apiKey : input.apiKey ?? existing?.apiKey;
      if (!apiKey) throw new ApiError(400, msg("api.providers.keyRequired"));
      if (looksMasked(apiKey)) throw new ApiError(400, msg("api.common.invalidInput"), "INVALID_INPUT", "apiKey");
      const refs = input.apiKeyRefs;
      const invalidKeys = () => new ApiError(400, msg("api.common.invalidInput"), "INVALID_INPUT", "apiKeys");
      if (refs && refs.length !== input.apiKeys?.length) throw invalidKeys();
      const remaining = new Map((existing?.apiKeys ?? []).map((key) => [keyRef(input.id, key), key]));
      const restored = input.apiKeys?.map((entry, index) => {
        const ref = refs?.[index];
        if (!looksMasked(entry)) {
          if (ref) throw invalidKeys();
          return entry;
        }
        const candidates = [...remaining].filter(([, key]) => maskKey(key) === entry);
        // Legacy clients may round-trip all identical masks in order, never an ambiguous subset.
        if (!refs && candidates.length !== input.apiKeys!.slice(index).filter((mask) => mask === entry).length) throw invalidKeys();
        const match = refs ? candidates.find(([id]) => id === ref) : candidates[0];
        if (!match) throw invalidKeys();
        remaining.delete(match[0]);
        return match[1];
      });
      const apiKeys = restored && [...new Set(restored)].filter((key) => key !== apiKey);
      registerSecret(apiKey);
      for (const key of apiKeys ?? []) registerSecret(key);
      const extraHeaders = input.extraHeaders ?? existing?.extraHeaders ?? {};
      for (const value of Object.values(extraHeaders)) registerSecret(value);
      const saved = repos.providers.upsert({ ...input, apiKey, apiKeys, extraHeaders, enabled: input.enabled ?? existing?.enabled ?? true });
      llm.clearCooldown(saved.id);
      return json(maskProvider(saved));
    }
    if (id && !action && method === "DELETE") {
      found(repos.providers.get(id));
      const inUse = repos.providers.listSlots().filter((s) => s.providerId === id || s.fallbacks.some((ref) => ref.providerId === id)).map((s) => s.slot);
      if (inUse.length > 0) {
        throw new ApiError(409, msg("api.providers.inUse", { slots: joinList(locale, inUse) }));
      }
      repos.providers.delete(id);
      llm.clearCooldown(id);
      return json({ deleted: true });
    }
    if (id && action === "probe-endpoints" && method === "POST") {
      const provider = found(repos.providers.get(id));
      const signal = AbortSignal.any([req.signal, AbortSignal.timeout(15_000)]);
      const report = await probeProviderEndpoints(provider, fetch, signal).catch(() => {
        throw new ApiError(502, msg("api.providers.probeFailed"), "ENDPOINT_PROBE_FAILED");
      });
      const current = found(repos.providers.get(id));
      if (current.baseUrl !== provider.baseUrl || current.protocol !== provider.protocol) {
        throw new ApiError(409, msg("api.common.invalidInput"), "PROVIDER_CHANGED");
      }
      const view = endpointView(current);
      return json({ ...view, probed: report.caps, errors: report.errors, caps: view.endpointCaps, effective: view.effectiveEndpointCaps });
    }
    if (id && (modelTest || action === "test") && method === "POST") {
      const provider = found(repos.providers.get(id));
      const providerSnapshot: ProviderSnapshot = {
        updatedAt: provider.updatedAt, protocol: provider.protocol, baseUrl: provider.baseUrl,
      };
      const staleResult = <T extends Record<string, unknown>>(result: T): T | (T & { stale: true; reason: "provider_changed" }) =>
        providerSnapshotCurrent(repos, id, providerSnapshot) ? result : { ...result, stale: true, reason: "provider_changed" };
      let modelId: string;
      if (modelTest) {
        try { modelId = validate(name, decodeURIComponent(extra!)); }
        catch { throw new ApiError(400, msg("api.common.badId")); }
      } else modelId = (await read(req, z.object({ modelId: name }))).modelId;
      const { kind, mode, target } = modelProbe(repos, provider, modelId);
      if (mode === "none") throw new ApiError(400, msg("llm.media.noProbe", { slot: kind }));
      if (mode === "presence") {
        const started = performance.now();
        const signal = AbortSignal.any([req.signal, AbortSignal.timeout(PROBE_LISTING_TIMEOUT_MS)]);
        const result = provider.enabled ? await probeListing(llm, target, signal, locale) : { ids: null, error: t(locale, "api.fallback.providerDisabled") };
        const ok = result.ids?.has(modelId) ?? false;
        return json(staleResult({ ok, kind, mode, steps: [{ name: "presence", ok, latencyMs: Math.round(performance.now() - started),
          detail: ok ? undefined : result.error ?? t(locale, result.ids ? "api.providers.modelNotFound" : "api.providers.listUnsupported") }] }));
      }
      if (kind === "decision") {
        // A decision model is asked on the Decisions endpoint, with its own model: the live slot is not involved.
        const answer = await probeDecision(deps, provider, modelId, { timeoutMs: DECISION_PROBE_TIMEOUT_MS, signal: req.signal, locale, snapshot: providerSnapshot });
        if (answer.ok) llm.clearCooldown(id);
        return json(staleResult({ ok: answer.ok, kind, steps: [{ name: kind, ok: answer.ok, latencyMs: answer.latencyMs, ...(answer.detail ? { detail: redact(answer.detail).slice(0, 300) } : {}) }] }));
      }
      if (kind !== "chat" && deps.multimodal) {
        const started = performance.now();
        try {
          const { latencyMs } = await deps.multimodal.probe(kind, req.signal, { providerId: id, modelId });
          if (providerSnapshotCurrent(repos, id, providerSnapshot)) repos.providers.recordModelProbe(id, modelId, true);
          llm.clearCooldown(id);
          return json(staleResult({ ok: true, kind, steps: [{ name: kind, ok: true, latencyMs }] }));
        } catch (err) {
          if (!(err instanceof ToolError) && !(err instanceof LlmError)) throw err;
          if (MEDIA_PROBE_SLOTS.some((slot) => slot === kind) && !mediaProbeSkipped(err) && providerSnapshotCurrent(repos, id, providerSnapshot)) repos.providers.recordModelProbe(id, modelId, false);
          return json(staleResult({ ok: false, kind, steps: [{ name: kind, ok: false, latencyMs: Math.round(performance.now() - started), detail: redact(errorText(err, locale)).slice(0, 300) }] }));
        }
      }
      if (kind !== "chat") throw new ApiError(400, msg("llm.media.noProbe", { slot: kind }));
      const report = await llm.probe(id, modelId, { signal: req.signal });
      if (providerSnapshotCurrent(repos, id, providerSnapshot)) repos.providers.recordModelProbe(id, modelId, report.ok);
      if (report.ok) llm.clearCooldown(id);
      return json(staleResult({
        ok: report.ok,
        steps: report.steps.map(({ name: stepName, ok, latencyMs, detail }) => ({
          name: stepName,
          ok,
          latencyMs,
          detail: ok ? undefined : redact(detail).slice(0, 200),
        })),
      }));
    }
    // V24-3: several models of one listing saved in one request. Read from the listing, so a value the row already
    // states is kept; the row says where its values came from (`metaSource`).
    if (id && action === "models" && extra === "batch" && method === "POST") {
      const provider = found(repos.providers.get(id));
      const input = await read(req, modelBatchInput);
      const added: string[] = [];
      const updated: string[] = [];
      repos.db.transaction(() => {
        for (const item of input.models) {
          const existing = repos.providers.getModel(id, item.modelId);
          // The picker's label, else what the listing's own meta says. A kind nobody stated is left unset.
          const { kind: metaKind, ...stated } = item.meta ?? {};
          const kind = item.kind ?? metaKind ?? null;
          const meta: Partial<ModelMeta> = { ...stated, ...(kind ? { kind } : {}) };
          const contextWindow = item.contextWindow != null && item.contextWindow >= MIN_STORED_WINDOW ? item.contextWindow : undefined;
          const maxOutputTokens = item.maxOutputTokens ?? undefined;
          const source = item.metaSource ?? "provider";
          if (existing && source === "provider") {
            // Nothing was stated on the row before: everything it holds after this came from the listing.
            const blank = existing.supportsVision === null && existing.contextWindow === null && existing.maxOutputTokens === null
              && (Object.keys(EMPTY_MODEL_META) as (keyof ModelMeta)[]).every((key) => existing[key] === null);
            repos.providers.fillModelMeta(id, item.modelId, meta, "provider", { contextWindow: contextWindow ?? null, maxOutputTokens: maxOutputTokens ?? null });
            const current = repos.providers.getModel(id, item.modelId)!;
            const supportsVision = current.supportsVision ?? item.supportsVision ?? null;
            const displayName = item.displayName ?? current.displayName;
            if (blank || supportsVision !== current.supportsVision || displayName !== current.displayName) {
              repos.providers.upsertModel({ ...current, supportsVision, displayName, metaSource: blank ? "provider" : current.metaSource });
            }
            updated.push(item.modelId);
            continue;
          }
          repos.providers.upsertModel({
            providerId: id,
            modelId: item.modelId,
            displayName: item.displayName ?? existing?.displayName ?? "",
            protocol: existing?.protocol ?? null,
            baseUrl: existing?.baseUrl ?? null,
            supportsVision: item.supportsVision !== undefined ? item.supportsVision : (existing?.supportsVision ?? null),
            enabled: existing?.enabled ?? true,
            contextWindow,
            maxOutputTokens,
            ...meta,
            metaSource: source,
          });
          (existing ? updated : added).push(item.modelId);
        }
      })();
      llm.clearCooldown(id);
      const saved = input.models.flatMap((item) => {
        const row = repos.providers.getModel(id, item.modelId);
        return row ? [maskedModel(provider, row)] : [];
      });
      return json({ added, updated, saved });
    }
    // V24-3: several saved models removed in one request. A model a slot still names (as its model or a backup)
    // stays, and the answer says which slots hold it.
    if (id && action === "models" && extra === "batch" && method === "DELETE") {
      found(repos.providers.get(id));
      const { modelIds } = await read(req, modelIdsInput(MODEL_BATCH_MAX));
      const slots = repos.providers.listSlots();
      const deleted: string[] = [];
      const skippedInUse: Array<{ modelId: string; slots: string[] }> = [];
      repos.db.transaction(() => {
        for (const modelId of modelIds) {
          const users = slots
            .filter((slot) => [{ providerId: slot.providerId, modelId: slot.modelId }, ...slot.fallbacks].some((ref) => ref.providerId === id && ref.modelId === modelId))
            .map((slot) => slot.slot);
          if (users.length) skippedInUse.push({ modelId, slots: users });
          else if (repos.providers.deleteModel(id, modelId)) deleted.push(modelId);
        }
      })();
      if (deleted.length) llm.clearCooldown(id);
      return json({ deleted, skippedInUse });
    }
    // V24-3 (decision 2A): a health check of several models, three at a time. A text, embedding or decision model
    // gets one real request. A model whose test would generate or read media is only checked for presence (the
    // provider is on and lists it) unless the operator asked for the billed test too.
    if (id && action === "models" && extra === "probe-batch" && method === "POST") {
      const provider = found(repos.providers.get(id));
      const providerSnapshot: ProviderSnapshot = {
        updatedAt: provider.updatedAt, protocol: provider.protocol, baseUrl: provider.baseUrl,
      };
      const { modelIds, includeExpensive } = await read(req, modelIdsInput(PROBE_BATCH_MAX).extend({ includeExpensive: z.boolean().optional() }));
      const masked = (err: unknown) => redact(errorText(err, locale)).slice(0, 300);
      const deadline = Date.now() + PROBE_BATCH_DEADLINE_MS;
      const deadlineSignal = AbortSignal.timeout(PROBE_BATCH_DEADLINE_MS);
      // Validate the whole batch before starting any billed calls. Share a listing only for the same effective route.
      const tests = modelIds.map((modelId) => modelProbe(repos, provider, modelId));
      if (tests.some((test) => !test.saved)) throw new ApiError(400, msg("api.providers.modelNotFound"));
      const listings = new Map<string, ReturnType<typeof probeListing>>();
      const probeOne = async ({ modelId, kind, mode, target }: typeof tests[number]): Promise<BatchProbeResult> => {
        const finish = (result: BatchProbeResult): BatchProbeResult => providerSnapshotCurrent(repos, id, providerSnapshot)
          ? result : { ...result, stale: true, reason: "provider_changed" };
        if (mode === "none") return { modelId, kind, ok: false, mode: "unsupported", latencyMs: 0, reason: "unsupported_kind" };
        const started = performance.now();
        const took = () => Math.round(performance.now() - started);
        /** A test of this kind is billed for media, and the operator did not ask for it. */
        const billed = EXPENSIVE_KINDS.includes(kind) && !includeExpensive;
        /** No billed request: the provider is on and lists the model. */
        const presence = async (note?: BatchProbeResult["reason"]): Promise<BatchProbeResult> => {
          const answer = (ok: boolean, reason?: BatchProbeResult["reason"], detail?: string): BatchProbeResult => ({
            modelId, kind, ok, mode: "presence", latencyMs: took(),
            ...(billed ? { skippedExpensive: true as const } : {}), ...(reason ? { reason } : {}), ...(detail ? { detail } : {}),
          });
          if (!provider.enabled) return answer(false, "provider_disabled");
          const key = endpointKey(target, "models");
          let listing = listings.get(key);
          if (!listing) {
            const signal = AbortSignal.any([req.signal, deadlineSignal, AbortSignal.timeout(PROBE_LISTING_TIMEOUT_MS)]);
            listing = probeListing(llm, target, signal, locale);
            listings.set(key, listing);
          }
          const { ids, error } = await listing;
          if (error) return answer(false, "listing_failed", error);
          if (!ids) return answer(mode !== "presence", "unverified");
          return ids.has(modelId) ? answer(true, note) : answer(false, "not_listed");
        };
        const media = deps.multimodal ? MEDIA_PROBE_SLOTS.find((slot) => slot === kind) : undefined;
        const decision = kind === "decision";
        // No test of this kind exists here (music, video): its presence is what can be said.
        const untested = mode === "presence" || (!media && !decision && kind !== "chat");
        const left = Math.min(PROBE_BATCH_TIMEOUT_MS, deadline - Date.now());
        if (left <= 0) return { modelId, kind, ok: false, mode: billed || untested ? "presence" : "live", latencyMs: 0, reason: "timeout" };
        if (billed) return presence();
        if (untested) return presence("no_live_probe");
        const controller = new AbortController();
        const timeoutSignal = AbortSignal.timeout(left);
        const signal = AbortSignal.any([req.signal, deadlineSignal, timeoutSignal, controller.signal]);
        const timeout = new Promise<"timeout">((resolve) => {
          const finish = () => resolve("timeout");
          if (timeoutSignal.aborted || deadlineSignal.aborted || req.signal.aborted) finish();
          else {
            timeoutSignal.addEventListener("abort", finish, { once: true });
            deadlineSignal.addEventListener("abort", finish, { once: true });
            req.signal.addEventListener("abort", finish, { once: true });
          }
        });
        const live = (async (): Promise<BatchProbeResult> => {
          if (media) {
            const { latencyMs } = await deps.multimodal!.probe(media, signal, { providerId: id, modelId });
            return { modelId, kind, ok: true, mode: "live", latencyMs };
          }
          if (decision) {
            // A decision model answers on its own endpoint: a chat request says nothing about it.
            const answer = await probeDecision(deps, provider, modelId, {
              timeoutMs: Math.min(DECISION_PROBE_TIMEOUT_MS, left), signal, locale, snapshot: providerSnapshot,
            });
            return { modelId, kind, ok: answer.ok, mode: "live", latencyMs: answer.latencyMs, ...(answer.detail ? { detail: redact(answer.detail).slice(0, 300) } : {}) };
          }
          const report = await llm.probe(id, modelId, { timeoutMs: Math.min(20_000, left), signal });
          const failed = report.steps.find((step) => !step.ok);
          return {
            modelId, kind, ok: report.ok, mode: "live", latencyMs: report.steps.reduce((sum, step) => sum + (step.latencyMs || 0), 0),
            ...(!report.ok && failed?.detail ? { detail: redact(failed.detail).slice(0, 300) } : {}),
          };
        })();
        try {
          const result = await Promise.race([live, timeout]);
          if (result === "timeout") controller.abort();
          if (!decision && result !== "timeout" && providerSnapshotCurrent(repos, id, providerSnapshot)) repos.providers.recordModelProbe(id, modelId, result.ok);
          const final = result === "timeout" ? { modelId, kind, ok: false, mode: "live" as const, latencyMs: took(), reason: "timeout" as const } : result;
          return finish(final);
        } catch (err) {
          controller.abort();
          if (!decision && !mediaProbeSkipped(err) && providerSnapshotCurrent(repos, id, providerSnapshot)) repos.providers.recordModelProbe(id, modelId, false);
          return finish({ modelId, kind, ok: false, mode: "live", latencyMs: took(), detail: masked(err) });
        } finally {
          controller.abort();
          await live.catch(() => undefined);
        }
      };
      const results = new Array<BatchProbeResult>(modelIds.length);
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(PROBE_BATCH_CONCURRENCY, modelIds.length) }, async () => {
        for (let index = next++; index < modelIds.length; index = next++) results[index] = await probeOne(tests[index]!);
      }));
      if (results.some((result) => result.ok && result.mode === "live")) llm.clearCooldown(id);
      return json({ results });
    }
    if (id && action === "models" && extra === undefined) {
      const provider = found(repos.providers.get(id));
      if (method === "GET") {
        const currentProvider = () => {
          const current = found(repos.providers.get(id));
          if (current.baseUrl !== provider.baseUrl || current.protocol !== provider.protocol) {
            throw new ApiError(409, msg("api.common.invalidInput"), "PROVIDER_CHANGED");
          }
          return current;
        };
        /** One listed model, labelled for the picker. `visionStated`: the listing itself said whether it reads images. */
        const describe = (m: { id: string; type?: string | null; vision?: boolean | null; contextWindow?: number | null; maxOutputTokens?: number | null; meta?: Partial<ModelMeta> }) => {
          const { kind, kindKnown } = listedKind(provider, m.id, null, { type: m.type, kind: m.meta?.kind });
          const visionStated = typeof m.vision === "boolean";
          return {
            id: m.id,
            kind,
            kindKnown,
            // The listing's own word wins (`listedVision`). Without it only evidence counts (the catalog, or a name
            // that says so, for the kind this model is), never a provider's default: the picker shows the mark only
            // where it is true.
            supportsVision: modelCapabilities({ id: "", protocol: "" }, m.id, { kind }, m.vision).vision,
            visionStated,
            contextWindow: m.contextWindow ?? null,
            maxOutputTokens: m.maxOutputTokens ?? null,
            ...(m.meta && Object.keys(m.meta).length ? { meta: m.meta } : {}),
            // Grouped the way the gateway classifies a dated release (`modelSnapshotInfo`).
            ...modelSnapshotInfo(m.id),
          };
        };
        let upstream: Array<ReturnType<typeof describe>> = [];
        let upstreamError: string | undefined;
        /** Every id the provider listed, cut or not; null while no listing arrived. */
        let listedIds: Set<string> | null = null;
        let totalCount = 0;
        try {
          if (llm.listModelInfo) {
            const list = await llm.listModelInfo(provider, req.signal);
            upstream = list.slice(0, UPSTREAM_LIST_MAX).map(describe);
            totalCount = list.length;
            currentProvider();
            const listed = new Map(list.map((m) => [m.id, m]));
            listedIds = new Set(listed.keys());
            for (const row of repos.providers.listModels(id)) {
              const info = listed.get(row.modelId);
              if (info) repos.providers.fillModelMeta(id, row.modelId, info.meta ?? {}, "provider", info);
            }
          } else if (llm.listModels) {
            const ids = await llm.listModels(provider, req.signal);
            upstream = ids.slice(0, UPSTREAM_LIST_MAX).map((modelId) => describe({ id: modelId }));
            listedIds = new Set(ids);
            totalCount = ids.length;
          } else {
            upstreamError = t(locale, "api.providers.listUnsupported");
          }
        } catch (err) {
          if (err instanceof ApiError) throw err;
          upstreamError = redact(errorText(err, locale)).slice(0, 200);
        }
        const current = currentProvider();
        const rows = repos.providers.listModels(id);
        const truncated = totalCount > UPSTREAM_LIST_MAX;
        // Saved models the provider no longer lists. Only a whole listing can tell (an empty one is no listing at
        // all): nothing is removed here, the console asks the operator.
        const removedSaved = listedIds && totalCount > 0 && !upstreamError && !truncated
          ? rows.filter((row) => !listedIds!.has(row.modelId)).map((row) => row.modelId)
          : [];
        return json({
          saved: rows.map((m) => maskedModel(current, m)), upstream, totalCount, truncated, removedSaved,
          ...(upstreamError ? { upstreamError } : {}),
        });
      }
      if (method === "POST" || method === "PUT") {
        const input = await read(req, providerModelInput);
        const existing = repos.providers.getModel(id, input.modelId);
        if (existing?.baseUrl && input.baseUrl === maskedUrl(provider, existing.baseUrl)) input.baseUrl = existing.baseUrl;
        const saved = repos.providers.upsertModel({
          providerId: id,
          modelId: input.modelId,
          capabilities: input.capabilities,
          displayName: input.displayName ?? existing?.displayName ?? "",
          protocol: input.protocol !== undefined ? input.protocol : (existing?.protocol ?? null),
          baseUrl: input.baseUrl !== undefined ? input.baseUrl : (existing?.baseUrl ?? null),
          supportsVision: input.supportsVision !== undefined ? input.supportsVision : (existing?.supportsVision ?? null),
          enabled: input.enabled ?? existing?.enabled ?? true,
          contextWindow: input.contextWindow,
          maxOutputTokens: input.maxOutputTokens,
          supportsTools: input.supportsTools,
          supportsStreaming: input.supportsStreaming,
          supportsDocuments: input.supportsDocuments,
          supportsReasoning: input.supportsReasoning,
          supportsJsonSchema: input.supportsJsonSchema,
          nativeSearch: input.nativeSearch,
          priceIn: input.priceIn,
          priceOut: input.priceOut,
          priceCached: input.priceCached,
          kind: input.kind,
          pricePerMChars: input.pricePerMChars,
          metaSource: "manual",
        });
        llm.clearCooldown(id);
        return json(maskedModel(provider, saved));
      }
      if (method === "DELETE") {
        const { modelId } = await read(req, z.object({ modelId: name }));
        if (!repos.providers.deleteModel(id, modelId)) throw new ApiError(404, msg("api.providers.modelNotFound"));
        llm.clearCooldown(id);
        return json({ deleted: true });
      }
    }
  }

  if (resource === "slots") {
    if (!id && !action && method === "GET") return json({ slots: repos.providers.listSlots() });
    if (id && !action && method === "PUT") {
      const slot = validate(z.enum(MODEL_SLOTS), id);
      // Music and video have no token budget. Accept their zero default on a settings round trip.
      const schema = slot === "music" || slot === "video" ? generationSlotInput
        : slot === "decision" || multimodalSlot.safeParse(slot).success ? optionalSlotInput : slotInput;
      const input = await read(req, schema);
      found(repos.providers.get(input.providerId));
      for (const backup of input.fallbacks ?? []) found(repos.providers.get(backup.providerId));
      // DU-98: a slot takes only models of its kind (the model's stated kind, else its name). What the slot already
      // holds is not judged again, so a slot set up before kinds existed can still have its other settings changed.
      const current = repos.providers.getSlot(slot);
      const held = new Set(current ? [current, ...current.fallbacks].map((ref) => ref.providerId + "/" + ref.modelId) : []);
      for (const ref of [input, ...(input.fallbacks ?? [])]) if (!held.has(ref.providerId + "/" + ref.modelId)) assertKind(ref, slot, "providerId");
      const saved = repos.providers.assignSlot({ slot, ...SLOT_DEFAULTS[slot], ...input });
      llm.clearCooldown(input.providerId);
      return json(saved);
    }
    if (id && !action && method === "DELETE") {
      // Every slot but `chat` may be left empty: the optional ones switch their feature off, the text ones are
      // answered by their stand-in (`SLOT_FALLBACKS`).
      return json({ cleared: repos.providers.clearSlot(validate(z.enum(MODEL_SLOTS).exclude(["chat"]), id)) });
    }
    if (id && action === "test" && method === "POST" && deps.multimodal) {
      try {
        return json(await deps.multimodal.probe(validate(multimodalSlot, id), req.signal));
      } catch (err) {
        if (err instanceof ToolError) throw new ApiError(400, passOn(err));
        throw err;
      }
    }
  }

  // DU-42: a hint dismissed here stays hidden in every browser and after a restart, until it is restored.
  if (resource === "health-hints" && id === "restore" && !action && method === "POST") {
    const restored = restoreAllHints(repos.settings);
    return json({ restored, ...collectHealthHints(healthDeps(deps)) });
  }
  if (resource === "health-hints" && id && action === "dismiss" && (method === "POST" || method === "DELETE")) {
    if (!isHintId(id)) throw new ApiError(400, msg("api.common.badId"), "INVALID_HINT_ID", "id");
    const before = dismissedHints(repos.settings).has(id);
    if (method === "POST") dismissHint(repos.settings, id);
    else restoreHint(repos.settings, id);
    const changed = method === "POST" ? !before : before;
    return json({ id, dismissed: method === "POST", changed, ...collectHealthHints(healthDeps(deps)) });
  }

  if (resource === "llm" && id === "cooldowns" && action === "clear" && method === "POST") {
    const body = req.headers.get("content-length") && Number(req.headers.get("content-length")) > 0
      ? await read(req, z.strictObject({ providerId: name.optional() }))
      : {};
    const cleared = llm.clearCooldown(body.providerId);
    return json({ cleared, cooldowns: activeCooldowns(deps) });
  }

  if (resource === "llm" && id === "fallback") {
    const manager = deps.fallback;
    if (!manager?.pin || !manager.disable || !manager.setAuto || !manager.refresh) throw new ApiError(404, msg("api.common.pageNotFound"));
    if (!action && method === "PUT") {
      const input = await read(req, fallbackInput);
      if (input.mode === "manual" && input.chain) {
        // An ordered chain: models not pinned yet are probed; keeping, removing or reordering pinned ones is not.
        if (!manager.setChain) throw new ApiError(404, msg("api.common.pageNotFound"));
        if (new Set(input.chain.map((target) => target.providerId + "/" + target.modelId)).size !== input.chain.length) {
          throw new ApiError(400, msg("api.fallback.duplicate"), "INVALID_INPUT", "chain");
        }
        // The chain stands in for chat: only chat models; one already in the chain is not judged again (DU-98).
        const inChain = new Set(manager.status().backups.map((backup) => backup.providerId + "/" + backup.modelId));
        for (const target of input.chain) {
          const provider = found(repos.providers.get(target.providerId), msg("api.fallback.providerNotFound", { provider: target.providerId }));
          if (!provider.enabled) throw new ApiError(400, msg("api.fallback.providerOff", { provider: target.providerId }));
          if (!inChain.has(target.providerId + "/" + target.modelId)) assertKind(target, "chat", "chain");
        }
        const { failed } = await manager.setChain(input.chain);
        if (failed) {
          const step = failed.probe.steps.find((item) => !item.ok);
          const model = failed.providerId + "/" + failed.modelId;
          throw new ApiError(400, step?.detail
            ? msg("api.fallback.chainProbeFailedDetail", { model, detail: redact(step.detail).slice(0, 200) })
            : msg("api.fallback.chainProbeFailed", { model }));
        }
      } else if (input.mode === "manual") {
        if (!input.providerId || !input.modelId) throw new ApiError(400, msg("api.common.invalidInput"), "INVALID_INPUT", "modelId");
        const provider = found(repos.providers.get(input.providerId), msg("api.fallback.providerMissing"));
        if (!provider.enabled) throw new ApiError(400, msg("api.fallback.providerDisabled"));
        assertKind({ providerId: input.providerId, modelId: input.modelId }, "chat", "modelId");
        const { probe } = await manager.pin(input.providerId, input.modelId);
        if (probe && !probe.ok) {
          const failed = probe.steps.find((step) => !step.ok);
          throw new ApiError(400, failed?.detail
            ? msg("api.fallback.pinProbeFailedDetail", { detail: redact(failed.detail).slice(0, 200) })
            : msg("api.fallback.pinProbeFailed"));
        }
      } else if (input.mode === "off") manager.disable();
      else manager.setAuto(input.allowTraining);
      return json({ fallback: fallbackView(manager) });
    }
    if (action === "refresh" && method === "POST") {
      // Probing can take minutes: start it and let the console poll `refreshing`.
      void manager.refresh().catch((err) => log.warn("fallback refresh failed", { errorType: err instanceof Error ? err.name : "unknown" }));
      return json({ fallback: { ...fallbackView(manager), refreshing: true } });
    }
  }

  if (resource === "permissions" && !action) {
    if (!id && method === "GET") {
      if (query.has("subject") || query.has("scopeKey")) {
        const key = validate(scopeKey, query.get("scopeKey"));
        const subject = validate(permissionSubject, query.get("subject") ?? "");
        const { who } = aclSubject(key, subject, validate(instanceIdInput.optional(), query.get("instanceId") ?? undefined));
        const chat = parseScopeKey(key);
        let admin: boolean | null = null;
        if (who.type === "user" && chat?.type === "chat" && !deps.owners.isOwner(who.instanceId, who.userId)) {
          const directory = deps.port?.directory(chat.instanceId);
          try {
            const member = await directory?.getMember?.(chat.chatId, who.userId, AbortSignal.timeout(5000));
            if (member) admin = member.status === "owner" || member.status === "admin";
          } catch { /* The preview reports that the platform role could not be verified. */ }
        }
        return json(inspectPermissions(repos.acl, deps.owners, key, who, admin));
      }
      const directory = validate(z.enum(["users", "chats"]), query.get("directory") ?? "users");
      const offset = validate(z.coerce.number().int().nonnegative(), query.get("offset") ?? 0);
      const page = directory === "users"
        ? repos.acl.searchDirectory(query.get("q") ?? "", limit(), offset)
        : repos.settings.searchChats(query.get("q") ?? "", limit(), offset);
      return json({
        directory, ...page, presets, grantableCapabilities: GRANTABLE_CAPABILITIES, roles: ROLE_SUBJECTS,
        // What each capability includes, read from the tool registry, and which of them a rule may limit.
        capabilityTools: Object.fromEntries(GRANTABLE_CAPABILITIES.map((capability) => [capability, deps.tools?.bundle(capability) ?? []])),
        limitable: LIMITABLE_CAPABILITIES,
      });
    }
    const target = { scopeKey, subject: permissionSubject, subjectType: z.enum(["role", "user"]).optional(), instanceId: instanceIdInput.optional() };
    if (id === "grant" && method === "PUT") {
      const input = await read(req, z.union([z.strictObject({ ...target, preset: z.enum(["viewer", "moderator", "automation", "admin"]) }),
        z.strictObject({ ...target, capabilities, limits: ruleLimitsSchema.optional() })]));
      const { type, storedId, who } = aclSubject(input.scopeKey, input.subject, input.instanceId, input.subjectType);
      if (who.type === "user") {
        const mismatch = crossPlatformUserMismatch(repos, who.instanceId, who.userId);
        if (mismatch) throw new ApiError(400, msg("api.acl.crossPlatformUser", mismatch), "CROSS_PLATFORM_USER", "subject");
      }
      if ("preset" in input) return json(repos.acl.setRule(input.scopeKey, type, storedId, presets[input.preset], ADMIN_ACTOR));
      return json(repos.acl.setRule(input.scopeKey, type, storedId, input.capabilities, ADMIN_ACTOR, checkedLimits(deps, input.capabilities, input.limits)));
    }
    if (id === "revoke" && method === "DELETE") {
      const input = await read(req, z.strictObject({ ...target, capabilities: capabilities.optional() }));
      const { type, storedId } = aclSubject(input.scopeKey, input.subject, input.instanceId, input.subjectType);
      return json(repos.acl.revoke(input.scopeKey, type, storedId, input.capabilities));
    }
  }

  if (resource === "acl" && !id && (method === "PUT" || method === "DELETE")) {
    const input = await read(req, z.object({
      scopeKey,
      subject: permissionSubject, subjectType: z.enum(["role", "user"]).optional(),
      instanceId: instanceIdInput.optional(),
      capabilities: z.array(z.enum(GRANTABLE_CAPABILITIES)).min(1).optional(),
      limits: ruleLimitsSchema.optional(),
    }));
    const { type, storedId, who } = aclSubject(input.scopeKey, input.subject, input.instanceId, input.subjectType);
    if (method === "DELETE") return json(repos.acl.revoke(input.scopeKey, type, storedId, input.capabilities));
    if (who.type === "user") {
      const mismatch = crossPlatformUserMismatch(repos, who.instanceId, who.userId);
      if (mismatch) throw new ApiError(400, msg("api.acl.crossPlatformUser", mismatch), "CROSS_PLATFORM_USER", "subject");
    }
    const granted = validate(z.array(z.enum(GRANTABLE_CAPABILITIES)).min(1), input.capabilities);
    return json(repos.acl.grant(input.scopeKey, type, storedId, granted, ADMIN_ACTOR, checkedLimits(deps, granted, input.limits)));
  }

  if (resource === "memories" && id === "scopes" && !action && method === "GET") {
    // Profiles are listed under People (`/api/memories/people`), not among the conversations.
    return json({ scopes: repos.memories.scopeStats().filter((scope) => !isProfileScopeKey(scope.scopeKey)).map((scope) => ({
      ...scope,
      nightlyEligible: scope.scopeKey !== "global" && scope.unreviewed >= LLM_CONSOLIDATION_MIN,
    })) });
  }
  if (resource === "memories" && id === "consolidate" && !action && method === "POST") {
    const input = await read(req, z.strictObject({ scopeKey: scopeKey.refine(k => k !== "global").optional(),
      mode: z.enum(["deterministic", "full"]).default("deterministic") }));
    const run = available(deps.consolidation).start("manual", input.mode, input.scopeKey);
    if (!run) throw new ApiError(409, msg("api.memories.consolidationRunning"), "consolidation_running");
    return json(run, { status: 202 });
  }
  if (resource === "memories" && id === "consolidation" && action && method === "GET") {
    return json(found(available(deps.consolidation).get(action)));
  }

  if (resource === "memories" && !action) {
    if (!id && method === "POST") {
      const input = await read(req, memoryPatch.partial().extend({
        fact: memoryPatch.shape.fact,
        scopeKey: scopeKey.optional(),
        targetUserId: platformIdInput.nullable().optional(),
      }));
      return json(repos.memories.save({
        ...input, scopeKey: input.scopeKey ?? scope(), targetUserId: input.targetUserId ?? null, createdBy: ADMIN_ACTOR,
      }), { status: 201 });
    }
    if (id && (method === "PATCH" || method === "DELETE")) {
      const memoryId = validate(z.coerce.number().int().positive(), id);
      if (method === "PATCH") return json(found(repos.memories.update(scope(), memoryId, await read(req, memoryPatch.partial()))));
      if (!repos.memories.delete(scope(), memoryId)) throw new ApiError(404, msg("api.common.memoryNotFound"));
      return json({ deleted: true });
    }
  }

  if (resource === "summaries" && !id && (method === "PUT" || method === "DELETE")) {
    const summaries = available(repos.summaries);
    if (method === "DELETE") {
      if (!summaries.delete) throw new ApiError(503, msg("api.summaries.clearUnsupported"));
      const body = await read(req, z.object({ scopeKey, threadId: threadIdInput.default("") }));
      if (!summaries.delete(body.scopeKey, body.threadId)) throw new ApiError(404, msg("api.summaries.notFound"));
      return json({ deleted: true });
    }
    if (!summaries.get || !summaries.upsert) throw new ApiError(503, msg("api.summaries.readOnly"));
    const { updatedAt, ...body } = await read(req, z.object({
      scopeKey, threadId: threadIdInput, summary: z.string().trim().min(1).max(32_000),
      updatedAt: integer.optional(),
    }));
    const current = found(summaries.get(body.scopeKey, body.threadId));
    if (updatedAt !== undefined && updatedAt !== current.updatedAt) {
      throw new ApiError(409, msg("api.summaries.stale"));
    }
    return json(summaries.upsert({ ...body, lastMsgId: current.lastMsgId, msgCount: current.msgCount }));
  }

  if (resource === "jobs" && !id && method === "POST") {
    const create = available(jobs.create?.bind(jobs));
    const input = await read(req, z.object({
      playbookId: name,
      title: z.string().trim().min(1).max(40).optional(),
      cron: z.string().trim().min(1).max(100),
      targetScopeKey: scopeKey.refine((key) => key !== GLOBAL_SCOPE_KEY),
      params: jsonObject,
    }));
    const def = found(deps.playbooks.get(input.playbookId), msg("api.jobs.templateNotFound"));
    const chat = found(repos.settings.getChat(input.targetScopeKey), msg("api.common.chatUnknown"));
    try {
      if (inspectCron(input.cron, deps.timeZone ?? "UTC").minGapMs < MIN_CRON_GAP_MS) {
        throw new ApiError(400, msg("api.jobs.tooFrequent", { n: Math.round(MIN_CRON_GAP_MS / 60_000) }));
      }
    } catch (err) {
      if (err instanceof ScheduleError) throw new ApiError(400, passOn(err));
      throw err;
    }
    let params: Record<string, unknown>;
    try {
      params = validateTemplateParams(def, input.params, { isOwner: true, vault: secrets });
    } catch (err) {
      if (err instanceof TemplateError) throw new ApiError(400, passOn(err));
      throw err;
    }
    if (repos.jobs.countEnabled() >= MAX_JOBS_TOTAL) throw new ApiError(409, msg("api.jobs.limit", { n: MAX_JOBS_TOTAL }));
    const job = create({
      title: input.title ?? def.title,
      scopeKey: chat.scopeKey,
      jobKind: "playbook",
      playbookId: def.id,
      cronExpr: input.cron,
      runAt: null,
      instructionPrompt: "",
      allowedTools: [],
      params,
      createdBy: ADMIN_ACTOR,
    });
    return json(jobView(deps, job), { status: 201 });
  }

  if (resource === "jobs" && id && !action && method === "DELETE") {
    found(repos.jobs.get(id));
    const remove = available(jobs.remove?.bind(jobs));
    try {
      return json({ deleted: await remove(id) });
    } catch (err) {
      if (err instanceof CurfewLockedError) throw new ApiError(409, msg("api.jobs.curfewLocked"));
      throw err;
    }
  }

  if (resource === "jobs" && id && !action && method === "PATCH") {
    const input = await read(req, z.union([
      z.strictObject({ params: jsonObject }),
      // One edit of everything the console may change (DU-118f): an agent job's name and instruction (DU-94), where its
      // result is posted, where its failures are told and what every run must use (DU-108, DU-109, DU-114). Every
      // field is checked before anything is written, and all of it is written at once. Where it runs and its tool
      // list change only through a reviewed fix (`/repair`); the job still runs under its creator's permissions.
      z.strictObject({
        title: z.string().trim().min(1).max(40).optional(),
        instruction: z.string().trim().min(1).max(2000).optional(),
        deliveryScopeKey: scopeKey.refine((key) => key !== GLOBAL_SCOPE_KEY).nullable().optional(),
        failureScopeKey: z.union([scopeKey.refine((key) => key !== GLOBAL_SCOPE_KEY), z.literal(FAILURE_NOTICES_OFF)]).nullable().optional(),
        requires: z.array(z.strictObject({
          tool: z.string().trim().min(1).max(64),
          args: z.record(z.string(), z.union([z.string().max(1024), z.number(), z.boolean()])).optional(),
        })).max(MAX_JOB_REQUIREMENTS).optional(),
      }).refine((v) => Object.values(v).some((value) => value !== undefined)),
    ]));
    const job = found(repos.jobs.get(id));
    if (!("params" in input)) {
      const edit = input as {
        title?: string; instruction?: string; deliveryScopeKey?: string | null; failureScopeKey?: string | null; requires?: JobRequirement[];
      };
      const creatorIsOwner = deps.owners.isOwner(job.channelInstanceId, job.createdBy);
      const patch: JobPatch = {};
      if (edit.title !== undefined) patch.title = edit.title;
      if (edit.instruction !== undefined) {
        if (job.jobKind !== "agent") throw new ApiError(400, msg("api.jobs.instructionAgentOnly"));
        patch.instructionPrompt = edit.instruction;
      }
      if (edit.deliveryScopeKey !== undefined) {
        if (job.jobKind !== "agent") throw new ApiError(400, msg("api.jobs.agentOnly"));
        const key = edit.deliveryScopeKey === job.scopeKey ? null : edit.deliveryScopeKey;
        if (key !== null) {
          if (instanceIdOfScope(key) !== job.channelInstanceId) throw new ApiError(400, msg("api.jobs.deliveryOtherInstance"));
          if (!creatorIsOwner) throw new ApiError(400, msg("api.jobs.deliveryOwnerOnly"));
          found(repos.settings.getChat(key), msg("api.common.chatUnknown"));
        }
        patch.deliveryScopeKey = key;
      }
      if (edit.failureScopeKey !== undefined) {
        const key = edit.failureScopeKey;
        if (key !== null && key !== FAILURE_NOTICES_OFF) {
          const chat = found(repos.settings.getChat(key), msg("api.common.chatUnknown"));
          if (chat.instanceId !== job.channelInstanceId || chat.chatType === "channel") throw new ApiError(400, msg("api.jobs.failureTargetInvalid"));
          // A private chat is an owner's own: a failure notice carries what the run did.
          if (chat.chatType === "private" && !(deps.owners.dmScopes?.(job.channelInstanceId) ?? []).some((scope) => scope.key === key)) {
            throw new ApiError(400, msg("api.jobs.failureTargetInvalid"));
          }
          if (!creatorIsOwner && job.createdBy !== ADMIN_ACTOR) throw new ApiError(400, msg("api.jobs.deliveryOwnerOnly"));
        }
        patch.failureScopeKey = key;
      }
      if (edit.requires !== undefined) {
        if (job.jobKind !== "agent") throw new ApiError(400, msg("api.jobs.agentOnly"));
        // The console declares what a run must use; it gives a job no tool (that is a reviewed fix).
        const outside = [...new Set(edit.requires.map((req) => req.tool))].filter((tool) => !job.allowedTools.includes(tool));
        if (outside.length) throw new ApiError(400, msg("api.jobs.requireNotInJob", { tools: outside.join(", ") }));
        patch.requires = edit.requires;
      }
      const update = available(jobs.update?.bind(jobs));
      try {
        return json(jobView(deps, found(await update(id, patch))));
      } catch (err) {
        throw jobChangeError(err);
      }
    }
    const { params } = input;
    if (job.jobKind !== "playbook") throw new ApiError(400, msg("api.jobs.paramsTemplateOnly"));
    const def = deps.playbooks.get(job.playbookId ?? "");
    if (!def) throw new ApiError(409, msg("api.jobs.templateOff"), "TEMPLATE_UNAVAILABLE");
    try {
      const validated = validateTemplateParams(def, params, { isOwner: deps.owners.isOwner(job.channelInstanceId, job.createdBy), vault: secrets });
      const update = available(jobs.update?.bind(jobs));
      return json(jobView(deps, found(await update(id, { params: validated }))));
    } catch (err) {
      if (err instanceof TemplateError) throw new ApiError(400, passOn(err));
      throw err;
    }
  }

  // DU-111: every job read against what its creator holds now. Reads only; a fix is applied per job.
  if (resource === "jobs" && id === "review" && !action && (method === "GET" || method === "POST")) {
    const reviewer = available(deps.jobReview);
    const page = z.strictObject({
      after: z.string().regex(/^\d{1,15}:[a-zA-Z0-9_-]{1,128}$/).optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    });
    const input = validate(page, {
      ...Object.fromEntries(query),
      ...(method === "POST" ? await readOptional(req, page) : {}),
    });
    // Legacy GET checks every job. Paged callers explicitly opt into one bounded response.
    const paged = method === "POST" || input.after !== undefined || input.limit !== undefined;
    const size = input.limit ?? 200;
    const [time, key] = input.after?.split(":") ?? [];
    let after = key ? { createdAt: Number(time), id: key } : undefined;
    const reviews = [];
    for (;;) {
      const batch = repos.jobs.reviewPage(after, size + 1);
      for (const job of batch.slice(0, size)) reviews.push(await reviewer.review(job));
      if (batch.length <= size) return json({ reviews, hasMore: false, nextCursor: null });
      after = batch[size - 1]!;
      if (paged) return json({ reviews, hasMore: true, nextCursor: after.createdAt + ":" + after.id });
    }
  }

  if (resource === "jobs" && id && action) {
    const job = found(repos.jobs.get(id));
    if (action === "review" && method === "GET") return json(await available(deps.jobReview).review(job));
    if (action === "repair" && method === "POST") {
      const reviewer = available(deps.jobReview);
      const { fingerprint } = await read(req, z.object({ fingerprint: z.string().min(1).max(64) }));
      const update = available(jobs.update?.bind(jobs));
      try {
        const done = await reviewer.repair(id, fingerprint, (jobId, patch) => update(jobId, patch));
        return json({ job: jobView(deps, done.job), applied: done.proposal });
      } catch (err) {
        throw repairError(jobChangeError(err));
      }
    }
    if (action === "undo-repair" && method === "POST") {
      const reviewer = available(deps.jobReview);
      const update = available(jobs.update?.bind(jobs));
      try {
        return json({ job: jobView(deps, await reviewer.undo(id, (jobId, patch) => update(jobId, patch))) });
      } catch (err) {
        throw repairError(jobChangeError(err));
      }
    }
    if (action === "run" && method === "POST") {
      const opts = req.body ? await read(req, z.object({ dryRun: z.boolean().optional(), confirm: z.boolean().optional() })) : {};
      if (job.jobKind === "playbook" && !deps.playbooks.get(job.playbookId ?? "")) throw new ApiError(409, msg("api.jobs.templateOff"), "TEMPLATE_UNAVAILABLE");
      if (opts.dryRun) {
        if (!job.playbookId) throw new ApiError(400, msg("api.jobs.dryRunTemplateOnly"));
        return json(await available(deps.previewJob)(job, req.signal));
      }
      if (!job.enabled) throw new ApiError(409, msg("api.jobs.enableFirst"));
      // DU-110: a result that may already have arrived is not sent again without a person's word.
      if (mayHavePosted(repos.taskStates.lastRun(id)) && !("confirm" in opts && opts.confirm)) {
        throw new ApiError(409, msg("api.jobs.uncertainConfirm"), "RUN_UNCERTAIN");
      }
      // A run in progress would swallow this one (BUG-25): it is refused rather than acknowledged.
      if (jobs.isRunning?.(id)) throw new ApiError(409, msg("api.jobs.runBusy"), "RUN_BUSY");
      if (!jobs.runNow(id)) throw new ApiError(409, msg("api.jobs.cannotRun"));
      return json({ accepted: true }, { status: 202 });
    }
    if ((action === "toggle" || action === "reload") && method === "POST") {
      const { enabled } = await read(req, enabledPatch);
      // Switching a job on is held to the same limits as in chat (BUG-13); one that is on stays as it is. The job and
      // the counts are read after the body was, and nothing is awaited from this check to the switch.
      if (enabled) {
        const refusal = activationRefusal(repos.jobs, found(repos.jobs.get(id)), true);
        if (refusal?.code === "twin") throw new ApiError(409, msg("api.jobs.twinEnabled"), "JOB_LIMIT");
        if (refusal) throw new ApiError(409, msg("api.jobs.limit", { n: MAX_JOBS_TOTAL }), "JOB_LIMIT");
      }
      const saved = found(await jobs.setEnabled(id, enabled));
      // What switching it on did (DU-118c): a one-time job whose time passed runs at once, or is closed as missed.
      return json({ id: saved.id, enabled: saved.enabled, ...(saved.scheduling ? { scheduling: saved.scheduling } : {}) });
    }
    if (action === "state" && method === "GET") return json({ state: repos.taskStates.getState(id) });
    if (action === "state" && method === "DELETE") {
      if (jobs.isRunning?.(id)) throw new ApiError(409, msg("api.jobs.runBusy"), "RUN_BUSY");
      return json({ deleted: repos.taskStates.resetState(id) });
    }
    // Every run with what its model calls used (DU-94); calls are matched by the job's id and the run's time.
    if (action === "runs" && method === "GET") {
      const runs = repos.taskStates.listRuns(id, limit());
      // The tool record of each run (DU-112): names, counts and codes only.
      const audits = repos.toolAudits?.forTurns(runs.flatMap((run) => (run.turnId ? [run.turnId] : [])));
      return json({
        runs: runs.map((run) => ({
          ...run, spend: repos.usage.jobSpend(id, run.startedAt, run.finishedAt), audit: run.turnId ? audits?.get(run.turnId)?.audit ?? null : null,
        })),
      });
    }
  }

  if (resource === "secrets" && id && action === "prune" && method === "POST") {
    // Removes the consumers that no longer exist, decided here and now; nothing else of the secret changes. `refused`
    // names consumers the operator confirmed that exist but never get this kind of secret (OPS-03): each is removed
    // only when this service agrees it is refused. Both only take grants away.
    const { refused = [] } = await readIfSent(req, z.strictObject({ refused: z.array(z.string().min(1).max(200)).max(100).optional() }));
    if (!secrets.configured) throw new ApiError(503, msg("api.secrets.vaultUnavailable"));
    const secret = found(secrets.list().find((item) => item.name === id), msg("api.secrets.notFound"));
    const gone = consumerPresence(deps);
    const refuses = refused.length ? consumerRefusal(deps) : () => false;
    const dead = (consumer: string) => gone(consumer) || (refused.includes(consumer) && refuses(consumer, secret.kind));
    const removed = secret.allowedConsumers.filter(dead);
    // Bindings stay as they are: they only narrow where a consumer may send the secret, and dropping the last of them
    // would lift that restriction from the consumers that remain.
    if (removed.length === 0) return json({ removed, secret: { ...secret, missingConsumers: [] } });
    try {
      const saved = secrets.set({ name: secret.name, allowedConsumers: secret.allowedConsumers.filter((consumer) => !dead(consumer)) });
      return json({ removed, secret: { ...saved, missingConsumers: [] } });
    } catch (err) {
      if (err instanceof SecretVaultError) throw new ApiError(400, passOn(err));
      throw err;
    }
  }

  if (resource === "secrets" && !action) {
    if (id === "consumers" && method === "GET") return json(secretConsumers(deps));
    if (!id && method === "POST") {
      const input = await read(req, secretWriteSchema);
      if (!secrets.configured) throw new ApiError(503, msg("api.secrets.vaultUnavailable"));
      const existing = secrets.list().find((item) => item.name === input.name);
      const effectiveKind = input.kind ?? existing?.kind;
      const kindChanged = !existing || (input.kind !== undefined && input.kind !== existing.kind);
      const effectiveConsumers = input.allowedConsumers ?? existing?.allowedConsumers ?? [];
      const consumersToCheck = kindChanged
        ? effectiveConsumers
        : effectiveConsumers.filter((consumer) => !existing.allowedConsumers.includes(consumer));
      if (effectiveKind && consumersToCheck.length) {
        const refuses = consumerRefusal(deps);
        const bad = consumersToCheck.find((consumer) => refuses(consumer, effectiveKind));
        if (bad) {
          throw new ApiError(400, msg("api.vault.consumerKindRefused", { consumer: bad, kind: effectiveKind }), "CONSUMER_KIND_REFUSED", "allowedConsumers");
        }
      }
      try {
        return json(secrets.set(input), { status: 201 });
      } catch (err) {
        if (err instanceof SecretVaultError) throw new ApiError(400, passOn(err));
        throw err;
      }
    }
    if (id && method === "DELETE") {
      if (!secrets.delete(id)) throw new ApiError(404, msg("api.secrets.notFound"));
      return json({ deleted: true });
    }
  }

  throw new ApiError(404, msg("api.common.pageNotFound"));
}
