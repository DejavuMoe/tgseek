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
  /** When the answer that opened it began to go out. */
  since: number;
}

interface Spoke {
  userId: string | null;
  at: number;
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
  /** The conversation is in `strict` mode: the message is taken note of, closes the window and never follows up. */
  strict?: boolean;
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
  /** The last two different people who spoke in each conversation and thread, latest first. */
  private readonly spoke = new Map<string, Spoke[]>();
  /** When each member last turned to someone else there. */
  private readonly away = new Map<string, number>();

  /**
   * The assistant answered `userId` in this conversation and thread: their next
   * messages may follow up until the window ends, as far as their count allows.
   * `since` is when the answer began to go out, and what happened from then on
   * stands, however long the delivery took to report back: someone else who
   * spoke, or the member turning to someone else, has already closed the
   * window, and a later answer to someone else stands, whether its window is still open or not.
   */
  answered(scopeKey: string, threadId: string | undefined, userId: string, now: number, windowSec: number, since = now): void {
    const key = keyOf(scopeKey, threadId);
    const other = this.spoke.get(key)?.find((who) => who.userId !== userId);
    if (other && other.at >= since) return;
    if ((this.away.get(memberOf(key, userId)) ?? -Infinity) >= since) return;
    const open = this.windows.get(key);
    if (open && open.userId !== userId && open.since > since) return;
    this.windows.delete(key);
    // The window runs from when the answer went out, not from when its delivery was confirmed.
    this.windows.set(key, { userId, until: Math.min(now, since) + windowSec * 1_000, since });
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
    const before = this.spoke.get(key)?.find((who) => who.userId !== m.userId);
    this.spoke.delete(key);
    this.spoke.set(key, before ? [{ userId: m.userId, at: m.now }, before] : [{ userId: m.userId, at: m.now }]);
    while (this.spoke.size > MAX_WINDOWS) this.spoke.delete(this.spoke.keys().next().value!);
    if (m.addressesOther && !m.addressesBot && m.userId !== null) {
      const member = memberOf(key, m.userId);
      this.away.delete(member);
      this.away.set(member, m.now);
      while (this.away.size > MAX_WINDOWS) this.away.delete(this.away.keys().next().value!);
    }
    // Addressing the assistant wakes it anyway, and the count starts over.
    if (m.addressesBot) this.addressed(m.scopeKey, m.threadId, m.userId);
    const open = this.windows.get(key);
    if (!open) return false;
    // Someone else spoke in between, the member turned to someone else, or nothing follows up here. The closed
    // window stays as the record of who was answered last.
    if (m.userId !== open.userId || (m.addressesOther && !m.addressesBot) || m.strict) {
      open.until = -Infinity;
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

  /**
   * Closes every window of a conversation (it is in `strict` mode: nothing follows up). What each member spent
   * stays: only addressing the assistant starts a count over.
   */
  forget(scopeKey: string): void {
    const prefix = `${scopeKey}\n`;
    for (const [key, open] of this.windows) if (key.startsWith(prefix)) open.until = -Infinity;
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
