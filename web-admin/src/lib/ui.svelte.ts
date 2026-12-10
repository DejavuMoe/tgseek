/** Shared UI state: toasts, confirm dialog, theme + accent, hash routes and the log terminal. */
import { t } from "./i18n.svelte";

export interface Toast { id: number; kind: "ok" | "danger" | "info"; text: string }
export const toasts = $state<Toast[]>([]);
let seq = 0;
/** More than this many toasts at once: the oldest goes first. */
const MAX_TOASTS = 4;
const timers = new Map<number, ReturnType<typeof setTimeout>>();

export function dismissToast(id: number): void {
  clearTimeout(timers.get(id));
  timers.delete(id);
  const index = toasts.findIndex((item) => item.id === id);
  if (index >= 0) toasts.splice(index, 1);
}

/** Restarts the countdown of a toast (after the pointer or focus left it). */
export function holdToast(id: number, hold: boolean): void {
  clearTimeout(timers.get(id));
  timers.delete(id);
  const item = toasts.find((entry) => entry.id === id);
  if (!hold && item) timers.set(id, setTimeout(() => dismissToast(id), item.kind === "danger" ? 6000 : 3200));
}

export function toast(text: string, kind: Toast["kind"] = "ok"): void {
  // The same message twice in a row (a double click, a retry loop) shows once, with a fresh timer.
  const same = toasts.find((item) => item.text === text && item.kind === kind);
  if (same) { holdToast(same.id, false); return; }
  const id = ++seq;
  toasts.push({ id, kind, text });
  while (toasts.length > MAX_TOASTS) dismissToast(toasts[0]!.id);
  holdToast(id, false);
}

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

export function navigate(to: Route, sub = ""): void {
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
