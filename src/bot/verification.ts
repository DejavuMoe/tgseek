import type { ChatPermissions, InlineKeyboardMarkup, User } from "grammy/types";
import type { Repos } from "../db/repo";
import type { PendingVerification } from "../db/repo/verifications";
import type { Logger } from "../logger";
import type { TelegramActionPort } from "./action-port";
import { escapeHtml, mention } from "./format";
import { displayNameOf } from "./middlewares/recorder";
import type { VerifyPool, VerifyQuestion } from "./verify-pool";

export const DEFAULT_ATTEMPTS = 2;
const CALLBACK_PREFIX = "vf";

export const MUTED: ChatPermissions = {
  can_send_messages: false,
  can_send_audios: false,
  can_send_documents: false,
  can_send_photos: false,
  can_send_videos: false,
  can_send_video_notes: false,
  can_send_voice_notes: false,
  can_send_polls: false,
  can_send_other_messages: false,
  can_add_web_page_previews: false,
  can_react_to_messages: false,
  can_invite_users: false,
  can_change_info: false,
  can_pin_messages: false,
  can_manage_topics: false,
};

/** Used when the group has no explicit default permissions. */
export const BASIC_MEMBER: ChatPermissions = {
  can_send_messages: true,
  can_send_audios: true,
  can_send_documents: true,
  can_send_photos: true,
  can_send_videos: true,
  can_send_video_notes: true,
  can_send_voice_notes: true,
  can_send_polls: true,
  can_send_other_messages: true,
  can_add_web_page_previews: true,
  can_react_to_messages: true,
};

export function encodeCallback(chatId: number, userId: number, optionIdx: number): string {
  return `${CALLBACK_PREFIX}:${chatId}:${userId}:${optionIdx}`;
}

export function decodeCallback(data: string): { chatId: number; userId: number; optionIdx: number } | null {
  const m = /^vf:(-?\d+):(\d+):([0-3])$/.exec(data);
  if (!m) return null;
  return { chatId: Number(m[1]), userId: Number(m[2]), optionIdx: Number(m[3]) };
}

function keyboard(chatId: number, userId: number, q: VerifyQuestion): InlineKeyboardMarkup {
  const buttons = q.options.map((text, i) => ({
    text: text.length > 30 ? `${text.slice(0, 29)}…` : text,
    callback_data: encodeCallback(chatId, userId, i),
  }));
  return { inline_keyboard: [buttons.slice(0, 2), buttons.slice(2, 4)] };
}

export interface CallbackInput {
  id: string;
  fromId: number;
  data: string;
}

/**
 * Both verification modes (§7.2): restrict-then-quiz for direct joins and
 * private-chat quiz for join requests. Every terminal path first `claim`s the
 * pending row, so a click, the timeout sweep and a manual pass can race safely.
 */
export class VerificationService {
  constructor(
    private readonly repos: Repos,
    private readonly port: TelegramActionPort,
    private readonly pool: VerifyPool,
    private readonly log: Logger,
  ) {}

  /** Mode A: member joined directly. */
  async startMemberVerification(chat: { id: number; title: string }, user: User): Promise<void> {
    const cfg = this.repos.settings.getChat(chat.id);
    if (!cfg?.verifyEnabled) return;
    try {
      await this.port.restrict(chat.id, user.id, MUTED);
    } catch (err) {
      this.log.warn("cannot restrict new member; verification skipped (bot lacks admin rights?)", {
        chatId: chat.id,
        userId: user.id,
        err,
      });
      return;
    }
    const q = this.pool.take();
    const text =
      `👋 欢迎 ${mention(user.id, displayNameOf(user))}！为防止广告机器人，请在 <b>${cfg.verifyTimeoutSec} 秒</b>内` +
      `点击正确答案完成验证（共 ${DEFAULT_ATTEMPTS} 次机会）：\n\n<b>${escapeHtml(q.question)}</b>`;
    try {
      const [msgId] = await this.port.sendHtml(chat.id, text, {
        replyMarkup: keyboard(chat.id, user.id, q),
        record: false,
        linkPreview: { is_disabled: true },
      });
      if (msgId === undefined) throw new Error("no message id returned");
      this.repos.verifications.put({
        chatId: chat.id,
        userId: user.id,
        mode: "member",
        promptChatId: chat.id,
        promptMsgId: msgId,
        correctIdx: q.answerIndex,
        attemptsLeft: DEFAULT_ATTEMPTS,
        expiresAt: Date.now() + cfg.verifyTimeoutSec * 1000,
      });
      this.log.info("member verification started", { chatId: chat.id, userId: user.id, source: q.source });
    } catch (err) {
      this.log.error("failed to post verification question; lifting restriction", { chatId: chat.id, userId: user.id, err });
      await this.restoreMember(chat.id, user.id);
    }
  }

