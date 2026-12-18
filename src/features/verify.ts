import type { ActionPort } from "../channels/action-port";
import type { ButtonRows } from "../channels/types";
import type { Repos } from "../db/repo";
import type { PendingVerification } from "../db/repo/verifications";
import { escapeHtml, mention } from "../format/html";
import { chatLocale, defaultLocale, t, type Key, type Locale, type Params } from "../i18n";
import type { Logger } from "../logger";
import { PROFILE_SPAM_THRESHOLD, type ProfileInspector } from "./profile-inspect";
import { isValidRawId, scopeKeyOf } from "../scope";
import { optionLabel, type VerifyPool, type VerifyQuestion } from "./verify-pool";

export const DEFAULT_ATTEMPTS = 2;
const ACTION_PREFIX = "vf";

/** A group (or channel) that verifies its newcomers. */
export interface VerifyChat {
  instanceId: string;
  chatId: string;
  /** Join requests also exist for channels; everything else is a group. */
  chatType?: "group" | "channel";
  title: string;
}

export interface VerifyUser {
  id: string;
  name: string;
}

/** Button payload: `vf:<chatId>:<userId>:<option>`. Raw ids never contain `:`. */
export function encodeVerifyAction(chatId: string, userId: string, optionIdx: number): string {
  return `${ACTION_PREFIX}:${chatId}:${userId}:${optionIdx}`;
}

export function decodeVerifyAction(data: string): { chatId: string; userId: string; optionIdx: number } | null {
  const parts = data.split(":");
  if (parts.length !== 4 || parts[0] !== ACTION_PREFIX) return null;
  const [, chatId, userId, option] = parts as [string, string, string, string];
  if (!isValidRawId(chatId) || !isValidRawId(userId) || !/^[0-3]$/.test(option)) return null;
  return { chatId, userId, optionIdx: Number(option) };
}

function buttons(chatId: string, userId: string, q: VerifyQuestion): ButtonRows {
  const row = q.options.map((text, i) => ({
    text: optionLabel(text),
    data: encodeVerifyAction(chatId, userId, i),
  }));
  return [row.slice(0, 2), row.slice(2, 4)];
}

export interface VerifyActionInput {
  instanceId: string;
  /** Id for `ActionPort.answerAction`. */
  actionId: string;
  fromId: string;
  data: string;
}

/**
 * Join verification on any channel that can moderate. Two modes:
 * mute-then-quiz for direct joins, and a private quiz for join requests.
 * Every terminal path first `claim`s the pending row, so a click, the timeout
 * sweep and a manual pass can race safely.
 */
export class VerificationService {
  constructor(
    private readonly repos: Pick<Repos, "settings" | "verifications">,
    private readonly port: ActionPort,
    private readonly pool: Pick<VerifyPool, "take">,
    private readonly log: Logger,
    /** Profile / avatar anti-spam check, run before the quiz when a chat enables `profileCheckEnabled`. */
    private readonly profiles?: Pick<ProfileInspector, "inspect">,
  ) {}

  /** Told when a member who joined directly passed the quiz (by answering it or by a manual pass). Must not throw. */
  onMemberPassed: ((scopeKey: string, userId: string) => void) | null = null;

  private groupKey(chat: Pick<VerifyChat, "instanceId" | "chatId" | "chatType">): string {
    return scopeKeyOf(chat.instanceId, chat.chatType === "channel" ? "channel" : "chat", chat.chatId);
  }

  /** The conversation that holds the quiz message. */
  private promptKey(p: PendingVerification): string {
    return p.mode === "member" ? p.scopeKey : scopeKeyOf(p.promptRef.instanceId, "dm", p.promptRef.chatId);
  }

  /**
   * The language of the quiz: the group's. A join request is answered in the
   * applicant's direct chat, which keeps its own locale when it has one.
   */
  private localeFor(groupKey: string, dmKey?: string): Locale {
    return (dmKey ? this.repos.settings.getChat(dmKey)?.locale : null) ?? chatLocale(this.repos.settings, groupKey);
  }

  private promptLocale(p: PendingVerification): Locale {
    return this.localeFor(p.scopeKey, p.mode === "member" ? undefined : this.promptKey(p));
  }

