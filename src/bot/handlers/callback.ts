import type { Bot } from "grammy";
import type { ActionTokenStore } from "../../format/action-tokens";
import type { Logger } from "../../logger";
import { scopeForChat } from "../../scope";
import type { TelegramActionPort } from "../action-port";
import type { AuthService } from "../middlewares/auth";
import type { VerificationService } from "../verification";

/** Routes verification buttons and optional scoped action tokens. */
export function registerCallbackHandlers(
  bot: Bot,
  deps: {
    verification: VerificationService;
    port: TelegramActionPort;
    log: Logger;
    actions?: ActionTokenStore;
    auth?: Pick<AuthService, "capabilitiesFor"> & Partial<Pick<AuthService, "ownerId">>;
  },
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

  bot.callbackQuery(/^act:/, async (ctx) => {
    const { id, data } = ctx.callbackQuery;
    const fromId = ctx.from.id;
    const { actions, auth, port, log } = deps;
    const action = actions?.get(data);
    const chat = ctx.callbackQuery.message?.chat;
    const scope = chat ? scopeForChat(chat) : undefined;
    if (!action || !scope || !auth) {
      await port.answerCallback(id, "操作已失效", true);
      return;
    }
    const deny = () => port.answerCallback(id, "你没有权限执行此操作", true);
    if (action.scopeKey !== scope.key || (chat?.type === "private" && chat.id !== fromId) ||
        (action.allowedUserId !== undefined && action.allowedUserId !== fromId)) {
      await deny();
      return;
    }
    try {
      const required = action.requiredCaps;
      const authorized = required === "owner"
        ? auth.ownerId === fromId
        : await auth.capabilitiesFor(fromId, scope).then((caps) => required.every((cap) => caps.has(cap)));
      if (!authorized) {
        await deny();
        return;
      }
      if (actions?.get(data) !== action) {
        await port.answerCallback(id, "操作已失效", true);
        return;
      }
      await action.run(scope, fromId);
      await port.answerCallback(id);
    } catch (err) {
      log.error("action callback failed", { kind: action.kind, err });
      await port.answerCallback(id, "处理失败，请稍后再试", true);
    }
  });

  bot.on("callback_query", async (ctx) => {
    await deps.port.answerCallback(ctx.callbackQuery.id);
  });
}
