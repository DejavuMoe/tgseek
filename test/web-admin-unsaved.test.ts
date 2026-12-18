/**
 * SM-03: the console's unsaved-changes registry and the guard on browser hash changes (Back, Forward, plain links).
 */
import { describe, expect, test } from "bun:test";
import { guardHash, UnsavedRegistry } from "../web-admin/src/lib/unsaved";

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
