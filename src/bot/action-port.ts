import { type Api, InputFile } from "grammy";
import type {
  ChatPermissions,
  InlineKeyboardMarkup,
  LinkPreviewOptions,
  ReplyParameters,
} from "grammy/types";
import type { Repos } from "../db/repo";
import { compileTelegramMarkdown } from "../format/telegram-renderer";
import type { TableOptions } from "../format/table";
import type { Logger } from "../logger";
import type { PrivacyGuard } from "../privacy";
import { extractWhaleStickers, htmlToPlain, isParseEntitiesError, prepareHtmlChunks, sanitizeHtml, splitHtml, splitPlain } from "./format";

/** The subset of the Bot API the bot uses; narrowed so tests can provide a fake. */
export type TelegramApi = Pick<
  Api,
  | "sendMessage"
  | "editMessageText"
  | "deleteMessage"
  | "deleteMessages"
  | "restrictChatMember"
  | "banChatMember"
  | "unbanChatMember"
  | "approveChatJoinRequest"
  | "declineChatJoinRequest"
  | "getChat"
  | "getChatMember"
  | "getChatAdministrators"
  | "answerCallbackQuery"
  | "sendChatAction"
  | "getStickerSet"
  | "sendSticker"
  | "sendDocument"
  | "setChatPermissions"
> & Partial<Pick<Api, "sendPhoto" | "sendMediaGroup" | "sendMessageDraft" | "getFile">>;

export interface SendOptions {
  replyTo?: number;
  threadId?: number;
  linkPreview?: LinkPreviewOptions;
  replyMarkup?: InlineKeyboardMarkup;
  disableNotification?: boolean;
  /** Store the sent text in `messages` so it appears in later context windows. Default true. */
  record?: boolean;
}

export interface BotIdentity {
  id: number;
  name: string;
  username: string;
}

export interface RichMarkdownOptions extends SendOptions, TableOptions {
  /** Set a filename to upload the full table when the renderer folds it. */
  markdownAttachment?: string;
  /** Attach the whole report instead of only the folded table (requires `markdownAttachment`). */
  attachFullMarkdown?: boolean;
}

export interface SendDraftOptions {
  threadId?: number;
  canStop?: boolean;
  keepOnStop?: boolean;
  signal?: AbortSignal;
}

/** Bot API caps `deleteMessages` at 100 ids per call. */
export const DELETE_BATCH_SIZE = 100;

/**
 * Single gateway for every Telegram side effect (§3). Tools and background
 * jobs go through this port instead of a request-scoped grammY context, so the
 * same code runs from chat handlers and from scheduled jobs.
 */
export class TelegramActionPort {
  constructor(
    private readonly api: TelegramApi,
    private readonly repos: Repos,
    private readonly log: Logger,
    private readonly self: () => BotIdentity,
    /** Scrubs server details and secrets from every outgoing text (§6.5). */
    private readonly privacy?: Pick<PrivacyGuard, "forChat">,
  ) {}

  private scrub(chatId: number, text: string): string {
    return this.privacy ? this.privacy.forChat(chatId, text) : text;
  }

  get identity(): BotIdentity {
    return this.self();
  }

  get canSendDraft(): boolean {
    return typeof this.api.sendMessageDraft === "function";
  }

  get canGetFile(): boolean {
    return typeof this.api.getFile === "function";
  }

  getFile(fileId: string, signal?: AbortSignal) {
    if (!this.api.getFile) throw new Error("getFile unavailable");
    return this.api.getFile(fileId, signal as Parameters<Api["getFile"]>[1]);
  }

  /**
   * Sends model-produced HTML: sanitize, split at ~4000 chars, and re-send a
   * chunk as plain text if Telegram rejects its entities. Returns message ids.
   */
  async sendHtml(chatId: number, html: string, opts: SendOptions = {}): Promise<number[]> {
    return this.sendHtmlChunks(chatId, prepareHtmlChunks(this.scrub(chatId, html)), opts);
  }

