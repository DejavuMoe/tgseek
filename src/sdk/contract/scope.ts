/**
 * Scope and capability names of the plugin contract. The core derives the
 * same unions from its own constants (`src/scope.ts`); a conformance test
 * keeps the two equal.
 */

/** What a caller may do: talk, moderate, manage access, run tasks, use the sandbox, administer. */
export type Capability = "chat" | "mod" | "acl" | "task" | "code" | "system";

/** Kind of a scope key: `<instanceId>:<chat|channel|dm>:<chatId>`, or `global`. */
export type ScopeType = "chat" | "channel" | "dm" | "global";

/** Platform family of a channel instance (`telegram`, `discord`, …); an open set. */
export type PlatformId = string;

/** Conversation kinds as a platform reports them. */
export type ChatType = "private" | "group" | "channel";

/** Languages the core words its own notices in. */
export type Locale = "zh-CN" | "en";
