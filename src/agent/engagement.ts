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
  /** Follow-ups since the member last addressed the assistant. */
  used: number;
  /** The count came with a late answer (someone else was answered in between), not from messages seen here. */
  carried: boolean;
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

export class FollowupTracker {
  private readonly windows = new Map<string, FollowupWindow>();

  /**
   * The assistant answered `userId` in this conversation and thread: their next
   * messages may follow up until the window ends. `followups` is which follow-up
   * in a row the answered message was (`followupCount`), 0 when it addressed the
   * assistant: the count never falls behind what the answered message used up.
   */
  answered(scopeKey: string, threadId: string | undefined, userId: string, now: number, windowSec: number, followups = 0): void {
    const key = keyOf(scopeKey, threadId);
    const open = this.windows.get(key);
    // The member's own count is kept with the window, also after it ran out or someone else spoke: a late answer
    // neither hands back follow-ups that were spent meanwhile nor takes away a fresh start the member won by
    // addressing the assistant. Only when the window went to someone else is the count gone, and the answered
    // message's own number stands in: the largest of the answers that land, until the member addresses the assistant.
    const own = open && open.userId === userId ? open : undefined;
    const carried = own ? own.carried && followups > 0 : followups > 0;
    const used = !own ? followups : !own.carried ? own.used : followups > 0 ? Math.max(own.used, followups) : 0;
    this.windows.delete(key);
    this.windows.set(key, { userId, until: now + windowSec * 1_000, used, carried });
    while (this.windows.size > MAX_WINDOWS) this.windows.delete(this.windows.keys().next().value!);
  }

  /**
   * Every message a person posts in a group passes here, in order. True when
   * it continues the member's conversation with the assistant and so wakes it.
   */
  observe(m: FollowupMessage): boolean {
    const key = keyOf(m.scopeKey, m.threadId);
    const open = this.windows.get(key);
    if (!open) return false;
    // Someone else spoke in between: closed, but the count stays for an answer that is still on its way.
    if (m.userId !== open.userId) {
      open.until = -Infinity;
      return false;
    }
    // Addressing the assistant wakes it anyway, and the count starts over.
    if (m.addressesBot) {
      open.used = 0;
      open.carried = false;
      return false;
    }
    if (m.addressesOther) {
      open.until = -Infinity;
      return false;
    }
    // Out of time: closed, but the count stays for an answer that is still on its way.
    if (m.now > open.until || !m.hasText) return false;
    // Used up: the window stays, spent, so that an answer still on its way does not open a fresh one.
    if (open.used >= MAX_FOLLOWUPS) return false;
    open.used++;
    return true;
  }

  /** Which follow-up in a row the message that `observe` just let through is (1 for the first). */
  followupCount(scopeKey: string, threadId: string | undefined): number {
    return this.windows.get(keyOf(scopeKey, threadId))?.used ?? 0;
  }

  /** Closes every window of a conversation (its engagement mode changed). */
  forget(scopeKey: string): void {
    const prefix = `${scopeKey}\n`;
    for (const key of this.windows.keys()) if (key.startsWith(prefix)) this.windows.delete(key);
  }
}

/**
 * An @handle at the start of a word, or right after a letter of a script other than basic Latin (many scripts put
 * no space before it), where what follows is not the rest of a file name or an address (`<name>@2x.png`).
 */
const MENTION = /(?<![\p{L}\p{N}_.@/])@([\p{L}\p{N}_]{2,64})|(?<=[^\x00-\x7F])(?<=[\p{L}\p{M}])@([\p{L}\p{N}_]{2,64})(?![\p{L}\p{N}_]|\.[\p{L}\p{N}])/gu;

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
