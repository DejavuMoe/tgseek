/**
 * Platform-agnostic chat channel contracts. The core ships no platform of its
 * own: every chat platform (Telegram, Discord, Slack, Feishu/Lark, Matrix, …)
 * is a channel plugin that implements `ChannelAdapter`, so the agent loop,
 * RBAC, memory and scheduler never depend on a platform SDK.
 *
 * A *channel instance* is one configured connection (one bot account) of a
 * platform; its id is the first segment of every scope key it produces
 * (`<instanceId>:<chat|channel|dm>:<chatId>`).
 *
 * Ids are opaque strings everywhere: 1 to 128 characters of `A-Za-z0-9_.@!+=-`
 * (no `:` and no whitespace). One rule applies to direct
 * messages: **the chat id of a `dm` conversation is the peer's user id**. A
 * platform whose DM channels have ids of their own maps between the two inside
 * its adapter. The core relies on this to recognise "the owner's DM".
 */
import type { ChatType, PlatformId } from "./scope";

export type { PlatformId } from "./scope";

const CHANNEL_TOOL_RESULT_BRAND = Symbol.for("tgseek.ChannelToolResult");

/**
 * Return from a native channel tool that posted its result outside the core sending port.
 * Only data goes to the model. Report an ambiguous send as uncertain instead of retrying it.
 * Since SDK 2.4.0.
 */
export class ChannelToolResult {
  readonly [CHANNEL_TOOL_RESULT_BRAND] = true;

  /** Recognizes results across copies of the SDK. */
  static is(value: unknown): value is ChannelToolResult {
    return typeof value === "object" && value !== null && CHANNEL_TOOL_RESULT_BRAND in value && value[CHANNEL_TOOL_RESULT_BRAND] === true;
  }

  constructor(readonly data: unknown, readonly post: {
    /** Defaults to the calling conversation. Must belong to this channel instance. */
    targetScopeKey?: string;
    /** Text replaces the scheduled final reply. Media can still need a separate answer. */
    kind: "text" | "media";
    certainty: "sent" | "uncertain";
  }) {}
}

/** How a stored message came in: plain text, a caption, media without words, or a channel post. */
export type MessageKind = "text" | "caption" | "media" | "channel_post";

/** What history keeps of an attachment: metadata only, never the bytes. */
export interface StoredAttachment {
  kind: string;
  name?: string;
  mime?: string;
  size?: number;
}

/** What a platform can render and do; callers degrade gracefully on `false`. */
export interface ChannelCapabilities {
  /**
   * Rich text dialect the port accepts in `send()`. tgseek always writes its
   * canonical HTML subset (`src/format/html.ts`); the core converts it to
   * Markdown or plain text for ports that ask for those.
   */
  richFormat: "html" | "markdown" | "plain";
  /** Hard per-message length limit (characters) the chunker must respect. */
  maxMessageLength: number;
  /** Sub-conversations inside a chat (forum topics, threads). */
  supportsThreads: boolean;
  supportsEdit: boolean;
  supportsDelete: boolean;
  supportsFiles: boolean;
  supportsTyping: boolean;
  /** Buttons under a message that report back as `action` events. */
  supportsButtons: boolean;
  /** Restrict / ban / delete-for-others style moderation actions. */
  supportsModeration: boolean;
  /**
   * Streamed previews (`sendDraft`) are shown while an answer is written. Optional and informative: the core still
   * checks whether the port has `sendDraft`. Since SDK 2.6.0.
   */
  supportsStreamingDrafts?: boolean;
  /** Emoji reactions can be set on a message (`react`). Optional and informative. Since SDK 2.6.0. */
  supportsReactions?: boolean;
  /** Polls can be posted and stopped (`sendPoll` / `stopPoll`). Optional and informative. Since SDK 2.6.0. */
  supportsPolls?: boolean;
}

/** The bot's own account on a channel instance. */
export interface ChannelIdentity {
  platform: PlatformId;
  id: string;
  name: string;
  username?: string;
}

/** A button under a message: `data` comes back in an `action` event, `url` opens a link. */
export interface MessageButton {
  text: string;
  data?: string;
  url?: string;
}
export type ButtonRows = MessageButton[][];

/**
 * One ready-to-send message: either in the dialect the port declared in
 * `capabilities.richFormat`, or `plain` (every port accepts plain text; it is
 * the fallback when the platform rejects rich markup).
 */
export interface OutboundMessage {
  format: ChannelCapabilities["richFormat"];
  text: string;
}

