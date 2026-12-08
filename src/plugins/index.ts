import type { Context } from "cordis";
import { PluginManager, type AnyPluginDefinition } from "../kernel/plugin-manager";
import { EXTENSION_PLUGINS } from "../../plugins";
import type { Logger } from "../logger";
import { toPluginDefinition } from "../sdk/runtime";
import type { AnyExtensionPlugin } from "../sdk/types";
import { BUILTIN_PLUGINS } from "./builtin";

export { BUILTIN_PLUGINS } from "./builtin";
export {
  channelTelegram,
  pipelineSlot,
  TelegramChannelAdapter,
  TelegramChannelConfig,
  toInboundMessage,
  type TelegramRuntime,
} from "./channel-telegram";
export { webAdminPlugin, type WebAdminRuntime } from "./web-admin";

export function createPluginManager(
  ctx: Context,
  log?: Logger,
  extra: readonly AnyPluginDefinition[] = [],
  extensions: readonly AnyExtensionPlugin[] = EXTENSION_PLUGINS,
): PluginManager {
  const external = extensions.map(toPluginDefinition);
  return new PluginManager(ctx, [...external, ...BUILTIN_PLUGINS, ...extra], log);
}

export function initialPluginSettings(def: AnyPluginDefinition, rows: ReadonlyMap<string, { enabled: boolean; config: Record<string, unknown> }>) {
  const saved = rows.get(def.id);
  if (saved) return saved;
  const legacy = rows.get("playbooks-builtin");
  const template = ["github-watch", "http-json-watch"].includes(def.id) ? def.templateIds?.[0] : undefined;
  const excluded = legacy?.config.disabled;
  const enabled = legacy && template
    ? legacy.enabled && !(Array.isArray(excluded) && excluded.includes(template))
    : def.defaultEnabled;
  return { enabled, config: {} };
}
