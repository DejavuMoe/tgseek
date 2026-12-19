import { Cron } from "croner";
import { errorParam, LocalizedError, msg } from "../i18n";
import { HHMM_RE, inQuietHours, localDate, localParts, toMinutes } from "../util/time";

/** A schedule a person wrote that cannot be used; worded for whoever reads it. */
export class ScheduleError extends LocalizedError {
  override name = "ScheduleError";
}

/** Two consecutive runs of a cron job must be at least this far apart. */
export const MIN_CRON_GAP_MS = 10 * 60_000;
/** Feeds and pages are polled no more often than this. */
export const MIN_WEB_PUSH_GAP_MS = 30 * 60_000;
/** How often an `active_chat` job checks whether its group went quiet. */
export const ACTIVE_CHAT_CHECK_CRON = "*/10 * * * *";

export const CRON_OPTIONS = { mode: "5-part" } as const;

/**
 * Validates a 5-field cron expression in `timeZone` and returns the next runs
 * plus the smallest gap between them (sampled over the next 50 runs).
 */
export function inspectCron(expr: string, timeZone: string, from = new Date()): { next: Date[]; minGapMs: number } {
  let cron: Cron;
  try {
    cron = new Cron(expr.trim(), { ...CRON_OPTIONS, timezone: timeZone, paused: true });
  } catch (err) {
    throw new ScheduleError(msg("jobs.schedule.invalidCron", { error: errorParam(err) }));
  }
  try {
    const next = cron.nextRuns(50, from);
    if (!next.length) throw new ScheduleError(msg("jobs.schedule.neverFires"));
    let minGapMs = Number.POSITIVE_INFINITY;
    for (let i = 1; i < next.length; i++) {
      minGapMs = Math.min(minGapMs, (next[i] as Date).getTime() - (next[i - 1] as Date).getTime());
    }
    return { next: next.slice(0, 3), minGapMs };
  } finally {
    cron.stop();
  }
}

/** `"23:30"` → `"30 23 * * *"`. */
export function dailyCron(hhmm: string): string {
  if (!HHMM_RE.test(hhmm)) throw new ScheduleError(msg("jobs.schedule.badTime", { value: hhmm }));
  const [h, m] = hhmm.split(":");
  return `${Number(m)} ${Number(h)} * * *`;
}

/** True while the local time is inside the daily window [start, end), which may wrap midnight. */
export function inDailyWindow(ms: number, start: string, end: string, timeZone: string): boolean {
  return inQuietHours({ enabled: true, start, end }, ms, timeZone);
}

/** Next local occurrence, or the first real minute inside a window when its opening is skipped. */
export function nextDailyTime(ms: number, hhmm: string, timeZone: string, end?: string): number {
  // A wall time may occur twice or not at all. Only scan real minutes near an offset change.
  const minute = Math.floor(ms / 60_000) * 60_000;
  const day = 86_400_000;
  const offset = (at: number) => localAsUtc(at, timeZone) - at;
  if (offset(minute - day) !== offset(minute + 2 * day)) {
    for (let at = minute + 60_000; at <= minute + 2 * day; at += 60_000) {
      if (end !== undefined) {
        if (inDailyWindow(at, hhmm, end, timeZone)) return at;
      } else {
        const p = localParts(at, timeZone);
        if (p.hour * 60 + p.minute === toMinutes(hhmm)) return at;
      }
    }
  }

  // Calendar days, not 24-hour steps: a day with a clock change is shorter or longer than that.
  const [y, m, d] = localDate(ms, timeZone).split("-").map(Number) as [number, number, number];
  for (let k = 0; k < 3; k++) {
    try {
      const day = new Date(Date.UTC(y, m - 1, d + k)).toISOString().slice(0, 10);
      const at = parseLocalDateTime(`${day} ${hhmm}`, timeZone);
      if (at > ms) return at;
    } catch {
      // A local time that does not exist that day (a clock change): the next day's is taken.
    }
  }
  return ms + 86_400_000;
}

function localAsUtc(ms: number, timeZone: string): number {
  const p = localParts(ms, timeZone);
  return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), p.hour, p.minute);
}

/**
 * Parses `YYYY-MM-DD HH:MM[:SS]` (local to `timeZone`) or any ISO 8601 string with
 * an explicit offset into epoch milliseconds.
 */
export function parseLocalDateTime(text: string, timeZone: string): number {
  const t = text.trim();
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::([0-5]\d))?$/.exec(t);
  if (!m) {
    const parsed = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(t) ? Date.parse(t) : Number.NaN;
    if (Number.isNaN(parsed)) throw new ScheduleError(msg("jobs.schedule.badDateTime", { value: text }));
    return parsed;
  }
  const [, y, mo, d, h, mi] = m.map(Number) as [number, number, number, number, number, number];
  const asUtc = Date.UTC(y, mo - 1, d, h, mi);
  // Date.UTC rolls 2026-02-30 over into March; refuse dates that do not exist.
  const check = new Date(asUtc);
  if (h > 23 || mi > 59 || check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
    throw new ScheduleError(msg("jobs.schedule.noSuchDate", { value: text }));
  }
  // Resolve the zone offset at that wall-clock time (two passes settle DST edges).
  let guess = asUtc - (localAsUtc(asUtc, timeZone) - asUtc);
  guess = asUtc - (localAsUtc(guess, timeZone) - guess);
  if (localAsUtc(guess, timeZone) !== asUtc) throw new ScheduleError(msg("jobs.schedule.skippedByDst", { value: text, timeZone }));
  return guess + Number(m[6] ?? 0) * 1000;
}

/**
 * A curfew still holds its group locked and the platform refused to lift the lock: deleting or moving it now would
 * drop the only record of the permissions to put back.
 */
export class CurfewLockedError extends LocalizedError {
  constructor(readonly jobId: string) {
    super(msg("jobs.error.curfewStillLocked"));
  }
}