  async sendRichMarkdown(chatId: number, markdown: string, opts: RichMarkdownOptions = {}): Promise<number[]> {
    const clean = extractWhaleStickers(this.scrub(chatId, markdown)).text;
    const { html, suggestedMarkdownAttachment } = compileTelegramMarkdown(clean, opts);
    const ids = await this.sendHtmlChunks(chatId, splitHtml(sanitizeHtml(this.scrub(chatId, html), { markdown: false })), opts);
    if (opts.markdownAttachment && suggestedMarkdownAttachment) {
      const content = opts.attachFullMarkdown ? clean : suggestedMarkdownAttachment;
      ids.push(await this.sendDocumentBuffer(chatId, opts.markdownAttachment, content, undefined, {
        threadId: opts.threadId, replyTo: opts.replyTo,
      }));
    }
    return ids;
  }

  private async sendHtmlChunks(chatId: number, chunks: string[], opts: SendOptions): Promise<number[]> {
    const ids: number[] = [];
    for (const [i, chunk] of chunks.entries()) {
      const first = i === 0;
      try {
        const msg = await this.api.sendMessage(chatId, chunk, { ...this.sendParams(opts, first), parse_mode: "HTML" });
        ids.push(msg.message_id);
        if (opts.record !== false) this.recordOutgoing(chatId, msg.message_id, chunk, first ? opts.replyTo : undefined, false, "text", opts.threadId);
      } catch (err) {
        if (!isParseEntitiesError(err)) throw err;
        this.log.warn("telegram rejected HTML, falling back to plain text", { chatId, err, sample: chunk.slice(0, 300) });
        const plainIds = await this.sendPlain(chatId, htmlToPlain(chunk), {
          ...opts,
          replyTo: first ? opts.replyTo : undefined,
          replyMarkup: first ? opts.replyMarkup : undefined,
        });
        ids.push(...plainIds);
      }
    }
    return ids;
  }

  async sendPhoto(chatId: number, photo: string | InputFile, opts: Omit<SendOptions, "linkPreview"> & { caption?: string } = {}): Promise<number[]> {
    if (!this.api.sendPhoto) throw new Error("sendPhoto unavailable");
    const [caption, ...overflow] = this.captionChunks(chatId, opts.caption);
    const params = this.sendParams(opts, true);
    let msg;
    try {
      msg = await this.api.sendPhoto(chatId, photo, { ...params, caption, parse_mode: caption ? "HTML" : undefined });
    } catch (err) {
      if (!caption || !isParseEntitiesError(err)) throw err;
      msg = await this.api.sendPhoto(chatId, photo, { ...params, caption: htmlToPlain(caption) });
    }
    if (opts.record !== false) this.recordOutgoing(chatId, msg.message_id, caption ?? "[图片]", opts.replyTo, false, "media", opts.threadId);
    const ids = await this.sendHtmlChunks(chatId, overflow, { ...opts, replyTo: undefined, replyMarkup: undefined });
    return [msg.message_id, ...ids];
  }

  async sendMediaGroup(
    chatId: number,
    media: Parameters<Api["sendMediaGroup"]>[1],
    opts: Omit<SendOptions, "linkPreview" | "replyMarkup"> = {},
  ): Promise<number[]> {
    if (!this.api.sendMediaGroup) throw new Error("sendMediaGroup unavailable");
    const overflow: string[] = [];
    const items = media.map((item) => {
      const [caption, ...rest] = this.captionChunks(chatId, item.caption);
      overflow.push(...rest);
      return { ...item, caption, caption_entities: undefined, parse_mode: caption ? "HTML" as const : undefined };
    });
    const params = this.sendParams(opts, true);
    let messages;
    try {
      // Caption normalization preserves the album's original media kinds.
      messages = await this.api.sendMediaGroup(chatId, items as typeof media, params);
    } catch (err) {
      if (!isParseEntitiesError(err)) throw err;
      messages = await this.api.sendMediaGroup(chatId, items.map((item) => ({
        ...item, caption: item.caption ? htmlToPlain(item.caption) : undefined, parse_mode: undefined,
      })) as typeof media, params);
    }
    if (opts.record !== false) {
      for (const [i, msg] of messages.entries()) {
        this.recordOutgoing(chatId, msg.message_id, items[i]?.caption ?? "[媒体]", opts.replyTo, false, "media", opts.threadId);
      }
    }
    const ids = await this.sendHtmlChunks(chatId, overflow, { ...opts, replyTo: undefined });
    return [...messages.map((msg) => msg.message_id), ...ids];
  }

