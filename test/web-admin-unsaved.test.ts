/**
 * SM-03: the console's unsaved-changes registry and the guard on browser hash changes (Back, Forward, plain links).
 */
import { describe, expect, test } from "bun:test";
import { guardHash, HashGuard, HISTORY_INDEX, historyIndex, UnsavedRegistry, type HistoryLike } from "../web-admin/src/lib/unsaved";

describe("SM-03 guardHash", () => {
  test("Back or Forward with a dirty editor reverts and asks", () => {
    expect(guardHash("#/agent", "#/dashboard", false, true)).toBe("revertAndAsk");
  });

  test("the console's own navigation applies (it asked already)", () => {
    expect(guardHash("#/agent", "#/dashboard", true, true)).toBe("apply");
  });

  test("nothing unsaved: every hash change applies", () => {
    expect(guardHash("#/agent", "#/dashboard", false, false)).toBe("apply");
  });

  test("the same address applies", () => {
    expect(guardHash("#/agent", "#/agent", false, true)).toBe("apply");
  });
});

describe("SM-03 UnsavedRegistry", () => {
  test("marks per owner; the page-close question follows dirty / clean", () => {
    const changes: boolean[] = [];
    const registry = new UnsavedRegistry((dirty) => changes.push(dirty));
    registry.set("persona", true);
    registry.set("drawer-1", true);
    registry.set("persona", false);
    expect(registry.owners()).toEqual(["drawer-1"]);
    registry.set("drawer-1", false);
    expect(changes).toEqual([true, false]);
    expect(registry.state).toEqual({ status: "clean" });
  });

  test("loading is never dirty: a request with nothing marked proceeds", () => {
    const registry = new UnsavedRegistry();
    // GroupRules while its group loads marks nothing.
    registry.set("rbac-rules", false);
    expect(registry.request({ kind: "route", hash: "#/system" })).toBe("proceed");
  });

  test("a route change asks; answering no keeps every mark", () => {
    const registry = new UnsavedRegistry();
    registry.set("persona", true);
    expect(registry.request({ kind: "route", hash: "#/models" })).toBe("ask");
    expect(registry.state.status).toBe("asking");
    expect(registry.resolve(false)).toBeNull();
    expect(registry.dirty).toBe(true);
    expect(registry.state).toEqual({ status: "dirty", owners: new Set(["persona"]) });
  });

  test("an in-page discard clears only its own owners", () => {
    const registry = new UnsavedRegistry();
    registry.set("kb-note", true);
    registry.set("system-general", true);
    expect(registry.request({ kind: "inPage", owners: ["kb-note"] })).toBe("ask");
    expect(registry.resolve(true)).toEqual({ kind: "inPage", owners: ["kb-note"] });
    registry.commit();
    expect(registry.owners()).toEqual(["system-general"]);
  });

  test("an in-page request whose owners are clean proceeds even when others are dirty", () => {
    const registry = new UnsavedRegistry();
    registry.set("system-general", true);
    expect(registry.request({ kind: "inPage", owners: ["kb-note"] })).toBe("proceed");
  });

  test("Back/Forward flow: revert, ask, discard, navigate; the marks are gone after commit", () => {
    const registry = new UnsavedRegistry();
    registry.set("persona", true);
    expect(guardHash("#/agent", "#/dashboard", false, registry.dirty)).toBe("revertAndAsk");
    expect(registry.request({ kind: "route", hash: "#/dashboard" })).toBe("ask");
    const pending = registry.resolve(true);
    expect(pending).toEqual({ kind: "route", hash: "#/dashboard" });
    expect(registry.state.status).toBe("discarding");
    // The console's own navigation to #/dashboard then applies.
    expect(guardHash("#/agent", "#/dashboard", true, registry.dirty)).toBe("apply");
    registry.commit();
    expect(registry.dirty).toBe(false);
    expect(registry.state).toEqual({ status: "clean" });
  });

  test("two-phase sign-out: a refused sign-out restores every mark", () => {
    const changes: boolean[] = [];
    const registry = new UnsavedRegistry((dirty) => changes.push(dirty));
    registry.set("persona", true);
    registry.set("system-general", true);
    expect(registry.request({ kind: "signOut" })).toBe("ask");
    expect(registry.resolve(true)).toEqual({ kind: "signOut" });
    expect(registry.dirty).toBe(false);
    // auth/logout failed: the operator stays signed in with the same editors still dirty.
    registry.abort();
    expect(registry.owners().sort()).toEqual(["persona", "system-general"]);
    expect(changes).toEqual([true, false, true]);
    // The next Back still asks.
    expect(guardHash("#/agent", "#/dashboard", false, registry.dirty)).toBe("revertAndAsk");
  });

  test("an editor that turned clean during the sign-out is not restored", () => {
    const registry = new UnsavedRegistry();
    registry.set("persona", true);
    registry.set("drawer-9", true);
    registry.request({ kind: "signOut" });
    registry.resolve(true);
    // The drawer closed (its cleanup marks it clean) while the sign-out ran.
    registry.set("drawer-9", false);
    registry.abort();
    expect(registry.owners()).toEqual(["persona"]);
  });

  test("an editor edited again during the discard stays dirty after commit", () => {
    const registry = new UnsavedRegistry();
    registry.set("persona", true);
    registry.request({ kind: "signOut" });
    registry.resolve(true);
    registry.set("persona", true);
    registry.commit();
    expect(registry.owners()).toEqual(["persona"]);
  });

  test("resolve without a question and commit while asking do nothing", () => {
    const registry = new UnsavedRegistry();
    registry.set("a", true);
    expect(registry.resolve(true)).toBeNull();
    registry.request({ kind: "signOut" });
    registry.commit();
    expect(registry.state.status).toBe("asking");
    registry.abort();
    expect(registry.state).toEqual({ status: "dirty", owners: new Set(["a"]) });
  });

  test("clear() at session end drops every mark", () => {
    const changes: boolean[] = [];
    const registry = new UnsavedRegistry((dirty) => changes.push(dirty));
    registry.set("a", true);
    registry.request({ kind: "signOut" });
    registry.resolve(true);
    registry.set("b", true);
    registry.clear();
    expect(registry.dirty).toBe(false);
    registry.abort();
    expect(registry.dirty).toBe(false);
    expect(changes.at(-1)).toBe(false);
  });
});

