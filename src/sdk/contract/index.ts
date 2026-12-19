/**
 * `@tgseek/sdk`: what a plugin imports (docs/plugin-sdk.md).
 *
 * A plugin is an ESM bundle whose default export is `definePlugin({...})`. It
 * may import `@tgseek/sdk`, `cordis` and `zod`; inside the service all three
 * resolve to the host's own module instances, so the published package is what
 * a plugin compiles and tests against, never what it runs with. `z` is
 * re-exported so a plugin needs no dependency of its own.
 *
 * This folder is the contract: it imports nothing from the core, the host
 * module (`src/sdk/index.ts`) re-exports it, and the npm package is built from
 * it.
 */
import type { z as zod } from "zod";
import { PLUGIN_SCHEMA_VERSION, SDK_API_VERSION } from "./manifest";
import type { ChannelDriver, ChannelToolSpec, Plugin, PluginCommandSpec, PluginKbImporter, PluginPlaybookDefinition, PluginSpec, PluginToolSpec } from "./plugin";

export { z } from "zod";

// Channels: everything a driver implements or receives.
export { CHAT_ACTIONS, ChannelFormatError, ChannelToolResult, MAX_REACTION_CHARS, MAX_REACTIONS_PER_EVENT, OUTBOUND_MEDIA_KINDS, SERVICE_MESSAGE_KINDS } from "./channel";
export type {
  ButtonRows,
  ChannelCapabilities,
  ChannelChatInfo,
  ChannelCommand,
  ChannelDirectory,
  ChannelIdentity,
  ChannelMember,
  ChannelModeration,
  ChannelPort,
  ChannelUserProfile,
  ChatAction,
  InboundAction,
  InboundAttachment,
  InboundAttachmentKind,
  InboundEvent,
  InboundForward,
  InboundImage,
  InboundMemberEvent,
  InboundMessage,
  InboundReaction,
  InboundReplyTarget,
  InboundSender,
  InboundService,
  InboundSink,
  MessageButton,
  MessageKind,
  OutboundMedia,
  OutboundMediaKind,
  OutboundMessage,
  OutboundOptions,
  OutboundPoll,
  ServiceMessageKind,
  StoredAttachment,
} from "./channel";

// Read-only connectors and playbooks.
export type {
  AdvisoryLookupClient,
  AdvisoryLookupResult,
  AffectedPackage,
  CodeScanningAlertSummary,
  ConnectorResult,
  CoverageGap,
  DependabotAlertSummary,
  GhsaAdvisory,
  GitHubIssueSummary,
  GitHubNotification,
  GitHubReadOnlyClient,
  GitHubRepoSummary,
  KevEntry,
  KevLookup,
  NvdCve,
  OsvVulnerability,
  RepoFileResult,
  SecretScanningAlertSummary,
  SourceResult,
  SourceStatus,
} from "./connectors";
export { PlaybookAbortError, playbookToolRunner } from "./playbook";
export type {
  AnalysisMessage,
  AnalysisToolCall,
  AnalysisToolRunner,
  JsonSchemaTool,
  PlaybookCollectResult,
  PlaybookRender,
  PlaybookSecretRequirement,
  PlaybookSetup,
  PlaybookSetupField,
  PlaybookTool,
} from "./playbook";

export type { Capability, ChatType, Locale, PlatformId, ScopeType } from "./scope";
export { extractJsonObject, formatLocal, gapFromError, getJsonPath, isValidTimeZone, localDate, mdLink, mdText, SECRET_NAME_RE, sha256Hex } from "./helpers";
export {
  ConnectorHttpError,
  ConnectorTooLargeError,
  PluginBudgetError,
  PluginHttpError,
  PluginLlmError,
  PluginPermissionError,
  PluginScopeError,
  PluginStorageError,
  PluginToolError,
  ReadOnlyViolationError,
} from "./errors";
export type { PluginLlmErrorClass, PluginLlmErrorOptions } from "./errors";

// The manifest: what `plugin.json` holds and how permissions are compared.
export {
  COMMAND_NAME_RE,
  effectiveRisk,
  minimumRisk,
  needsConversationOptIn,
  normalizePermissions,
  PERMISSION_DOMAINS,
  permissionsHash,
  PLUGIN_CATEGORIES,
  PLUGIN_ALLOWED_BUILTINS,
  PLUGIN_BUNDLE_EXTERNALS,
  PLUGIN_ID_RE,
  PLUGIN_MAX_BUNDLE_BYTES,
  PLUGIN_MAX_MANIFEST_BYTES,
  PLUGIN_RISKS,
  PLUGIN_SCHEMA_VERSION,
  pluginManifestSchema,
  pluginPermissionsSchema,
  RESERVED_COMMANDS,
  RESERVED_PLUGIN_IDS,
  RESERVED_TOOL_PREFIXES,
  isValidPluginToolName,
  SDK_API_VERSION,
  SDK_MIN_CORE_VERSION,
  SDK_VERSION,
  TOOL_NAME_RE,
} from "./manifest";
export type { PermissionDomain, PluginCategory, PluginManifest, PluginPermissions, PluginRisk } from "./manifest";

