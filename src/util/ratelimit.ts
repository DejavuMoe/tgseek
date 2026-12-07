const WINDOW_MS = 60_000;

interface RateLimitOptions {
  chatPerMin: number;
  userPerMin: number;
  ownerId: number;
  now?: () => number;
}

export class ChatRateLimiter {
  private readonly chats = new Map<number, number[]>();
  private readonly users = new Map<number, number[]>();
  private nextSweep = 0;
  private readonly now: () => number;

  constructor(private readonly options: RateLimitOptions) {
    this.now = options.now ?? Date.now;
  }

  /** Charges both active limits only when the request can proceed. The user limit spans chats. */
  check(chatId: number, userId: number | null): { allowed: boolean; retryAfterMs: number } {
    if (userId === this.options.ownerId) return { allowed: true, retryAfterMs: 0 };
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

    const { chatPerMin, userPerMin } = this.options;
    const chat = chatPerMin ? this.chats.get(chatId)?.filter((t) => t > cutoff) ?? [] : null;
    const user = userPerMin && userId !== null ? this.users.get(userId)?.filter((t) => t > cutoff) ?? [] : null;
    const retryAfterMs = Math.max(
      chat && chat.length >= chatPerMin ? chat[0]! - cutoff : 0,
      user && user.length >= userPerMin ? user[0]! - cutoff : 0,
    );
    if (retryAfterMs > 0) return { allowed: false, retryAfterMs };
    if (chat) {
      chat.push(now);
      this.chats.set(chatId, chat);
    }
    if (user && userId !== null) {
      user.push(now);
      this.users.set(userId, user);
    }
    return { allowed: true, retryAfterMs: 0 };
  }
}