describe("SM-03 superseded questions", () => {
  test("the answer of a question a newer one superseded leaves the newer one open", () => {
    const registry = new UnsavedRegistry();
    registry.set("persona", true);
    const older = registry.ask({ kind: "route", hash: "#/models" })!;
    // Back pressed again while the dialog is open: a second question replaces the first.
    const newer = registry.ask({ kind: "route", hash: "#/system" })!;
    expect(newer).toBeGreaterThan(older);
    // The dialog closes the older question as "keep editing"; that answer arrives after the newer one was asked.
    expect(registry.resolve(false, older)).toBeNull();
    expect(registry.state).toMatchObject({ status: "asking", id: newer });
    // The operator agrees to the newer question: its move runs.
    expect(registry.resolve(true, newer)).toEqual({ kind: "route", hash: "#/system" });
    expect(registry.dirty).toBe(false);
    registry.commit(newer);
    expect(registry.state).toEqual({ status: "clean" });
  });

  test("a stale yes is ignored too; ask() returns null when nothing is unsaved", () => {
    const registry = new UnsavedRegistry();
    expect(registry.ask({ kind: "signOut" })).toBeNull();
    registry.set("a", true);
    const older = registry.ask({ kind: "signOut" })!;
    const newer = registry.ask({ kind: "route", hash: "#/x" })!;
    expect(registry.resolve(true, older)).toBeNull();
    expect(registry.dirty).toBe(true);
    expect(registry.current).toBe(newer);
    expect(registry.resolve(false, newer)).toBeNull();
    expect(registry.state).toEqual({ status: "dirty", owners: new Set(["a"]) });
  });

  test("the end of a discard a newer question replaced does not close the newer question", () => {
    const registry = new UnsavedRegistry();
    registry.set("a", true);
    registry.set("b", true);
    const signOut = registry.ask({ kind: "signOut" })!;
    registry.resolve(true, signOut);
    registry.set("b", true);
    const route = registry.ask({ kind: "route", hash: "#/x" })!;
    // The sign-out failed: what it set aside comes back, the newer question stays.
    registry.abort(signOut);
    expect(registry.has("a")).toBe(true);
    expect(registry.state).toMatchObject({ status: "asking", id: route });
    registry.commit(signOut);
    expect(registry.state).toMatchObject({ status: "asking", id: route });
  });
});

/** `history` with Back / Forward: `go` moves at once and reports the hash change like the browser does later. */
function fakeHistory(start: string) {
  const entries: Array<{ hash: string; state: unknown }> = [{ hash: start, state: null }];
  let at = 0;
  const changes: string[] = [];
  const history: HistoryLike & { readonly state: unknown } = {
    get state() { return entries[at]!.state; },
    replaceState(data: unknown, _unused: string, url?: string) {
      entries[at] = { hash: url ?? entries[at]!.hash, state: data };
    },
    go(delta: number) {
      const next = at + delta;
      if (next < 0 || next >= entries.length) return;
      at = next;
      changes.push(entries[at]!.hash);
    },
  };
  return {
    history, changes,
    /** A link or `location.hash = …`: a fresh entry, the forward ones dropped. */
    push(hash: string) {
      entries.splice(at + 1, entries.length, { hash, state: null });
      at++;
    },
    back() { history.go(-1); return entries[at]!.hash; },
    forward() { history.go(1); return entries[at]!.hash; },
    get hash() { return entries[at]!.hash; },
    get at() { return at; },
    get hashes() { return entries.map((entry) => entry.hash); },
    take() { return changes.splice(0); },
  };
}

