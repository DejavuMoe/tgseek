/** Shared UI state: toasts, undo, confirm dialog, theme + accent, hash routes and the log terminal. */
import { SvelteSet } from "svelte/reactivity";
import { t } from "./i18n.svelte";
import { UndoQueue, type Removal } from "./undo-queue";
import { HashGuard, UnsavedRegistry, type NavRequest } from "./unsaved";

/**
 * A button inside a toast (Undo). Running it closes the toast, unless it returns `false`: then it could not do
 * what it offers any more (the delete went out already), the button goes and the toast stays to say what holds.
 */
export interface ToastAction { label: string; run: () => void | boolean }
export interface Toast { id: number; kind: "ok" | "danger" | "info"; text: string; action?: ToastAction }
export const toasts = $state<Toast[]>([]);
let seq = 0;
/** More than this many toasts at once: the oldest goes first. */
const MAX_TOASTS = 4;
/** How long an Undo stays offered. */
export const UNDO_MS = 6000;
/** Each toast's countdown; `timer` is unset while the pointer or focus holds the toast. */
const clocks = new Map<number, { timer?: ReturnType<typeof setTimeout>; deadline: number; remaining: number }>();

const lifetime = (item: Toast) => (item.action || item.kind === "danger" ? UNDO_MS : 3200);

function arm(id: number, ms: number): void {
  clearTimeout(clocks.get(id)?.timer);
  clocks.set(id, { timer: setTimeout(() => dismissToast(id), ms), deadline: Date.now() + ms, remaining: ms });
}

export function dismissToast(id: number): void {
  clearTimeout(clocks.get(id)?.timer);
  clocks.delete(id);
  const index = toasts.findIndex((item) => item.id === id);
  if (index >= 0) toasts.splice(index, 1);
}

/**
 * Pauses a toast's countdown while the pointer or focus is on it and resumes it with the time that was left,
 * so the countdown line of an Undo toast and the toast itself end together.
 */
export function holdToast(id: number, hold: boolean): void {
  const clock = clocks.get(id);
  if (!clock) return;
  if (hold) {
    if (clock.timer === undefined) return;
    clearTimeout(clock.timer);
    clock.timer = undefined;
    clock.remaining = Math.max(0, clock.deadline - Date.now());
  } else if (clock.timer === undefined) {
    arm(id, Math.max(clock.remaining, 800));
  }
}

export function toast(text: string, kind: Toast["kind"] = "ok", action?: ToastAction): number {
  // The same message twice in a row (a double click, a retry loop) shows once, with a fresh timer.
  const same = action ? undefined : toasts.find((item) => item.text === text && item.kind === kind && !item.action);
  if (same) { arm(same.id, lifetime(same)); return same.id; }
  const id = ++seq;
  const item: Toast = { id, kind, text, ...(action ? { action } : {}) };
  toasts.push(item);
  while (toasts.length > MAX_TOASTS) dismissToast(toasts[0]!.id);
  arm(id, lifetime(item));
  return id;
}

/**
 * Replaces (or, with none, removes) the action of a toast that is still shown; `text` rewords it. A toast whose
 * action went keeps the rest of its time.
 */
export function updateToastAction(id: number, action?: ToastAction, text?: string): void {
  const item = toasts.find((entry) => entry.id === id);
  if (!item) return;
  if (action) item.action = action;
  else delete item.action;
  if (text !== undefined) item.text = text;
}

