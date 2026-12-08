const WINDOW_MS = 60_000;

export interface RateLimits {
  /** Requests per minute in one conversation; 0 disables the limit. */
  chatPerMin: number;
  /** Requests per minute of one user across conversations; 0 disables the limit. */
  userPerMin: number;
}

interface RateLimitOptions {
  /** Read on every check, so limits changed in the console apply at once. */
  limits: RateLimits | (() => RateLimits);
  now?: () => number;
}

export class ChatRateLimiter {
  private readonly chats = new Map<string, number[]>();
  private readonly users = new Map<string, number[]>();
  private nextSweep = 0;
  private readonly now: () => number;

  constructor(private readonly options: RateLimitOptions) {
    this.now = options.now ?? Date.now;
  }

  /**
   * Charges both active limits only when the request can proceed. `chatKey`
   * is the scope key; `userKey` identifies the user across conversations
   * (`<instanceId>:<userId>`), or null for an anonymous sender. Owners are
   * passed as `exempt`.
   */
  check(chatKey: string, userKey: string | null, exempt = false): { allowed: boolean; retryAfterMs: number } {
    if (exempt) return { allowed: true, retryAfterMs: 0 };
    const now = this.now();
    const cutoff = now - WINDOW_MS;
    // Sweep on traffic so idle instances need no timer and never add more buckets.
    if (now >= this.nextSweep) {
      for (const buckets of [this.chats, this.users]) {
        for (const [key, timestamps] of buckets) {
          if (timestamps.at(-1)! <= cutoff) buckets.delete(key);
        }
      }
      this.nextSweep = now + WINDOW_MS;
    }

    const { chatPerMin, userPerMin } = typeof this.options.limits === "function" ? this.options.limits() : this.options.limits;
    const chat = chatPerMin ? this.chats.get(chatKey)?.filter((t) => t > cutoff) ?? [] : null;
    const user = userPerMin && userKey !== null ? this.users.get(userKey)?.filter((t) => t > cutoff) ?? [] : null;
    const retryAfterMs = Math.max(
      chat && chat.length >= chatPerMin ? chat[0]! - cutoff : 0,
      user && user.length >= userPerMin ? user[0]! - cutoff : 0,
    );
    if (retryAfterMs > 0) return { allowed: false, retryAfterMs };
    if (chat) {
      chat.push(now);
      this.chats.set(chatKey, chat);
    }
    if (user && userKey !== null) {
      user.push(now);
      this.users.set(userKey, user);
    }
    return { allowed: true, retryAfterMs: 0 };
  }
}
