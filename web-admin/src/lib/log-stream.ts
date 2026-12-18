/**
 * SM-13: the log terminal's link to the service. Every connection attempt has a generation; events of an older
 * one are ignored. The lines shown are cleared only when the level changes: a reconnect keeps them (and a pause,
 * which the component holds apart), and a stream the browser re-opened after a drop is back-filled from the
 * recent lines so the gap is not lost. `mergeBySeq` merges by sequence number. Pure.
 */
import type { LogEntry, LogLevel } from "./types";

export type LogLink =
  /** The panel is closed; `level` is the level of the lines still held (null: none yet). */
  | { s: "closed"; gen: number; level: LogLevel | null }
  /** Fetching the recent lines; `streaming` once the stream was asked for. */
  | { s: "backfilling"; gen: number; level: LogLevel; streaming: boolean }
  | { s: "live"; gen: number; level: LogLevel }
  /** The connection dropped and the browser is re-opening it. */
  | { s: "retrying"; gen: number; level: LogLevel; by: "browser" }
  /** The stream was refused: checking the session (`retryAt` null), then waiting to try again. */
  | { s: "waiting"; gen: number; level: LogLevel; retryAt: number | null }
  | { s: "signedOut"; gen: number; level: LogLevel };

export type LogEvent =
  /** The panel opened, or the level changed while it is open. */
  | { type: "open"; level: LogLevel }
  | { type: "close" }
  | { type: "backfilled"; gen: number }
  | { type: "streamOpen"; gen: number }
  /** `closed`: the browser gave up (a refused stream); otherwise it retries by itself. */
  | { type: "streamError"; gen: number; closed: boolean }
  | { type: "sessionChecked"; gen: number; signedIn: boolean; retryAt: number }
  /** The wait after a refused stream ended. */
  | { type: "retry"; gen: number };

export type LogEffect =
  | { type: "clear" }
  | { type: "backfill"; gen: number; level: LogLevel }
  | { type: "connect"; gen: number; level: LogLevel }
  | { type: "disconnect" }
  | { type: "checkSession"; gen: number }
  | { type: "scheduleRetry"; gen: number; at: number };

export interface LogStep { next: LogLink; effects: LogEffect[] }

export const RETRY_MS = 5000;
export const initialLink: LogLink = { s: "closed", gen: 0, level: null };

const stay = (link: LogLink): LogStep => ({ next: link, effects: [] });
const levelOf = (link: LogLink): LogLevel | null => link.level;

export function logReducer(link: LogLink, event: LogEvent): LogStep {
  if (event.type === "open") {
    if (link.s !== "closed" && link.s !== "signedOut" && link.level === event.level) return stay(link);
    const gen = link.gen + 1;
    const effects: LogEffect[] = link.s === "closed" ? [] : [{ type: "disconnect" }];
    // Only another level makes the held lines wrong; a reopen at the same level keeps them.
    if (levelOf(link) !== event.level) effects.push({ type: "clear" });
    effects.push({ type: "backfill", gen, level: event.level });
    return { next: { s: "backfilling", gen, level: event.level, streaming: false }, effects };
  }
  if (event.type === "close") {
    if (link.s === "closed") return stay(link);
    return { next: { s: "closed", gen: link.gen + 1, level: link.level }, effects: [{ type: "disconnect" }] };
  }
  if (event.gen !== link.gen) return stay(link);
  switch (event.type) {
    case "backfilled":
      if (link.s !== "backfilling" || link.streaming) return stay(link);
      return { next: { ...link, streaming: true }, effects: [{ type: "connect", gen: link.gen, level: link.level }] };
    case "streamOpen":
      if (link.s === "backfilling") return { next: { s: "live", gen: link.gen, level: link.level }, effects: [] };
      // The browser re-opened a dropped stream: fetch what was written meanwhile.
      if (link.s === "retrying") return { next: { s: "live", gen: link.gen, level: link.level }, effects: [{ type: "backfill", gen: link.gen, level: link.level }] };
      return stay(link);
    case "streamError":
      if (link.s !== "live" && link.s !== "backfilling" && link.s !== "retrying") return stay(link);
      if (!event.closed) return { next: { s: "retrying", gen: link.gen, level: link.level, by: "browser" }, effects: [] };
      return { next: { s: "waiting", gen: link.gen, level: link.level, retryAt: null }, effects: [{ type: "disconnect" }, { type: "checkSession", gen: link.gen }] };
    case "sessionChecked":
      if (link.s !== "waiting" || link.retryAt !== null) return stay(link);
      if (!event.signedIn) return { next: { s: "signedOut", gen: link.gen, level: link.level }, effects: [] };
      return { next: { ...link, retryAt: event.retryAt }, effects: [{ type: "scheduleRetry", gen: link.gen, at: event.retryAt }] };
    case "retry": {
      if (link.s !== "waiting" || link.retryAt === null) return stay(link);
      const gen = link.gen + 1;
      return { next: { s: "backfilling", gen, level: link.level, streaming: false }, effects: [{ type: "backfill", gen, level: link.level }] };
    }
  }
}

/** What the status line says. */
export function linkStatus(link: LogLink): "connecting" | "live" | "offline" {
  if (link.s === "live") return "live";
  if (link.s === "backfilling" || link.s === "closed") return "connecting";
  return "offline";
}

/**
 * Entries merged by sequence number: duplicates dropped, order kept, at most `max` (the newest). Returns the same
 * array when nothing is new, so a caller can skip an update.
 */
export function mergeBySeq(entries: readonly LogEntry[], incoming: readonly LogEntry[], max = 1000): LogEntry[] {
  if (!incoming.length) return entries as LogEntry[];
  const last = entries.length ? entries[entries.length - 1]!.seq : -Infinity;
  let next: LogEntry[];
  if (incoming.every((entry, index) => entry.seq > last && (index === 0 || entry.seq > incoming[index - 1]!.seq))) {
    next = entries.concat(incoming);
  } else {
    const bySeq = new Map<number, LogEntry>();
    for (const entry of entries) bySeq.set(entry.seq, entry);
    let added = false;
    for (const entry of incoming) {
      if (bySeq.has(entry.seq)) continue;
      bySeq.set(entry.seq, entry);
      added = true;
    }
    if (!added) return entries as LogEntry[];
    next = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  }
  return next.length > max ? next.slice(next.length - max) : next;
}
