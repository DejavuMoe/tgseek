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
export { playbooksBuiltin, PlaybooksBuiltinConfig } from "./playbooks";
export { webAdminPlugin, type WebAdminRuntime } from "./web-admin";

/**
 * A `PluginManager` over the built-in manifest, the extension plugins listed
 * in `plugins/index.ts` (mounted right after `playbooks-builtin`, before the
 * Telegram channel starts polling) and `extra` definitions (tests).
 */
export function createPluginManager(
  ctx: Context,
  log?: Logger,
  extra: readonly AnyPluginDefinition[] = [],
  extensions: readonly AnyExtensionPlugin[] = EXTENSION_PLUGINS,
): PluginManager {
  const external = extensions.map(toPluginDefinition);
  const manifest = BUILTIN_PLUGINS.flatMap((def) => (def.id === "playbooks-builtin" ? [def, ...external] : [def]));
  return new PluginManager(ctx, [...manifest, ...extra], log);
}