export interface OutboundOptions {
  /** Message id to reply to (best effort: sending still succeeds if it is gone). */
  replyTo?: string;
  /** Thread / forum topic to post into. */
  threadId?: string;
  /** Send without a notification sound, where supported. */
  silent?: boolean;
  buttons?: ButtonRows;
  /**
   * When finalizing a streamed preview sent via `sendDraft`, carries that draft's id so a driver that edits previews
   * into the final message can adopt the exact draft without guessing. Set on the first message of the final answer
   * only; later chunks of a long answer never carry it. Since SDK 2.6.0.
   */
  draftId?: number;
}

/** Best-effort activity indicators (SDK 2.8.0). */
export const CHAT_ACTIONS = ["typing", "upload_photo", "upload_audio", "upload_video", "record_voice", "upload_document"] as const;
export type ChatAction = (typeof CHAT_ACTIONS)[number];

/** Kinds of media a channel can upload (`OutboundMedia.kind`). */
export const OUTBOUND_MEDIA_KINDS = ["photo", "audio", "voice", "video", "animation", "document", "sticker"] as const;
export type OutboundMediaKind = (typeof OUTBOUND_MEDIA_KINDS)[number];

/**
 * One file to upload as a platform media message. Bytes stay in memory; the
 * core scrubs `caption` before the port sees it. A port maps `kind` to the
 * closest native message type and may send anything it cannot show natively
 * as a plain document.
 */
export interface OutboundMedia {
  kind: OutboundMediaKind;
  bytes: Uint8Array;
  filename: string;
  mime?: string;
  /** Plain text shown under the media (already scrubbed). */
  caption?: string;
  /** Track or video title, already scrubbed (SDK 2.8.0). */
  title?: string;
  /** Audio artist or performer, already scrubbed (SDK 2.8.0). */
  performer?: string;
  /** JPEG or PNG cover, at most 200 KiB (SDK 2.8.0). */
  thumbnail?: Uint8Array;
  durationSec?: number;
  width?: number;
  height?: number;
}

/** A poll to post (Telegram, Discord, …); text fields are already scrubbed. */
export interface OutboundPoll {
  question: string;
  options: string[];
  /** Default: the platform's default (usually anonymous). */
  isAnonymous?: boolean;
  allowsMultipleAnswers?: boolean;
  /** `quiz` has exactly one correct option (`correctOptionIndex`). */
  type?: "regular" | "quiz";
  /** Zero-based index into `options`; required for `quiz`. */
  correctOptionIndex?: number;
  /** Shown after a wrong quiz answer. */
  explanation?: string;
  /** Closes the poll automatically after this many seconds. */
  openPeriodSec?: number;
}

/**
 * Thrown by `send()` / `edit()` when the platform rejected the markup of a
 * rich message. The core retries the same content as plain text.
 */
export class ChannelFormatError extends Error {
  override name = "ChannelFormatError";
}

/** A member of a conversation as the platform reports it. */
export interface ChannelMember {
  id: string;
  name: string;
  username?: string;
  isBot: boolean;
  /** `left` covers "never joined"; `restricted` members are present but limited. */
  status: "owner" | "admin" | "member" | "restricted" | "left" | "banned";
  /** In a broadcast channel: whether this member may publish posts. Absent means unknown. */
  canPost?: boolean;
}

/** A conversation as the platform reports it (lookup result). */
export interface ChannelChatInfo {
  chatId: string;
  chatType: ChatType;
  title: string;
  username?: string;
}

/** Moderation actions; a port without them simply omits `moderation`. */
export interface ChannelModeration {
  /** Stops the member from posting, optionally until `untilMs` (epoch ms). */
  mute(chatId: string, userId: string, untilMs?: number): Promise<void>;
  /** Restores the default member permissions of the chat. */
  unmute(chatId: string, userId: string): Promise<void>;
  ban(chatId: string, userId: string, opts?: { untilMs?: number; revokeMessages?: boolean }): Promise<void>;
  unban(chatId: string, userId: string): Promise<void>;
  /** Removes a member who may join again later. */
  kick(chatId: string, userId: string): Promise<void>;
  /**
   * Limits what every non-admin member may do (`all`: nothing may be posted;
   * `links`: no link previews or media). Returns an opaque snapshot that
   * `unlockChat` uses to restore the previous state.
   */
  lockChat?(chatId: string, mode: "all" | "links"): Promise<unknown>;
  unlockChat?(chatId: string, snapshot: unknown): Promise<void>;
  approveJoinRequest?(chatId: string, userId: string): Promise<void>;
  declineJoinRequest?(chatId: string, userId: string): Promise<void>;
  /** Pins a message in the chat (`silent` suppresses member notifications where supported). */
  pin?(chatId: string, messageId: string, silent?: boolean): Promise<void>;
  /** Unpins a specific message, or the latest pinned message when `messageId` is omitted and the platform allows it. */
  unpin?(chatId: string, messageId?: string): Promise<void>;
  /** Unpins every pinned message in the chat. */
  unpinAll?(chatId: string): Promise<void>;
  /**
   * Stops a channel or another chat from posting in the group on its behalf (`InboundSender.kind` `chat`; Telegram's
   * `banChatSenderChat`). The core's group rules use it; since SDK 2.3.0.
   */
  banSenderChat?(chatId: string, senderChatId: string): Promise<void>;
}

