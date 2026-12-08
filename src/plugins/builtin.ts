import { channelTelegram } from "./channel-telegram";
import { webAdminPlugin } from "./web-admin";

export const BUILTIN_PLUGINS = [channelTelegram, webAdminPlugin] as const;
