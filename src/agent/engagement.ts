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
  /** The conversation's engagement revision when it opened: a window does not outlive a change of mode. */
  revision: number;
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
  /** The conversation is in `strict` mode: a mention still starts the count over, and nothing follows up. */
  strict?: boolean;
  /** How often the conversation's engagement mode changed so far. */
  revision?: number;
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

  /**
   * An answer to `userId` begins to go out in this conversation and thread: their next messages may follow up until
   * the window ends, as far as their count allows. Called at that moment, in order with the messages that arrive,
   * never when the delivery reports back: what is said from here on meets the window as it stands. An answer to
   * someone without an id (an anonymous admin) opens none and closes the one that was open.
   */
  answered(scopeKey: string, threadId: string | undefined, userId: string | null, now: number, windowSec: number, revision = 0): void {
    const key = keyOf(scopeKey, threadId);
    this.windows.delete(key);
    if (userId === null) return;
    this.windows.set(key, { userId, until: now + windowSec * 1_000, revision });
    while (this.windows.size > MAX_WINDOWS) this.windows.delete(this.windows.keys().next().value!);
  }

  /** The answer to `userId` did not reach the conversation after all: the window it opened, if still theirs, closes. */
  undelivered(scopeKey: string, threadId: string | undefined, userId: string | null): void {
    const key = keyOf(scopeKey, threadId);
    if (userId !== null && this.windows.get(key)?.userId === userId) this.windows.delete(key);
  }

  /** Someone the assistant never answers (another bot, a member posting as a channel) spoke: the window closes. */
  interrupted(scopeKey: string, threadId: string | undefined): void {
    this.windows.delete(keyOf(scopeKey, threadId));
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
    // Addressing the assistant wakes it anyway, and the count starts over: not when the same message turns to
    // someone else or is someone else's words (a forward that happens to mention the assistant).
    if (m.addressesBot && !m.addressesOther) this.addressed(m.scopeKey, m.threadId, m.userId);
    const open = this.windows.get(key);
    if (!open) return false;
    // Someone else spoke in between, the member turned to someone else (also in a reply to the assistant: that
    // wakes it anyway, and its answer opens the window again), the mode changed since, or nothing follows up here.
    if (m.userId !== open.userId || m.addressesOther || m.strict || open.revision !== (m.revision ?? 0)) {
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

  /**
   * Closes every window of a conversation (it is in `strict` mode: nothing follows up). What each member spent
   * stays: only addressing the assistant starts a count over.
   */
  forget(scopeKey: string): void {
    const prefix = `${scopeKey}\n`;
    for (const key of this.windows.keys()) if (key.startsWith(prefix)) this.windows.delete(key);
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