  /**
   * Mode A: the member joined directly. Resolves `pending` when a quiz was
   * posted (the member counts as joined once they pass it), `blocked` when the
   * profile check removed them, and `none` when nothing stands between the
   * member and the group.
   */
  async startMemberVerification(chat: VerifyChat, user: VerifyUser): Promise<"none" | "pending" | "blocked"> {
    const scopeKey = this.groupKey(chat);
    const cfg = this.repos.settings.getChat(scopeKey);
    if (!cfg || (!cfg.verifyEnabled && !cfg.profileCheckEnabled)) return "none";
    let muted = false;
    if (cfg.verifyEnabled) {
      try {
        const { chatId, moderation } = this.port.moderation(scopeKey);
        await moderation.mute(chatId, user.id);
        muted = true;
      } catch (err) {
        this.log.warn("cannot mute new member; verification skipped (bot lacks admin rights?)", { scopeKey, userId: user.id, err });
        if (!cfg.profileCheckEnabled) return "none";
      }
    }
    if (cfg.profileCheckEnabled && (await this.blockedByProfile(chat, user, scopeKey, "member"))) return "blocked";
    if (!muted) return "none";
    const locale = this.localeFor(scopeKey);
    const q = this.pool.take(locale);
    const text = t(locale, "verify.member.prompt", {
      user: mention(user.id, user.name),
      seconds: cfg.verifyTimeoutSec,
      attempts: DEFAULT_ATTEMPTS,
      question: escapeHtml(q.question),
    });
    try {
      const [messageId] = await this.port.sendHtml(scopeKey, text, { buttons: buttons(chat.chatId, user.id, q), record: false });
      if (messageId === undefined) throw new Error("no message id returned");
      this.repos.verifications.put({
        scopeKey,
        userId: user.id,
        mode: "member",
        promptRef: { instanceId: chat.instanceId, chatId: chat.chatId, messageId },
        correctIdx: q.answerIndex,
        attemptsLeft: DEFAULT_ATTEMPTS,
        expiresAt: Date.now() + cfg.verifyTimeoutSec * 1000,
      });
      this.log.info("member verification started", { scopeKey, userId: user.id, source: q.source });
      return "pending";
    } catch (err) {
      this.log.error("failed to post verification question; lifting restriction", { scopeKey, userId: user.id, err });
      await this.restoreMember(scopeKey, user.id);
      return "none";
    }
  }

  /** Mode B: join request; the quiz goes to the applicant's direct messages. */
  async startJoinRequestVerification(chat: VerifyChat, user: VerifyUser): Promise<void> {
    const scopeKey = this.groupKey(chat);
    const cfg = this.repos.settings.getChat(scopeKey);
    if (!cfg || (!cfg.verifyEnabled && !cfg.profileCheckEnabled)) return;
    if (cfg.profileCheckEnabled && (await this.blockedByProfile(chat, user, scopeKey, "join_request"))) return;
    if (!cfg.verifyEnabled) return;
    const dmKey = scopeKeyOf(chat.instanceId, "dm", user.id);
    const locale = this.localeFor(scopeKey, dmKey);
    const q = this.pool.take(locale);
    const text = t(locale, "verify.joinRequest.prompt", {
      name: escapeHtml(user.name),
      chat: escapeHtml(chat.title),
      seconds: cfg.verifyTimeoutSec,
      attempts: DEFAULT_ATTEMPTS,
      question: escapeHtml(q.question),
    });
    try {
      const [messageId] = await this.port.sendHtml(dmKey, text, { buttons: buttons(chat.chatId, user.id, q), record: false });
      if (messageId === undefined) throw new Error("no message id returned");
      this.repos.verifications.put({
        scopeKey,
        userId: user.id,
        mode: "join_request",
        promptRef: { instanceId: chat.instanceId, chatId: user.id, messageId },
        correctIdx: q.answerIndex,
        attemptsLeft: DEFAULT_ATTEMPTS,
        expiresAt: Date.now() + cfg.verifyTimeoutSec * 1000,
      });
      this.log.info("join request verification started", { scopeKey, userId: user.id, source: q.source });
    } catch (err) {
      // Leave the request pending for human admins rather than silently declining.
      this.log.warn("cannot message join-request applicant; leaving request to admins", { scopeKey, userId: user.id, err });
    }
  }

