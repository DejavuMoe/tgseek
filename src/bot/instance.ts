import { autoRetry } from "@grammyjs/auto-retry";
import { Bot } from "grammy";

/** Update types the bot subscribes to (§7.1). `chat_member` must be requested explicitly. */
export const ALLOWED_UPDATES = [
  "message",
  "edited_message",
  "channel_post",
  "edited_channel_post",
  "callback_query",
  "chat_member",
  "my_chat_member",
  "chat_join_request",
] as const;

export function createBot(token: string, apiRoot?: string): Bot {
  const bot = new Bot(token, apiRoot ? { client: { apiRoot } } : undefined);
  // Honour 429 retry_after (and transient 5xx/network errors) up to 3 times, waiting at most 30 s.
  bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 30 }));
  return bot;
}
