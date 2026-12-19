import { i18n, t } from "./i18n.svelte";
import type { Overview } from "./types";

const pad = (n: number) => String(n).padStart(2, "0");

/** A rolling day includes both partial hours. Older servers omit empty buckets and window bounds. */
export function usageHours({ usageTrendHourly = [], windowStart, windowEnd }: Pick<Overview, "usageTrendHourly" | "windowStart" | "windowEnd">): Date[] {
  const hour = 3_600_000;
  if (windowStart === undefined && windowEnd === undefined && usageTrendHourly.length === 25) {
    return usageTrendHourly.map(({ date }) => new Date(date.replace(" ", "T") + ":00Z"));
  }
  const end = windowEnd ?? (windowStart === undefined ? Date.now() : windowStart + 24 * hour);
  const start = Math.floor((windowStart ?? end - 24 * hour) / hour) * hour;
  const hours = [];
  for (let at = start; at <= end && hours.length < 25; at += hour) hours.push(new Date(at));
  return hours;
}

export function compact(n: number | null | undefined): string {
  const v = Number(n ?? 0);
  if (Math.abs(v) >= 1e9) return (v / 1e9).toFixed(1).replace(/\.0$/, "") + "B";
  if (Math.abs(v) >= 1e6) return (v / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
  if (Math.abs(v) >= 1e4) return (v / 1e3).toFixed(1).replace(/\.0$/, "") + "k";
  return v.toLocaleString("en-US");
}

/** Process memory in MB/GB (values under 1 MB keep one decimal instead of showing "0 MB"). */
export function bytes(n: number): string {
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + " GB";
  if (n < 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + " MB";
  return Math.round(n / 1024 ** 2) + " MB";
}

/** A number stays on one line with its unit ("8 GiB", "2 min"): the space between them never breaks. */
const NBSP = String.fromCharCode(0xa0);

/** File and text sizes: B, KiB, MiB, GiB (the units the service limits use). */
export function size(n: number): string {
  if (n < 1024) return n + NBSP + "B";
  const kib = n / 1024;
  if (kib < 1023.5) return Number(kib.toFixed(kib < 10 ? 1 : 0)) + NBSP + "KiB";
  const mib = kib / 1024;
  if (mib < 1023.95) return Number(mib.toFixed(1)) + NBSP + "MiB";
  const gib = mib / 1024;
  return Number(gib.toFixed(gib < 10 ? 2 : 1)) + NBSP + "GiB";
}

/** Items joined the way the interface language lists them: "a, b and c" / "a、b和c"; `or` for alternatives. */
export function list(items: string[], kind: "and" | "or" = "and"): string {
  return new Intl.ListFormat(i18n.lang === "en" ? "en" : "zh-CN", { type: kind === "or" ? "disjunction" : "conjunction" }).format(items);
}

/**
 * Identifiers, addresses and other terms that are not prose (domains, secret kinds, triggers, file paths, tool names):
 * "a.example, b.example" / "a.example、b.example". `list` would put a bare "和" between two of them.
 */
export function codeList(items: readonly string[]): string {
  return items.join(t("common.listSep"));
}

/** Whole sentences one after another: English parts them with a space, Chinese with nothing (its full stop is the gap). */
export function sentences(...parts: string[]): string {
  return parts.filter(Boolean).join(i18n.lang === "en" ? " " : "");
}

/** Short facts on one line, parted the way the interface language parts them ("a, b" / "a，b"); empty parts are left out. */
export const joinList = (parts: (string | undefined | false)[]) => parts.filter(Boolean).join(t("common.sep"));

/** An exact count with the grouping of the interface language ("16,384"). */
export function count(n: number | null | undefined): string {
  return Number(n ?? 0).toLocaleString(i18n.lang === "en" ? "en-US" : "zh-CN");
}

/** A whole number of minutes as the largest even unit: "90 分钟", "2 小时", "1 天". */
export function minutes(total: number): string {
  if (total > 0 && total % 1440 === 0) return t("common.everyDays", { n: total / 1440 });
  if (total > 0 && total % 60 === 0) return t("common.everyHours", { n: total / 60 });
  return t("common.everyMinutes", { n: total });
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

/**
 * Money from millionths of a US dollar: "$0.0123" up to ten dollars, "$12.35" up to a thousand, "$1,235" above.
 * A positive amount below a hundredth of a cent shows as "<$0.0001", so a cheap day does not read as free.
 */
export function money(micro: number | null | undefined): string {
  const usd = Number(micro ?? 0) / 1e6;
  if (usd === 0) return "$0";
  if (usd < 0.0001) return "<$0.0001";
  if (usd < 10) return "$" + usd.toFixed(4);
  if (usd < 1000) return "$" + usd.toFixed(2);
  return "$" + Math.round(usd).toLocaleString("en-US");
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
  return t(diff < 0 ? "common.ago" : "common.inFuture", { amount: n + NBSP + unit });
}

export function datetime(ts: number | null | undefined): string {
  if (!ts) return "—";
  const d = new Date(ts);
  const now = new Date();
  const time = pad(d.getHours()) + ":" + pad(d.getMinutes());
  if (d.getFullYear() === now.getFullYear()) return pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + time;
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + time;
}

/** Full local date and time with seconds, for tooltips next to a short or relative time. */
export function datetimeFull(ts: number | null | undefined): string {
  if (!ts) return "";
  const d = new Date(ts);
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
}

/**
 * Reads a five-field cron expression aloud for the common shapes (every N minutes or hours, daily, on
 * weekdays, weekly, monthly). Anything else returns "" and the caller shows the raw expression.
 */
export function cronText(expr: string): string {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return "";
  const [min = "", hour = "", dom = "", mon = "", dow = ""] = parts;
  const num = (v: string) => /^\d+$/.test(v) ? Number(v) : NaN;
  const step = (v: string) => /^\*\/\d+$/.test(v) ? Number(v.slice(2)) : NaN;
  if (mon !== "*") return "";
  if (dom === "*" && dow === "*") {
    // Some hours of the day only: `*/15 23,0-7 * * *`, `0 9-18 * * *`. One plain hour with a plain minute is "daily" below.
    const hours = hourSpans(hour);
    if (hours && !Number.isNaN(step(min))) return t("cron.everyMinutesHours", { n: step(min), hours });
    if (hours && !Number.isNaN(num(min)) && Number.isNaN(num(hour))) return num(min) === 0 ? t("cron.hourlyHours", { hours }) : t("cron.hourlyAtHours", { m: num(min), hours });
    if (min === "*" && hour === "*") return t("cron.everyMinute");
    if (!Number.isNaN(step(min)) && hour === "*") return t("cron.everyMinutes", { n: step(min) });
    if (!Number.isNaN(num(min)) && hour === "*") return num(min) === 0 ? t("cron.hourly") : t("cron.hourlyAt", { m: num(min) });
    if (!Number.isNaN(num(min)) && !Number.isNaN(step(hour))) return t("cron.everyHours", { n: step(hour), m: pad(num(min)) });
  }
  if (Number.isNaN(num(min)) || Number.isNaN(num(hour))) return "";
  const time = pad(num(hour)) + ":" + pad(num(min));
  if (dom === "*" && dow === "*") return t("cron.daily", { time });
  if (dom === "*" && (dow === "1-5" || dow === "MON-FRI")) return t("cron.weekdays", { time });
  if (dom === "*" && /^[0-7](,[0-7])*$/.test(dow)) {
    const names = dow.split(",").map((d) => weekday(Number(d) % 7));
    return t("cron.weekly", { days: list(names), time });
  }
  if (!Number.isNaN(num(dom)) && dow === "*") return t("cron.monthly", { day: num(dom), time });
  return "";
}

/** The hour field as a list of hours and ranges ("23, 0–7"); "" when it is anything else (a step, a name, out of range). */
function hourSpans(field: string): string {
  if (!/^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/.test(field)) return "";
  const spans = field.split(",").map((span) => span.split("-").map(Number));
  if (spans.some((span) => span.some((value) => value > 23) || (span.length === 2 && span[0]! >= span[1]!))) return "";
  return codeList(spans.map((span) => span.join("–")));
}

function weekday(day: number): string {
  // 2023-01-01 was a Sunday.
  return new Date(2023, 0, 1 + day).toLocaleDateString(i18n.lang === "en" ? "en-US" : "zh-CN", { weekday: "short" });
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

/**
 * A Markdown text as one plain line, for a preview that is clipped anyway: headings, emphasis, code marks, links and
 * list bullets lose their syntax and keep their words. The whole text is shown, as written, where it is read in full.
 */
export function plainSummary(markdown: string): string {
  return markdown
    .replace(/^\s*(?:`{3,}|~{3,}).*$/gm, "")
    .replace(/^\s{0,3}(?:[-*_]\s*){3,}$/gm, "")
    .replace(/!?\[([^\]\n]*)\]\((?:[^()\s]|\([^()\s]*\))*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)+/gm, "")
    .replace(/(\*\*|__|~~)(?=\S)([^\n]*?\S)\1/g, "$2")
    .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?!\w)/gm, "$1$2")
    .replace(/(^|[^\w_])_(?=\S)([^_\n]*?\S)_(?!\w)/gm, "$1$2")
    .replace(/`+([^`\n]+)`+/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** First line of a message, shortened. */
export function oneLine(text: string, max = 140): string {
  const line = text.split("\n")[0] ?? "";
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

/** Token counts in short form: 128000 -> "128k", 1000000 -> "1M". */
export function tokensShort(n: number): string {
  if (n >= 1_000_000) return +(n / 1_000_000).toFixed(1) + "M";
  if (n >= 1000) return +(n / 1000).toFixed(1) + "k";
  return String(n);
}

/** `provider/model` as the service writes it (cooldown keys): a provider id never holds a slash, a model id may. */
export function splitModelKey(key: string): { provider: string; model: string } {
  const at = key.indexOf("/");
  return at < 0 ? { provider: "", model: key } : { provider: key.slice(0, at), model: key.slice(at + 1) };
}
