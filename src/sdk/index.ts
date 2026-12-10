/**
 * `@tgseek/sdk` v2: what a plugin imports (docs/plugin-sdk.md).
 *
 * A plugin is an ESM bundle whose default export is `definePlugin({...})`. It
 * may import `@tgseek/sdk`, `cordis` and `zod`; the host resolves all three to
 * its own module instances, so `z` and `Context` here are the very objects the
 * core uses. `z` is re-exported so a plugin needs no dependency of its own.
 */
import type { z as zod } from "zod";
import {
  PLUGIN_SCHEMA_VERSION,
  SDK_API_VERSION,
  type ChannelDriver,
  type ChannelToolSpec,
  type Plugin,
  type PluginPlaybookDefinition,
  type PluginSpec,
  type PluginToolSpec,
} from "./types";

export { z } from "zod";

// Channels: everything a driver implements or receives.
export { ChannelFormatError } from "../channels/types";
export type {
  ButtonRows,
  ChannelCapabilities,
  ChannelChatInfo,
  ChannelDirectory,
  ChannelIdentity,
  ChannelMember,
  ChannelModeration,
  ChannelUserProfile,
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
  InboundSink,
  MessageButton,
  OutboundMedia,
  OutboundMediaKind,
  OutboundMessage,
  OutboundOptions,
  OutboundPoll,
} from "../channels/types";
export { MAX_REACTION_CHARS, MAX_REACTIONS_PER_EVENT, OUTBOUND_MEDIA_KINDS } from "../channels/types";
export type { MessageKind, StoredAttachment } from "../db/repo/messages";

// Read-only connectors and playbooks.
export { ConnectorHttpError, gapFromError, ReadOnlyViolationError } from "../connectors";
export type {
  AdvisoryLookupClient,
  CodeScanningAlertSummary,
  ConnectorResult,
  DependabotAlertSummary,
  GitHubIssueSummary,
  GitHubNotification,
  GitHubReadOnlyClient,
  GitHubRepoSummary,
  SecretScanningAlertSummary,
} from "../connectors";
export { PlaybookAbortError } from "../playbooks/types";
export type {
  CoverageGap,
  PlaybookCollectResult,
  PlaybookRender,
  PlaybookSecretRequirement,
  PlaybookSetup,
  PlaybookSetupField,
} from "../playbooks/types";
export { extractJsonObject, isValidTimeZone, mdLink, mdText, playbookToolRunner } from "../playbooks/util";

export type { Capability, ChatType, PlatformId, ScopeType } from "../scope";
export { SECRET_NAME_RE } from "../secrets/vault";
export { formatLocal, localDate } from "../util/time";
export { PluginPermissionError, PluginStorageError, PluginToolError } from "./errors";
export {
  PERMISSION_DOMAINS,
  PLUGIN_CATEGORIES,
  PLUGIN_RISKS,
  PLUGIN_SCHEMA_VERSION,
  SDK_API_VERSION,
  type AnyChannelDriver,
  type AnyPlugin,
  type ChannelAdapter,
  type ChannelDriver,
  type ChannelHttp,
  type ChannelWebSocket,
  type ChannelWebSocketOptions,
  type ChannelActionLookup,
  type ChannelInboundDispatcher,
  type ChannelInstanceContext,
  type ChannelVerificationView,
  type ChannelInteractionPort,
  type ChannelMessagePort,
  type ChannelProxyMode,
  type ChannelSecrets,
  type ChannelSocket,
  type ChannelSocketHandlers,
  type ChannelStreamPort,
  type ChannelToolSpec,
  type LogFields,
  type PermissionDomain,
  type Plugin,
  type PluginApi,
  type PluginCategory,
  type PluginGoals,
  type PluginHttp,
  type PluginHttpAuth,
  type PluginHttpResponse,
  type PluginJsonResponse,
  type PluginLogger,
  type PluginNotify,
  type PluginPermissions,
  type PluginPlaybookContext as PlaybookContext,
  type PluginPlaybookDefinition as PlaybookDefinition,
  type PluginRequestOptions,
  type PluginRisk,
  type PluginSecrets,
  type PluginSpec,
  type PluginStorage,
  type PluginToolContext as ToolContext,
  type PluginToolSpec as ToolSpec,
  type PluginWebhookHandler,
} from "./types";

/** Plugins that went through this host's `definePlugin`: the loader accepts nothing else as a default export. */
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

/** Stable digest for plugin snapshots across versions of the core. */
export function sha256Hex(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

/** Follows own JSON fields and numeric array indices. The empty path selects the root. */
export function getJsonPath(value: unknown, path: string): unknown {
  if (!path) return value;
  for (const key of path.split(".")) {
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
    if (Array.isArray(value) && !/^\d+$/.test(key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}
