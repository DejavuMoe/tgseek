/**
 * Small pure helpers a plugin may use. Everything here runs the same way in
 * the host and in a plugin author's own test run.
 */
import { createHash } from "node:crypto";
import type { CoverageGap } from "./connectors";
import type { Locale } from "./scope";

/** Vault secret names: lower case letters, digits, `_` and `-`. */
export const SECRET_NAME_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;

/** Stable digest for plugin snapshots across versions of the core. */
export function sha256Hex(text: string | Uint8Array): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Follows own JSON fields and numeric array indices. The empty path selects the root. */
export function getJsonPath(value: unknown, path: string): unknown {
  if (!path) return value;
  for (const key of path.split(".")) {
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
    if (Array.isArray(value) && !/^\d+$/.test(key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/** Escapes untrusted text (issue titles, advisory summaries) for the Markdown renderer; newlines collapse to spaces. */
export function mdText(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const clipped = flat.length > max ? `${flat.slice(0, max)}…` : flat;
  return clipped.replace(/[\\`*_~|[\]()<>#!]/g, (c) => `\\${c}`);
}

/** A Markdown link when `url` is a plain http(s) URL, else just the label. */
export function mdLink(label: string, url: string | null | undefined): string {
  if (!url || !/^https?:\/\/[^\s()<>]+$/.test(url)) return label;
  return `[${label}](${url})`;
}

/** Pulls the first JSON object out of model text (a ```json fence, or the outermost braces). */
export function extractJsonObject(text: string): unknown {
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidates = [fence?.[1], text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)];
  for (const c of candidates) {
    if (!c?.trim()) continue;
    try {
      return JSON.parse(c);
    } catch {
      // try the next candidate
    }
  }
  return null;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function parts(ms: number, timeZone: string): Record<string, string> {
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  return Object.fromEntries(format.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
}

/**
 * "2026-12-07 14:03" in the given zone, with the weekday on request
 * ("2026-12-07 14:03 Monday"). Inside the host the weekday is written in the
 * installation's default language unless `locale` is given.
 */
export function formatLocal(ms: number, timeZone: string, withWeekday = false, locale: Locale = "en"): string {
  const p = parts(ms, timeZone);
  const base = `${p.year}-${p.month}-${p.day} ${String(Number(p.hour ?? 0)).padStart(2, "0")}:${String(Number(p.minute ?? 0)).padStart(2, "0")}`;
  if (!withWeekday) return base;
  return `${base} ${new Intl.DateTimeFormat(locale, { timeZone, weekday: "long" }).format(new Date(ms))}`;
}

/** "YYYY-MM-DD" in the given zone. */
export function localDate(ms: number, timeZone: string): string {
  const p = parts(ms, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

/**
 * Turns a failed read into a coverage gap for a report. Inside the host the
 * reason is worded in the installation's language and names rate limits and
 * missing token permissions; this stand-in keeps the status and the message.
 */
export function gapFromError(area: string, err: unknown, repo?: string): CoverageGap {
  const base = repo ? { area, repo } : { area };
  const status = typeof (err as { status?: unknown } | null)?.status === "number" ? (err as { status: number }).status : undefined;
  const reason = err instanceof Error ? err.message : String(err);
  return status === undefined ? { ...base, reason } : { ...base, status, reason };
}