  private captionChunks(chatId: number, caption?: string): string[] {
    if (!caption) return [];
    const html = sanitizeHtml(extractWhaleStickers(this.scrub(chatId, caption)).text);
    return splitHtml(html, 1024, true);
  }

  /** Returns false when this server or conversation does not support draft previews. */
  async sendDraft(chatId: number, draftId: number, html: string, opts: SendDraftOptions = {}): Promise<boolean> {
    if (!this.api.sendMessageDraft) return false;
    const clean = extractWhaleStickers(this.scrub(chatId, html)).text.replace(/<\/?[a-z][^<>]*$/i, "");
    const chunk = splitHtml(sanitizeHtml(clean, { markdown: false }))[0] ?? "";
    const params = {
      message_thread_id: opts.threadId,
      can_stop: opts.canStop,
      keep_on_stop: opts.keepOnStop,
    };
    // grammY's Node declaration uses the abort-controller polyfill signal type.
    const signal = opts.signal as Parameters<NonNullable<TelegramApi["sendMessageDraft"]>>[4];
    try {
      try {
        return await this.api.sendMessageDraft(chatId, draftId, chunk, { ...params, parse_mode: "HTML" }, signal);
      } catch (err) {
        if (opts.signal?.aborted || !isParseEntitiesError(err)) throw err;
        return await this.api.sendMessageDraft(chatId, draftId, htmlToPlain(chunk), params, signal);
      }
    } catch (err) {
      const e = err as { error_code?: number; description?: string; message?: string } | undefined;
      if (e?.error_code === 404 || (e?.error_code === 400 &&
        /unknown method|method not found|not supported|unsupported|only (?:available |allowed )?(?:in|for) private|can(?:not|'t) send (?:a )?(?:message )?draft to this chat/i.test(
          (e.description ?? "") + " " + (e.message ?? ""),
        ))) return false;
      throw err;
    }
  }

  async sendPlain(chatId: number, text: string, opts: SendOptions = {}): Promise<number[]> {
    const ids: number[] = [];
    for (const [i, chunk] of splitPlain(this.scrub(chatId, text)).entries()) {
      const msg = await this.api.sendMessage(chatId, chunk, this.sendParams(opts, i === 0));
      ids.push(msg.message_id);
      if (opts.record !== false) this.recordOutgoing(chatId, msg.message_id, chunk, i === 0 ? opts.replyTo : undefined, true, "text", opts.threadId);
    }
    return ids;
  }

  /** Edits a message to sanitized HTML (first chunk only), with plain-text fallback. */
  async editHtml(
    chatId: number,
    msgId: number,
    html: string,
    opts: { replyMarkup?: InlineKeyboardMarkup; linkPreview?: LinkPreviewOptions } = {},
  ): Promise<void> {
    const chunk = prepareHtmlChunks(this.scrub(chatId, html))[0] ?? "…";
    const other = {
      ...(opts.replyMarkup ? { reply_markup: opts.replyMarkup } : {}),
      ...(opts.linkPreview ? { link_preview_options: opts.linkPreview } : {}),
    };
    try {
      await this.api.editMessageText(chatId, msgId, chunk, { ...other, parse_mode: "HTML" });
    } catch (err) {
      if (!isParseEntitiesError(err)) throw err;
      await this.api.editMessageText(chatId, msgId, htmlToPlain(chunk), other);
    }
  }