/** Session end: a toast that offers an action (Undo, a restore) would act in the next session; it goes. */
export function dropActionToasts(): void {
  for (const item of toasts.filter((entry) => entry.action)) dismissToast(item.id);
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

// ---- Undo instead of confirm ------------------------------------------------------

/**
 * The change is already done and the service can take it back (a retired lesson): the toast offers Undo,
 * which runs `undo` (the restore request) and says how that went.
 */
export function undoToast(text: string, undo: () => Promise<unknown>): void {
  let used = false;
  toast(text, "ok", {
    label: t("common.undo"),
    run: () => {
      if (used) return false;
      used = true;
      undo().then(() => toast(t("common.undone")), (err) => toast(errorMessage(err), "danger"));
      return true;
    },
  });
}

/**
 * Keys (`memory:12`) of items removed in the console: hidden at once, while their delete request is still
 * waiting and after it went through. Lists filter on it, so a reload in the meantime cannot bring one back.
 * A mirror of `removals.hidden()` that views can read reactively.
 */
export const removed = new SvelteSet<string>();

/** Deletes the service cannot take back, each with its own state (SM-04). */
export const removals = new UndoQueue({
  now: () => Date.now(),
  schedule: (fn, ms) => { const handle = setTimeout(fn, ms); return () => clearTimeout(handle); },
}, UNDO_MS);
/** The Undo toast of each pending removal. */
const removalToasts = new Map<string, number>();

removals.subscribe((removal: Removal) => {
  if (removals.hidden(removal.key)) removed.add(removal.key);
  else removed.delete(removal.key);
  if (removal.state === "pending") return;
  // Undo cannot do anything any more: the toast loses the button the moment it stops being true.
  const id = removalToasts.get(removal.key);
  removalToasts.delete(removal.key);
  if (id !== undefined && removal.state !== "undone") updateToastAction(id);
  if (removal.state === "failed") toast(removal.message, "danger");
});

/**
 * Undo for a delete the service cannot take back: the item disappears at once (`removed`), the request is
 * sent when the Undo window ends, and Undo puts the item back without sending anything. A failed request
 * brings the item back and says why. `done` runs after the request went through (refresh counters).
 */
export function removeWithUndo(key: string, text: string, commit: () => Promise<unknown>, done?: () => void): void {
  if (!removals.add(key, commit, done)) return;
  const id = toast(text, "ok", { label: t("common.undo"), run: () => removals.undo(key) === "undone" });
  removalToasts.set(key, id);
}

/** Sends the deletes still inside their Undo window now (only `keys` when given); before signing out, a "delete all". */
export async function flushRemovals(keys?: readonly string[]): Promise<void> {
  await removals.flush(keys);
}

/** Session end: pending deletes are forgotten unsent (the session that could send them is gone). */
export function disposeRemovals(): void {
  removals.dispose();
  removalToasts.clear();
  removed.clear();
}
// The page is going away: what the operator removed is removed (DELETE requests are sent with `keepalive`).
window.addEventListener("pagehide", () => { void flushRemovals(); });

export interface ConfirmRequest {
  title: string; body?: string; confirmLabel?: string; danger?: boolean;
  /** Names the request acts on (paths, ids), shown as a list under the body. */
  items?: readonly string[];
  /** A warning under the list, e.g. that folders go with everything in them. */
  note?: string;
  resolve: (ok: boolean) => void;
}
/**
 * The open confirm request. Raw state on purpose: a deep `$state` proxy would hand back a proxy of the request,
 * which never equals the object `confirmAction` created, so `resolve` could not tell its own request is open and
 * the dialog stayed on screen after every choice. `epoch` counts `closeAll()`: a request made for an earlier
 * epoch (a component of a session that ended) is answered "no" at once.
 */
class DialogState {
  current = $state.raw<ConfirmRequest | null>(null);
  epoch = $state(0);

  /** Closes the dialog as cancelled (session end); later requests of the old epoch are refused. */
  closeAll(): void {
    this.epoch++;
    this.current?.resolve(false);
    this.current = null;
  }
}
export const dialog = new DialogState();

export function confirmAction(options: Omit<ConfirmRequest, "resolve">, epoch = dialog.epoch): Promise<boolean> {
  if (epoch !== dialog.epoch) return Promise.resolve(false);
  // A second request never leaves the first caller waiting forever: the first one counts as cancelled.
  dialog.current?.resolve(false);
  return new Promise((resolve) => {
    let answered = false;
    const request: ConfirmRequest = {
      ...options,
      resolve: (ok) => {
        if (dialog.current === request) dialog.current = null;
        if (answered) return;
        answered = true;
        resolve(ok);
      },
    };
    dialog.current = request;
  });
}

// ---- Unsaved changes --------------------------------------------------------------

function beforeUnload(event: BeforeUnloadEvent): void {
  event.preventDefault();
  event.returnValue = "";
}

/** Editors with unsaved changes, by an owner key of their choosing (SM-03). Leaving the page or the tab asks first. */
export const unsaved = new UnsavedRegistry((dirty) => {
  if (dirty) window.addEventListener("beforeunload", beforeUnload);
  else window.removeEventListener("beforeunload", beforeUnload);
});

export function markUnsaved(key: string, dirty: boolean): void {
  unsaved.set(key, dirty);
}

export function clearUnsaved(): void {
  unsaved.clear();
}

const askDiscard = () => confirmAction({ title: t("common.discardTitle"), body: t("common.discardBody"), confirmLabel: t("common.discard"), danger: true });

/** A discard the operator agreed to; the caller says whether the move that drops the edits went through. */
export interface DiscardTicket {
  /** The edits are gone (the page changed, the editor closed). */
  commit(): void;
  /** The move failed (sign-out refused): every mark comes back. */
  abort(): void;
}

/**
 * Two-phase discard: asks when the request would drop unsaved edits and returns a ticket once the operator
 * agreed (or nothing was unsaved), `null` when they kept editing.
 */
export async function beginDiscard(request: NavRequest): Promise<DiscardTicket | null> {
  const noop: DiscardTicket = { commit() {}, abort() {} };
  const id = unsaved.ask(request);
  if (id === null) return noop;
  // A newer question closes this one as "keep editing"; bound to its id, that answer leaves the newer one alone.
  const ok = await askDiscard();
  if (!unsaved.resolve(ok, id)) return null;
  return { commit: () => unsaved.commit(id), abort: () => unsaved.abort(id) };
}

/**
 * True when nothing is unsaved or the operator agreed to discard it. `owners`: only these editors are dropped
 * (an in-page switch); without it every editor is (a route change).
 */
export async function confirmDiscard(owners?: readonly string[]): Promise<boolean> {
  const ticket = await beginDiscard(owners ? { kind: "inPage", owners } : { kind: "route", hash: location.hash });
  ticket?.commit();
  return ticket !== null;
}

// ---- Session end ------------------------------------------------------------------

/** Stores that live outside a page (background imports) and must forget the session when it ends. */
const sessionCleanups = new Set<() => void>();

/** Registers `fn` to run when the session ends (SM-01 `cleanupStores`); returns the unregister. */
export function registerSessionCleanup(fn: () => void): () => void {
  sessionCleanups.add(fn);
  return () => { sessionCleanups.delete(fn); };
}

export function runSessionCleanups(): void {
  for (const fn of [...sessionCleanups]) {
    try { fn(); } catch { /* one store failing does not keep the others */ }
  }
}

/** The page's own visibility, for a `createPoller`. */
export function documentVisibility(): { visible(): boolean; onVisibility(listener: () => void): () => void } {
  return {
    visible: () => document.visibilityState === "visible",
    onVisibility: (listener) => {
      document.addEventListener("visibilitychange", listener);
      return () => document.removeEventListener("visibilitychange", listener);
    },
  };
}

// ---- Connection -------------------------------------------------------------------

/** Last outcome of a request to the service; the sidebar shows it. */
export const connection = $state<{ online: boolean }>({ online: true });

/** Plugin development mode (the `pluginDevMode` setting): the whole console shows a banner while it is on. */
export const devMode = $state<{ on: boolean }>({ on: false });

/**
 * Copies text and tells the operator; falls back to a hint when the clipboard is blocked.
 * `quiet`: the caller shows success itself (a copy button turning into a check mark).
 */
export async function copyText(text: string, quiet = false): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    if (!quiet) toast(t("common.copied"));
    return true;
  } catch {
    toast(t("common.copyFailed"), "danger");
    return false;
  }
}

