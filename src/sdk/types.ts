/**
 * The plugin SDK types, as the core uses them. They are declared in
 * `src/sdk/contract/` (the folder the npm package is built from); this file
 * only gives the core its usual import path.
 */
export type { ChannelDirectory, ChannelUserProfile, InboundAttachment, OutboundMedia, OutboundPoll } from "./contract/channel";
export {
  PERMISSION_DOMAINS,
  PLUGIN_CATEGORIES,
  PLUGIN_RISKS,
  PLUGIN_SCHEMA_VERSION,
  SDK_API_VERSION,
  SDK_MIN_CORE_VERSION,
  SDK_VERSION,
} from "./contract/manifest";
export type { PermissionDomain, PluginCategory, PluginPermissions, PluginRisk } from "./contract/manifest";
export * from "./contract/plugin";
