/**
 * Telegram as a `ChannelPort`: a thin adapter over the existing
 * `TelegramActionPort`, so sanitizing, chunking, the privacy scrub, plain-text
 * fallback and message recording stay in one place.
 */
import type { TelegramActionPort } from "../bot/action-port";
import { TELEGRAM_SAFE_LIMIT } from "../bot/format";
import type { ChannelCapabilities, ChannelIdentity, ChannelPort, OutboundOptions } from "./types";

export const TELEGRAM_CAPABILITIES: ChannelCapabilities = Object.freeze({
  richFormat: "telegram-html",
  maxMessageLength: TELEGRAM_SAFE_LIMIT,
  supportsThreads: true,
  supportsEdit: true,
  supportsDelete: true,
  supportsFiles: true,
  supportsTyping: true,
  supportsStickers: true,
  supportsModeration: true,
});

/** The parts of `TelegramActionPort` the channel port delegates to. */
export type TelegramPortLike = Pick<
  TelegramActionPort,
  "identity" | "sendHtml" | "sendPlain" | "editHtml" | "deleteMessage" | "sendDocumentBuffer" | "sendTyping"
>;

/** Parses a Telegram id carried as a string; rejects anything that is not a safe integer. */
export function telegramId(raw: string, what = "chat id"): number {
  const n = /^-?\d{1,16}$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
  if (!Number.isSafeInteger(n)) throw new Error(`invalid telegram ${what}: ${raw}`);
  return n;
}

function optionalId(raw: string | undefined, what: string): number | undefined {
  return raw === undefined || raw === "" ? undefined : telegramId(raw, what);
}

export class TelegramChannelPort implements ChannelPort {
  readonly platform = "telegram" as const;
  readonly capabilities = TELEGRAM_CAPABILITIES;

  constructor(private readonly port: TelegramPortLike) {}

  get identity(): ChannelIdentity {
    const me = this.port.identity;
    return { platform: "telegram", id: String(me.id), name: me.name, username: me.username };
  }

  private sendOptions(opts: OutboundOptions = {}) {
    return {
      replyTo: optionalId(opts.replyTo, "message id"),
      threadId: optionalId(opts.threadId, "thread id"),
      ...(opts.silent ? { disableNotification: true } : {}),
      // Rich messages carry no link preview cards, so `disableLinkPreview` needs no mapping here.
      ...(opts.record === false ? { record: false } : {}),
    };
  }

  async sendRichText(chatId: string, html: string, opts?: OutboundOptions): Promise<string[]> {
    const ids = await this.port.sendHtml(telegramId(chatId), html, this.sendOptions(opts));
    return ids.map(String);
  }

  async sendPlainText(chatId: string, text: string, opts?: OutboundOptions): Promise<string[]> {
    const ids = await this.port.sendPlain(telegramId(chatId), text, this.sendOptions(opts));
    return ids.map(String);
  }

  editRichText(chatId: string, messageId: string, html: string): Promise<void> {
    return this.port.editHtml(telegramId(chatId), telegramId(messageId, "message id"), html);
  }

  deleteMessage(chatId: string, messageId: string): Promise<boolean> {
    return this.port.deleteMessage(telegramId(chatId), telegramId(messageId, "message id"));
  }

  async sendDocument(chatId: string, filename: string, contentUtf8: string, caption?: string, opts?: OutboundOptions): Promise<string> {
    const o = this.sendOptions(opts);
    const id = await this.port.sendDocumentBuffer(telegramId(chatId), filename, contentUtf8, caption, {
      replyTo: o.replyTo,
      threadId: o.threadId,
    });
    return String(id);
  }

  sendTyping(chatId: string, threadId?: string): Promise<void> {
    return this.port.sendTyping(telegramId(chatId), optionalId(threadId, "thread id"));
  }
}
