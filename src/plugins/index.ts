import type { Context } from "cordis";
import { PluginManager, type AnyPluginDefinition } from "../kernel/plugin-manager";
import type { Logger } from "../logger";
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

/** A `PluginManager` over the built-in manifest (plus `extra` definitions, e.g. in tests). */
export function createPluginManager(ctx: Context, log?: Logger, extra: readonly AnyPluginDefinition[] = []): PluginManager {
  return new PluginManager(ctx, [...BUILTIN_PLUGINS, ...extra], log);
}
