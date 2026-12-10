/**
 * Scope keys and capabilities shared by the auth layer, the tool executor and
 * the repositories.
 *
 * A conversation scope key is always `<instanceId>:<chat|channel|dm>:<chatId>`:
 * the channel instance that carries the conversation, the conversation type
 * and the platform's own chat id. `global` is the only key without a
 * conversation. Every id is an opaque string; nothing here assumes a platform.
 */

export const CAPABILITIES = ["chat", "mod", "acl", "task", "code", "system"] as const;
export type Capability = (typeof CAPABILITIES)[number];

/** Capabilities that may be stored in `acl_rules`. `system` is owner-only and never persisted. */
export const GRANTABLE_CAPABILITIES = ["chat", "mod", "acl", "task", "code"] as const;
export type GrantableCapability = (typeof GRANTABLE_CAPABILITIES)[number];

/** Capabilities that a non-owner `acl` holder may hand out or take away inside their own scope. */
export const DELEGABLE_CAPABILITIES: readonly GrantableCapability[] = ["chat", "mod"];

/** `chat_admin`: administrators of the chat as the platform reports them. */
export const ROLE_SUBJECTS = ["chat_admin", "everyone"] as const;
export type RoleSubject = (typeof ROLE_SUBJECTS)[number];

export type ScopeType = "chat" | "channel" | "dm" | "global";
export type ConversationScopeType = Exclude<ScopeType, "global">;

/** Platform family of a channel instance (`telegram`, `discord`, …); an open set. */
export type PlatformId = string;

/** Conversation kinds stored in `chat_configs.chat_type`. */
export const CHAT_TYPES = ["private", "group", "channel"] as const;
export type ChatType = (typeof CHAT_TYPES)[number];

/** Addresses one conversation on one channel instance. */
export interface ChatRef {
  instanceId: string;
  chatId: string;
}

export interface Scope extends ChatRef {
  key: string;
  type: ConversationScopeType;
}

export const GLOBAL_SCOPE_KEY = "global";

/** Actor recorded for changes made in the Web Admin Console (never a platform user id: it contains `:`). */
export const ADMIN_ACTOR = "system:web-admin";

const ID_ALPHABET = "A-Za-z0-9_.@!+=-";
const INSTANCE_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const RAW_ID_RE = new RegExp(`^[${ID_ALPHABET}]{1,128}$`);
const SCOPE_KEY_RE = new RegExp(`^([a-z][a-z0-9_-]{1,31}):(chat|channel|dm):([${ID_ALPHABET}]{1,128})$`);
/** Words that can never be instance ids (they are scope types or reserved actors). */
const RESERVED_INSTANCE_IDS = new Set(["global", "chat", "channel", "dm", "system"]);

export function isValidInstanceId(id: string): boolean {
  return INSTANCE_ID_RE.test(id) && !RESERVED_INSTANCE_IDS.has(id);
}

/** Chat, user, message and thread ids: opaque, without `:` or whitespace. */
export function isValidRawId(id: string): boolean {
  return RAW_ID_RE.test(id);
}

function isConversationType(type: string): type is ConversationScopeType {
  return type === "chat" || type === "channel" || type === "dm";
}

/** Builds the scope of a conversation; throws on a malformed instance or chat id. */
export function makeScope(instanceId: string, type: ConversationScopeType, chatId: string): Scope {
  if (!isValidInstanceId(instanceId)) throw new Error(`invalid channel instance id: ${instanceId}`);
  if (!isConversationType(type)) throw new Error(`invalid scope type: ${String(type)}`);
  if (!isValidRawId(chatId)) throw new Error(`invalid chat id: ${chatId}`);
  return { key: `${instanceId}:${type}:${chatId}`, type, instanceId, chatId };
}

/**
 * A person's self-stated profile lives under the memory-only key
 * `<instanceId>:user:<userId>`. It is bound to one channel instance (a user
 * id means nothing on another one) and is never a conversation: it does not
 * parse as a scope, carries no ACL, no history and no settings.
 */
const PROFILE_KEY_RE = new RegExp(`^([a-z][a-z0-9_-]{1,31}):user:([${ID_ALPHABET}]{1,128})$`);

export function profileScopeKey(instanceId: string, userId: string): string {
  if (!isValidInstanceId(instanceId)) throw new Error(`invalid channel instance id: ${instanceId}`);
  if (!isValidRawId(userId)) throw new Error(`invalid user id: ${userId}`);
  return `${instanceId}:user:${userId}`;
}

export function parseProfileScopeKey(key: string): { instanceId: string; userId: string } | null {
  const m = PROFILE_KEY_RE.exec(key);
  return m && isValidInstanceId(m[1]!) ? { instanceId: m[1]!, userId: m[2]! } : null;
}

export function isProfileScopeKey(key: string): boolean {
  return parseProfileScopeKey(key) !== null;
}

export function scopeKeyOf(instanceId: string, type: ConversationScopeType, chatId: string): string {
  return makeScope(instanceId, type, chatId).key;
}

/** Splits a conversation scope key; null for `global` and for malformed keys. */
export function parseScopeKey(key: string): Scope | null {
  const m = SCOPE_KEY_RE.exec(key);
  if (!m || !isValidInstanceId(m[1]!)) return null;
  return { key, type: m[2] as ConversationScopeType, instanceId: m[1]!, chatId: m[3]! };
}

export function isValidScopeKey(key: string): boolean {
  return key === GLOBAL_SCOPE_KEY || parseScopeKey(key) !== null;
}

export function scopeTypeOf(key: string): ScopeType {
  if (key === GLOBAL_SCOPE_KEY) return "global";
  const scope = parseScopeKey(key);
  if (!scope) throw new Error(`invalid scope key: ${key}`);
  return scope.type;
}

/** Rebuilds a conversation scope from its key (jobs and memories store only the key). */
export function scopeFromKey(key: string): Scope {
  const scope = parseScopeKey(key);
  if (!scope) throw new Error(`not a conversation scope: ${key}`);
  return scope;
}

/** Channel instance a scope key belongs to; null for `global` or a malformed key. */
export function instanceIdOfScope(key: string): string | null {
  return parseScopeKey(key)?.instanceId ?? null;
}

export function isChatType(value: string): value is ChatType {
  return (CHAT_TYPES as readonly string[]).includes(value);
}

/** Scope type of a conversation kind: private → dm, group → chat, channel → channel. */
export function scopeTypeForChat(chatType: ChatType): ConversationScopeType {
  return chatType === "private" ? "dm" : chatType === "group" ? "chat" : "channel";
}

export function chatTypeForScope(type: ConversationScopeType): ChatType {
  return type === "dm" ? "private" : type === "chat" ? "group" : "channel";
}

/** Scope of a conversation known by its instance, chat id and kind. */
export function scopeForChat(instanceId: string, chatId: string, chatType: ChatType): Scope {
  return makeScope(instanceId, scopeTypeForChat(chatType), chatId);
}

/**
 * Subject id of a user in a `global` ACL rule. User ids are only unique per
 * channel instance, so a global grant names the instance it was made for.
 */
export function globalSubjectId(instanceId: string, userId: string): string {
  return `${instanceId}:${userId}`;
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