  /** Mode B: join request, quiz delivered in a private chat with the applicant. */
  async startJoinRequestVerification(chat: { id: number; title: string }, user: User, userChatId: number): Promise<void> {
    const cfg = this.repos.settings.getChat(chat.id);
    if (!cfg?.verifyEnabled) return;
    const q = this.pool.take();
    const text =
      `你好，${escapeHtml(displayNameOf(user))}！你申请加入「<b>${escapeHtml(chat.title)}</b>」。\n` +
      `请在 <b>${cfg.verifyTimeoutSec} 秒</b>内点击正确答案完成入群验证（共 ${DEFAULT_ATTEMPTS} 次机会）：\n\n` +
      `<b>${escapeHtml(q.question)}</b>`;
    try {
      const [msgId] = await this.port.sendHtml(userChatId, text, {
        replyMarkup: keyboard(chat.id, user.id, q),
        record: false,
      });
      if (msgId === undefined) throw new Error("no message id returned");
      this.repos.verifications.put({
        chatId: chat.id,
        userId: user.id,
        mode: "join_request",
        promptChatId: userChatId,
        promptMsgId: msgId,
        correctIdx: q.answerIndex,
        attemptsLeft: DEFAULT_ATTEMPTS,
        expiresAt: Date.now() + cfg.verifyTimeoutSec * 1000,
      });
      this.log.info("join request verification started", { chatId: chat.id, userId: user.id, source: q.source });
    } catch (err) {
      // Leave the request pending for human admins rather than silently declining.
      this.log.warn("cannot message join-request applicant; leaving request to admins", {
        chatId: chat.id,
        userId: user.id,
        err,
      });
    }
  }

  async handleAnswer(cb: CallbackInput): Promise<void> {
    const parsed = decodeCallback(cb.data);
    if (!parsed) {
      await this.port.answerCallback(cb.id, "无效的按钮");
      return;
    }
    const pending = this.repos.verifications.get(parsed.chatId, parsed.userId);
    if (!pending) {
      await this.port.answerCallback(cb.id, "这条验证已失效");
      return;
    }
    if (cb.fromId !== parsed.userId) {
      await this.port.answerCallback(cb.id, "这不是你的入群验证题");
      return;
    }
    if (parsed.optionIdx === pending.correctIdx) {
      const claimed = this.repos.verifications.claim(parsed.chatId, parsed.userId);
      if (!claimed) {
        await this.port.answerCallback(cb.id, "这条验证已失效");
        return;
      }
      await this.port.answerCallback(cb.id, "✅ 验证通过，欢迎！");
      await this.succeed(claimed);
      return;
    }
    const left = this.repos.verifications.consumeAttempt(parsed.chatId, parsed.userId);
    if (left === null) {
      await this.port.answerCallback(cb.id, "这条验证已失效");
      return;
    }
    if (left > 0) {
      await this.port.answerCallback(cb.id, `❌ 答错了，还剩 ${left} 次机会`, true);
      return;
    }
    const claimed = this.repos.verifications.claim(parsed.chatId, parsed.userId);
    await this.port.answerCallback(cb.id, "❌ 验证未通过", true);
    if (claimed) await this.fail(claimed, "wrong");
  }

