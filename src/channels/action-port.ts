import type { Repos } from "../db/repo";
import type { StoredAttachment } from "../db/repo/messages";
import { htmlToPlain, htmlToPlainWithLinks, sanitizeHtml, splitPlain } from "../format/html";
import { completeMarkdown } from "../format/partial";
import type { TableOptions } from "../format/table";
import { compileMarkdown } from "../format/renderer";
import { chatLocale, td, type Locale } from "../i18n";
import { imageMime } from "../llm/media";
import type { Logger } from "../logger";
import type { PrivacyGuard } from "../privacy";
import { scopeFromKey, type Scope } from "../scope";
import { formatOutboundChunks } from "./format";
import { ChannelUnavailableError, type ChannelRegistry } from "./registry";
import {
  CHAT_ACTIONS,
  ChannelFormatError,
  OUTBOUND_MEDIA_KINDS,
  type ButtonRows,
  type ChannelCapabilities,
  type ChannelDirectory,
  type ChannelIdentity,
  type ChannelModeration,
  type ChannelPort,
  type ChatAction,
  type OutboundMedia,
  type OutboundMessage,
  type OutboundPoll,
} from "./types";

export interface SendOptions {
  replyTo?: string;
  threadId?: string;
  /** Buttons under the first message. */
  buttons?: ButtonRows;
  silent?: boolean;
  /** Store the sent text in `messages` so it appears in later context windows. Default true. */
  record?: boolean;
  /**
   * `false` for a fixed notice that carries a name somebody else chose (a group
   * title): the text is HTML only, and nothing in it is read as Markdown.
   */
  markdown?: boolean;
  /**
   * The id of the streamed preview (`sendDraft`) this message finalizes: passed to the port with the first chunk only,
   * so a driver that turns its preview into the final message adopts exactly that draft (OP-49).
   */
  draftId?: number;
}

export interface RichMarkdownOptions extends SendOptions, TableOptions {
  /** Set a filename to upload the full table when the renderer folds it. */
  markdownAttachment?: string;
  /** Attach the whole report instead of only the folded table (requires `markdownAttachment`). */
  attachFullMarkdown?: boolean;
}

export interface SendDraftOptions {
  threadId?: string;
  signal?: AbortSignal;
  /** The preview is an answer still being written (Markdown, possibly cut mid-mark), not compiled HTML. */
  markdown?: boolean;
}

/** The channel of the conversation cannot do what was asked (no moderation, no files, …). */
export class ChannelUnsupportedError extends Error {
  override name = "ChannelUnsupportedError";
}

/** Outgoing media or a poll is malformed (empty file, too large, a quiz without an answer, …). */
export class OutboundValidationError extends Error {
  override name = "OutboundValidationError";
}

/**
 * Marks an error of a send that broke off after part of a long message went out (`sentIds`): whoever retries it
 * would post that part twice (DU-110). The error itself is passed on unchanged otherwise.
 */
function withSentIds(err: unknown, ids: readonly string[]): unknown {
  if (ids.length && err && typeof err === "object") {
    try {
      Object.defineProperty(err, "sentIds", { value: [...ids], enumerable: false, configurable: true });
    } catch {
      // a frozen error stays as it is
    }
  }
  return err;
}

/** Optional outbound abilities a conversation's channel may have. */
export type ChannelFeature = "sendDocument" | "sendMedia" | "react" | "sendPoll" | "stopPoll";

/** Largest media upload the core hands to a channel (bytes); platforms may enforce less. */
export const MAX_MEDIA_BYTES = 50 * 1024 * 1024;
export const POLL_LIMITS = Object.freeze({ questionChars: 300, optionChars: 100, minOptions: 2, maxOptions: 12, explanationChars: 200 });

/**
 * The history placeholder of an outgoing file (`[photo chart.png]`). Stored
 * without a reader at hand, so it is written in the installation's default locale.
 */
function mediaPlaceholder(kind: OutboundMedia["kind"], filename: string): string {
  const known = (OUTBOUND_MEDIA_KINDS as readonly string[]).includes(kind) ? kind : "document";
  return `[${td(`chat.history.media.${known}`)} ${filename}]`;
}

