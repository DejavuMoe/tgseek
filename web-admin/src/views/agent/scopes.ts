/** Helpers shared by the Agent views: chat names, skill scopes and the pinned-memory limits. */
import { t } from "../../lib/i18n.svelte";
import type { Chat } from "../../lib/types";
import { RESERVED_INSTANCE_IDS, skillScopeLabel } from "../labels";

const CHAT_SCOPE_KEY = /^([a-z][a-z0-9_-]{1,31}):(chat|channel|dm):([A-Za-z0-9_.@!+=-]{1,128})$/;

/** Same rule as `parseScopeKey` in src/scope.ts: `<instanceId>:<chat|channel|dm>:<chatId>`. */
export function isChatScopeKey(key: string): boolean {
  const match = CHAT_SCOPE_KEY.exec(key);
  return match !== null && !RESERVED_INSTANCE_IDS.includes(match[1]!);
}

const PROFILE_SCOPE_KEY = /^([a-z][a-z0-9_-]{1,31}):user:(.+)$/;

/**
 * Where something learned lives, for display: the global scope, a known conversation by name, a person's profile
 * (`<instanceId>:user:<userId>`, named by `personName` when known), or the raw key.
 */
export function learningScopeName(scope: string, chats: readonly Chat[], personName?: string | null): string {
  if (scope === "global") return t("lrn.scope.global");
  const chat = chats.find((item) => item.scopeKey === scope);
  if (chat) return chatName(chat);
  const profile = PROFILE_SCOPE_KEY.exec(scope);
  return profile ? t("lrn.scope.profile", { name: personName || profile[2]! }) : scope;
}

/** Same rule as `skillIdSchema` in src/skills/manager.ts. */
export const SKILL_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** One segment of a skill script path (the service checks the whole path again). */
export const SKILL_FILE_PATH = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** What the console calls a chat: its title, or its platform id when it has none. */
export function chatName(chat: Pick<Chat, "title" | "chatId">): string {
  return chat.title || chat.chatId;
}

/** A skill scope for display: a scope type, or the name of a known chat (its scope key otherwise). */
export function skillScopeName(scope: string, chats: readonly Chat[]): string {
  const chat = chats.find((item) => item.scopeKey === scope);
  return chat ? chatName(chat) : skillScopeLabel(scope);
}

/**
 * Pinned memories that reach the prompt, newest first: `PINNED_MEMORIES` and `GLOBAL_PINNED_MEMORIES` in
 * src/agent/conversation.ts. Unpinned global rules are never used; unpinned chat memories are recalled when relevant.
 */
export const PINNED_IN_PROMPT = { chat: 5, global: 10 } as const;

/**
 * The unsaved-changes owner keys (SM-03) of the editors a Memory workspace holds for one scope: switching the
 * conversation or the record type drops only these, never an editor elsewhere in the console.
 */
export const editorKeys = {
  kb: (scope: string) => "kb:" + scope,
  kbAnswer: (scope: string) => "kb-answer:" + scope,
  summary: (scope: string) => "summary:" + scope,
} as const;

/** Every editor of the Memory workspace for `scope`. */
export const workspaceEditors = (scope: string): string[] => [editorKeys.kb(scope), editorKeys.kbAnswer(scope), editorKeys.summary(scope)];
