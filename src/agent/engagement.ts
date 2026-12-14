/**
 * Engagement: whether a group message that does not address
 * the assistant still belongs to a conversation with it. Decided by rules
 * only, never by a model.
 *
 * After the assistant answers a member, that member's next messages in the
 * same conversation and thread wake it for a while. The window closes when
 * the member turns to someone else (a reply or an @-mention), when someone
 * else speaks in between, when it runs out, or after three follow-ups that did
 * not address the assistant. Only addressing the assistant starts a new count:
 * a reply that lands late never does.
 */

/** Follow-ups in a row that may wake the assistant without addressing it. */
export const MAX_FOLLOWUPS = 3;
/** Open windows kept; the oldest go first. */
const MAX_WINDOWS = 5_000;

interface FollowupWindow {
  userId: string;
  until: number;
}

export interface FollowupMessage {
  scopeKey: string;
  threadId?: string;
  /** null for an anonymous group admin. */
  userId: string | null;
  now: number;
  /** A mention of the assistant or a reply to one of its messages. */
  addressesBot: boolean;
  /** A reply to someone else's message, or an @-mention of someone else. */
  addressesOther: boolean;
  /** The message has words (media alone never follows up). */
  hasText: boolean;
}

const keyOf = (scopeKey: string, threadId: string | undefined) => `${scopeKey}\n${threadId ?? ""}`;
const memberOf = (key: string, userId: string) => `${key}\n${userId}`;

export class FollowupTracker {
  /** Who the assistant last answered in each conversation and thread, and until when their messages follow up. */
  private readonly windows = new Map<string, FollowupWindow>();
  /**
   * Follow-ups each member spent since they last addressed the assistant, per conversation and thread. Counted from
   * the messages in the order they arrive and from nothing else: an answer, whenever it lands and whoever was
   * answered in between, neither hands back a spent follow-up nor takes away a fresh start. Bounded: the counts
   * that changed longest ago go first, and a count that went starts at zero.
   */
  private readonly spent = new Map<string, number>();
  /** Who spoke last in each conversation and thread, and when. */
  private readonly last = new Map<string, { userId: string | null; at: number }>();

  /**
   * The assistant answered `userId` in this conversation and thread: their next
   * messages may follow up until the window ends, as far as their count allows.
   * `since` is when the answer began to go out: someone else who spoke from then
   * on has already closed the window, however long the delivery took to report back.
   */
  answered(scopeKey: string, threadId: string | undefined, userId: string, now: number, windowSec: number, since = now): void {
    const key = keyOf(scopeKey, threadId);
    this.windows.delete(key);
    const last = this.last.get(key);
    if (last && last.userId !== userId && last.at >= since) return;
    this.windows.set(key, { userId, until: now + windowSec * 1_000 });
    while (this.windows.size > MAX_WINDOWS) this.windows.delete(this.windows.keys().next().value!);
  }

  /** The member addressed the assistant (a mention, a reply to it, its wake word): their count starts over. */
  addressed(scopeKey: string, threadId: string | undefined, userId: string | null): void {
    if (userId !== null) this.spent.delete(memberOf(keyOf(scopeKey, threadId), userId));
  }

  /**
   * Every message a person posts in a group passes here, in order. True when
   * it continues the member's conversation with the assistant and so wakes it.
   */
  observe(m: FollowupMessage): boolean {
    const key = keyOf(m.scopeKey, m.threadId);
    this.last.delete(key);
    this.last.set(key, { userId: m.userId, at: m.now });
    while (this.last.size > MAX_WINDOWS) this.last.delete(this.last.keys().next().value!);
    // Addressing the assistant wakes it anyway, and the count starts over.
    if (m.addressesBot) this.addressed(m.scopeKey, m.threadId, m.userId);
    const open = this.windows.get(key);
    if (!open) return false;
    // Someone else spoke in between, or the member turned to someone else.
    if (m.userId !== open.userId || (m.addressesOther && !m.addressesBot)) {
      this.windows.delete(key);
      return false;
    }
    if (m.addressesBot || m.now > open.until || !m.hasText) return false;
    const member = memberOf(key, open.userId);
    const used = this.spent.get(member) ?? 0;
    if (used >= MAX_FOLLOWUPS) return false;
    this.spent.delete(member);
    this.spent.set(member, used + 1);
    while (this.spent.size > MAX_WINDOWS) this.spent.delete(this.spent.keys().next().value!);
    return true;
  }

  /** Closes every window of a conversation and drops its counts (it is in `strict` mode: nothing follows up). */
  forget(scopeKey: string): void {
    const prefix = `${scopeKey}\n`;
    for (const key of this.windows.keys()) if (key.startsWith(prefix)) this.windows.delete(key);
    for (const key of this.spent.keys()) if (key.startsWith(prefix)) this.spent.delete(key);
    for (const key of this.last.keys()) if (key.startsWith(prefix)) this.last.delete(key);
  }
}

/**
 * An @handle at the start of a word, or right after a letter or digit of a script other than basic Latin (many scripts put
 * no space before it), where what follows is not the rest of a file name or an address (`<name>@2x.png`).
 */
const MENTION = /(?<![\p{L}\p{M}\p{N}_.@/])@([\p{L}\p{N}_]{2,64})|(?<=[^\x00-\x7F])(?<=[\p{L}\p{M}\p{N}])@([\p{L}\p{N}_]{2,64})(?![\p{L}\p{M}\p{N}_]|\.[\p{L}\p{N}]|-+[\p{L}\p{N}]|\/\S)/gu;

/**
 * Whether a text @-mentions an account other than the assistant's own.
 * Platforms that mark mentions differently only get the reply rule.
 */
export function mentionsSomeoneElse(text: string, ownHandles: ReadonlyArray<string | undefined>): boolean {
  const own = new Set(ownHandles.filter((handle): handle is string => Boolean(handle)).map((handle) => handle.replace(/^@/, "").toLowerCase()));
  for (const match of text.matchAll(MENTION)) {
    if (!own.has((match[1] ?? match[2])!.toLowerCase())) return true;
  }
  return false;
}