/** Read-only lookups; a port without them simply omits `directory`. */
export interface ChannelDirectory {
  /** By chat id or public handle; null when the platform does not know the chat. */
  lookupChat?(query: string): Promise<ChannelChatInfo | null>;
  getMember?(chatId: string, userId: string, signal?: AbortSignal): Promise<ChannelMember | null>;
  listAdministrators?(chatId: string): Promise<ChannelMember[]>;
  /**
   * Public profile of a user (name, handle, bio, avatar); null when the
   * platform does not know the user. The avatar is loaded only on demand.
   */
  getUserProfile?(userId: string): Promise<ChannelUserProfile | null>;
}

/** A user's public profile as the platform reports it. */
export interface ChannelUserProfile {
  userId: string;
  displayName?: string;
  username?: string;
  bio?: string;
  /** Current profile photo; bytes are downloaded only when `load()` is called. */
  avatar?: InboundImage;
}

/**
 * Outbound gateway of one channel instance. Every method takes the platform's
 * own chat id. `send()` and `edit()` receive one message that is already
 * sanitized, converted to the declared dialect and within the length limit.
 */
export interface ChannelPort {
  readonly instanceId: string;
  readonly platform: PlatformId;
  readonly capabilities: ChannelCapabilities;
  readonly identity: ChannelIdentity;
  /** Sends one message and returns its id. */
  send(chatId: string, message: OutboundMessage, opts?: OutboundOptions): Promise<string>;
  edit?(chatId: string, messageId: string, message: OutboundMessage, opts?: { buttons?: ButtonRows }): Promise<void>;
  /** Resolves false when the message could not be deleted. */
  deleteMessage?(chatId: string, messageId: string): Promise<boolean>;
  /** Uploads bytes as a file; returns the message id. */
  sendDocument?(chatId: string, file: { name: string; bytes: Uint8Array }, caption?: string, opts?: OutboundOptions): Promise<string>;
  /** Best-effort "typing…" indicator; never throws. */
  sendTyping?(chatId: string, threadId?: string): Promise<void>;
  /** Best-effort activity indicator, never throws. The core falls back to sendTyping when absent (SDK 2.8.0). */
  sendChatAction?(chatId: string, action: ChatAction, threadId?: string): Promise<void>;
  /**
   * Shows or updates an ephemeral streaming preview. Resolves false when the
   * conversation does not support previews (the core then shows "typing…"),
   * and `"stopped"` when the reader stopped this draft: the core then ends the
   * turn and keeps what was written so far as the reply.
   */
  sendDraft?(chatId: string, draftId: number, message: OutboundMessage, opts?: { threadId?: string; signal?: AbortSignal }): Promise<boolean | "stopped">;
  /** Acknowledges a button press, optionally with a short notice to the user. */
  answerAction?(actionId: string, text?: string, alert?: boolean): Promise<void>;
  /**
   * Uploads one media message and returns its id. A port without it can still
   * send `document` media through `sendDocument`.
   */
  sendMedia?(chatId: string, media: OutboundMedia, opts?: OutboundOptions): Promise<string>;
  /** Sets the bot's reaction on a message; `null` removes it. */
  react?(chatId: string, messageId: string, emoji: string | null): Promise<void>;
  /** Posts a poll and returns its message id. */
  sendPoll?(chatId: string, poll: OutboundPoll, opts?: OutboundOptions): Promise<string>;
  /** Closes a poll the bot posted. */
  stopPoll?(chatId: string, messageId: string): Promise<void>;
  /** A link that opens the message in the platform's client; null when there is none. */
  messageLink?(chat: ChannelChatInfo, messageId: string): string | null;
  /**
   * Publishes the slash commands the bot answers, where the platform shows
   * such a list (Telegram's command menu). Called when the list changes; the
   * whole list is given each time. Best effort: a failure is logged only.
   */
  setCommands?(commands: readonly ChannelCommand[]): Promise<void>;
  readonly moderation?: ChannelModeration;
  readonly directory?: ChannelDirectory;
}

