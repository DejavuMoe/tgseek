/** Language state and the `t()` lookup. Reading `i18n.lang` inside `t()` makes every caller reactive. */
import { EN, ZH, type Key } from "./i18n/index";

export type { Key };
export type Lang = "zh-CN" | "en";
export const LANGS: ReadonlyArray<{ id: Lang; label: string; short: string }> = [
  { id: "zh-CN", label: "简体中文", short: "中" },
  { id: "en", label: "English", short: "EN" },
];

const LANG_KEY = "tgseek-admin-lang";

function detect(): Lang {
  try {
    const stored = localStorage.getItem(LANG_KEY);
    if (stored === "zh-CN" || stored === "en") return stored;
  } catch { /* storage unavailable */ }
  return (navigator.language || "").toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

export const i18n = $state<{ lang: Lang }>({ lang: detect() });

export function setLang(lang: Lang): void {
  i18n.lang = lang;
  document.documentElement.lang = lang;
  try {
    localStorage.setItem(LANG_KEY, lang);
  } catch { /* storage unavailable */ }
}

export function t(key: Key, params?: Record<string, string | number>): string {
  const table: Record<string, string> = i18n.lang === "en" ? EN : ZH;
  const text = table[key] ?? (ZH as Record<string, string>)[key] ?? key;
  return params ? text.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? "")) : text;
}

document.documentElement.lang = i18n.lang;