describe("SM-03 HashGuard", () => {
  test("stamps each entry with its position", () => {
    const browser = fakeHistory("#/dashboard");
    const guard = new HashGuard(browser.history, "#/dashboard");
    expect(historyIndex(browser.history.state)).toBe(0);
    guard.expect("#/agent");
    browser.push("#/agent");
    expect(guard.change("#/agent", false)).toEqual({ do: "apply", hash: "#/agent" });
    expect(browser.history.state).toEqual({ [HISTORY_INDEX]: 1 });
    expect(guard.index).toBe(1);
  });

  test("Back with unsaved edits, kept editing: the screen and the whole history stay as they were", () => {
    const browser = fakeHistory("#/dashboard");
    const guard = new HashGuard(browser.history, "#/dashboard");
    for (const hash of ["#/agent", "#/models"]) { browser.push(hash); guard.change(hash, false); }
    // Back to #/agent, then Forward to #/models, then Back once more: the stack is dashboard, agent, models.
    browser.back();
    guard.change("#/agent", false);
    expect(browser.hashes).toEqual(["#/dashboard", "#/agent", "#/models"]);
    const landed = browser.back();
    expect(landed).toBe("#/dashboard");
    // Unsaved edits on #/agent now.
    const step = guard.change("#/dashboard", true);
    expect(step).toEqual({ do: "ask", hash: "#/dashboard", delta: -1, fresh: false });
    // The guard stepped forward again to the shown entry (never rewrote the Back entry).
    expect(browser.hash).toBe("#/agent");
    expect(browser.take()).toEqual(["#/agent", "#/dashboard", "#/agent"]);
    expect(guard.change("#/agent", true)).toEqual({ do: "ignore" });
    expect(guard.shown).toBe("#/agent");
    expect(browser.hashes).toEqual(["#/dashboard", "#/agent", "#/models"]);
    // Back and Forward still lead where they did.
    expect(browser.back()).toBe("#/dashboard");
    browser.forward();
    expect(browser.forward()).toBe("#/models");
  });

  test("Back with unsaved edits, discarded: the browser makes the same move and it applies", () => {
    const browser = fakeHistory("#/dashboard");
    const guard = new HashGuard(browser.history, "#/dashboard");
    browser.push("#/agent");
    guard.change("#/agent", false);
    browser.back();
    const step = guard.change("#/dashboard", true);
    if (step.do !== "ask") throw new Error("expected a question");
    expect(guard.change(browser.hash, true)).toEqual({ do: "ignore" });
    expect(guard.proceed(step)).toBe("wait");
    expect(browser.hash).toBe("#/dashboard");
    // Still dirty in the registry's eyes until the screen changes: the console's own move applies regardless.
    expect(guard.change("#/dashboard", true)).toEqual({ do: "apply", hash: "#/dashboard" });
    expect(guard.index).toBe(0);
    expect(browser.hashes).toEqual(["#/dashboard", "#/agent"]);
    expect(browser.forward()).toBe("#/agent");
  });

  test("Forward several entries at once is undone by the same number of entries", () => {
    const browser = fakeHistory("#/a");
    const guard = new HashGuard(browser.history, "#/a");
    for (const hash of ["#/b", "#/c", "#/d"]) { browser.push(hash); guard.change(hash, false); }
    browser.history.go(-3);
    guard.change("#/a", false);
    browser.history.go(2);
    const step = guard.change("#/c", true);
    expect(step).toEqual({ do: "ask", hash: "#/c", delta: 2, fresh: false });
    expect(browser.hash).toBe("#/a");
    expect(browser.hashes).toEqual(["#/a", "#/b", "#/c", "#/d"]);
  });

  test("a plain link with unsaved edits: back off the fresh entry, and on discard forward onto it", () => {
    const browser = fakeHistory("#/agent");
    const guard = new HashGuard(browser.history, "#/agent");
    browser.push("#/system");
    const step = guard.change("#/system", true);
    expect(step).toEqual({ do: "ask", hash: "#/system", delta: 1, fresh: true });
    expect(browser.hash).toBe("#/agent");
    expect(guard.change("#/agent", true)).toEqual({ do: "ignore" });
    if (step.do !== "ask") throw new Error("expected a question");
    guard.proceed(step);
    expect(guard.change(browser.hash, true)).toEqual({ do: "apply", hash: "#/system" });
    expect(browser.hashes).toEqual(["#/agent", "#/system"]);
  });

  test("a replaced entry (no move in the history) gets its address back and, on discard, the new one", () => {
    const browser = fakeHistory("#/agent");
    const guard = new HashGuard(browser.history, "#/agent", (hash) => "/admin" + hash);
    // `location.replace("#/x")`: the same entry, a new address.
    browser.history.replaceState(browser.history.state, "", "#/x");
    const step = guard.change("#/x", true);
    expect(step).toEqual({ do: "ask", hash: "#/x", delta: 0, fresh: false });
    expect(browser.hash).toBe("/admin#/agent");
    if (step.do !== "ask") throw new Error("expected a question");
    expect(guard.proceed(step)).toBe("apply");
    expect(guard.shown).toBe("#/x");
    expect(browser.hash).toBe("/admin#/x");
  });
});
