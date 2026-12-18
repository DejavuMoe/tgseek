/**
 * SM-04: deletes the service cannot take back, sent only when their Undo window ends. Each removal has one
 * explicit state; Undo works only while it is `pending`, and every change is published so the toast drops its
 * Undo button the moment it no longer can undo anything (a flush before signing out, a "delete all"). Time is
 * injected; nothing here touches the DOM.
 */

export type Removal =
  | { state: "pending"; key: string; deadline: number }
  | { state: "committing"; key: string }
  | { state: "committed"; key: string }
  | { state: "failed"; key: string; message: string }
  | { state: "undone"; key: string };

export type UndoResult = "undone" | "too-late" | "unknown";

export interface UndoQueueDeps {
  now(): number;
  /** Runs `fn` after `ms`; returns the cancel. */
  schedule(fn: () => void, ms: number): () => void;
}

interface Item {
  removal: Removal;
  commit: () => Promise<unknown>;
  done?: () => void;
  cancel?: () => void;
  sending?: Promise<void>;
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class UndoQueue {
  #items = new Map<string, Item>();
  #listeners = new Set<(removal: Removal) => void>();

  constructor(private readonly deps: UndoQueueDeps, readonly windowMs = 6000) {}

  #publish(item: Item, removal: Removal): void {
    item.removal = removal;
    for (const listener of [...this.#listeners]) listener(removal);
  }

  /** Starts the Undo window for `key`. False when it is already pending, being sent or sent. */
  add(key: string, commit: () => Promise<unknown>, done?: () => void): boolean {
    const existing = this.#items.get(key);
    if (existing && (existing.removal.state === "pending" || existing.removal.state === "committing" || existing.removal.state === "committed")) return false;
    const item: Item = { removal: { state: "pending", key, deadline: this.deps.now() + this.windowMs }, commit, done };
    this.#items.set(key, item);
    item.cancel = this.deps.schedule(() => { void this.#send(item); }, this.windowMs);
    this.#publish(item, item.removal);
    return true;
  }

  /** Takes the removal back while it is pending; nothing was sent. */
  undo(key: string): UndoResult {
    const item = this.#items.get(key);
    if (!item) return "unknown";
    if (item.removal.state !== "pending") return item.removal.state === "undone" ? "undone" : "too-late";
    item.cancel?.();
    this.#publish(item, { state: "undone", key });
    return "undone";
  }

  #send(item: Item): Promise<void> {
    if (item.removal.state === "committing") return item.sending ?? Promise.resolve();
    if (item.removal.state !== "pending") return Promise.resolve();
    item.cancel?.();
    const key = item.removal.key;
    this.#publish(item, { state: "committing", key });
    item.sending = (async () => {
      try {
        await item.commit();
        if (this.#items.get(key) !== item) return;
        this.#publish(item, { state: "committed", key });
        item.done?.();
      } catch (err) {
        if (this.#items.get(key) !== item) return;
        this.#publish(item, { state: "failed", key, message: messageOf(err) });
      }
    })();
    return item.sending;
  }

  /** Sends the pending removals now (only `keys` when given) and waits for those already on the way. */
  async flush(keys?: readonly string[]): Promise<void> {
    const wanted = keys ? new Set(keys) : null;
    const items = [...this.#items.values()].filter((item) => !wanted || wanted.has(item.removal.key));
    await Promise.all(items.map((item) => this.#send(item)));
  }

  /** Whether the item stays out of lists: pending, being sent or sent. */
  hidden(key: string): boolean {
    const state = this.#items.get(key)?.removal.state;
    return state === "pending" || state === "committing" || state === "committed";
  }

  get(key: string): Removal | undefined {
    return this.#items.get(key)?.removal;
  }

  pending(): string[] {
    return [...this.#items.values()].filter((item) => item.removal.state === "pending").map((item) => item.removal.key);
  }

  /**
   * Session end. Without `flush` the pending removals are forgotten unsent (the session that could send them is
   * gone); with it they are sent first. Returns every removal as it stood. Nothing is published afterwards.
   */
  dispose(options: { flush?: boolean } = {}): Removal[] {
    const all = [...this.#items.values()];
    const snapshot = all.map((item) => item.removal);
    if (options.flush) {
      for (const item of all) {
        if (item.removal.state !== "pending") continue;
        item.cancel?.();
        void item.commit().then(() => item.done?.(), () => {});
      }
    } else {
      for (const item of all) item.cancel?.();
    }
    this.#items.clear();
    return snapshot;
  }

  subscribe(listener: (removal: Removal) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
}
