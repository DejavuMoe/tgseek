import type { Bot } from "grammy";
import type { Logger } from "../../logger";
import type { TelegramActionPort } from "../action-port";
import type { VerificationService } from "../verification";

/** Routes inline-button callbacks; only verification buttons (`vf:*`) exist in Phase 1. */
export function registerCallbackHandlers(
  bot: Bot,
  deps: { verification: VerificationService; port: TelegramActionPort; log: Logger },
): void {
  bot.callbackQuery(/^vf:/, async (ctx) => {
    try {
      await deps.verification.handleAnswer({
        id: ctx.callbackQuery.id,
        fromId: ctx.from.id,
        data: ctx.callbackQuery.data,
      });
    } catch (err) {
      deps.log.error("verification callback failed", { err });
      await deps.port.answerCallback(ctx.callbackQuery.id, "处理失败，请稍后再试");
    }
  });

  bot.on("callback_query", async (ctx) => {
    await deps.port.answerCallback(ctx.callbackQuery.id);
  });
}
