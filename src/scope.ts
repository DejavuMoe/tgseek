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

export function isValidScopeKey(key: string): boolean {
  return SCOPE_KEY_RE.test(key);
}

export function scopeTypeOf(key: string): ScopeType {
  if (key === "global") return "global";
  const prefix = key.slice(0, key.indexOf(":"));
  if (prefix === "chat" || prefix === "channel" || prefix === "dm") return prefix;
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
