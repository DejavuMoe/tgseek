import type { Repos } from "../db/repo";
import { htmlToPlain, sanitizeHtml, splitPlain } from "../format/html";
import type { TableOptions } from "../format/table";
import { compileMarkdown } from "../format/renderer";
import type { Logger } from "../logger";
import type { PrivacyGuard } from "../privacy";
import { scopeFromKey, type Scope } from "../scope";
import { formatOutboundChunks } from "./format";
import { ChannelUnavailableError, type ChannelRegistry } from "./registry";
import {
  ChannelFormatError,
  type ButtonRows,
  type ChannelCapabilities,
  type ChannelDirectory,
  type ChannelIdentity,
  type ChannelModeration,
  type ChannelPort,
  type OutboundMessage,
} from "./types";

export interface SendOptions {
  replyTo?: string;
  threadId?: string;
  /** Buttons under the first message. */
  buttons?: ButtonRows;
  silent?: boolean;
  /** Store the sent text in `messages` so it appears in later context windows. Default true. */
  record?: boolean;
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
}

/** The channel of the conversation cannot do what was asked (no moderation, no files, …). */
export class ChannelUnsupportedError extends Error {
  override name = "ChannelUnsupportedError";
}

/** How many message ids one `deleteMessages` round reports on. */
export const DELETE_BATCH_SIZE = 100;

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
    private readonly channels: Pick<ChannelRegistry, "findPort">,
    private readonly repos: Pick<Repos, "messages">,
    private readonly log: Logger,
    /** Scrubs server details and secrets from every outgoing text (§6.5). */
    private readonly privacy?: Pick<PrivacyGuard, "forChat">,
  ) {}

  private scrub(scopeKey: string, text: string): string {
    return this.privacy ? this.privacy.forChat(scopeKey, text) : text;
  }

  private target(scopeKey: string): Target {
    const scope = scopeFromKey(scopeKey);
    const port = this.channels.findPort(scope.instanceId);
    if (!port) throw new ChannelUnavailableError(scope.instanceId);
    return { scope, port };
  }

  /** True when the channel instance of the conversation is connected. */
  isAvailable(scopeKey: string): boolean {
    try {
      this.target(scopeKey);
      return true;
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
    return this.sendChunks(target, formatOutboundChunks(this.scrub(scopeKey, html), richFormat, maxMessageLength), opts);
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

  private plainOf(format: OutboundMessage["format"], chunk: string): string {
    return format === "html" ? htmlToPlain(chunk) : chunk;
  }

  private async sendChunks({ scope, port }: Target, chunks: string[], opts: SendOptions): Promise<string[]> {
    const format = port.capabilities.richFormat;
    const ids: string[] = [];
    for (const [i, chunk] of chunks.entries()) {
      const first = i === 0;
      const sendOpts = {
        replyTo: first ? opts.replyTo : undefined,
        threadId: opts.threadId,
        silent: opts.silent,
        buttons: first ? opts.buttons : undefined,
      };
      let id: string;
      try {
        id = await port.send(scope.chatId, { format, text: chunk }, sendOpts);
      } catch (err) {
        if (!(err instanceof ChannelFormatError) || format === "plain") throw err;
        this.log.warn("channel rejected rich text, falling back to plain text", { scopeKey: scope.key, err, sample: chunk.slice(0, 300) });
        id = await port.send(scope.chatId, { format: "plain", text: this.plainOf(format, chunk) }, sendOpts);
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
      });
      ids.push(id);
      if (opts.record !== false) this.recordOutgoing(target.port, scopeKey, id, chunk, first ? opts.replyTo : undefined, "text", opts.threadId);
    }
    return ids;
  }

  /** Edits a message to sanitized rich text (first chunk only), with plain-text fallback. */
  async editHtml(scopeKey: string, messageId: string, html: string, opts: { buttons?: ButtonRows } = {}): Promise<void> {
    const { scope, port } = this.target(scopeKey);
    if (!port.edit) throw new ChannelUnsupportedError(`channel ${port.platform} cannot edit messages`);
    const format = port.capabilities.richFormat;
    const chunk = formatOutboundChunks(this.scrub(scopeKey, html), format, port.capabilities.maxMessageLength)[0] ?? "…";
    try {
      await port.edit(scope.chatId, messageId, { format, text: chunk }, opts);
    } catch (err) {
      if (!(err instanceof ChannelFormatError) || format === "plain") throw err;
      await port.edit(scope.chatId, messageId, { format: "plain", text: this.plainOf(format, chunk) }, opts);
    }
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
        await port.edit(scope.chatId, messageId, { format: "plain", text: this.plainOf(format, first) }, editOpts);
      }
    } catch (err) {
      this.log.warn("placeholder edit failed, sending new messages instead", { scopeKey, messageId, err });
      return this.sendChunks(target, chunks, opts);
    }
    if (opts.record !== false) this.recordOutgoing(port, scopeKey, messageId, this.plainOf(format, first), opts.replyTo, "text", opts.threadId);
    const restIds = rest.length ? await this.sendChunks(target, rest, { ...opts, replyTo: undefined, buttons: undefined }) : [];
    return [messageId, ...restIds];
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
    this.recordOutgoing(port, scopeKey, id, `[文件 ${filename}]${text ? ` ${text}` : ""}`, opts.replyTo, "media", opts.threadId);
    return id;
  }

  /** Acknowledges a button press; best effort. */
  async answerAction(instanceId: string, actionId: string, text?: string, alert = false): Promise<void> {
    try {
      await this.channels.findPort(instanceId)?.answerAction?.(actionId, text, alert);
    } catch (err) {
      this.log.debug("answerAction failed", { instanceId, err });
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

  /** Returns false when the channel or the conversation does not support streaming previews. */
  async sendDraft(scopeKey: string, draftId: number, html: string, opts: SendDraftOptions = {}): Promise<boolean> {
    const { scope, port } = this.target(scopeKey);
    if (!port.sendDraft) return false;
    const format = port.capabilities.richFormat;
    // A preview may end in the middle of a tag; drop the unfinished tag before sanitizing.
    const clean = sanitizeHtml(this.scrub(scopeKey, html).replace(/<\/?[a-z][^<>]*$/i, ""), { markdown: false });
    const chunk = formatOutboundChunks(clean, format, port.capabilities.maxMessageLength, { markdown: false })[0] ?? "";
    try {
      return await port.sendDraft(scope.chatId, draftId, { format, text: chunk }, opts);
    } catch (err) {
      if (opts.signal?.aborted || !(err instanceof ChannelFormatError) || format === "plain") throw err;
      return port.sendDraft(scope.chatId, draftId, { format: "plain", text: this.plainOf(format, chunk) }, opts);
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
        createdAt: Date.now(),
      });
    } catch (err) {
      this.log.warn("failed to record outgoing message", { scopeKey, messageId, err });
    }
  }
}
