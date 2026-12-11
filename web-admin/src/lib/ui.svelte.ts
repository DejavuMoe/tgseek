/** Shared UI state: toasts, undo, confirm dialog, theme + accent, hash routes and the log terminal. */
import { SvelteSet } from "svelte/reactivity";
import { t } from "./i18n.svelte";

/** A button inside a toast (Undo). Running it closes the toast. */
export interface ToastAction { label: string; run: () => void }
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
      if (used) return;
      used = true;
      undo().then(() => toast(t("common.undone")), (err) => toast(errorMessage(err), "danger"));
    },
  });
}

/**
 * Keys (`memory:12`) of items removed in the console: hidden at once, while their delete request is still
 * waiting and after it went through. Lists filter on it, so a reload in the meantime cannot bring one back.
 */
export const removed = new SvelteSet<string>();
/** Delete requests still waiting for their Undo window to end. */
const waiting = new Map<string, () => Promise<void>>();

/**
 * Undo for a delete the service cannot take back: the item disappears at once (`removed`), the request is
 * sent when the Undo window ends, and Undo puts the item back without sending anything. A failed request
 * brings the item back and says why. `done` runs after the request went through (refresh counters).
 */
export function removeWithUndo(key: string, text: string, commit: () => Promise<unknown>, done?: () => void): void {
  if (waiting.has(key) || removed.has(key)) return;
  removed.add(key);
  let settled = false;
  const send = async () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    waiting.delete(key);
    try {
      await commit();
      done?.();
    } catch (err) {
      removed.delete(key);
      toast(errorMessage(err), "danger");
    }
  };
  const timer = setTimeout(() => void send(), UNDO_MS);
  waiting.set(key, send);
  toast(text, "ok", {
    label: t("common.undo"),
    run: () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      waiting.delete(key);
      removed.delete(key);
    },
  });
}

/** Sends every delete still inside its Undo window (before signing out; the page closing does it too). */
export async function flushRemovals(): Promise<void> {
  await Promise.all([...waiting.values()].map((send) => send()));
}
// The page is going away: what the operator removed is removed (DELETE requests are sent with `keepalive`).
window.addEventListener("pagehide", () => { void flushRemovals(); });

export interface ConfirmRequest {
  title: string; body?: string; confirmLabel?: string; danger?: boolean;
  resolve: (ok: boolean) => void;
}
/**
 * The open confirm request. Raw state on purpose: a deep `$state` proxy would hand back a proxy of the request,
 * which never equals the object `confirmAction` created, so `resolve` could not tell its own request is open and
 * the dialog stayed on screen after every choice.
 */
class DialogState {
  current = $state.raw<ConfirmRequest | null>(null);
}
export const dialog = new DialogState();

export function confirmAction(options: Omit<ConfirmRequest, "resolve">): Promise<boolean> {
  // A second request never leaves the first caller waiting forever: the first one counts as cancelled.
  dialog.current?.resolve(false);
  return new Promise((resolve) => {
    const request: ConfirmRequest = { ...options, resolve: (ok) => { if (dialog.current === request) dialog.current = null; resolve(ok); } };
    dialog.current = request;
  });
}

// ---- Unsaved changes --------------------------------------------------------------

/** Editors with unsaved changes, by a key of their choosing. Leaving the page or the tab asks first. */
const unsaved = new Set<string>();

function beforeUnload(event: BeforeUnloadEvent): void {
  event.preventDefault();
  event.returnValue = "";
}

export function markUnsaved(key: string, dirty: boolean): void {
  const before = unsaved.size;
  if (dirty) unsaved.add(key);
  else unsaved.delete(key);
  if (!before && unsaved.size) window.addEventListener("beforeunload", beforeUnload);
  if (before && !unsaved.size) window.removeEventListener("beforeunload", beforeUnload);
}

export function clearUnsaved(): void {
  for (const key of [...unsaved]) markUnsaved(key, false);
}

/** True when nothing is unsaved or the operator agreed to discard it (which clears every mark). */
export async function confirmDiscard(): Promise<boolean> {
  if (!unsaved.size) return true;
  const ok = await confirmAction({ title: t("common.discardTitle"), body: t("common.discardBody"), confirmLabel: t("common.discard"), danger: true });
  if (ok) clearUnsaved();
  return ok;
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

interface RouteState { current: Route; sub: string }

function parseRoute(): RouteState {
  const [path = ""] = location.hash.replace(/^#\/?/, "").split("?");
  const [name = "", sub = ""] = path.split("/");
  // Pre-0.4 links land on their new home.
  const legacy: Record<string, RouteState> = {
    status: { current: "dashboard", sub: "" },
    memory: { current: "agent", sub: "memory" },
    permissions: { current: "agent", sub: "rbac" },
    plugins: { current: "extensions", sub: "" },
  };
  const found = legacy[name];
  if (found) return found;
  return { current: (ROUTES as readonly string[]).includes(name) ? (name as Route) : "dashboard", sub };
}

export const route = $state<RouteState>(parseRoute());
window.addEventListener("hashchange", () => { Object.assign(route, parseRoute()); });

/**
 * Set by every navigation the console makes (a link, a tab, a command); a hash change without it came from the
 * browser's Back or Forward, which returns to the scroll position the screen had.
 */
export const navIntent = { forward: false };

export function navigate(to: Route, sub = ""): void {
  navIntent.forward = true;
  location.hash = "#/" + to + (sub ? "/" + sub : "");
}

/** `navigate`, but asks before unsaved edits on the current screen are dropped. */
export async function navigateSafely(to: Route, sub = ""): Promise<void> {
  if (await confirmDiscard()) navigate(to, sub);
}

/** Query part of the hash route: `#/agent/rbac?scope=chat:-100…` gives `scope`. */
export function hashParams(): URLSearchParams {
  const index = location.hash.indexOf("?");
  return new URLSearchParams(index >= 0 ? location.hash.slice(index + 1) : "");
}

// ---- Log terminal -----------------------------------------------------------------

const TERMINAL_KEY = "tgseek-admin-terminal";
export type TerminalSize = "md" | "lg";

function readTerminal(): { open: boolean; size: TerminalSize } {
  try {
    const stored = localStorage.getItem(TERMINAL_KEY);
    if (stored === "md" || stored === "lg") return { open: true, size: stored };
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
