/**
 * SM-01: the console's session as one state. Every way out of a signed-in session (a 401, signing out) produces
 * the same list of effects, so nothing of the old session (a confirm dialog, an Undo toast, the palette, cached
 * answers, requests on the way) can act in the next one. Every sign-in starts a new epoch; an answer that belongs
 * to an older epoch is ignored. Pure: `App.svelte` keeps the state in `$state` and runs the effects.
 */
import type { AuthState } from "./types";

export type Session =
  | { phase: "boot"; epoch: number }
  | { phase: "login"; epoch: number; setupRequired: boolean; note: string }
  /** Signed in with the one-time token: only the account setup is reachable. */
  | { phase: "setup"; epoch: number; username?: string }
  | { phase: "app"; epoch: number; version: string | null };

export type SessionEvent =
  /** The answer of `auth/me` at start (`null`: it failed; `offline`: the service could not be reached). */
  | { type: "booted"; me: AuthState | null; offline?: string }
  | { type: "signedIn"; state: AuthState }
  /** A request answered 401: the session is gone. `note` is what the login screen says. */
  | { type: "unauthorized"; note: string }
  | { type: "signedOut" }
  | { type: "versionLoaded"; version: string; epoch: number };

export type SessionEffect =
  | "abortRequests" | "closeDialog" | "dropActionToasts" | "closeOverlays" | "clearCsrf" | "clearCache"
  | "disposeUndo" | "clearUnsaved" | "cleanupStores";

/** What every end of a session runs, in this order: stop the requests first, then close what could act on them. */
export const END_EFFECTS: readonly SessionEffect[] = [
  "abortRequests", "closeDialog", "dropActionToasts", "closeOverlays", "clearCsrf", "clearCache", "disposeUndo", "clearUnsaved", "cleanupStores",
];

export const initialSession: Session = { phase: "boot", epoch: 0 };

export interface SessionStep { next: Session; effects: SessionEffect[] }

const same = (session: Session): SessionStep => ({ next: session, effects: [] });
const signedIn = (session: Session): boolean => session.phase === "app" || session.phase === "setup";

function enter(session: Session, state: AuthState): SessionStep {
  const epoch = session.epoch + 1;
  // A sign-in over a live session (setup finished, a second sign-in) still leaves nothing of the first behind.
  const effects = signedIn(session) ? [...END_EFFECTS] : [];
  if (state.scope === "setup_only") return { next: { phase: "setup", epoch, username: state.username }, effects };
  return { next: { phase: "app", epoch, version: null }, effects };
}

export function sessionReducer(session: Session, event: SessionEvent): SessionStep {
  switch (event.type) {
    case "booted": {
      if (session.phase !== "boot") return same(session);
      const me = event.me;
      if (me?.authenticated && me.csrfToken) return enter(session, me);
      return { next: { phase: "login", epoch: session.epoch, setupRequired: me?.setupRequired === true, note: event.offline ?? "" }, effects: [] };
    }
    case "signedIn":
      if (!event.state.authenticated) return same(session);
      return enter(session, event.state);
    case "unauthorized":
      // Only a signed-in console can lose its session; a 401 on the sign-in screen is an answer to the form.
      if (!signedIn(session)) return same(session);
      return { next: { phase: "login", epoch: session.epoch, setupRequired: session.phase === "setup", note: event.note }, effects: [...END_EFFECTS] };
    case "signedOut":
      if (!signedIn(session)) return same(session);
      return { next: { phase: "login", epoch: session.epoch, setupRequired: session.phase === "setup", note: "" }, effects: [...END_EFFECTS] };
    case "versionLoaded":
      if (session.phase !== "app" || event.epoch !== session.epoch) return same(session);
      return { next: { ...session, version: event.version }, effects: [] };
  }
}

/** Whether `now` is still the signed-in session `at` was: neither ended (401, sign-out) nor replaced since. */
export function sameSession(at: Session, now: Session): boolean {
  return signedIn(at) && now.phase === at.phase && now.epoch === at.epoch;
}

/** What a sign-out needs from the console; `App.svelte` passes the real ones, the tests fakes. */
export interface SignOutPorts {
  session(): Session;
  /** Asks before unsaved edits are dropped; null when the operator kept editing. */
  beginDiscard(): Promise<{ commit(): void; abort(): void } | null>;
  /** Sends the removals still inside their Undo window while the session is valid. */
  flushRemovals(): Promise<void>;
  /** `auth/logout`. */
  logout(): Promise<void>;
  /** The service refused the sign-out. */
  failed(err: unknown): void;
  /** The `signedOut` event. */
  signedOut(): void;
}

/**
 * The sign-out, one at a time: a second click while one is on the way does nothing, and a sign-out whose session
 * ended (a 401 while the removals went out) or was replaced meanwhile stops there instead of signing out the next
 * one or clearing what it holds.
 */
export function createSignOut(ports: SignOutPorts): { run(): Promise<void>; readonly running: boolean } {
  let running = false;
  async function run(): Promise<void> {
    const at = ports.session();
    if (running || !signedIn(at)) return;
    running = true;
    try {
      // Two-phase: the marks of the editors are set aside, and come back if the service refuses the sign-out.
      const discard = await ports.beginDiscard();
      if (!discard) return;
      if (!sameSession(at, ports.session())) { discard.abort(); return; }
      await ports.flushRemovals();
      if (!sameSession(at, ports.session())) { discard.abort(); return; }
      try {
        await ports.logout();
      } catch (err) {
        // The session may still be valid on the service: stay signed in, keep every unsaved mark and say why.
        discard.abort();
        if (sameSession(at, ports.session())) ports.failed(err);
        return;
      }
      discard.commit();
      if (sameSession(at, ports.session())) ports.signedOut();
    } finally {
      running = false;
    }
  }
  return { run, get running() { return running; } };
}