  /** `mod_pass_verify`: let a pending member in without answering. */
  async passManually(chatId: number, userId: number): Promise<boolean> {
    const claimed = this.repos.verifications.claim(chatId, userId);
    if (!claimed) return false;
    await this.succeed(claimed);
    return true;
  }

  /** Called by the scheduler every 10 s. Returns how many verifications timed out. */
  async expireDue(now = Date.now()): Promise<number> {
    let n = 0;
    for (const p of this.repos.verifications.listExpired(now)) {
      const claimed = this.repos.verifications.claim(p.chatId, p.userId);
      if (!claimed) continue;
      n++;
      await this.fail(claimed, "timeout");
    }
    return n;
  }

  /** The member left on their own before answering: just clean up the prompt. */
  async cancelOnLeave(chatId: number, userId: number): Promise<void> {
    const claimed = this.repos.verifications.claim(chatId, userId);
    if (claimed?.mode === "member") await this.port.deleteMessage(claimed.promptChatId, claimed.promptMsgId);
  }

  private async succeed(p: PendingVerification): Promise<void> {
    if (p.mode === "member") {
      await this.restoreMember(p.chatId, p.userId);
      await this.port.deleteMessage(p.promptChatId, p.promptMsgId);
    } else {
      const title = this.repos.settings.getChat(p.chatId)?.title ?? "群组";
      try {
        await this.port.approveJoinRequest(p.chatId, p.userId);
        await this.safeEdit(p, `✅ 验证通过，已批准你加入「<b>${escapeHtml(title)}</b>」。`);
      } catch (err) {
        this.log.warn("approveChatJoinRequest failed", { chatId: p.chatId, userId: p.userId, err });
        await this.safeEdit(p, "⚠️ 验证通过，但入群申请已失效或已被处理，请重新申请。");
      }
    }
    this.log.info("verification passed", { chatId: p.chatId, userId: p.userId, mode: p.mode });
  }

  private async fail(p: PendingVerification, reason: "wrong" | "timeout"): Promise<void> {
    const why = reason === "timeout" ? "超时" : "答错次数过多";
    if (p.mode === "member") {
      try {
        await this.port.softKick(p.chatId, p.userId);
      } catch (err) {
        this.log.warn("soft kick failed", { chatId: p.chatId, userId: p.userId, err });
      }
      await this.port.deleteMessage(p.promptChatId, p.promptMsgId);
    } else {
      try {
        await this.port.declineJoinRequest(p.chatId, p.userId);
      } catch (err) {
        this.log.warn("declineChatJoinRequest failed", { chatId: p.chatId, userId: p.userId, err });
      }
      await this.safeEdit(p, `❌ 验证未通过（${why}），入群申请已被拒绝。你可以稍后重新申请。`);
    }
    this.log.info("verification failed", { chatId: p.chatId, userId: p.userId, mode: p.mode, reason });
  }

  private async restoreMember(chatId: number, userId: number): Promise<void> {
    let perms: ChatPermissions = BASIC_MEMBER;
    try {
      perms = (await this.port.getChat(chatId)).permissions ?? BASIC_MEMBER;
    } catch (err) {
      this.log.warn("getChat failed while restoring permissions; using basic member permissions", { chatId, err });
    }
    try {
      await this.port.restrict(chatId, userId, perms);
    } catch (err) {
      this.log.error("failed to restore member permissions", { chatId, userId, err });
    }
  }

  private async safeEdit(p: PendingVerification, html: string): Promise<void> {
    try {
      await this.port.editHtml(p.promptChatId, p.promptMsgId, html, { replyMarkup: { inline_keyboard: [] } });
    } catch (err) {
      this.log.debug("editing verification prompt failed", { err });
    }
  }
}
