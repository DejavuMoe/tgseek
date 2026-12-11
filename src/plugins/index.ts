import type { Context } from "cordis";
import { PluginManager, type AnyPluginDefinition } from "../kernel/plugin-manager";
import type { Logger } from "../logger";
import { BUILTIN_PLUGINS } from "./builtin";

export { BUILTIN_PLUGINS } from "./builtin";
export { PluginEngine, type PluginCandidate, type PluginPackage, type PluginPreview, type PluginView } from "./engine";
export { PluginOperationError } from "./errors";
export { PluginBundleStore, registerHostVirtualModules } from "./esm-loader";
export { PluginHooks } from "./hooks";
export { createHistoryReader, createMemoryBridge, PluginLlmGateway, type PluginHost } from "./host";
export { PluginScopes } from "./scopes";
export { MarketplaceService, OFFICIAL_SOURCE } from "./marketplace";
export { diffPermissions, PluginApprovalError, permissionsHash, pluginManifestSchema, type PluginManifest } from "./permissions";
export { PluginWebhookRegistry } from "./webhooks";

/**
 * The plugin manager of a kernel: the plugins compiled into the core plus
 * `extra` (tests). Installed bundles are added by `PluginEngine.loadInstalled()`.
 */
export function createPluginManager(ctx: Context, log?: Logger, extra: readonly AnyPluginDefinition[] = []): PluginManager {
  return new PluginManager(ctx, [...BUILTIN_PLUGINS, ...extra], log);
}
