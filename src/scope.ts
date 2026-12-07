/**
 * Scope keys and capabilities shared by the auth middleware, the tool
 * executor and the repositories.
 */

export const CAPABILITIES = ["chat", "mod", "acl", "task", "system"] as const;
export type Capability = (typeof CAPABILITIES)[number];

/** Capabilities that may be stored in `acl_rules`. `system` is owner-only and never persisted. */
export const GRANTABLE_CAPABILITIES = ["chat", "mod", "acl", "task"] as const;
export type GrantableCapability = (typeof GRANTABLE_CAPABILITIES)[number];

/** Capabilities that a non-owner `acl` holder may hand out or take away inside their own scope. */
export const DELEGABLE_CAPABILITIES: readonly GrantableCapability[] = ["chat", "mod"];

export const ROLE_SUBJECTS = ["tg_admin", "everyone"] as const;
export type RoleSubject = (typeof ROLE_SUBJECTS)[number];

export type ScopeType = "chat" | "channel" | "dm" | "global";

export interface Scope {
  key: string;
  type: ScopeType;
  /** Telegram chat id of the conversation (for `dm:*` this equals the user id). */
  chatId: number;
}

const SCOPE_KEY_RE = /^(global|chat:-?\d+|channel:-?\d+|dm:\d+)$/;

// ---------------------------------------------------------------------------
// Multi-platform scope keys
//
// Telegram keeps its legacy unprefixed keys (`chat:-100…`, `dm:123`) so every
// stored ACL rule, memory and job stays valid. Other platforms prefix the key
// with their id (`discord:chat:123…`, `slack:dm:U01ABC23`); their chat ids are
// opaque strings restricted to a safe alphabet without `:`.

export type PlatformId = "telegram" | "discord" | "slack" | "feishu" | "matrix" | (string & {});

export type ConversationScopeType = Exclude<ScopeType, "global">;

const PLATFORM_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const RAW_CHAT_ID_RE = /^[A-Za-z0-9_.@!+=-]{1,128}$/;
const PLATFORM_SCOPE_RE = /^([a-z][a-z0-9_-]{1,31}):(chat|channel|dm):([A-Za-z0-9_.@!+=-]{1,128})$/;
/** Words that can never be platform prefixes (they are scope types). */
const RESERVED_PLATFORMS = new Set(["global", "chat", "channel", "dm", "telegram"]);

export function isValidPlatformId(platform: string): boolean {
  return PLATFORM_RE.test(platform) && (platform === "telegram" || !RESERVED_PLATFORMS.has(platform));
}

/**
 * Scope key of a conversation on any platform. Telegram returns the exact
 * legacy key (`chat:-100123`); other platforms return `platform:type:id`.
 */
export function platformScopeKey(platform: PlatformId, type: ConversationScopeType, chatId: string): string {
  if (!isValidPlatformId(platform)) throw new Error(`invalid platform id: ${platform}`);
  if (type !== "chat" && type !== "channel" && type !== "dm") throw new Error(`invalid scope type: ${String(type)}`);
  if (platform === "telegram") {
    const key = `${type}:${chatId}`;
    if (!SCOPE_KEY_RE.test(key)) throw new Error(`invalid telegram chat id: ${chatId}`);
    return key;
  }
  if (!RAW_CHAT_ID_RE.test(chatId)) throw new Error(`invalid ${platform} chat id: ${chatId}`);
  return `${platform}:${type}:${chatId}`;
}

export interface ParsedPlatformScope {
  platform: PlatformId;
  type: ScopeType;
  /** The platform's own chat id; null for `global`. */
  rawChatId: string | null;
}

/** Splits any valid scope key into platform, type and raw chat id; throws on malformed keys. */
export function parsePlatformScope(key: string): ParsedPlatformScope {
  if (key === "global") return { platform: "telegram", type: "global", rawChatId: null };
  if (SCOPE_KEY_RE.test(key)) {
    const idx = key.indexOf(":");
    return { platform: "telegram", type: key.slice(0, idx) as ConversationScopeType, rawChatId: key.slice(idx + 1) };
  }
  const m = PLATFORM_SCOPE_RE.exec(key);
  if (m && isValidPlatformId(m[1]!) && m[1] !== "telegram") {
    return { platform: m[1]!, type: m[2] as ConversationScopeType, rawChatId: m[3]! };
  }
  throw new Error(`invalid scope key: ${key}`);
}

/** Legacy Telegram keys and `platform:type:id` keys of other platforms. */
export function isValidScopeKey(key: string): boolean {
  if (SCOPE_KEY_RE.test(key)) return true;
  try {
    parsePlatformScope(key);
    return true;
  } catch {
    return false;
  }
}

export function scopeTypeOf(key: string): ScopeType {
  if (key === "global") return "global";
  const prefix = key.slice(0, key.indexOf(":"));
  if (prefix === "chat" || prefix === "channel" || prefix === "dm") return prefix;
  if (isValidScopeKey(key)) return parsePlatformScope(key).type;
  throw new Error(`invalid scope key: ${key}`);
}

export function chatIdOfScope(key: string): number | null {
  const idx = key.indexOf(":");
  if (idx < 0) return null;
  const n = Number(key.slice(idx + 1));
  return Number.isSafeInteger(n) ? n : null;
}

export type TelegramChatType = "private" | "group" | "supergroup" | "channel";

/** Rebuilds a conversation scope from its key (jobs store only the key). */
export function scopeFromKey(key: string): Scope {
  const type = scopeTypeOf(key);
  const chatId = chatIdOfScope(key);
  if (type === "global" || chatId === null) throw new Error(`not a conversation scope: ${key}`);
  return { key, type, chatId };
}

/** Scope of a chat known only by its stored `chat_configs.chat_type`. */
export function scopeForChatType(chatId: number, chatType: string): Scope | null {
  if (chatType === "group" || chatType === "supergroup" || chatType === "channel" || chatType === "private") {
    return scopeForChat({ id: chatId, type: chatType });
  }
  return null;
}

/** Maps a Telegram chat to its scope (§6.1). Private chats are keyed by the user id. */
export function scopeForChat(chat: { id: number; type: TelegramChatType }, fromId?: number): Scope {
  switch (chat.type) {
    case "group":
    case "supergroup":
      return { key: `chat:${chat.id}`, type: "chat", chatId: chat.id };
    case "channel":
      return { key: `channel:${chat.id}`, type: "channel", chatId: chat.id };
    case "private": {
      const uid = fromId ?? chat.id;
      return { key: `dm:${uid}`, type: "dm", chatId: chat.id };
    }
  }
}

export function parseCapabilities(json: string): GrantableCapability[] {
  try {
    const raw: unknown = JSON.parse(json);
    if (!Array.isArray(raw)) return [];
    return raw.filter((c): c is GrantableCapability =>
      (GRANTABLE_CAPABILITIES as readonly string[]).includes(c as string),
    );
  } catch {
    return [];
  }
}
