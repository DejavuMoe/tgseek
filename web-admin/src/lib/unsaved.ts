/**
 * SM-03: editors with unsaved changes and the question before they are dropped. Each editor marks itself by an
 * owner key; a navigation names the owners it would drop (a route change drops all of them, an in-page switch
 * only its own). Discarding is two-phase: after "discard" the owners are set aside, not forgotten, until the
 * caller says the move happened (`commit`) or failed (`abort`: a refused sign-out puts every mark back while the
 * editors still hold their edits). Loading is never unsaved: only typed edits are marked.
 */

export type NavRequest =
  | { kind: "route"; hash: string }
  | { kind: "inPage"; owners: readonly string[] }
  | { kind: "signOut" };

/**
 * `id` names one question: a newer question supersedes an older one, and the answer (or the end) of the older one
 * never acts on the newer.
 */
export type GuardState =
  | { status: "clean" }
  | { status: "dirty"; owners: ReadonlySet<string> }
  | { status: "asking"; id: number; owners: ReadonlySet<string>; pending: NavRequest }
  | { status: "discarding"; id: number; owners: ReadonlySet<string>; pending: NavRequest };

export class UnsavedRegistry {
  #dirty = new Set<string>();
  /** Owners the operator agreed to discard while the navigation that drops them is on the way. */
  #setAside = new Set<string>();
  #phase: { status: "idle" } | { status: "asking" | "discarding"; id: number; owners: ReadonlySet<string>; pending: NavRequest } = { status: "idle" };
  /** Numbers every question; never reused. */
  #seq = 0;

  /** `onChange(dirty)` runs whenever the registry turns dirty or clean (the page-close question follows it). */
  constructor(private readonly onChange: (dirty: boolean) => void = () => {}) {}

