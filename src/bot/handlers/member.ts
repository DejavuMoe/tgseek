import type { Bot } from "grammy";
import type { ChatMember } from "grammy/types";
import type { Repos } from "../../db/repo";
import type { Logger } from "../../logger";
import type { TaskTracker } from "../../util/tasks";
import type { TelegramActionPort } from "../action-port";
import { escapeHtml, mention } from "../format";
import type { AdminCache } from "../middlewares/auth";
import { displayNameOf } from "../middlewares/recorder";
import type { VerificationService } from "../verification";

export interface MemberHandlerDeps {
  repos: Repos;
  port: TelegramActionPort;
  admins: AdminCache;
  verification: VerificationService;
  tasks: TaskTracker;
  ownerId: number;
  log: Logger;
}

export function isInChat(m: ChatMember): boolean {
  return (
    m.status === "creator" ||
    m.status === "administrator" ||
    m.status === "member" ||
    (m.status === "restricted" && m.is_member)
  );
}

function isAdminStatus(m: ChatMember): boolean {
  return m.status === "creator" || m.status === "administrator";
}

/**
 * Join handling (§7.2): direct joins (mode A, `chat_member`) and join requests
 * (mode B, `chat_join_request`), plus admin-cache invalidation and owner
 * notices when the bot itself is added somewhere.
 */
export function registerMemberHandlers(bot: Bot, deps: MemberHandlerDeps): void {
  const { repos, admins, verification, tasks, log } = deps;
  const background = (fn: () => Promise<unknown>) =>
    tasks.spawn(fn, (err) => log.error("member handler task failed", { err }));

  bot.on("chat_member", async (ctx) => {
    const upd = ctx.chatMember;
    const chat = upd.chat;
    if (isAdminStatus(upd.old_chat_member) || isAdminStatus(upd.new_chat_member)) admins.invalidate(chat.id);
    if (chat.type !== "group" && chat.type !== "supergroup") return;
    repos.settings.ensureChat(chat.id, chat.type, chat.title ?? "", chat.username ?? null);

    const user = upd.new_chat_member.user;
    const joined = !isInChat(upd.old_chat_member) && isInChat(upd.new_chat_member);
    const left = isInChat(upd.old_chat_member) && !isInChat(upd.new_chat_member);
    if (left) {
      background(() => verification.cancelOnLeave(chat.id, user.id));
      return;
    }
    if (!joined || user.is_bot || user.id === deps.ownerId) return;
    // Approved join requests were already verified (by us or by a human admin).
    if (upd.via_join_request) return;
    // Members added directly by the owner or an admin skip verification.
    const actor = upd.from;
    if (actor.id !== user.id) {
      if (actor.id === deps.ownerId || (await admins.isAdmin(chat.id, actor.id))) return;
    }
    repos.acl.upsertUser({
      tgId: user.id,
      username: user.username ?? null,
      displayName: displayNameOf(user),
      isBot: user.is_bot,
      lastSeenChatId: chat.id,
    });
    background(() => verification.startMemberVerification({ id: chat.id, title: chat.title ?? "" }, user));
  });

  bot.on("chat_join_request", async (ctx) => {
    const req = ctx.chatJoinRequest;
    const chat = req.chat;
    repos.settings.ensureChat(chat.id, chat.type, chat.title ?? "", chat.username ?? null);
    if (req.from.is_bot) return;
    repos.acl.upsertUser({
      tgId: req.from.id,
      username: req.from.username ?? null,
      displayName: displayNameOf(req.from),
      isBot: false,
      lastSeenChatId: chat.id,
    });
    background(() =>
      verification.startJoinRequestVerification({ id: chat.id, title: chat.title ?? "" }, req.from, req.user_chat_id),
    );
  });

  bot.on("my_chat_member", async (ctx) => {
    const upd = ctx.myChatMember;
    const chat = upd.chat;
    if (chat.type === "private") return;
    admins.invalidate(chat.id);
    const added = !isInChat(upd.old_chat_member) && isInChat(upd.new_chat_member);
    const removed = isInChat(upd.old_chat_member) && !isInChat(upd.new_chat_member);
    // Keeps title and @username current so targets like "@channel" resolve locally (§7.6.1).
    if (isInChat(upd.new_chat_member)) repos.settings.ensureChat(chat.id, chat.type, chat.title ?? "", chat.username ?? null);
    else repos.settings.rememberChat({ chatId: chat.id, chatType: chat.type, title: chat.title ?? "", username: chat.username ?? null, isMember: false });
    log.info("bot membership changed", {
      chatId: chat.id,
      title: chat.title,
      from: upd.old_chat_member.status,
      to: upd.new_chat_member.status,
      by: upd.from.id,
    });
    if ((added || removed) && upd.from.id !== deps.ownerId) {
      const kind = chat.type === "channel" ? "频道" : "群组";
      const html = `🤖 我被 ${mention(upd.from.id, displayNameOf(upd.from))} ${added ? "加入了" : "移出了"}${kind}「<b>${escapeHtml(chat.title ?? "")}</b>」（chat_id: <code>${chat.id}</code>）。`;
      background(() => deps.port.sendHtml(deps.ownerId, html, { record: false }).catch(() => undefined));
    }
  });
}