/** A slash command as a platform lists it: the name without `/`, and one line of what it does. */
export interface ChannelCommand {
  name: string;
  description: string;
}

/** An image attached to an incoming message, loaded into memory only when a turn needs it. */
export interface InboundImage {
  mime: string;
  /** Size in bytes when the platform reports it. */
  size?: number;
  /** Downloads the bytes (never written to disk). */
  load(signal?: AbortSignal): Promise<Uint8Array>;
}

/** Kinds of non-image files attached to an incoming message. */
export type InboundAttachmentKind = "voice" | "audio" | "video" | "animation" | "document" | "sticker";

/**
 * A non-image file attached to an incoming message (voice note, document,
 * sticker, …). Only metadata travels with the message; the bytes are
 * downloaded into memory when a turn asks for them and are never written to
 * disk by the core.
 */
export interface InboundAttachment {
  kind: InboundAttachmentKind;
  mime?: string;
  filename?: string;
  /** Size in bytes when the platform reports it. */
  size?: number;
  durationSec?: number;
  /** Downloads the bytes; a driver should enforce its own size cap. */
  load(signal?: AbortSignal): Promise<Uint8Array>;
}

export interface InboundSender {
  id: string;
  name: string;
  username?: string;
  isBot: boolean;
  /**
   * `user` (default) is a person or a bot account. `anonymous_admin` is an
   * administrator posting as the chat itself; `chat` is a post made on behalf
   * of a channel or another chat. Only `user` carries a real user id.
   * `anonymous_member`: the platform confirms an ordinary anonymous member.
   * Its id groups messages for flood control, never for user actions. Since SDK 2.4.0.
   */
  kind?: "user" | "anonymous_admin" | "anonymous_member" | "chat";
  /**
   * For kind `chat`: the chat is the group's own linked channel (a post the platform copies into the discussion
   * group, or a comment written as that channel). The core's group rules never act on it. Since SDK 2.3.0.
   */
  linkedChannel?: boolean;
}

/** Where a forwarded message originally came from, as far as the platform tells. */
export interface InboundForward {
  kind: "channel" | "chat" | "user" | "hidden_user";
  /** Source conversation (kind `channel` / `chat`). */
  chatId?: string;
  title?: string;
  username?: string | null;
  /** Source user (kind `user`). */
  userId?: string;
  isBot?: boolean;
  /** Display name (kind `user` / `hidden_user`). */
  name?: string;
}

/** The message another message replies to. */
export interface InboundReplyTarget {
  messageId: string;
  /** Author of the replied message; absent when the platform does not say. */
  sender?: InboundSender;
  text?: string;
  /** True when the replied message was sent by the bot account itself. */
  fromSelf?: boolean;
  forwardedFrom?: InboundForward;
  images?: InboundImage[];
  attachments?: InboundAttachment[];
}

/** A normalized incoming message, independent of the platform SDK's update shape. */
export interface InboundMessage {
  instanceId: string;
  platform: PlatformId;
  chatId: string;
  chatType: ChatType;
  chatTitle: string;
  chatUsername?: string | null;
  /** Forum topic / thread id inside the chat, when the platform has threads. */
  threadId?: string;
  messageId: string;
  sender: InboundSender;
  kind: MessageKind;
  /** Plain text (or a caption / media placeholder such as `[photo]`). */
  text: string;
  /** Platform link targets, including masked links. The link lock checks the first 50. Since SDK 2.4.0. */
  links?: string[];
  /** The message this one replies to, as far as the platform reports it. */
  replyTo?: InboundReplyTarget;
  forwardedFrom?: InboundForward;
  /** True when the message @-mentions the bot account. */
  mentionsSelf?: boolean;
  /**
   * The rest of `text` when the message begins with a mention of the bot account: the text with that one leading
   * mention and the white space after it removed (`@Bot /stop` gives `/stop`). The core reads a slash command from
   * it, so that a command works in a group that reaches the bot only by mention; `text` stays the whole message.
   *
   * Set it only from what the platform itself marks as a mention of this account at the very start of the message
   * (an entity, a segment, a mention record), never by comparing the bot's name with typed text, and never for a
   * mention further on. It counts only together with `mentionsSelf: true` and when `text` ends with it; the core
   * takes nothing but a slash command from it. Since SDK 2.2.1; an older core ignores it.
   */
  textAfterMention?: string;
  /** True for an edit of a message that was delivered before. */
  isEdit?: boolean;
  /**
   * True for a post of the group's linked channel that the platform copied into the group by itself (Telegram's
   * `is_automatic_forward`, which it also pins). Since SDK 2.3.0.
   */
  automaticForward?: boolean;
  images?: InboundImage[];
  /** Non-image files (metadata plus a lazy loader); only their metadata is stored in history. */
  attachments?: InboundAttachment[];
  /** Epoch milliseconds. */
  timestampMs: number;
  /** The platform's original update, for adapter-specific handling only. */
  raw?: unknown;
}