  /**
   * Replaces a temporary placeholder message with sanitized HTML: edits the
   * placeholder with the first chunk, sends any overflow chunks as follow-up
   * messages, and records the final message(s) in history. Falls back to
   * `sendHtml` if editing the placeholder fails (e.g. deleted by an admin).
   */
  async replaceHtml(chatId: number, msgId: number, html: string, opts: SendOptions = {}): Promise<number[]> {
    const chunks = prepareHtmlChunks(this.scrub(chatId, html));
    const [first, ...rest] = chunks;
    if (!first) return [];
    const editOpts = {
      ...(opts.replyMarkup ? { reply_markup: opts.replyMarkup } : {}),
      ...(opts.linkPreview ? { link_preview_options: opts.linkPreview } : {}),
    };
    try {
      try {
        await this.api.editMessageText(chatId, msgId, first, { ...editOpts, parse_mode: "HTML" });
      } catch (err) {
        if (!isParseEntitiesError(err)) throw err;
        this.log.warn("telegram rejected HTML on edit, falling back to plain text", { chatId, msgId, err, sample: first.slice(0, 300) });
        await this.api.editMessageText(chatId, msgId, htmlToPlain(first), editOpts);
      }
      if (opts.record !== false) this.recordOutgoing(chatId, msgId, first, opts.replyTo, false, "text", opts.threadId);
    } catch (err) {
      const e = err as { description?: string; message?: string } | undefined;
      if (/message is not modified/i.test(`${e?.description ?? ""} ${e?.message ?? ""}`)) {
        if (opts.record !== false) this.recordOutgoing(chatId, msgId, first, opts.replyTo, false, "text", opts.threadId);
      } else {
        this.log.warn("placeholder edit failed, falling back to sendHtml", { chatId, msgId, err });
        return this.sendHtmlChunks(chatId, chunks, opts);
      }
    }
    const restIds = rest.length
      ? await this.sendHtmlChunks(chatId, rest, { ...opts, replyTo: undefined, replyMarkup: undefined })
      : [];
    return [msgId, ...restIds];
  }

  async deleteMessage(chatId: number, msgId: number): Promise<boolean> {
    try {
      await this.api.deleteMessage(chatId, msgId);
      return true;
    } catch (err) {
      this.log.debug("deleteMessage failed", { chatId, msgId, err });
      return false;
    }
  }

  /**
   * Deletes in batches of 100; a failing batch is reported, not thrown.
   * Telegram silently skips ids it cannot find inside an accepted batch.
   */
  async deleteMessages(
    chatId: number,
    msgIds: readonly number[],
  ): Promise<{ submitted: number[]; failed: number[]; errors: string[] }> {
    const unique = [...new Set(msgIds)];
    const submitted: number[] = [];
    const failed: number[] = [];
    const errors: string[] = [];
    for (let i = 0; i < unique.length; i += DELETE_BATCH_SIZE) {
      const batch = unique.slice(i, i + DELETE_BATCH_SIZE);
      try {
        await this.api.deleteMessages(chatId, batch);
        submitted.push(...batch);
      } catch (err) {
        failed.push(...batch);
        const e = err as { description?: string; message?: string };
        errors.push(e.description ?? e.message ?? String(err));
        this.log.warn("deleteMessages batch failed", { chatId, size: batch.length, err });
      }
    }
    return { submitted, failed, errors };
  }

  restrict(chatId: number, userId: number, permissions: ChatPermissions, untilDateSec?: number): Promise<true> {
    return this.api.restrictChatMember(chatId, userId, permissions, {
      use_independent_chat_permissions: true,
      ...(untilDateSec ? { until_date: untilDateSec } : {}),
    });
  }

  ban(chatId: number, userId: number, opts: { untilDateSec?: number; revokeMessages?: boolean } = {}): Promise<true> {
    return this.api.banChatMember(chatId, userId, {
      ...(opts.untilDateSec ? { until_date: opts.untilDateSec } : {}),
      ...(opts.revokeMessages ? { revoke_messages: true } : {}),
    });
  }

  unban(chatId: number, userId: number): Promise<true> {
    return this.api.unbanChatMember(chatId, userId, { only_if_banned: true });
  }

  /** Sets the default permissions of every non-admin member (curfew lock / unlock). */
  setChatPermissions(chatId: number, permissions: ChatPermissions): Promise<true> {
    return this.api.setChatPermissions(chatId, permissions, { use_independent_chat_permissions: true });
  }

  /** Removes a member while letting them rejoin later ("soft kick"). */
  async softKick(chatId: number, userId: number): Promise<void> {
    await this.ban(chatId, userId, { untilDateSec: Math.floor(Date.now() / 1000) + 60 });
    await this.unban(chatId, userId);
  }

  approveJoinRequest(chatId: number, userId: number): Promise<true> {
    return this.api.approveChatJoinRequest(chatId, userId);
  }

  declineJoinRequest(chatId: number, userId: number): Promise<true> {
    return this.api.declineChatJoinRequest(chatId, userId);
  }

  /** By numeric id or "@username" (public groups and channels, even ones the bot is not in). */
  getChat(chatId: number | string) {
    return this.api.getChat(chatId);
  }

  getChatMember(chatId: number, userId: number) {
    return this.api.getChatMember(chatId, userId);
  }

