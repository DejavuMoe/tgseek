import { describe, expect, test } from "bun:test";
import { foldLog } from "../web-admin/src/lib/logfold";
import type { LogEntry, LogLevel } from "../web-admin/src/lib/types";

const entry = (seq: number, level: LogLevel, msg: string, mod = "llm", fields: Record<string, unknown> = {}): LogEntry =>
  ({ seq, ts: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(), level, msg, mod, fields });

describe("log folding (DU-43)", () => {
  const log = [
    entry(1, "info", "started"),
    entry(2, "error", "provider failed", "llm", { err: "timeout" }),
    entry(3, "info", "started"),
    entry(4, "error", "provider failed", "llm", { err: "429" }),
    entry(5, "warn", "provider failed"),
    entry(6, "error", "provider failed", "web"),
    entry(7, "error", "provider failed", "llm", { err: "reset" }),
    entry(8, "info", "done"),
  ];

  test("recurring warnings and errors become one line at the latest repeat, with a count and the first time", () => {
    const lines = foldLog(log, true);
    expect(lines.map((line) => [line.entry.seq, line.count])).toEqual([[1, 1], [3, 1], [5, 1], [6, 1], [7, 3], [8, 1]]);
    const folded = lines.find((line) => line.count === 3)!;
    expect(folded.firstTs).toBe(log[1]!.ts);
    expect(folded.entry.fields).toEqual({ err: "reset" });
    // Level and module are part of what a repeat is; info lines are never folded.
    expect(new Set(lines.map((line) => line.id)).size).toBe(lines.length);
  });

  test("a line keeps its id while repeats arrive, so an open line stays open", () => {
    const before = foldLog(log.slice(0, 2), true).find((line) => line.entry.seq === 2)!;
    const after = foldLog(log, true).find((line) => line.entry.seq === 7)!;
    expect(after.id).toBe(before.id);
  });

  test("off, every entry is its own line", () => {
    const lines = foldLog(log, false);
    expect(lines.map((line) => line.entry.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(lines.every((line) => line.count === 1)).toBe(true);
    expect(foldLog([], true)).toEqual([]);
  });
});