interface Target {
  scope: Scope;
  port: ChannelPort;
}

/**
 * Single gateway for every outgoing side effect (§3). Tools, the conversation
 * pipeline and background jobs address a conversation by its scope key; the
 * port finds the channel instance, applies the privacy scrub, sanitizes and
 * chunks the text for that channel, and records what was sent.
 *
 * With no channel connected every send fails with `ChannelUnavailableError`,
 * which callers treat like any other delivery failure.
 */
export class ActionPort {
  constructor(
    private readonly channels: Pick<ChannelRegistry, "findPort" | "isRunning">,
    private readonly repos: Pick<Repos, "messages" | "settings">,
    private readonly log: Logger,
    /** Scrubs server details and secrets from every outgoing text (§6.5). */
    private readonly privacy?: Pick<PrivacyGuard, "forChat"> & Partial<Pick<PrivacyGuard, "settled">>,
  ) {}

  /** What of a text that is still being written may be shown (see `PrivacyGuard.settled`). */
  settle(text: string): string {
    return this.privacy?.settled?.(text) ?? text;
  }

  private scrub(scopeKey: string, text: string): string {
    return this.privacy ? this.privacy.forChat(scopeKey, text) : text;
  }

  private target(scopeKey: string): Target {
    const scope = scopeFromKey(scopeKey);
    const port = this.channels.findPort(scope.instanceId);
    if (!port) throw new ChannelUnavailableError(scope.instanceId);
    return { scope, port };
  }

  /** The language of a conversation's notices: its own locale, else the installation's default. */
  localeOf(scopeKey: string): Locale {
    return chatLocale(this.repos.settings, scopeKey);
  }

  /**
   * True when the channel instance of the conversation is registered and its adapter says it is running (BUG-10):
   * a driver that is waiting for its connection (a reverse WebSocket, a reconnect) is not available yet, so work
   * that waits for the channel (reminders, recovery notices, scheduled deletions) keeps waiting instead of failing.
   */
  isAvailable(scopeKey: string): boolean {
    try {
      const { scope } = this.target(scopeKey);
      return this.channels.isRunning(scope.instanceId);
    } catch {
      return false;
    }
  }

  /** The bot's own account on a channel instance; undefined while it is not connected. */
  identity(instanceId: string): ChannelIdentity | undefined {
    return this.channels.findPort(instanceId)?.identity;
  }

  capabilities(scopeKey: string): ChannelCapabilities {
    return this.target(scopeKey).port.capabilities;
  }

  /** Whether the conversation's channel is connected and offers `feature` (sending media also counts documents). */
  supports(scopeKey: string, feature: ChannelFeature, mediaKind?: OutboundMedia["kind"]): boolean {
    let port: ChannelPort;
    try {
      port = this.target(scopeKey).port;
    } catch {
      return false;
    }
    if (feature === "sendMedia") {
      return typeof port.sendMedia === "function" || ((mediaKind === undefined || mediaKind === "document") && typeof port.sendDocument === "function");
    }
    return typeof port[feature] === "function";
  }

  /** Moderation actions of the conversation's channel, with the platform chat id to pass to them. */
  moderation(scopeKey: string): { chatId: string; moderation: ChannelModeration } {
    const { scope, port } = this.target(scopeKey);
    if (!port.moderation) throw new ChannelUnsupportedError(`channel ${port.platform} has no moderation actions`);
    return { chatId: scope.chatId, moderation: port.moderation };
  }

  /** Read-only lookups of a channel instance; undefined when it has none or is not connected. */
  directory(instanceId: string): ChannelDirectory | undefined {
    return this.channels.findPort(instanceId)?.directory;
  }