/** Offers `text` as a download; the sandbox of the console allows blob links created by the page itself. */
export function downloadText(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// ---- Appearance ---------------------------------------------------------------

export type ThemePref = "system" | "light" | "dark";
export const ACCENTS = ["blue", "emerald", "violet", "amber", "rose", "slate"] as const;
export type Accent = (typeof ACCENTS)[number];

const THEME_KEY = "tgseek-admin-theme";
const ACCENT_KEY = "tgseek-admin-accent";

function readTheme(): ThemePref {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    return stored === "light" || stored === "dark" ? stored : "system";
  } catch {
    return "system";
  }
}

function readAccent(): Accent {
  try {
    const stored = localStorage.getItem(ACCENT_KEY);
    return (ACCENTS as readonly string[]).includes(stored ?? "") ? (stored as Accent) : "blue";
  } catch {
    return "blue";
  }
}

export const theme = $state<{ pref: ThemePref; accent: Accent }>({ pref: readTheme(), accent: readAccent() });

export function applyTheme(pref: ThemePref): void {
  theme.pref = pref;
  if (pref === "system") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", pref);
  try {
    if (pref === "system") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, pref);
  } catch { /* storage unavailable */ }
}

export function applyAccent(accent: Accent): void {
  theme.accent = accent;
  document.documentElement.setAttribute("data-accent", accent);
  try {
    localStorage.setItem(ACCENT_KEY, accent);
  } catch { /* storage unavailable */ }
}

// ---- Routes ---------------------------------------------------------------------

export const ROUTES = ["dashboard", "channels", "models", "agent", "extensions", "automation", "system"] as const;
export type Route = (typeof ROUTES)[number];

/** `query`: what follows `?` in the hash, so a view that is already open can follow a link to another of its parts. */
interface RouteState { current: Route; sub: string; query: string }