  get dirty(): boolean { return this.#dirty.size > 0; }
  owners(): string[] { return [...this.#dirty]; }
  has(owner: string): boolean { return this.#dirty.has(owner); }

  get state(): GuardState {
    if (this.#phase.status !== "idle") return { ...this.#phase };
    return this.#dirty.size ? { status: "dirty", owners: new Set(this.#dirty) } : { status: "clean" };
  }

  #update(change: () => void): void {
    const before = this.#dirty.size > 0;
    change();
    const after = this.#dirty.size > 0;
    if (before !== after) this.onChange(after);
  }

  /** An editor reports whether it holds unsaved edits. */
  set(owner: string, dirty: boolean): void {
    this.#update(() => {
      if (dirty) this.#dirty.add(owner);
      else this.#dirty.delete(owner);
      // Clean now or edited again after the question: nothing set aside to restore for it.
      this.#setAside.delete(owner);
    });
  }

  /** The dirty owners a request would drop. */
  affected(request: NavRequest): string[] {
    if (request.kind === "inPage") return request.owners.filter((owner) => this.#dirty.has(owner));
    return [...this.#dirty];
  }

  /** "proceed" when nothing the request drops is unsaved; otherwise the operator is asked first. */
  request(request: NavRequest): "proceed" | "ask" {
    return this.ask(request) === null ? "proceed" : "ask";
  }

  /**
   * `request`, returning the id of the question (`null`: nothing to ask, proceed). A question asked while
   * another is open supersedes it: the older one's answer is then ignored (`resolve(ok, olderId)` returns null).
   */
  ask(request: NavRequest): number | null {
    const owners = this.affected(request);
    if (!owners.length) return null;
    const id = ++this.#seq;
    this.#phase = { status: "asking", id, owners: new Set(owners), pending: request };
    return id;
  }

  /** The id of the open question or of the discard on the way; null when there is none. */
  get current(): number | null {
    return this.#phase.status === "idle" ? null : this.#phase.id;
  }

  /** Whether `id` (when given) names the current phase. Without an id every caller is the current one. */
  #mine(id: number | undefined): boolean {
    return id === undefined || (this.#phase.status !== "idle" && this.#phase.id === id);
  }

  /**
   * The operator answered. `true`: the owners in scope are set aside (no longer counted as dirty) and the request
   * to run is returned; the caller then calls `commit()` once it ran, or `abort()` when it failed. `false`: nothing
   * changes. With `id`, the answer counts only for that question: the answer of a question a newer one superseded
   * returns null and leaves the newer one open.
   */
  resolve(ok: boolean, id?: number): NavRequest | null {
    if (this.#phase.status !== "asking" || !this.#mine(id)) return null;
    const { owners, pending } = this.#phase;
    const phaseId = this.#phase.id;
    if (!ok) {
      this.#phase = { status: "idle" };
      return null;
    }
    this.#update(() => {
      for (const owner of owners) {
        if (!this.#dirty.delete(owner)) continue;
        this.#setAside.add(owner);
      }
    });
    this.#phase = { status: "discarding", id: phaseId, owners, pending };
    return pending;
  }

  /**
   * The navigation happened: what was set aside is gone for good. With the `id` of a discard that a newer
   * question has replaced meanwhile, the set-aside marks still go but the newer question stays open.
   */
  commit(id?: number): void {
    if (!this.#mine(id)) {
      this.#setAside.clear();
      return;
    }
    if (this.#phase.status === "asking") return;
    this.#setAside.clear();
    this.#phase = { status: "idle" };
  }

  /**
   * The action after "discard" failed (sign-out refused): every mark set aside comes back. With the `id` of a
   * discard that a newer question has replaced, the marks come back and the newer question stays open.
   */
  abort(id?: number): void {
    const mine = this.#mine(id);
    if (mine && this.#phase.status === "asking") { this.#phase = { status: "idle" }; return; }
    this.#update(() => {
      for (const owner of this.#setAside) this.#dirty.add(owner);
    });
    this.#setAside.clear();
    if (mine) this.#phase = { status: "idle" };
  }

  /** Session end: nothing is left to save. */
  clear(): void {
    this.#update(() => this.#dirty.clear());
    this.#setAside.clear();
    this.#phase = { status: "idle" };
  }
}

export type HashDecision = "apply" | "revertAndAsk";

/**
 * A hash change the browser made (Back, Forward, a plain `#/…` link). The console's own navigations, which asked
 * already, and any change while nothing is unsaved, apply; otherwise the previous address is put back and the
 * operator asked first.
 */
export function guardHash(prev: string, next: string, fromConsole: boolean, dirty: boolean): HashDecision {
  if (prev === next || fromConsole || !dirty) return "apply";
  return "revertAndAsk";
}

// ---- Browser history ------------------------------------------------------------------

/** What the guard needs of `window.history`; tests pass a fake. */
export interface HistoryLike {
  readonly state: unknown;
  replaceState(data: unknown, unused: string, url?: string): void;
  go(delta: number): void;
}

/** The key under which each history entry of the console carries its position. */
export const HISTORY_INDEX = "tgseekIndex";

/** The position stamped on a history entry, or null when it has none yet (a fresh `#/…` entry). */
export function historyIndex(state: unknown): number | null {
  if (typeof state !== "object" || state === null) return null;
  const value = (state as Record<string, unknown>)[HISTORY_INDEX];
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

const withIndex = (state: unknown, index: number): Record<string, unknown> =>
  ({ ...(typeof state === "object" && state !== null ? state : {}), [HISTORY_INDEX]: index });

/**
 * What a browser hash change means:
 * - `apply`: show `hash`.
 * - `ignore`: the guard's own step back to the shown entry landed; nothing changes.
 * - `ask`: the move would drop unsaved edits. The guard already moved the browser back to the entry the screen
 *   shows (by `delta` entries, so neither the Back nor the Forward entries are lost); ask the operator, then call
 *   `proceed(step)` on "discard" or nothing on "keep editing".
 */
export type HashStep =
  | { do: "apply"; hash: string }
  | { do: "ignore" }
  | { do: "ask"; hash: string; delta: number; fresh: boolean };

/**
 * SM-03 for the browser's own moves (Back, Forward, a plain `#/…` link). Every history entry the console lives in
 * carries its position (`history.state[HISTORY_INDEX]`); a fresh entry is stamped when it is first seen. A move
 * that would drop unsaved edits is undone with `history.go(-delta)` instead of rewriting the entry, so the Back and
 * Forward stack stays as the browser built it; "discard" then makes the same move again with `history.go(delta)`.
 */
export class HashGuard {
  #shown: string;
  #index: number;
  /** The address the console itself moves to (it asked first). */
  #consoleTarget: string | null = null;
  /** The step back the guard made: its hash change is the guard's own. */
  #reverting: { hash: string; index: number } | null = null;

  constructor(private readonly history: HistoryLike, hash: string, private readonly urlOf: (hash: string) => string = (h) => h) {
    this.#shown = hash;
    const stamped = historyIndex(history.state);
    this.#index = stamped ?? 0;
    if (stamped === null) history.replaceState(withIndex(history.state, 0), "");
  }

  /** The address the screen shows. */
  get shown(): string { return this.#shown; }
  /** The position of the shown entry. */
  get index(): number { return this.#index; }

  /** The console moves to `hash` itself (it asked already): that hash change applies. */
  expect(hash: string): void {
    this.#consoleTarget = hash;
  }

  /**
   * The screen shown now answers to `hash`: the same screen with another `?query` (the view of a page that has
   * several). Its own entry is rewritten in place, so no entry is added, no hash change follows, nothing is asked,
   * and Back still leaves the screen.
   */
  rewrite(hash: string): void {
    if (hash === this.#shown) return;
    this.#shown = hash;
    this.history.replaceState(withIndex(this.history.state, this.#index), "", this.urlOf(hash));
  }

  /** A hash change happened; `dirty`: unsaved edits are on screen. */
  change(next: string, dirty: boolean): HashStep {
    const reverting = this.#reverting;
    this.#reverting = null;
    let index = historyIndex(this.history.state);
    const fresh = index === null;
    if (index === null) {
      // A new entry (a link, `location.hash = …`): it sits right after the one shown.
      index = this.#index + 1;
      this.history.replaceState(withIndex(this.history.state, index), "");
    }
    if (reverting && reverting.hash === next && reverting.index === index) return { do: "ignore" };
    const fromConsole = this.#consoleTarget === next;
    this.#consoleTarget = null;
    if (guardHash(this.#shown, next, fromConsole, dirty) === "apply") {
      this.#shown = next;
      this.#index = index;
      return { do: "apply", hash: next };
    }
    const delta = index - this.#index;
    if (delta === 0) {
      // The entry itself was replaced (`location.replace`): put the shown address back on it.
      this.history.replaceState(withIndex(this.history.state, index), "", this.urlOf(this.#shown));
    } else {
      this.#reverting = { hash: this.#shown, index: this.#index };
      this.history.go(-delta);
    }
    return { do: "ask", hash: next, delta, fresh };
  }

  /**
   * The operator agreed to the move `step` asked about: it is made again. "apply" when it is done at once (the
   * caller shows `step.hash`), "wait" when the browser moves and its hash change then applies.
   */
  proceed(step: Extract<HashStep, { do: "ask" }>): "apply" | "wait" {
    if (step.delta === 0) {
      this.history.replaceState(withIndex(this.history.state, this.#index), "", this.urlOf(step.hash));
      this.#shown = step.hash;
      return "apply";
    }
    this.#consoleTarget = step.hash;
    this.history.go(step.delta);
    return "wait";
  }
}