  /** Link to a stored message, when the channel can build one. */
  messageLink(scopeKey: string, chat: { chatType: "private" | "group" | "channel"; title: string; username?: string | null }, messageId: string): string | null {
    try {
      const { scope, port } = this.target(scopeKey);
      return port.messageLink?.({ chatId: scope.chatId, chatType: chat.chatType, title: chat.title, username: chat.username ?? undefined }, messageId) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Sends model-produced rich text: sanitize, convert to the channel's
   * dialect, split at its length limit, and re-send a chunk as plain text if
   * the platform rejects its markup. Returns message ids.
   */
  async sendHtml(scopeKey: string, html: string, opts: SendOptions = {}): Promise<string[]> {
    const target = this.target(scopeKey);
    const { richFormat, maxMessageLength } = target.port.capabilities;
    const chunks = formatOutboundChunks(this.scrub(scopeKey, html), richFormat, maxMessageLength, opts.markdown === false ? { markdown: false } : {});
    return this.sendChunks(target, chunks, opts);
  }

  async sendRichMarkdown(scopeKey: string, markdown: string, opts: RichMarkdownOptions = {}): Promise<string[]> {
    const target = this.target(scopeKey);
    const { richFormat, maxMessageLength } = target.port.capabilities;
    const clean = this.scrub(scopeKey, markdown);
    const { html, suggestedMarkdownAttachment } = compileMarkdown(clean, opts);
    const chunks = formatOutboundChunks(this.scrub(scopeKey, html), richFormat, maxMessageLength, { markdown: false });
    const ids = await this.sendChunks(target, chunks, opts);
    if (opts.markdownAttachment && suggestedMarkdownAttachment && target.port.sendDocument) {
      const content = opts.attachFullMarkdown ? clean : suggestedMarkdownAttachment;
      ids.push(await this.sendDocumentBuffer(scopeKey, opts.markdownAttachment, content, undefined, {
        threadId: opts.threadId, replyTo: opts.replyTo,
      }));
    }
    return ids;
  }

  /** What is sent when a platform refuses the markup: plain text in which a web link keeps its address. */
  private plainFallback(format: OutboundMessage["format"], chunk: string): string {
    return format === "html" ? htmlToPlainWithLinks(chunk) : chunk;
  }

  private plainOf(format: OutboundMessage["format"], chunk: string): string {
    return format === "html" ? htmlToPlain(chunk) : chunk;
  }

  private async sendChunks(target: Target, chunks: string[], opts: SendOptions, ids: string[] = []): Promise<string[]> {
    try {
      return await this.sendEachChunk(target, chunks, opts, ids);
    } catch (err) {
      throw withSentIds(err, ids);
    }
  }

  private async sendEachChunk({ scope, port }: Target, chunks: string[], opts: SendOptions, ids: string[]): Promise<string[]> {
    const format = port.capabilities.richFormat;
    for (const [i, chunk] of chunks.entries()) {
      const first = i === 0;
      const sendOpts = {
        replyTo: first ? opts.replyTo : undefined,
        threadId: opts.threadId,
        silent: opts.silent,
        buttons: first ? opts.buttons : undefined,
        draftId: first ? opts.draftId : undefined,
      };
      let id: string;
      try {
        id = await port.send(scope.chatId, { format, text: chunk }, sendOpts);
      } catch (err) {
        if (!(err instanceof ChannelFormatError) || format === "plain") throw err;
        this.log.warn("channel rejected rich text, falling back to plain text", { scopeKey: scope.key, err, sample: chunk.slice(0, 300) });
        id = await port.send(scope.chatId, { format: "plain", text: this.plainFallback(format, chunk) }, sendOpts);
      }
      ids.push(id);
      if (opts.record !== false) this.recordOutgoing(port, scope.key, id, this.plainOf(format, chunk), first ? opts.replyTo : undefined, "text", opts.threadId);
    }
    return ids;
  }

  async sendPlain(scopeKey: string, text: string, opts: SendOptions = {}): Promise<string[]> {
    const target = this.target(scopeKey);
    const chunks = splitPlain(this.scrub(scopeKey, text), target.port.capabilities.maxMessageLength);
    const ids: string[] = [];
    for (const [i, chunk] of chunks.entries()) {
      const first = i === 0;
      const id = await target.port.send(target.scope.chatId, { format: "plain", text: chunk }, {
        replyTo: first ? opts.replyTo : undefined,
        threadId: opts.threadId,
        silent: opts.silent,
        buttons: first ? opts.buttons : undefined,
        draftId: first ? opts.draftId : undefined,
      });
      ids.push(id);
      if (opts.record !== false) this.recordOutgoing(target.port, scopeKey, id, chunk, first ? opts.replyTo : undefined, "text", opts.threadId);
    }
    return ids;
  }

  /** Edits a message to sanitized rich text (first chunk only), with plain-text fallback. */
  async editHtml(scopeKey: string, messageId: string, html: string, opts: { buttons?: ButtonRows; markdown?: boolean } = {}): Promise<void> {
    const { scope, port } = this.target(scopeKey);
    if (!port.edit) throw new ChannelUnsupportedError(`channel ${port.platform} cannot edit messages`);
    const format = port.capabilities.richFormat;
    const chunk = formatOutboundChunks(this.scrub(scopeKey, html), format, port.capabilities.maxMessageLength, opts.markdown === false ? { markdown: false } : {})[0] ?? "…";
    const editOpts = opts.buttons ? { buttons: opts.buttons } : {};
    try {
      await port.edit(scope.chatId, messageId, { format, text: chunk }, editOpts);
    } catch (err) {
      if (!(err instanceof ChannelFormatError) || format === "plain") throw err;
      await port.edit(scope.chatId, messageId, { format: "plain", text: this.plainFallback(format, chunk) }, editOpts);
    }
  }

  /** Edits a message to rich Markdown (first chunk only): the same scrub and rendering as `sendRichMarkdown`. */
  async editRichMarkdown(scopeKey: string, messageId: string, markdown: string, opts: { buttons?: ButtonRows } = {}): Promise<void> {
    const { html } = compileMarkdown(this.scrub(scopeKey, markdown), {});
    await this.editHtml(scopeKey, messageId, html, { ...opts, markdown: false });
  }

  /**
   * Replaces a temporary placeholder message with rich text: edits the
   * placeholder with the first chunk, sends any overflow chunks as follow-up
   * messages, and records the final message(s) in history. Falls back to
   * sending new messages when the placeholder cannot be edited.
   */
  async replaceHtml(scopeKey: string, messageId: string, html: string, opts: SendOptions = {}): Promise<string[]> {
    const target = this.target(scopeKey);
    const { scope, port } = target;
    const format = port.capabilities.richFormat;
    const chunks = formatOutboundChunks(this.scrub(scopeKey, html), format, port.capabilities.maxMessageLength);
    const [first, ...rest] = chunks;
    if (!first) return [];
    if (!port.edit) return this.sendChunks(target, chunks, opts);
    const editOpts = opts.buttons ? { buttons: opts.buttons } : {};
    try {
      try {
        await port.edit(scope.chatId, messageId, { format, text: first }, editOpts);
      } catch (err) {
        if (!(err instanceof ChannelFormatError) || format === "plain") throw err;
        this.log.warn("channel rejected rich text on edit, falling back to plain text", { scopeKey, messageId, err, sample: first.slice(0, 300) });
        await port.edit(scope.chatId, messageId, { format: "plain", text: this.plainFallback(format, first) }, editOpts);
      }
    } catch (err) {
      this.log.warn("placeholder edit failed, sending new messages instead", { scopeKey, messageId, err });
      const ids = await this.sendChunks(target, chunks, opts);
      // The reply stands on its own now: the placeholder with its preview goes away.
      await this.deleteMessage(scopeKey, messageId);
      return ids;
    }
    if (opts.record !== false) this.recordOutgoing(port, scopeKey, messageId, this.plainOf(format, first), opts.replyTo, "text", opts.threadId);
    return this.sendChunks(target, rest, { ...opts, replyTo: undefined, buttons: undefined, draftId: undefined }, [messageId]);
  }

  async deleteMessage(scopeKey: string, messageId: string): Promise<boolean> {
    try {
      const { scope, port } = this.target(scopeKey);
      return port.deleteMessage ? await port.deleteMessage(scope.chatId, messageId) : false;
    } catch (err) {
      this.log.debug("deleteMessage failed", { scopeKey, messageId, err });
      return false;
    }
  }

  /** Deletes messages one by one; failures are reported, not thrown. */
  async deleteMessages(
    scopeKey: string,
    messageIds: readonly string[],
  ): Promise<{ submitted: string[]; failed: string[]; errors: string[] }> {
    const unique = [...new Set(messageIds)];
    const submitted: string[] = [];
    const failed: string[] = [];
    const errors: string[] = [];
    let target: Target;
    try {
      target = this.target(scopeKey);
    } catch (err) {
      return { submitted, failed: unique, errors: [err instanceof Error ? err.message : String(err)] };
    }
    const { scope, port } = target;
    if (!port.deleteMessage) return { submitted, failed: unique, errors: [`channel ${port.platform} cannot delete messages`] };
    for (const id of unique) {
      try {
        if (await port.deleteMessage(scope.chatId, id)) submitted.push(id);
        else failed.push(id);
      } catch (err) {
        failed.push(id);
        const message = err instanceof Error ? err.message : String(err);
        if (!errors.includes(message)) errors.push(message);
      }
    }
    if (failed.length) this.log.warn("some messages could not be deleted", { scopeKey, failed: failed.length });
    return { submitted, failed, errors };
  }

  /**
   * Sends text built in memory as a file (§8.4 history export): UTF-8 bytes go
   * straight into the upload, nothing touches the disk. The content and caption
   * pass the same privacy scrub as every other outgoing text.
   */
  async sendDocumentBuffer(
    scopeKey: string,
    filename: string,
    contentUtf8: string,
    caption?: string,
    opts: { replyTo?: string; threadId?: string } = {},
  ): Promise<string> {
    const { scope, port } = this.target(scopeKey);
    if (!port.sendDocument) throw new ChannelUnsupportedError(`channel ${port.platform} cannot send files`);
    const bytes = new Uint8Array(Buffer.from(this.scrub(scopeKey, contentUtf8), "utf-8"));
    const text = caption ? this.scrub(scopeKey, caption) : undefined;
    const id = await port.sendDocument(scope.chatId, { name: filename, bytes }, text, opts);
    this.recordOutgoing(port, scopeKey, id, `${mediaPlaceholder("document", filename)}${text ? ` ${text}` : ""}`, opts.replyTo, "media", opts.threadId);
    return id;
  }

  /**
   * Uploads one media message. The caption passes the privacy scrub; the bytes
   * are sent as they are (size-capped). A channel without `sendMedia` can
   * still take `document` media through `sendDocument`; anything else throws
   * `ChannelUnsupportedError`.
   */
  async sendMedia(scopeKey: string, media: OutboundMedia, opts: SendOptions = {}): Promise<string> {
    const { scope, port } = this.target(scopeKey);
    if (!(media.bytes instanceof Uint8Array) || media.bytes.byteLength === 0) throw new OutboundValidationError("media has no content");
    if (media.bytes.byteLength > MAX_MEDIA_BYTES) throw new OutboundValidationError(`media is larger than ${MAX_MEDIA_BYTES / 1024 / 1024} MiB`);
    const filename = media.filename?.trim();
    if (!filename) throw new OutboundValidationError("media needs a file name");
    const caption = media.caption ? this.scrub(scopeKey, media.caption) : undefined;
    const outbound = { ...media, filename, caption };
    if (outbound.thumbnail !== undefined) {
      if (!(outbound.thumbnail instanceof Uint8Array) || outbound.thumbnail.byteLength > 200 * 1024) {
        throw new OutboundValidationError("thumbnail must be a byte array of at most 200 KiB");
      }
      const mime = imageMime(outbound.thumbnail);
      if (mime !== "image/jpeg" && mime !== "image/png") throw new OutboundValidationError("thumbnail must be JPEG or PNG");
    }
    const sendOpts = { replyTo: opts.replyTo, threadId: opts.threadId, silent: opts.silent, buttons: opts.buttons };
    let id: string;
    if (port.sendMedia) {
      for (const key of ["title", "performer"] as const) {
        const value = outbound[key];
        const clean = value && this.scrub(scopeKey, value.replace(/[\p{Cc}\p{Cf}]/gu, "")).trim();
        if (clean) outbound[key] = Array.from(clean).slice(0, 128).join("").trimEnd();
        else delete outbound[key];
      }
      id = await port.sendMedia(scope.chatId, outbound, sendOpts);
    } else if (media.kind === "document" && port.sendDocument) {
      id = await port.sendDocument(scope.chatId, { name: filename, bytes: media.bytes }, caption, sendOpts);
    } else {
      throw new ChannelUnsupportedError(`channel ${port.platform} cannot send ${media.kind} media`);
    }
    if (opts.record !== false) {
      const attachment: StoredAttachment = { kind: media.kind, name: filename, size: media.bytes.byteLength, ...(media.mime ? { mime: media.mime } : {}) };
      this.recordOutgoing(port, scopeKey, id, `${mediaPlaceholder(media.kind, filename)}${caption ? ` ${caption}` : ""}`, opts.replyTo, "media", opts.threadId, [attachment]);
    }
    return id;
  }

  /** Sets (or with `null` / an empty string removes) the bot's reaction on a message. */
  async react(scopeKey: string, messageId: string, emoji: string | null): Promise<void> {
    const { scope, port } = this.target(scopeKey);
    if (!port.react) throw new ChannelUnsupportedError(`channel ${port.platform} cannot react to messages`);
    const value = emoji?.trim() ? emoji.trim() : null;
    await port.react(scope.chatId, messageId, value);
  }

  /** Posts a poll; every text passes the privacy scrub. Returns the poll's message id. */
  async sendPoll(scopeKey: string, poll: OutboundPoll, opts: SendOptions = {}): Promise<string> {
    const { scope, port } = this.target(scopeKey);
    if (!port.sendPoll) throw new ChannelUnsupportedError(`channel ${port.platform} cannot send polls`);
    const clean = this.checkedPoll(scopeKey, poll);
    const id = await port.sendPoll(scope.chatId, clean, { replyTo: opts.replyTo, threadId: opts.threadId, silent: opts.silent });
    if (opts.record !== false) {
      const label = td(clean.type === "quiz" ? "chat.history.quiz" : "chat.history.poll");
      const lines = [`[${label}] ${clean.question}`, ...clean.options.map((option, i) => `${i + 1}. ${option}`)];
      this.recordOutgoing(port, scopeKey, id, lines.join("\n"), opts.replyTo, "media", opts.threadId, [{ kind: "poll" }]);
    }
    return id;
  }

  /** Closes a poll the bot posted. */
  async stopPoll(scopeKey: string, messageId: string): Promise<void> {
    const { scope, port } = this.target(scopeKey);
    if (!port.stopPoll) throw new ChannelUnsupportedError(`channel ${port.platform} cannot close polls`);
    await port.stopPoll(scope.chatId, messageId);
  }

  private checkedPoll(scopeKey: string, poll: OutboundPoll): OutboundPoll {
    const question = this.scrub(scopeKey, String(poll.question ?? "").trim());
    if (!question) throw new OutboundValidationError("a poll needs a question");
    if (question.length > POLL_LIMITS.questionChars) throw new OutboundValidationError(`a poll question has at most ${POLL_LIMITS.questionChars} characters`);
    const options = (Array.isArray(poll.options) ? poll.options : []).map((option) => this.scrub(scopeKey, String(option ?? "").trim()));
    if (options.length < POLL_LIMITS.minOptions || options.length > POLL_LIMITS.maxOptions) {
      throw new OutboundValidationError(`a poll needs ${POLL_LIMITS.minOptions}–${POLL_LIMITS.maxOptions} options`);
    }
    if (options.some((option) => !option || option.length > POLL_LIMITS.optionChars)) {
      throw new OutboundValidationError(`poll options must be 1–${POLL_LIMITS.optionChars} characters`);
    }
    const type = poll.type ?? "regular";
    const index = poll.correctOptionIndex;
    if (type === "quiz" && (index === undefined || !Number.isInteger(index) || index < 0 || index >= options.length)) {
      throw new OutboundValidationError("a quiz needs correctOptionIndex pointing at one of its options");
    }
    if (type === "quiz" && poll.allowsMultipleAnswers) throw new OutboundValidationError("a quiz cannot allow multiple answers");
    const explanation = poll.explanation?.trim() ? this.scrub(scopeKey, poll.explanation.trim()).slice(0, POLL_LIMITS.explanationChars) : undefined;
    return {
      question,
      options,
      type,
      ...(poll.isAnonymous !== undefined ? { isAnonymous: poll.isAnonymous } : {}),
      ...(poll.allowsMultipleAnswers !== undefined ? { allowsMultipleAnswers: poll.allowsMultipleAnswers } : {}),
      ...(type === "quiz" ? { correctOptionIndex: index } : {}),
      ...(explanation && type === "quiz" ? { explanation } : {}),
      ...(poll.openPeriodSec !== undefined ? { openPeriodSec: poll.openPeriodSec } : {}),
    };
  }

  /** Acknowledges a button press; best effort. */
  async answerAction(instanceId: string, actionId: string, text?: string, alert = false): Promise<void> {
    try {
      await this.channels.findPort(instanceId)?.answerAction?.(actionId, text, alert);
    } catch (err) {
      this.log.debug("answerAction failed", { instanceId, err });
    }
  }

  async sendChatAction(scopeKey: string, action: ChatAction, threadId?: string): Promise<void> {
    if (!CHAT_ACTIONS.includes(action)) return;
    try {
      const { scope, port } = this.target(scopeKey);
      if (port.sendChatAction) await port.sendChatAction(scope.chatId, action, threadId);
      else await port.sendTyping?.(scope.chatId, threadId);
    } catch (err) {
      this.log.debug("sendChatAction failed", { action, err });
    }
  }

  async sendTyping(scopeKey: string, threadId?: string): Promise<void> {
    try {
      const { scope, port } = this.target(scopeKey);
      await port.sendTyping?.(scope.chatId, threadId);
    } catch {
      // typing indicators are best-effort
    }
  }

  /**
   * Returns false when the channel or the conversation does not support
   * streaming previews, and `"stopped"` when the reader stopped this draft.
   */
  async sendDraft(scopeKey: string, draftId: number, html: string, opts: SendDraftOptions = {}): Promise<boolean | "stopped"> {
    const { scope, port } = this.target(scopeKey);
    if (!port.sendDraft) return false;
    const format = port.capabilities.richFormat;
    const { markdown, ...portOpts } = opts;
    let chunk: string;
    if (markdown) {
      // An answer in the making: open marks are closed first, then it is compiled like a finished reply.
      chunk = formatOutboundChunks(this.scrub(scopeKey, completeMarkdown(html)), format, port.capabilities.maxMessageLength)[0] ?? "";
    } else {
      // A preview may end in the middle of a tag; drop the unfinished tag before sanitizing.
      const clean = sanitizeHtml(this.scrub(scopeKey, html).replace(/<\/?[a-z][^<>]*$/i, ""), { markdown: false });
      chunk = formatOutboundChunks(clean, format, port.capabilities.maxMessageLength, { markdown: false })[0] ?? "";
    }
    try {
      return await port.sendDraft(scope.chatId, draftId, { format, text: chunk }, portOpts);
    } catch (err) {
      if (opts.signal?.aborted || !(err instanceof ChannelFormatError) || format === "plain") throw err;
      return port.sendDraft(scope.chatId, draftId, { format: "plain", text: this.plainOf(format, chunk) }, portOpts);
    }
  }

  private recordOutgoing(
    port: ChannelPort,
    scopeKey: string,
    messageId: string,
    content: string,
    replyTo: string | undefined,
    kind: "text" | "media" = "text",
    /** Thread the message was sent into (stored so thread histories stay separate). */
    threadId?: string,
    attachments?: StoredAttachment[],
  ): void {
    try {
      const me = port.identity;
      this.repos.messages.upsert({
        scopeKey,
        messageId,
        threadId,
        senderId: me.id,
        senderName: me.name,
        replyToId: replyTo ?? null,
        kind,
        content,
        ...(attachments ? { attachments } : {}),
        createdAt: Date.now(),
      });
    } catch (err) {
      this.log.warn("failed to record outgoing message", { scopeKey, messageId, err });
    }
  }
}