function parseRoute(): RouteState {
  const [path = "", query = ""] = location.hash.replace(/^#\/?/, "").split("?");
  const [name = "", sub = ""] = path.split("/");
  // Pre-0.4 links land on their new home.
  const legacy: Record<string, Omit<RouteState, "query">> = {
    status: { current: "dashboard", sub: "" },
    memory: { current: "agent", sub: "memory" },
    permissions: { current: "agent", sub: "rbac" },
    plugins: { current: "extensions", sub: "" },
  };
  const found = legacy[name];
  if (found) return { ...found, query };
  return { current: (ROUTES as readonly string[]).includes(name) ? (name as Route) : "dashboard", sub, query };
}

export const route = $state<RouteState>(parseRoute());

/**
 * Set by every navigation the console makes (a link, a tab, a command); a hash change without it came from the
 * browser's Back or Forward, which returns to the scroll position the screen had.
 */
export const navIntent = { forward: false };

/**
 * The browser's own moves (Back, Forward, plain links) with unsaved edits on screen are undone by moving back
 * through the history (never by rewriting an entry), the operator is asked, and only on "discard" the move is made
 * again (SM-03).
 */
const hashGuard = new HashGuard(history, location.hash, (hash) => location.pathname + location.search + hash);

const hashOf = (to: Route, sub = "") => "#/" + to + (sub ? "/" + sub : "");

/** Moves to `hash` as the console's own navigation (no second question). */
export function navigateHash(hash: string): void {
  navIntent.forward = true;
  if (location.hash === hash) return;
  hashGuard.expect(hash);
  location.hash = hash;
}

export function navigate(to: Route, sub = ""): void {
  navigateHash(hashOf(to, sub));
}

/**
 * Gives the screen shown another `?query` without leaving it (`part=files` for the view of a page that has several):
 * the address names what is on screen, so a link to a view opens it again after the operator switched away by hand.
 */
export function replaceQuery(query: string): void {
  if (route.query === query) return;
  hashGuard.rewrite(hashOf(route.current, route.sub) + (query ? "?" + query : ""));
  route.query = query;
}

/** `navigate`, but asks before unsaved edits on the current screen are dropped. */
export async function navigateSafely(to: Route, sub = ""): Promise<void> {
  if (await confirmDiscard()) navigate(to, sub);
}

async function onHashChange(): Promise<void> {
  const step = hashGuard.change(location.hash, unsaved.dirty);
  if (step.do === "ignore") return;
  if (step.do === "apply") {
    Object.assign(route, parseRoute());
    return;
  }
  // A click on a link marked the move as going forward; it did not happen (yet).
  navIntent.forward = false;
  const ticket = await beginDiscard({ kind: "route", hash: step.hash });
  if (!ticket) return;
  ticket.commit();
  // A link opens its screen at the top; Back and Forward return to where the screen was.
  navIntent.forward = step.fresh;
  if (hashGuard.proceed(step) === "apply") Object.assign(route, parseRoute());
}
window.addEventListener("hashchange", () => { void onHashChange(); });

/** Query part of the hash route: `#/agent/rbac?scope=chat:-100…` gives `scope`. */
export function hashParams(): URLSearchParams {
  const index = location.hash.indexOf("?");
  return new URLSearchParams(index >= 0 ? location.hash.slice(index + 1) : "");
}

// ---- Log terminal -----------------------------------------------------------------

const TERMINAL_KEY = "tgseek-admin-terminal";
/** Compact, standard and tall: the dock's three heights, each a class of its own (no size is written from script). */
export const TERMINAL_SIZES = ["sm", "md", "lg"] as const;
export type TerminalSize = (typeof TERMINAL_SIZES)[number];

/** The height the size button gives next: standard, tall, compact, and round again. */
export function nextTerminalSize(size: TerminalSize): TerminalSize {
  return size === "md" ? "lg" : size === "lg" ? "sm" : "md";
}

function readTerminal(): { open: boolean; size: TerminalSize } {
  try {
    const stored = localStorage.getItem(TERMINAL_KEY);
    if ((TERMINAL_SIZES as readonly string[]).includes(stored ?? "")) return { open: true, size: stored as TerminalSize };
  } catch { /* storage unavailable */ }
  return { open: false, size: "md" };
}

export const terminal = $state<{ open: boolean; size: TerminalSize }>(readTerminal());

export function setTerminal(open: boolean, size: TerminalSize = terminal.size): void {
  terminal.open = open;
  terminal.size = size;
  try {
    if (open) localStorage.setItem(TERMINAL_KEY, size);
    else localStorage.removeItem(TERMINAL_KEY);
  } catch { /* storage unavailable */ }
}
