import type { Context } from "cordis";
import { PluginManager, type AnyPluginDefinition } from "../kernel/plugin-manager";
import { EXTENSION_PLUGINS } from "../../plugins";
import type { Logger } from "../logger";
import { toPluginDefinition } from "../sdk/runtime";
import type { AnyExtensionPlugin } from "../sdk/types";
import { CORE_PLUGINS, WATCH_PROVIDERS } from "./builtin";

export { BUILTIN_PLUGINS } from "./builtin";
export {
  channelTelegram,
  pipelineSlot,
  TelegramChannelAdapter,
  TelegramChannelConfig,
  toInboundMessage,
  type TelegramRuntime,
} from "./channel-telegram";
export { WATCH_PROVIDERS } from "./builtin";
export { webAdminPlugin, type WebAdminRuntime } from "./web-admin";

export function createPluginManager(
  ctx: Context,
  log?: Logger,
  extra: readonly AnyPluginDefinition[] = [],
  extensions: readonly AnyExtensionPlugin[] = EXTENSION_PLUGINS,
  providers: readonly AnyPluginDefinition[] = WATCH_PROVIDERS,
): PluginManager {
  const external = extensions.map(toPluginDefinition);
  return new PluginManager(ctx, [...providers, ...external, ...CORE_PLUGINS, ...extra], log);
}

export function initialPluginSettings(def: AnyPluginDefinition, rows: ReadonlyMap<string, { enabled: boolean; config: Record<string, unknown> }>) {
  const saved = rows.get(def.id);
  if (saved) return saved;
  const legacy = rows.get("playbooks-builtin");
  const template = WATCH_PROVIDERS.find((provider) => provider.id === def.id)?.templateIds?.[0];
  const excluded = legacy?.config.disabled;
  const enabled = legacy && template
    ? legacy.enabled && !(Array.isArray(excluded) && excluded.includes(template))
    : def.defaultEnabled;
  return { enabled, config: {} };
}