export { BUTTONS_PER_ROW, PLUGIN_MEMORY_CATEGORIES, STORAGE_KEY_CHARS } from "./plugin";
export type {
  AnyChannelDriver,
  AnyKbImporter,
  AnyPlugin,
  ChannelActionLookup,
  ChannelAdapter,
  ChannelDriver,
  ChannelHttp,
  ChannelInboundDispatcher,
  ChannelInstanceContext,
  ChannelInteractionPort,
  ChannelMessagePort,
  ChannelProxyMode,
  ChannelSecrets,
  ChannelSocket,
  ChannelSocketHandlers,
  ChannelStreamPort,
  ChannelToolSpec,
  ChannelVerificationView,
  ChannelWebSocket,
  ChannelWebSocketOptions,
  LogFields,
  Plugin,
  PluginActionContext,
  PluginActionEvent,
  PluginApi,
  PluginButton,
  PluginCaller,
  PluginChat,
  PluginCommandContext,
  PluginCommandSpec,
  PluginConversations,
  PluginEventContext,
  PluginGoals,
  PluginHistory,
  PluginHttp,
  PluginHttpAuth,
  PluginHttpResponse,
  PluginJsonResponse,
  PluginKbDocument,
  PluginKbFetchContext,
  PluginKbFetchResult,
  PluginKbImporter,
  PluginLearning,
  PluginLearningSignal,
  PluginLlm,
  PluginLlmBudget,
  PluginLlmRequest,
  PluginLlmResult,
  PluginLogger,
  PluginMedia,
  PluginMemberEvent,
  PluginMemory,
  PluginMemoryCategory,
  PluginMemoryEntry,
  PluginMemorySave,
  PluginMemorySaveResult,
  PluginMessage,
  PluginNotify,
  PluginPlaybookContext as PlaybookContext,
  PluginPlaybookDefinition as PlaybookDefinition,
  PluginReactionEvent,
  PluginRequestOptions,
  PluginSearchProvider,
  PluginSearchQuery,
  PluginSearchResult,
  PluginWebSocket,
  PluginWebSocketOptions,
  PluginAudioFormat,
  PluginTtsRequest,
  PluginTtsResult,
  PluginTtsProvider,
  PluginSttRequest,
  PluginSttResult,
  PluginSttProvider,
  PluginImageRequest,
  PluginImageResult,
  PluginImageProvider,
  PluginSecrets,
  PluginSendOptions,
  PluginSkillSpec,
  PluginSpec,
  PluginStorage,
  PluginToolContext as ToolContext,
  PluginToolSpec as ToolSpec,
  PluginUser,
  PluginWebhookHandler,
} from "./plugin";

/** Plugins that went through this `definePlugin`: the loader accepts nothing else as a default export. */
const defined = new WeakSet<object>();

/** Declares a plugin. Export the result as the default export of the bundle entry. */
export function definePlugin<C = Record<string, never>>(spec: PluginSpec<C>): Plugin<C> {
  if (spec.schemaVersion !== undefined && spec.schemaVersion !== PLUGIN_SCHEMA_VERSION) {
    throw new Error(`definePlugin: unsupported schemaVersion ${String(spec.schemaVersion)} (this SDK is v${PLUGIN_SCHEMA_VERSION})`);
  }
  const plugin = Object.freeze({ ...spec, schemaVersion: PLUGIN_SCHEMA_VERSION, sdk: SDK_API_VERSION });
  defined.add(plugin);
  return plugin;
}

/** Whether `value` was produced by `definePlugin` of this very SDK instance. */
export function isPlugin(value: unknown): value is Plugin<unknown> {
  return typeof value === "object" && value !== null && defined.has(value);
}

/** Keeps the argument type of a tool inferred from its schema. */
export function defineTool<S extends zod.ZodObject>(spec: PluginToolSpec<S>): PluginToolSpec<S> {
  return spec;
}

/** Keeps the argument type of a channel instance's native tool inferred from its schema. */
export function defineChannelTool<S extends zod.ZodObject>(spec: ChannelToolSpec<S>): ChannelToolSpec<S> {
  return spec;
}

/** Keeps the param/state types of a playbook inferred. */
export function definePlaybook<P, S, C, A = undefined>(def: PluginPlaybookDefinition<P, S, C, A>): PluginPlaybookDefinition<P, S, C, A> {
  return def;
}

/** Keeps the instance config type of a channel driver inferred from its schema. */
export function defineChannelDriver<IC>(driver: ChannelDriver<IC>): ChannelDriver<IC> {
  return driver;
}

/** Keeps a slash command in one typed object. */
export function defineCommand(spec: PluginCommandSpec): PluginCommandSpec {
  return spec;
}

/** Keeps the source settings type of a knowledge-base importer inferred from its schema. */
export function defineKbImporter<S>(importer: PluginKbImporter<S>): PluginKbImporter<S> {
  return importer;
}