/** Someone joined, left or asked to join; or the bot itself was added or removed. */
export interface InboundMemberEvent {
  instanceId: string;
  platform: PlatformId;
  chatId: string;
  chatType: ChatType;
  chatTitle: string;
  chatUsername?: string | null;
  /**
   * `updated` is a change that is neither a join nor a leave (a promotion,
   * a restriction): it only refreshes cached administrator lists.
   */
  kind: "joined" | "left" | "join_request" | "self_added" | "self_removed" | "updated";
  user: InboundSender;
  /** Who caused the change, when it was not the user themselves. */
  actor?: InboundSender;
  /** The join is an approved join request (already vetted by an admin or by tgseek). */
  viaJoinRequest?: boolean;
  /** The change touched an administrator of the chat. */
  adminChanged?: boolean;
  /** Epoch milliseconds. */
  timestampMs: number;
}

/** A press of a message button. */
export interface InboundAction {
  instanceId: string;
  platform: PlatformId;
  chatId: string;
  chatType: ChatType;
  /** Id to pass to `ChannelPort.answerAction`. */
  actionId: string;
  /** The `data` of the pressed button. */
  data: string;
  messageId?: string;
  user: InboundSender;
  timestampMs: number;
}

/** What a service message announces. */
export const SERVICE_MESSAGE_KINDS = ["joined", "left", "pinned", "chat_changed", "video_chat", "topic", "other"] as const;
export type ServiceMessageKind = (typeof SERVICE_MESSAGE_KINDS)[number];

/**
 * A message the platform itself posts in a group: someone joined or left, a message was pinned, the title or the
 * photo changed (`chat_changed`), a video chat started or ended, a topic was created or changed, or another such
 * notice (`other`). The core's group rules may delete it; nothing of it is stored and it never wakes the bot.
 * Since SDK 2.3.0: a core before `0.6.9` cannot route it, so a driver that sends it declares `minCoreVersion` `0.6.9`.
 */
export interface InboundService {
  instanceId: string;
  platform: PlatformId;
  chatId: string;
  chatType: ChatType;
  chatTitle: string;
  /** The service message itself, for `ChannelPort.deleteMessage`. */
  messageId: string;
  kind: ServiceMessageKind;
  /** Epoch milliseconds. */
  timestampMs: number;
}

/** Most reactions one event may carry, and the longest one; more is cut by the core. */
export const MAX_REACTIONS_PER_EVENT = 20;
export const MAX_REACTION_CHARS = 64;

/**
 * Someone changed their reactions on a message. The core uses it as feedback
 * on its own replies only: a reaction on any other message is ignored and
 * nothing of it is stored.
 *
 * A reaction is the emoji itself where the platform has one ("👍"), else the
 * platform's name for it ("thumbsup", "+1"). A driver that knows only what
 * changed fills `added` / `removed`; one that knows everything the user has
 * on the message now also fills `current`.
 */
export interface InboundReaction {
  instanceId: string;
  platform: PlatformId;
  chatId: string;
  chatType: ChatType;
  /** The message that was reacted to. */
  messageId: string;
  /** Who reacted. Reactions of anonymous administrators and of chats are not delivered. */
  user: InboundSender;
  /** Everything this user has on the message after the change, when the platform says so. */
  current?: string[];
  added: string[];
  removed: string[];
  /** Epoch milliseconds. */
  timestampMs: number;
}

export type InboundEvent =
  | { type: "message"; message: InboundMessage }
  | { type: "member"; event: InboundMemberEvent }
  | { type: "action"; action: InboundAction }
  | { type: "reaction"; reaction: InboundReaction }
  | { type: "service"; service: InboundService };

/** The channel instance an inbound event says it comes from. */
export function inboundInstanceId(event: InboundEvent): string {
  switch (event.type) {
    case "message": return event.message.instanceId;
    case "member": return event.event.instanceId;
    case "action": return event.action.instanceId;
    case "reaction": return event.reaction.instanceId;
    case "service": return event.service.instanceId;
  }
}

export type InboundSink = (event: InboundEvent) => void | Promise<void>;