  /**
   * Join anti-spam: inspects the newcomer's profile and kicks (direct join) or
   * declines (join request) a high-confidence ad account. Returns true only
   * when the newcomer was actually removed; every failure, a missing model or
   * a low confidence falls through to the normal verification (fail open).
   */
  private async blockedByProfile(chat: VerifyChat, user: VerifyUser, scopeKey: string, mode: "member" | "join_request"): Promise<boolean> {
    if (!this.profiles) return false;
    try {
      const result = await this.profiles.inspect({ directory: this.port.directory(chat.instanceId) }, user.id);
      if (!result.supported || !result.found) {
        this.log.debug("profile check skipped", { scopeKey, userId: user.id, reason: result.supported ? "not_found" : "unsupported" });
        return false;
      }
      const a = result.assessment;
      if (!a || !a.spam || a.confidence < PROFILE_SPAM_THRESHOLD) {
        this.log.info("profile check passed", { scopeKey, userId: user.id, spam: a?.spam ?? null, confidence: a?.confidence ?? null, notes: result.notes });
        return false;
      }
      const { chatId, moderation } = this.port.moderation(scopeKey);
      if (mode === "join_request") {
        if (!moderation.declineJoinRequest) throw new Error("channel cannot decline join requests");
        await moderation.declineJoinRequest(chatId, user.id);
      } else {
        await moderation.kick(chatId, user.id);
      }
      this.log.info("profile anti-spam blocked newcomer", {
        audit: true,
        scopeKey,
        userId: user.id,
        mode,
        action: mode === "join_request" ? "declined" : "kicked",
        confidence: a.confidence,
        signals: a.signals,
        summary: a.summary,
        avatarInspected: result.avatarInspected,
      });
      return true;
    } catch (err) {
      this.log.warn("profile anti-spam check failed; continuing with normal verification", { scopeKey, userId: user.id, mode, err });
      return false;
    }
  }

  async handleAnswer(action: VerifyActionInput): Promise<void> {
    // The toast is read where the button was pressed: the quiz's conversation once it is known.
    let locale = defaultLocale();
    const answer = (key: Key, params?: Params, alert = false) => this.port.answerAction(action.instanceId, action.actionId, t(locale, key, params), alert);
    const parsed = decodeVerifyAction(action.data);
    if (!parsed) {
      await answer("verify.answer.invalidButton");
      return;
    }
    const groupKey = scopeKeyOf(action.instanceId, "chat", parsed.chatId);
    const channelKey = scopeKeyOf(action.instanceId, "channel", parsed.chatId);
    const pending = this.repos.verifications.get(groupKey, parsed.userId) ?? this.repos.verifications.get(channelKey, parsed.userId);
    const scopeKey = pending?.scopeKey ?? groupKey;
    locale = pending ? this.promptLocale(pending) : this.localeFor(groupKey);
    if (!pending) {
      await answer("verify.answer.expired");
      return;
    }
    if (action.fromId !== parsed.userId) {
      await answer("verify.answer.notYours");
      return;
    }
    if (parsed.optionIdx === pending.correctIdx) {
      const claimed = this.repos.verifications.claim(scopeKey, parsed.userId);
      if (!claimed) {
        await answer("verify.answer.expired");
        return;
      }
      await answer("verify.answer.passed");
      await this.succeed(claimed);
      return;
    }
    const left = this.repos.verifications.consumeAttempt(scopeKey, parsed.userId);
    if (left === null) {
      await answer("verify.answer.expired");
      return;
    }
    if (left > 0) {
      await answer("verify.answer.wrong", { n: left }, true);
      return;
    }
    const claimed = this.repos.verifications.claim(scopeKey, parsed.userId);
    await answer("verify.answer.failed", undefined, true);
    if (claimed) await this.fail(claimed, "wrong");
  }

  /** `mod_pass_verify`: let a pending member in without answering. */
  async passManually(scopeKey: string, userId: string): Promise<boolean> {
    const claimed = this.repos.verifications.claim(scopeKey, userId);
    if (!claimed) return false;
    await this.succeed(claimed);
    return true;
  }

