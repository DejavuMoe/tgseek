import type { LogEntry } from "./types";

/** One line of the log terminal: an entry, or every repeat of a warning or error folded into its latest one. */
export interface LogLine {
  /** Stable while repeats arrive: the fold key of a warning or error, the sequence number of any other line. */
  id: string;
  /** The entry shown: the latest of its repeats. */
  entry: LogEntry;
  /** How many entries the line stands for. */
  count: number;
  /** Time of the first of them (`entry.ts` is the last). */
  firstTs: string;
}

const folds = (entry: LogEntry) => entry.level === "error" || entry.level === "warn";
/** Repeats are the same level, module and message; fields (an id, an error text) may differ. */
const foldKey = (entry: LogEntry) => entry.level + "\u0000" + (entry.mod ?? "") + "\u0000" + entry.msg;

/**
 * DU-43: recurring warnings and errors become one line with a count and the first and last time, placed where
 * the latest repeat is. Other lines, and everything when `fold` is off, stay one line each.
 */
export function foldLog(entries: readonly LogEntry[], fold: boolean): LogLine[] {
  if (!fold) return entries.map((entry) => ({ id: String(entry.seq), entry, count: 1, firstTs: entry.ts }));
  const groups = new Map<string, { count: number; firstTs: string; last: LogEntry }>();
  for (const entry of entries) {
    if (!folds(entry)) continue;
    const key = foldKey(entry);
    const group = groups.get(key);
    if (group) { group.count++; group.last = entry; } else groups.set(key, { count: 1, firstTs: entry.ts, last: entry });
  }
  const lines: LogLine[] = [];
  for (const entry of entries) {
    if (!folds(entry)) { lines.push({ id: String(entry.seq), entry, count: 1, firstTs: entry.ts }); continue; }
    const key = foldKey(entry);
    const group = groups.get(key)!;
    if (group.last === entry) lines.push({ id: "fold:" + key, entry, count: group.count, firstTs: group.firstTs });
  }
  return lines;
}
