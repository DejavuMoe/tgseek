/**
 * Static plugin manifest (§12.2.1): every plugin is compiled into the binary
 * and listed here; nothing is loaded at runtime.
 */
import type { AnyPluginDefinition } from "../kernel/plugin-manager";
import { channelTelegram } from "./channel-telegram";

export const BUILTIN_PLUGINS: readonly AnyPluginDefinition[] = Object.freeze([channelTelegram]);