  /** Called by the scheduler every 10 s. Returns how many verifications timed out. */
  async expireDue(now = Date.now()): Promise<number> {
    let n = 0;
    for (const p of this.repos.verifications.listExpired(now)) {
      const claimed = this.repos.verifications.claimExpired(p.scopeKey, p.userId, now, p.expiresAt);
      if (!claimed) continue;
      n++;
      await this.fail(claimed, "timeout");
    }
    return n;
  }

  /** The member left on their own before answering: just clean up the prompt. */
  async cancelOnLeave(chat: Pick<VerifyChat, "instanceId" | "chatId" | "chatType">, userId: string): Promise<void> {
    const claimed = this.repos.verifications.claim(this.groupKey(chat), userId);
    if (claimed?.mode === "member") await this.deletePrompt(claimed);
  }

  private async succeed(p: PendingVerification): Promise<void> {
    if (p.mode === "member") {
      await this.restoreMember(p.scopeKey, p.userId);
      await this.deletePrompt(p);
      try {
        this.onMemberPassed?.(p.scopeKey, p.userId);
      } catch (err) {
        this.log.debug("member-passed listener failed", { scopeKey: p.scopeKey, err });
      }
    } else {
      const locale = this.promptLocale(p);
      const title = this.repos.settings.getChat(p.scopeKey)?.title ?? t(locale, "verify.joinRequest.someGroup");
      try {
        const { chatId, moderation } = this.port.moderation(p.scopeKey);
        if (!moderation.approveJoinRequest) throw new Error("channel cannot approve join requests");
        await moderation.approveJoinRequest(chatId, p.userId);
        await this.safeEdit(p, t(locale, "verify.joinRequest.approved", { chat: escapeHtml(title) }));
      } catch (err) {
        this.log.warn("approving the join request failed", { scopeKey: p.scopeKey, userId: p.userId, err });
        await this.safeEdit(p, t(locale, "verify.joinRequest.gone"));
      }
    }
    this.log.info("verification passed", { scopeKey: p.scopeKey, userId: p.userId, mode: p.mode });
  }

  private async fail(p: PendingVerification, reason: "wrong" | "timeout"): Promise<void> {
    if (p.mode === "member") {
      try {
        const { chatId, moderation } = this.port.moderation(p.scopeKey);
        await moderation.kick(chatId, p.userId);
      } catch (err) {
        this.log.warn("kick after failed verification did not go through", { scopeKey: p.scopeKey, userId: p.userId, err });
      }
      await this.deletePrompt(p);
    } else {
      try {
        const { chatId, moderation } = this.port.moderation(p.scopeKey);
        if (!moderation.declineJoinRequest) throw new Error("channel cannot decline join requests");
        await moderation.declineJoinRequest(chatId, p.userId);
      } catch (err) {
        this.log.warn("declining the join request failed", { scopeKey: p.scopeKey, userId: p.userId, err });
      }
      const locale = this.promptLocale(p);
      const why = t(locale, reason === "timeout" ? "verify.reason.timeout" : "verify.reason.wrong");
      await this.safeEdit(p, t(locale, "verify.joinRequest.declined", { why }));
    }
    this.log.info("verification failed", { scopeKey: p.scopeKey, userId: p.userId, mode: p.mode, reason });
  }

  private async restoreMember(scopeKey: string, userId: string): Promise<void> {
    try {
      const { chatId, moderation } = this.port.moderation(scopeKey);
      await moderation.unmute(chatId, userId);
    } catch (err) {
      this.log.error("failed to restore member permissions", { scopeKey, userId, err });
    }
  }

  private async deletePrompt(p: PendingVerification): Promise<void> {
    try {
      await this.port.deleteMessage(this.promptKey(p), p.promptRef.messageId);
    } catch (err) {
      this.log.debug("deleting verification prompt failed", { err });
    }
  }

  private async safeEdit(p: PendingVerification, html: string): Promise<void> {
    try {
      await this.port.editHtml(this.promptKey(p), p.promptRef.messageId, html, { buttons: [] });
    } catch (err) {
      this.log.debug("editing verification prompt failed", { err });
    }
  }
}
