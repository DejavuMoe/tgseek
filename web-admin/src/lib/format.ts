import { i18n, t } from "./i18n.svelte";

const pad = (n: number) => String(n).padStart(2, "0");

export function compact(n: number | null | undefined): string {
  const v = Number(n ?? 0);
  if (Math.abs(v) >= 1e9) return (v / 1e9).toFixed(1).replace(/\.0$/, "") + "B";
  if (Math.abs(v) >= 1e6) return (v / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
  if (Math.abs(v) >= 1e4) return (v / 1e3).toFixed(1).replace(/\.0$/, "") + "k";
  return v.toLocaleString("en-US");
}

export function bytes(n: number): string {
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + " GB";
  return Math.round(n / 1024 ** 2) + " MB";
}

export function duration(sec: number): string {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d) return t("common.durationDays", { d, h });
  if (h) return t("common.durationHours", { h, m });
  return t("common.durationMinutes", { m: Math.max(m, 1) });
}

/** Elapsed seconds as `m:ss`, or `h:mm:ss` from one hour on. */
export function stopwatch(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + String(s).padStart(2, "0");
}

/** Share of a whole as a short percentage ("61%", "0.4%"). */
export function percent(part: number, whole: number): string {
  if (!whole) return "0%";
  const v = (part / whole) * 100;
  return (v >= 10 || v === 0 ? Math.round(v) : v.toFixed(1)) + "%";
}

export function ms(n: number | null | undefined): string {
  const v = Number(n ?? 0);
  if (!v) return "—";
  return v >= 1000 ? (v / 1000).toFixed(v >= 10_000 ? 0 : 1) + "s" : Math.round(v) + "ms";
}

export function relative(ts: number | null | undefined, now = Date.now()): string {
  if (!ts) return "—";
  const diff = Math.round((ts - now) / 1000);
  const abs = Math.abs(diff);
  if (abs < 5) return t("common.justNow");
  const [n, unit] = abs < 60 ? [abs, t("common.unitSec")] : abs < 3600 ? [Math.round(abs / 60), t("common.unitMin")]
    : abs < 86400 ? [Math.round(abs / 3600), t("common.unitHour")] : [Math.round(abs / 86400), t("common.unitDay")];
  return t(diff < 0 ? "common.ago" : "common.inFuture", { n, unit });
}

export function datetime(ts: number | null | undefined): string {
  if (!ts) return "—";
  const d = new Date(ts);
  const now = new Date();
  const time = pad(d.getHours()) + ":" + pad(d.getMinutes());
  if (d.getFullYear() === now.getFullYear()) return pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + time;
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + time;
}

/** `HH:MM:SS.mmm` for log lines. */
export function clock(ts: number): string {
  const d = new Date(ts);
  return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds()) + "." + String(d.getMilliseconds()).padStart(3, "0");
}

export function chatKind(type: string): string {
  if (type === "channel") return t("common.chatKindChannel");
  if (type === "private") return t("common.chatKindPrivate");
  return t("common.chatKindGroup");
}

/** Date-only label used by chart axes; follows the language for the month names. */
export function dayLabel(date: string): string {
  const [, month = "", day = ""] = date.split("-");
  return i18n.lang === "en" ? `${month}/${day}` : `${Number(month)}月${Number(day)}日`;
}

/** First line of a message, shortened. */
export function oneLine(text: string, max = 140): string {
  const line = text.split("\n")[0] ?? "";
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
}
