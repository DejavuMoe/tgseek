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

export type GuardState =
  | { status: "clean" }
  | { status: "dirty"; owners: ReadonlySet<string> }
  | { status: "asking"; owners: ReadonlySet<string>; pending: NavRequest }
  | { status: "discarding"; owners: ReadonlySet<string>; pending: NavRequest };

export class UnsavedRegistry {
  #dirty = new Set<string>();
  /** Owners the operator agreed to discard while the navigation that drops them is on the way. */
  #setAside = new Set<string>();
  #phase: { status: "idle" } | { status: "asking" | "discarding"; owners: ReadonlySet<string>; pending: NavRequest } = { status: "idle" };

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
    const owners = this.affected(request);
    if (!owners.length) return "proceed";
    this.#phase = { status: "asking", owners: new Set(owners), pending: request };
    return "ask";
  }

  /**
   * The operator answered. `true`: the owners in scope are set aside (no longer counted as dirty) and the request
   * to run is returned; the caller then calls `commit()` once it ran, or `abort()` when it failed. `false`: nothing
   * changes.
   */
  resolve(ok: boolean): NavRequest | null {
    if (this.#phase.status !== "asking") return null;
    const { owners, pending } = this.#phase;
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
    this.#phase = { status: "discarding", owners, pending };
    return pending;
  }

  /** The navigation happened: what was set aside is gone for good. */
  commit(): void {
    if (this.#phase.status === "asking") return;
    this.#setAside.clear();
    this.#phase = { status: "idle" };
  }

  /** The action after "discard" failed (sign-out refused): every mark set aside comes back. */
  abort(): void {
    if (this.#phase.status === "asking") { this.#phase = { status: "idle" }; return; }
    this.#update(() => {
      for (const owner of this.#setAside) this.#dirty.add(owner);
    });
    this.#setAside.clear();
    this.#phase = { status: "idle" };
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