  getChatAdministrators(chatId: number) {
    return this.api.getChatAdministrators(chatId);
  }

  getStickerSet(name: string) {
    return this.api.getStickerSet(name);
  }

  /**
   * Sends a sticker by `file_id` and records it as a media placeholder
   * (`label`, e.g. "[贴纸 🍚 捧碗讨白饭]") so later context shows it was sent.
   */
  async sendSticker(
    chatId: number,
    fileId: string,
    opts: { replyTo?: number; threadId?: number; label?: string } = {},
  ): Promise<number> {
    const msg = await this.api.sendSticker(chatId, fileId, {
      ...(opts.replyTo ? { reply_parameters: { message_id: opts.replyTo, allow_sending_without_reply: true } } : {}),
      ...(opts.threadId ? { message_thread_id: opts.threadId } : {}),
    });
    const label = opts.label ?? `[贴纸${msg.sticker.emoji ? ` ${msg.sticker.emoji}` : ""}]`;
    this.recordOutgoing(chatId, msg.message_id, label, opts.replyTo, true, "media", opts.threadId);
    return msg.message_id;
  }

  /**
   * Sends text built in memory as a file (§8.4 history export): UTF-8 bytes go
   * straight into the upload, nothing touches the disk. The content and caption
   * pass the same privacy scrub as every other outgoing text.
   */
  async sendDocumentBuffer(
    chatId: number,
    filename: string,
    contentUtf8: string,
    caption?: string,
    opts: { replyTo?: number; threadId?: number } = {},
  ): Promise<number> {
    const bytes = new Uint8Array(Buffer.from(this.scrub(chatId, contentUtf8), "utf-8"));
    const text = caption ? this.scrub(chatId, caption) : undefined;
    const msg = await this.api.sendDocument(chatId, new InputFile(bytes, filename), {
      ...(text ? { caption: text } : {}),
      ...(opts.replyTo ? { reply_parameters: { message_id: opts.replyTo, allow_sending_without_reply: true } } : {}),
      ...(opts.threadId ? { message_thread_id: opts.threadId } : {}),
    });
    this.recordOutgoing(chatId, msg.message_id, `[文件 ${filename}]${text ? ` ${text}` : ""}`, opts.replyTo, true, "media", opts.threadId);
    return msg.message_id;
  }

  async answerCallback(callbackQueryId: string, text?: string, showAlert = false): Promise<void> {
    try {
      await this.api.answerCallbackQuery(callbackQueryId, {
        ...(text ? { text } : {}),
        ...(showAlert ? { show_alert: true } : {}),
      });
    } catch (err) {
      this.log.debug("answerCallbackQuery failed", { err });
    }
  }

  async sendTyping(chatId: number, threadId?: number): Promise<void> {
    try {
      await this.api.sendChatAction(chatId, "typing", threadId ? { message_thread_id: threadId } : {});
    } catch {
      // typing indicators are best-effort
    }
  }

  private sendParams(opts: SendOptions, first: boolean) {
    const reply: ReplyParameters | undefined =
      first && opts.replyTo ? { message_id: opts.replyTo, allow_sending_without_reply: true } : undefined;
    return {
      ...(reply ? { reply_parameters: reply } : {}),
      ...(opts.threadId ? { message_thread_id: opts.threadId } : {}),
      ...(opts.linkPreview ? { link_preview_options: opts.linkPreview } : {}),
      ...(first && opts.replyMarkup ? { reply_markup: opts.replyMarkup } : {}),
      ...(opts.disableNotification ? { disable_notification: true } : {}),
    };
  }

  private recordOutgoing(
    chatId: number,
    msgId: number,
    content: string,
    replyTo: number | undefined,
    plain = false,
    kind: "text" | "media" = "text",
    /** Forum topic the message was sent into (stored so topic histories stay separate). */
    threadId?: number,
  ): void {
    try {
      const me = this.self();
      this.repos.messages.upsert({
        chatId,
        msgId,
        senderId: me.id,
        senderName: me.name,
        replyToMsgId: replyTo ?? null,
        kind,
        content: plain ? content : htmlToPlain(content),
        createdAt: Date.now(),
        threadId: threadId ?? null,
      });
    } catch (err) {
      this.log.warn("failed to record outgoing message", { chatId, msgId, err });
    }
  }
}
