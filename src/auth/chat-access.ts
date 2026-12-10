/**
 * Who may talk to the assistant in one group, as the console and the owner's
 * buttons put it (roadmap OB-1, OB-2): only the owners, the group's admins, or
 * every member. It is a reading of `acl_rules` (the `chat` capability of the
 * `chat_admin` and `everyone` roles), not a second source of truth; other
 * capabilities of those rules and rules for single users are left alone.
 */
import type { Repos } from "../db/repo";
import { GLOBAL_SCOPE_KEY } from "../scope";

export const CHAT_ACCESS = ["owner", "chat_admin", "everyone"] as const;
export type ChatAccess = (typeof CHAT_ACCESS)[number];

/** `kv_settings` key: `{ "<scopeKey>": <epoch ms> }` of groups an owner chose to keep closed (no more prompts). */
export const ACCESS_CLOSED_KEY = "access_guide_ignored";
const MAX_CLOSED = 500;

type AccessRepos = Pick<Repos, "acl" | "settings">;

/**
 * The widest role that holds `chat` in this conversation, as authorization
 * reads it: the group's own rules, plus a rule for group admins set for every
 * conversation (`global`), which no choice made for one group takes away.
 */
export function chatAccess(acl: AccessRepos["acl"], scopeKey: string): ChatAccess {
  if (acl.getRule(scopeKey, "role", "everyone")?.capabilities.includes("chat")) return "everyone";
  if ([scopeKey, GLOBAL_SCOPE_KEY].some((scope) => acl.getRule(scope, "role", "chat_admin")?.capabilities.includes("chat"))) return "chat_admin";
  return "owner";
}

/** Groups an owner decided to keep closed, with the time of the decision. */
export function closedChats(settings: AccessRepos["settings"]): Record<string, number> {
  try {
    const stored: unknown = JSON.parse(settings.get(ACCESS_CLOSED_KEY) ?? "{}");
    return stored && typeof stored === "object" && !Array.isArray(stored) ? (stored as Record<string, number>) : {};
  } catch {
    return {};
  }
}

export function markClosed(settings: AccessRepos["settings"], scopeKey: string, now = Date.now()): void {
  const entries = Object.entries({ ...closedChats(settings), [scopeKey]: now }).sort((a, b) => b[1] - a[1]).slice(0, MAX_CLOSED);
  settings.set(ACCESS_CLOSED_KEY, JSON.stringify(Object.fromEntries(entries)));
}

export function unmarkClosed(settings: AccessRepos["settings"], scopeKey: string): void {
  const map = closedChats(settings);
  if (!(scopeKey in map)) return;
  delete map[scopeKey];
  settings.set(ACCESS_CLOSED_KEY, JSON.stringify(map));
}

/** Whether somebody made a choice for this group: it is open to a role, or an owner said to keep it closed. */
export function accessDecided(repos: AccessRepos, scopeKey: string): boolean {
  return chatAccess(repos.acl, scopeKey) !== "owner" || scopeKey in closedChats(repos.settings);
}

/**
 * Sets who may talk in one group. Narrowing takes `chat` away from the wider
 * role and nothing else; "owner" also records the decision, so the owners are
 * not asked again.
 */
export function setChatAccess(repos: AccessRepos, scopeKey: string, access: ChatAccess, grantedBy: string, now = Date.now()): void {
  if (access === "everyone") {
    repos.acl.grant(scopeKey, "role", "everyone", ["chat"], grantedBy);
  } else {
    repos.acl.revoke(scopeKey, "role", "everyone", ["chat"]);
    if (access === "chat_admin") repos.acl.grant(scopeKey, "role", "chat_admin", ["chat"], grantedBy);
    else repos.acl.revoke(scopeKey, "role", "chat_admin", ["chat"]);
  }
  if (access === "owner") markClosed(repos.settings, scopeKey, now);
  else unmarkClosed(repos.settings, scopeKey);
}
