/**
 * Platform-agnostic chat channel contracts. Telegram is the first (and today
 * the only wired) implementation; other platforms (Discord, Slack,
 * Feishu/Lark, Matrix, WeCom, …) plug in by implementing `ChannelAdapter`, so
 * the agent loop, RBAC and memory code never depend on a platform SDK.
 *
 * Ids are strings everywhere: Telegram's numeric ids are stringified, other
 * platforms use their native ids (snowflakes, `U01ABC23`, `oc_…`). Scope keys
 * for a conversation come from `platformScopeKey()` in `src/scope.ts`.
 */
import type { ConversationScopeType, PlatformId } from "../scope";

export type { PlatformId } from "../scope";

/** What a platform can render and do; callers degrade gracefully on `false`. */
export interface ChannelCapabilities {
  /**
   * Rich text dialect the platform renders. tgseek always produces its
   * canonical Telegram HTML subset; `formatOutboundChunks()` converts it.
   */
  richFormat: "telegram-html" | "markdown" | "plain";
  /** Hard per-message length limit (characters) the chunker must respect. */
  maxMessageLength: number;
  /** Sub-conversations inside a chat (Telegram forum topics, Discord/Slack threads). */
  supportsThreads: boolean;
  supportsEdit: boolean;
  supportsDelete: boolean;
  supportsFiles: boolean;
  supportsTyping: boolean;
  supportsStickers: boolean;
  /** Restrict / ban / delete-for-others style moderation actions. */
  supportsModeration: boolean;
}

/** The bot's own account on a platform. */
export interface ChannelIdentity {
  platform: PlatformId;
  id: string;
  name: string;
  username?: string;
}

/** A normalized incoming message, independent of the platform SDK's update shape. */
export interface InboundMessage {
  platform: PlatformId;
  chatId: string;
  chatType: ConversationScopeType;
  chatTitle: string;
  /** Forum topic / thread id inside the chat, when the platform has threads. */
  threadId?: string;
  messageId: string;
  senderId: string;
  senderName: string;
  senderUsername?: string;
  isBot: boolean;
  /** Plain text (or a caption / media placeholder such as `[图片]`). */
  text: string;
  replyToMessageId?: string;
  /** Epoch milliseconds. */
  timestampMs: number;
  /** The platform's original update, for adapter-specific handling only. */
  raw?: unknown;
}

export interface OutboundOptions {
  /** Message id to reply to (best effort: sending still succeeds if it is gone). */
  replyTo?: string;
  /** Thread / forum topic to post into. */
  threadId?: string;
  /** Send without a notification sound, where supported. */
  silent?: boolean;
  disableLinkPreview?: boolean;
  /** Store the sent text in the message archive so it appears in later context. Default true. */
  record?: boolean;
}

/**
 * Outbound gateway of one platform. Every method takes the platform's own
 * chat id; content is always tgseek's canonical Telegram HTML (rich) or plain
 * text, and the implementation converts and chunks it for its platform.
 */
export interface ChannelPort {
  readonly platform: PlatformId;
  readonly capabilities: ChannelCapabilities;
  readonly identity: ChannelIdentity;
  /** Sends rich text, split into as many messages as needed; returns their ids. */
  sendRichText(chatId: string, html: string, opts?: OutboundOptions): Promise<string[]>;
  sendPlainText(chatId: string, text: string, opts?: OutboundOptions): Promise<string[]>;
  editRichText?(chatId: string, messageId: string, html: string): Promise<void>;
  /** Resolves false when the message could not be deleted. */
  deleteMessage?(chatId: string, messageId: string): Promise<boolean>;
  /** Uploads in-memory UTF-8 text as a file; returns the message id. */
  sendDocument?(chatId: string, filename: string, contentUtf8: string, caption?: string, opts?: OutboundOptions): Promise<string>;
  /** Best-effort "typing…" indicator; never throws. */
  sendTyping?(chatId: string, threadId?: string): Promise<void>;
}

/** Lifecycle of one platform connection (polling, websocket gateway, webhook server, …). */
export interface ChannelAdapter {
  readonly platform: PlatformId;
  readonly port: ChannelPort;
  isRunning(): boolean;
  /** Connects and starts delivering normalized messages to `onMessage`. */
  start(onMessage: (msg: InboundMessage) => void | Promise<void>): Promise<void>;
  stop(): Promise<void>;
}
