/**
 * Console session boundary (SM-01), the request cache (SM-02) and the request guards and async state that the
 * pages build on. All pure modules of `web-admin/src/lib`, tested without a browser.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { dataOf, errorOf, fail, idle, loading, settle, type AsyncState } from "../web-admin/src/lib/async-state";
import { RequestCache } from "../web-admin/src/lib/request-cache";
import { latest, singleFlight } from "../web-admin/src/lib/request-guard";
import {
  createSignOut, END_EFFECTS, initialSession, sameSession, sessionReducer, type Session, type SessionEvent, type SignOutPorts,
} from "../web-admin/src/lib/session";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((ok, no) => { resolve = ok; reject = no; });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function run(events: SessionEvent[], from: Session = initialSession) {
  let session = from;
  const effects: string[][] = [];
  for (const event of events) {
    const step = sessionReducer(session, event);
    session = step.next;
    effects.push(step.effects);
  }
  return { session, effects };
}

const admin = { authenticated: true, scope: "admin" as const, csrfToken: "c1" };

describe("SM-01 session reducer", () => {
  test("boot with a signed-in answer enters the console with a new epoch", () => {
    const { session, effects } = run([{ type: "booted", me: admin }]);
    expect(session).toEqual({ phase: "app", epoch: 1, version: null });
    expect(effects[0]).toEqual([]);
  });

  test("boot without a session shows the sign-in screen; setupRequired and the offline note carry over", () => {
    expect(run([{ type: "booted", me: { authenticated: false, setupRequired: true } }]).session)
      .toEqual({ phase: "login", epoch: 0, setupRequired: true, note: "" });
    expect(run([{ type: "booted", me: null, offline: "offline" }]).session)
      .toEqual({ phase: "login", epoch: 0, setupRequired: false, note: "offline" });
  });

  test("signedIn with setup_only goes to the account setup", () => {
    const { session } = run([{ type: "booted", me: null }, { type: "signedIn", state: { authenticated: true, scope: "setup_only", csrfToken: "t" } }]);
    expect(session).toEqual({ phase: "setup", epoch: 1, username: undefined });
  });

  test("a reload during setup carries the preserved username", () => {
    const me = { authenticated: true, scope: "setup_only" as const, csrfToken: "t", username: "owner" };
    expect(run([{ type: "booted", me }]).session).toEqual({ phase: "setup", epoch: 1, username: "owner" });
  });

  test("every sign-in starts a new epoch", () => {
    const { session } = run([
      { type: "booted", me: admin }, { type: "signedOut" }, { type: "signedIn", state: admin }, { type: "unauthorized", note: "x" },
      { type: "signedIn", state: admin },
    ]);
    expect(session.phase).toBe("app");
    expect(session.epoch).toBe(3);
  });

  test("unauthorized from the console emits the full effect list and keeps the note", () => {
    const { session, effects } = run([{ type: "booted", me: admin }, { type: "unauthorized", note: "Session expired" }]);
    expect(session).toEqual({ phase: "login", epoch: 1, setupRequired: false, note: "Session expired" });
    expect(effects[1]).toEqual([...END_EFFECTS]);
    for (const effect of ["abortRequests", "closeDialog", "dropActionToasts", "closeOverlays", "clearCsrf", "clearCache", "disposeUndo", "clearUnsaved"]) {
      expect(effects[1]).toContain(effect as never);
    }
  });

  test("signing out of the console or the setup emits the full effect list; the setup keeps asking for the token", () => {
    expect(run([{ type: "booted", me: admin }, { type: "signedOut" }]).effects[1]).toEqual([...END_EFFECTS]);
    const fromSetup = run([{ type: "signedIn", state: { authenticated: true, scope: "setup_only", csrfToken: "t" } }, { type: "signedOut" }]);
    expect(fromSetup.session).toMatchObject({ phase: "login", setupRequired: true });
    expect(fromSetup.effects[1]).toEqual([...END_EFFECTS]);
  });

  test("unauthorized and signedOut on the sign-in screen change nothing", () => {
    const login: Session = { phase: "login", epoch: 4, setupRequired: false, note: "n" };
    for (const event of [{ type: "unauthorized", note: "y" }, { type: "signedOut" }] as SessionEvent[]) {
      const step = sessionReducer(login, event);
      expect(step.next).toBe(login);
      expect(step.effects).toEqual([]);
    }
    expect(sessionReducer(initialSession, { type: "unauthorized", note: "y" }).next).toBe(initialSession);
  });

  test("the setup finishing over a live session ends the old one first", () => {
    const step = sessionReducer({ phase: "setup", epoch: 2 }, { type: "signedIn", state: admin });
    expect(step.next).toEqual({ phase: "app", epoch: 3, version: null });
    expect(step.effects).toEqual([...END_EFFECTS]);
  });

  test("a version answer of an older epoch is ignored", () => {
    const app: Session = { phase: "app", epoch: 3, version: null };
    expect(sessionReducer(app, { type: "versionLoaded", version: "0.6.9", epoch: 2 }).next).toBe(app);
    expect(sessionReducer(app, { type: "versionLoaded", version: "0.6.10", epoch: 3 }).next).toEqual({ phase: "app", epoch: 3, version: "0.6.10" });
    const login: Session = { phase: "login", epoch: 3, setupRequired: false, note: "" };
    expect(sessionReducer(login, { type: "versionLoaded", version: "x", epoch: 3 }).next).toBe(login);
  });

  test("a second boot answer is ignored", () => {
    const app: Session = { phase: "app", epoch: 1, version: null };
    expect(sessionReducer(app, { type: "booted", me: null }).next).toBe(app);
  });

  test("a signedIn answer that is not authenticated changes nothing", () => {
    const login: Session = { phase: "login", epoch: 0, setupRequired: false, note: "" };
    expect(sessionReducer(login, { type: "signedIn", state: { authenticated: false } }).next).toBe(login);
  });
});

describe("SM-02 request cache", () => {
  test("a GET started before a mutation is neither cached nor joined after it", async () => {
    const cache = new RequestCache(() => 1000);
    const first = deferred<{ n: number }>();
    let calls = 0;
    const before = cache.share("jobs", () => { calls++; return first.promise; });
    cache.mutated();
    const after = deferred<{ n: number }>();
    const late = cache.share("jobs", () => { calls++; return after.promise; });
    expect(calls).toBe(2);
    first.resolve({ n: 1 });
    expect(await before).toEqual({ n: 1 });
    expect(cache.peek("jobs")).toBeUndefined();
    after.resolve({ n: 2 });
    expect(await late).toEqual({ n: 2 });
    expect(cache.peek<{ n: number }>("jobs")?.data).toEqual({ n: 2 });
  });

  test("callers under the same counters share one request and get their own copies", async () => {
    const cache = new RequestCache(() => 5);
    const answer = deferred<{ list: number[] }>();
    let calls = 0;
    const a = cache.share("channels", () => { calls++; return answer.promise; });
    const b = cache.share("channels", () => { calls++; return answer.promise; });
    answer.resolve({ list: [1] });
    const [x, y] = await Promise.all([a, b]);
    expect(calls).toBe(1);
    expect(x).toEqual(y);
    expect(x).not.toBe(y);
    const peeked = cache.peek<{ list: number[] }>("channels")!;
    peeked.data.list.push(9);
    expect(cache.peek<{ list: number[] }>("channels")!.data.list).toEqual([1]);
    expect(peeked.at).toBe(5);
  });

  test("an answer of epoch N is dropped in epoch N+1", async () => {
    const cache = new RequestCache();
    const answer = deferred<string>();
    const pending = cache.share("overview", () => answer.promise);
    cache.newEpoch();
    expect(cache.mayJoin("overview", cache.begin())).toBe(false);
    answer.resolve("old session");
    await pending;
    expect(cache.peek("overview")).toBeUndefined();
    expect(cache.epoch).toBe(1);
  });

  test("commit is refused for a ticket taken before a mutation or a new epoch", () => {
    const cache = new RequestCache();
    const ticket = cache.begin();
    expect(cache.commit("settings", ticket, 1)).toBe(true);
    cache.mutated();
    expect(cache.size).toBe(0);
    expect(cache.commit("settings", ticket, 2)).toBe(false);
    const second = cache.begin();
    cache.newEpoch();
    expect(cache.commit("settings", second, 3)).toBe(false);
    expect(cache.valid(cache.begin())).toBe(true);
  });

  test("fresh() covers a recent answer and a request on the way", async () => {
    let now = 0;
    const cache = new RequestCache(() => now);
    cache.commit("providers", cache.begin(), []);
    now = 10_000;
    expect(cache.fresh("providers", 15_000)).toBe(true);
    now = 20_000;
    expect(cache.fresh("providers", 15_000)).toBe(false);
    const answer = deferred<number>();
    const pending = cache.share("presets", () => answer.promise);
    expect(cache.fresh("presets", 15_000)).toBe(true);
    answer.resolve(1);
    await pending;
    await flush();
    expect(cache.mayJoin("presets", cache.begin())).toBe(false);
  });

  test("a failed request is not cached and stops being shared", async () => {
    const cache = new RequestCache();
    const answer = deferred<number>();
    const pending = cache.share("jobs", () => answer.promise);
    answer.reject(new Error("down"));
    await expect(pending).rejects.toThrow("down");
    await flush();
    expect(cache.peek("jobs")).toBeUndefined();
    expect(cache.mayJoin("jobs", cache.begin())).toBe(false);
  });
});

describe("request guards", () => {
  test("latest(): only the newest request applies, and the older one is aborted", () => {
    const guard = latest();
    const first = guard.begin();
    const second = guard.begin();
    expect(first.current()).toBe(false);
    expect(first.signal.aborted).toBe(true);
    expect(second.current()).toBe(true);
    expect(second.gen).toBe(first.gen + 1);
    guard.cancel();
    expect(second.current()).toBe(false);
    expect(second.signal.aborted).toBe(true);
  });

  test("latest({ abortPrevious: false }) supersedes without aborting", () => {
    const guard = latest({ abortPrevious: false });
    const first = guard.begin();
    guard.begin();
    expect(first.signal.aborted).toBe(false);
    expect(first.current()).toBe(false);
  });

  test("the delete-then-old-poll sequence keeps the row deleted", async () => {
    // KbSourcesPanel: a poll starts, the DELETE lands, the poll after it is newer; the old poll answers last.
    const guard = latest();
    let rows = ["a", "b"];
    const oldPoll = guard.begin();
    rows = rows.filter((row) => row !== "b");
    const newPoll = guard.begin();
    const apply = (ticket: typeof oldPoll, answer: string[]) => { if (ticket.current()) rows = answer; };
    apply(newPoll, ["a"]);
    apply(oldPoll, ["a", "b"]);
    expect(rows).toEqual(["a"]);
  });

  test("singleFlight(): never overlaps; requests during a run make exactly one trailing run", async () => {
    let active = 0;
    let peak = 0;
    let runs = 0;
    const gates: Array<ReturnType<typeof deferred<void>>> = [];
    const flight = singleFlight(async () => {
      runs++;
      active++;
      peak = Math.max(peak, active);
      const gate = deferred();
      gates.push(gate);
      await gate.promise;
      active--;
    });
    const a = flight.request();
    expect(flight.running).toBe(true);
    const b = flight.request();
    const c = flight.request();
    expect(b).toBe(c);
    gates[0]!.resolve();
    await a;
    await flush();
    expect(runs).toBe(2);
    gates[1]!.resolve();
    await b;
    expect(runs).toBe(2);
    expect(peak).toBe(1);
    expect(flight.running).toBe(false);
  });

  test("singleFlight(): a failure reaches the callers of that run, and the trailing run still happens", async () => {
    let runs = 0;
    const first = deferred();
    const flight = singleFlight(() => { runs++; return runs === 1 ? first.promise : Promise.resolve(); });
    const a = flight.request();
    const b = flight.request();
    first.reject(new Error("boom"));
    await expect(a).rejects.toThrow("boom");
    await b;
    expect(runs).toBe(2);
  });
});

describe("AsyncState", () => {
  test("loading keeps the previous value; settle and fail apply by generation", () => {
    let state: AsyncState<number[]> = idle;
    expect(dataOf(state)).toBeNull();
    state = loading(state, 1);
    expect(state).toEqual({ status: "loading", previous: null, gen: 1 });
    state = settle(state, 1, [1], 100);
    expect(dataOf(state)).toEqual([1]);
    state = loading(state, 2);
    expect(dataOf(state)).toEqual([1]);
    state = fail(state, 2, "down");
    expect(errorOf(state)).toBe("down");
    expect(dataOf(state)).toEqual([1]);
    state = loading(state, 3);
    // An answer of request 2 arriving after request 3 began is dropped.
    expect(settle(state, 2, [2], 200)).toBe(state);
    expect(fail(state, 2, "late")).toBe(state);
    expect(loading(state, 2)).toBe(state);
    state = settle(state, 3, [3], 300);
    expect(state).toEqual({ status: "ready", data: [3], at: 300, gen: 3 });
    expect(errorOf(state)).toBe("");
  });
});

describe("SM-01 sign-out", () => {
  const app = (epoch: number): Session => ({ phase: "app", epoch, version: null });

  test("sameSession: only the same signed-in session, neither ended nor replaced", () => {
    expect(sameSession(app(2), app(2))).toBe(true);
    expect(sameSession(app(2), app(3))).toBe(false);
    expect(sameSession(app(2), { phase: "login", epoch: 2, setupRequired: false, note: "" })).toBe(false);
    expect(sameSession({ phase: "login", epoch: 2, setupRequired: false, note: "" }, { phase: "login", epoch: 2, setupRequired: false, note: "" })).toBe(false);
  });

  function ports(overrides: Partial<SignOutPorts> = {}) {
    let session: Session = app(1);
    const calls: string[] = [];
    const flush = deferred();
    const base: SignOutPorts = {
      session: () => session,
      beginDiscard: async () => { calls.push("ask"); return { commit: () => calls.push("commit"), abort: () => calls.push("abort") }; },
      flushRemovals: async () => { calls.push("flush"); await flush.promise; },
      logout: async () => { calls.push("logout"); },
      failed: () => calls.push("failed"),
      signedOut: () => { calls.push("signedOut"); session = { phase: "login", epoch: session.epoch, setupRequired: false, note: "" }; },
    };
    return { ports: { ...base, ...overrides }, calls, flush, set: (next: Session) => { session = next; } };
  }

  test("a second click while a sign-out is on the way does nothing", async () => {
    const t = ports();
    const signOut = createSignOut(t.ports);
    const first = signOut.run();
    const second = signOut.run();
    expect(signOut.running).toBe(true);
    await flush();
    t.flush.resolve();
    await Promise.all([first, second]);
    expect(t.calls).toEqual(["ask", "flush", "logout", "commit", "signedOut"]);
    expect(signOut.running).toBe(false);
  });

  test("a 401 that ended the session while the removals went out stops the sign-out there", async () => {
    const t = ports();
    const signOut = createSignOut(t.ports);
    const running = signOut.run();
    await flush();
    // The session expired: the console is on the sign-in screen (same epoch, another phase).
    t.set({ phase: "login", epoch: 1, setupRequired: false, note: "Session expired" });
    t.flush.resolve();
    await running;
    expect(t.calls).toEqual(["ask", "flush", "abort"]);
  });

  test("a new sign-in during the removals is not signed out by the old click", async () => {
    const t = ports();
    const signOut = createSignOut(t.ports);
    const running = signOut.run();
    await flush();
    t.set(app(2));
    t.flush.resolve();
    await running;
    expect(t.calls).not.toContain("logout");
    expect(t.calls).not.toContain("signedOut");
  });

  test("a refused sign-out restores the marks and says why; kept editing does nothing", async () => {
    const t = ports({ logout: async () => { throw new Error("refused"); } });
    t.flush.resolve();
    await createSignOut(t.ports).run();
    expect(t.calls).toEqual(["ask", "flush", "abort", "failed"]);
    const kept = ports({ beginDiscard: async () => null });
    await createSignOut(kept.ports).run();
    expect(kept.calls).toEqual([]);
  });
});

// ---- api.ts: cancelled bodies and 401 of an ended session ---------------------------------------

interface ApiModule {
  api<T = unknown>(path: string, method?: string, body?: unknown, signal?: AbortSignal): Promise<T>;
  setCsrf(token: string): void;
  handleUnauthorized(fn: () => void): void;
  ApiError: new (...args: never[]) => Error & { status: number };
}

const lib = (name: string) => pathToFileURL(resolve(import.meta.dir, "../web-admin/src/lib", name)).href;
const SHIMMED = ["$state", "window", "document", "location", "history", "localStorage"] as const;
const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
const savedFetch = globalThis.fetch;
let apiModule: ApiModule;

describe("api requests", () => {
  beforeAll(async () => {
    for (const name of SHIMMED) savedGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    const store = new Map<string, string>([["tgseek-admin-lang", "en"]]);
    const listeners = { addEventListener() {}, removeEventListener() {} };
    const define = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    define("$state", Object.assign(<T>(value: T) => value, { raw: <T>(value: T) => value, snapshot: <T>(value: T) => value }));
    define("localStorage", {
      getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    });
    define("window", listeners);
    define("document", { ...listeners, documentElement: { lang: "", setAttribute() {}, removeAttribute() {} }, visibilityState: "visible" });
    define("location", { hash: "", pathname: "/", search: "" });
    define("history", { state: null, replaceState() {}, go() {} });
    // A computed specifier: the service's type check does not follow it into the console's DOM code.
    apiModule = (await import(lib("api.ts"))) as ApiModule;
  });

  afterAll(() => {
    for (const name of SHIMMED) {
      const descriptor = savedGlobals.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
    globalThis.fetch = savedFetch;
    apiModule.handleUnauthorized(() => {});
  });

  type FakeResponse = { ok: boolean; status: number; json(): Promise<unknown> };
  function respond(answer: (signal: AbortSignal) => FakeResponse | Promise<FakeResponse>) {
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => answer(init!.signal!)) as unknown as typeof fetch;
  }
  function watch401() {
    const seen: number[] = [];
    apiModule.handleUnauthorized(() => seen.push(1));
    return seen;
  }

  test("a 2xx body cut off by a cancel is a cancel, never an empty success", async () => {
    apiModule.setCsrf("c1");
    const controller = new AbortController();
    respond((signal) => ({
      ok: true, status: 200,
      json: () => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")))),
    }));
    const pending = apiModule.api("learning/events?limit=1", "GET", undefined, controller.signal);
    await flush();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  test("a body read to the end after the caller cancelled is not handed over", async () => {
    apiModule.setCsrf("c1");
    const controller = new AbortController();
    respond(() => ({ ok: true, status: 200, json: async () => { controller.abort(); return { events: [1] }; } }));
    await expect(apiModule.api("learning/events?limit=2", "GET", undefined, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  });

  test("a 401 of a request the caller cancelled does not end the session", async () => {
    apiModule.setCsrf("c1");
    const seen = watch401();
    const controller = new AbortController();
    respond(() => ({ ok: false, status: 401, json: async () => { controller.abort(); return { code: "UNAUTHENTICATED" }; } }));
    await expect(apiModule.api("learning/events?limit=3", "GET", undefined, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(seen).toEqual([]);
  });

  test("a 401 of a request of an earlier session does not end the next one", async () => {
    apiModule.setCsrf("c1");
    const seen = watch401();
    const gate = deferred();
    // The fetch does not stop on the abort: its 401 arrives after the next sign-in.
    respond(async () => { await gate.promise; return { ok: false, status: 401, json: async () => ({ code: "UNAUTHENTICATED" }) }; });
    const pending = apiModule.api("learning/events?limit=4");
    await flush();
    apiModule.setCsrf("c2");
    gate.resolve();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(seen).toEqual([]);
  });

  test("a 401 of the current session still ends it", async () => {
    apiModule.setCsrf("c1");
    const seen = watch401();
    respond(() => ({ ok: false, status: 401, json: async () => ({ code: "UNAUTHENTICATED", error: "Sign in again." }) }));
    await expect(apiModule.api("learning/events?limit=5")).rejects.toMatchObject({ status: 401 });
    expect(seen).toEqual([1]);
    respond(() => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("not json"); } }));
    expect(await apiModule.api("learning/events?limit=6")).toEqual({});
  });
});
