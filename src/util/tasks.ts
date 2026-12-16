import { detachedFromJob } from "./attribution";

/**
 * Background work bookkeeping. A channel adapter delivers events one at a
 * time, so slow work (LLM turns, verification calls) is spawned here instead
 * of being awaited by the inbound pipeline, and graceful shutdown waits for
 * whatever is still in flight.
 */
export class TaskTracker {
  private readonly running = new Set<Promise<void>>();
  private closed = false;

  get size(): number {
    return this.running.size;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Starts `fn` in the background. Returns false once shutdown has begun. */
  spawn(fn: () => Promise<unknown>, onError?: (err: unknown) => void): boolean {
    if (this.closed) return false;
    // Spawned work outlives the call that started it: it is never part of a scheduled job's run.
    const p: Promise<void> = detachedFromJob(async () => {
      try {
        await fn();
      } catch (err) {
        onError?.(err);
      }
    }).finally(() => this.running.delete(p));
    this.running.add(p);
    return true;
  }

  /** Stops accepting work and waits up to `timeoutMs` for running tasks. Returns true if all finished. */
  async drain(timeoutMs: number): Promise<boolean> {
    this.closed = true;
    return this.idle(timeoutMs);
  }

  /** Waits (without closing) until no task is running, including tasks spawned meanwhile. */
  async idle(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.running.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, remaining);
      });
      await Promise.race([Promise.allSettled([...this.running]), timeout]);
      clearTimeout(timer);
    }
    return true;
  }
}

/** Runs tasks one at a time per key, rejecting new work when a key's queue is too deep. */
export class KeyedSerialQueue {
  private readonly tails = new Map<string | number, { tail: Promise<void>; depth: number }>();

  constructor(private readonly maxDepth: number) {}

  depth(key: string | number): number {
    return this.tails.get(key)?.depth ?? 0;
  }

  /** Returns a promise for the task's completion, or null when the queue for `key` is full. */
  enqueue(key: string | number, fn: () => Promise<void>): Promise<void> | null {
    const entry = this.tails.get(key) ?? { tail: Promise.resolve(), depth: 0 };
    if (entry.depth >= this.maxDepth) return null;
    entry.depth++;
    const run = entry.tail.then(fn, fn).finally(() => {
      entry.depth--;
      if (entry.depth === 0 && this.tails.get(key) === entry) this.tails.delete(key);
    });
    entry.tail = run.catch(() => undefined);
    this.tails.set(key, entry);
    return run;
  }
}

/** Counting semaphore bounding concurrent model conversations. */
export class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async use<T>(fn: () => Promise<T>): Promise<T> {
    // A woken waiter inherits the releaser's slot (`active` is not decremented on handoff),
    // so a newcomer arriving in between can never push the count past `limit`.
    if (this.active >= this.limit) await new Promise<void>((resolve) => this.waiters.push(resolve));
    else this.active++;
    try {
      return await fn();
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.active--;
    }
  }
}
