/** Shared UI state: toasts, confirm dialog, theme, hash route. */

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

export type ThemePref = "system" | "light" | "dark";
const THEME_KEY = "tgseek-admin-theme";

function readTheme(): ThemePref {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    return stored === "light" || stored === "dark" ? stored : "system";
  } catch {
    return "system";
  }
}

export const theme = $state<{ pref: ThemePref }>({ pref: readTheme() });

export function applyTheme(pref: ThemePref): void {
  theme.pref = pref;
  if (pref === "system") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", pref);
  try {
    if (pref === "system") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, pref);
  } catch { /* storage unavailable */ }
}

export const ROUTES = ["status", "models", "memory", "permissions", "automation", "plugins", "system"] as const;
export type Route = (typeof ROUTES)[number];

function parseRoute(): Route {
  const path = location.hash.replace(/^#\/?/, "");
  // Templates used to be a tab of Automation; old links land on their new page.
  if (path.startsWith("automation/templates")) return "plugins";
  const name = path.split(/[/?]/)[0] ?? "";
  return (ROUTES as readonly string[]).includes(name) ? (name as Route) : "status";
}

export const route = $state<{ current: Route }>({ current: parseRoute() });
window.addEventListener("hashchange", () => { route.current = parseRoute(); });

/** Query part of the hash route: `#/permissions?scope=chat:-100…` gives `scope`. */
export function hashParams(): URLSearchParams {
  const index = location.hash.indexOf("?");
  return new URLSearchParams(index >= 0 ? location.hash.slice(index + 1) : "");
}
