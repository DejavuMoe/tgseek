/**
 * Static plugin manifest (§12.2.1): every plugin is compiled into the binary
 * and listed here; nothing is loaded at runtime. Order matters for
 * `startDefaults()`: playbooks register before the Telegram channel starts
 * polling.
 */
import type { AnyPluginDefinition } from "../kernel/plugin-manager";
import { channelTelegram } from "./channel-telegram";
import { githubWatchPlugin } from "./github-watch";
import { httpJsonWatchPlugin } from "./http-json-watch";
import { webAdminPlugin } from "./web-admin";

export const WATCH_PROVIDERS: readonly AnyPluginDefinition[] = [githubWatchPlugin, httpJsonWatchPlugin];
export const CORE_PLUGINS = [channelTelegram, webAdminPlugin] as const;

export const BUILTIN_PLUGINS: readonly AnyPluginDefinition[] = Object.freeze([
  ...WATCH_PROVIDERS, ...CORE_PLUGINS,
]);
