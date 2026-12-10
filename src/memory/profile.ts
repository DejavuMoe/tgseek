/**
 * Self-stated user profile (ME-2; decisions M5 and E6).
 *
 * What a person said about themselves is kept under the memory-only scope
 * `<instanceId>:user:<userId>`, so it follows them across the conversations
 * of one channel instance. Two rules keep it from leaking:
 *
 * - It is read only when that person is the caller. Nobody else's turn ever
 *   sees it, and no tool takes a user id to read someone else's profile.
 * - In the person's own direct chat every entry is shown. Anywhere else only
 *   interaction preferences are (`visibility: "everywhere"`: language, form
 *   of address, answer style). A fact told in private stays private.
 *
 * Writers must pass text the person said about themselves; what someone else
 * says about a person goes to that conversation's memory as before.
 */
import type { Repos } from "../db/repo";
import type { Memory, MemoryCategory, MemorySource, MemoryVisibility } from "../db/repo/memories";
import { profileScopeKey, type Scope } from "../scope";

export const PROFILE_MAX_ENTRIES = 30;
/** Upper bound of profile text injected into one prompt. */
export const PROFILE_INJECT_CHARS = 1_500;

/** Whether `scope` is the direct chat of `userId` (the chat id of a `dm` conversation is the peer's user id). */
export function isOwnDirectChat(scope: Pick<Scope, "type" | "chatId">, userId: string | null): boolean {
  return userId !== null && scope.type === "dm" && scope.chatId === userId;
}

/** In a profile, an interaction preference may follow the person into groups; everything else stays private. */
export function profileVisibility(category: MemoryCategory, interaction: boolean): MemoryVisibility {
  return category === "preference" && interaction ? "everywhere" : "private";
}

export interface ProfileWrite {
  fact: string;
  category?: MemoryCategory;
  /** How to address or answer the person (shown in groups too). */
  interaction?: boolean;
  source?: MemorySource;
  confidence?: number;
}

export type ProfileSaveResult =
  | { status: "saved"; memory: Memory; evicted: Memory | null }
  | { status: "duplicate"; memory: Memory };

export class ProfileStore {
  constructor(private readonly repos: Pick<Repos, "memories">) {}

  keyOf(instanceId: string, userId: string): string {
    return profileScopeKey(instanceId, userId);
  }

  /** Every entry of a person's profile, newest first. */
  list(instanceId: string, userId: string, now = Date.now()): Memory[] {
    return this.repos.memories.listFiltered(this.keyOf(instanceId, userId), { limit: PROFILE_MAX_ENTRIES, now });
  }

  /**
   * The entries a turn may show: all of them in the person's own direct chat,
   * interaction preferences elsewhere. `callerId` is the trusted caller of the
   * turn; there is deliberately no way to ask for another person.
   */
  visibleTo(scope: Scope, callerId: string | null, now = Date.now()): Memory[] {
    if (callerId === null) return [];
    const entries = this.list(scope.instanceId, callerId, now);
    return isOwnDirectChat(scope, callerId) ? entries : entries.filter((entry) => entry.visibility === "everywhere");
  }

  /**
   * Adds a self-stated entry. At the cap the least useful entry makes room
   * (retired, so it can be restored for a while).
   */
  save(instanceId: string, userId: string, write: ProfileWrite, now = Date.now()): ProfileSaveResult {
    const { memories } = this.repos;
    const key = this.keyOf(instanceId, userId);
    const category = write.category ?? "preference";
    const visibility = profileVisibility(category, write.interaction ?? false);
    const duplicate = memories.findDuplicate(key, write.fact, now);
    if (duplicate) {
      // The same statement, now said to be an interaction preference: widen it; never narrow silently.
      if (visibility === "everywhere" && duplicate.visibility !== "everywhere") {
        return { status: "duplicate", memory: memories.update(key, duplicate.id, { visibility, updatedAt: now }) ?? duplicate };
      }
      return { status: "duplicate", memory: duplicate };
    }
    let evicted: Memory | null = null;
    if (memories.countByScope(key, now) >= PROFILE_MAX_ENTRIES) {
      evicted = memories.evictionCandidate(key, now);
      if (evicted) memories.retire(key, evicted.id, "evicted", { at: now });
    }
    const memory = memories.save({
      scopeKey: key,
      targetUserId: userId,
      fact: write.fact,
      createdBy: userId,
      category,
      source: write.source ?? "tool",
      confidence: write.confidence ?? 1,
      visibility,
    });
    return { status: "saved", memory, evicted };
  }

  /** Forgets one entry, or the whole profile. This deletes: a person who asks to be forgotten is not kept for restore. */
  forget(instanceId: string, userId: string, id?: number): number {
    const { memories } = this.repos;
    const key = this.keyOf(instanceId, userId);
    if (id !== undefined) return memories.delete(key, id) ? 1 : 0;
    return memories.deleteScope(key);
  }
}

/** Profile entries as prompt lines, newest first, cut at the injection limit. */
export function profileLines(entries: readonly Memory[], maxChars = PROFILE_INJECT_CHARS): string[] {
  const lines: string[] = [];
  let used = 0;
  for (const entry of entries) {
    const line = `- ${entry.fact.replace(/\s+/g, " ").trim()}`;
    if (used + line.length > maxChars) break;
    lines.push(line);
    used += line.length;
  }
  return lines;
}
