/** Shared UI state: toasts, confirm dialog, theme + accent, hash routes and the log terminal. */
import { t } from "./i18n.svelte";

export interface Toast { id: number; kind: "ok" | "danger" | "info"; text: string }
export const toasts = $state<Toast[]>([]);
let seq = 0;

export function toast(text: string, kind: Toast["kind"] = "ok"): void {
  const id = ++seq;
  toasts.push({ id, kind, text });
  setTimeout(() => {
    const index = toasts.findIndex((item) => item.id === id);
    if (index >= 0) toasts.splice(index, 1);
  }, kind === "danger" ? 6000 : 3200);
}

export interface ConfirmRequest {
  title: string; body?: string; confirmLabel?: string; danger?: boolean;
  resolve: (ok: boolean) => void;
}
export const dialog = $state<{ current: ConfirmRequest | null }>({ current: null });

export function confirmAction(options: Omit<ConfirmRequest, "resolve">): Promise<boolean> {
  return new Promise((resolve) => {
    dialog.current = { ...options, resolve: (ok) => { dialog.current = null; resolve(ok); } };
  });
}

/** Copies text and tells the operator; falls back to a hint when the clipboard is blocked. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    toast(t("common.copied"));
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
