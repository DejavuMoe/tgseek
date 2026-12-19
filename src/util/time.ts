import type { QuietHours } from "../db/repo/settings";
import { defaultLocale, weekdayName, type Locale } from "../i18n";

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
      hourCycle: "h23",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

export interface LocalParts {
  year: string;
  month: string;
  day: string;
  hour: number;
  minute: number;
  weekday: string;
}

export function localParts(ms: number, timeZone: string): LocalParts {
  const parts = Object.fromEntries(formatter(timeZone).formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return {
    year: parts.year ?? "",
    month: parts.month ?? "",
    day: parts.day ?? "",
    hour: Number(parts.hour ?? 0),
    minute: Number(parts.minute ?? 0),
    weekday: parts.weekday ?? "",
  };
}

/**
 * "2026-12-07 14:03" in the given zone, with the weekday on request
 * ("2026-12-07 14:03 Monday"). The weekday is written in the installation's
 * default locale unless one is given; text for a model passes `"en"`.
 */
export function formatLocal(ms: number, timeZone: string, withWeekday = false, locale: Locale = defaultLocale()): string {
  const p = localParts(ms, timeZone);
  const base = `${p.year}-${p.month}-${p.day} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
  return withWeekday ? `${base} ${weekdayName(locale, p.weekday)}` : base;
}

/** "YYYY-MM-DD" in the given zone (used for once-a-day housekeeping). */
export function localDate(ms: number, timeZone: string): string {
  const p = localParts(ms, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

export const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/** True when `ms` falls in the quiet window; windows may wrap past midnight. */
export function inQuietHours(q: QuietHours, ms: number, timeZone: string): boolean {
  if (!q.enabled || !HHMM_RE.test(q.start) || !HHMM_RE.test(q.end)) return false;
  const p = localParts(ms, timeZone);
  const now = p.hour * 60 + p.minute;
  const start = toMinutes(q.start);
  const end = toMinutes(q.end);
  if (start === end) return false;
  return start < end ? now >= start && now < end : now >= start || now < end;
}
