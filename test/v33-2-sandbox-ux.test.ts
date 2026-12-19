/**
 * v0.6.33 Track 2: Sandbox → Files console polish. The panel's subtitle never flashes the read-only wording while the
 * owner workspace loads (`filesDescriptionKind`), and the management log collapses an operation's start and end
 * records (`collapseAuditEntries`) and words the richer v0.6.33 records (where a move went, which clean-up ran, how many
 * items moved) while staying compatible with a v0.6.32 service that sends none of that. The browser run
 * (`scripts/ui-e2e.ts`) checks the same rows at three widths.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { EN, ZH } from "../web-admin/src/lib/i18n";
import {
  auditAction, auditRows, auditSummary, collapseAuditEntries, filesDescriptionKind, isStartRecord,
  type AuditAction, type AuditPart, type AuditRow, type FilesSummary,
} from "../web-admin/src/views/system/sandbox-files";

const ROOT = resolve(import.meta.dir, "..");
const PANEL = readFileSync(resolve(ROOT, "web-admin/src/views/system/SandboxFilesPanel.svelte"), "utf8");
const zh = ZH as Record<string, string>;
const en = EN as Record<string, string>;

function summary(writable: boolean): FilesSummary {
  return {
    area: writable ? "owner" : "all", writable, tmpState: "managed", retentionDays: 7,
    tmpStats: { fileCount: 0, totalBytes: 0, expiredCount: 0, expiredBytes: 0 }, dotCount: 0, systemDotCount: 0, totalListed: 0,
  };
}

describe("panel subtitle", () => {
  test("the owner workspace shows its own wording while it loads", () => {
    expect(filesDescriptionKind("owner", null)).toBe("owner");
    expect(filesDescriptionKind("owner", undefined)).toBe("owner");
  });

  test("the whole sandbox is read-only while it loads", () => {
    expect(filesDescriptionKind("all", null)).toBe("readOnly");
  });

  test("once listed, the service's writable flag decides", () => {
    expect(filesDescriptionKind("owner", { summary: summary(true) })).toBe("owner");
    expect(filesDescriptionKind("all", { summary: summary(false) })).toBe("readOnly");
    expect(filesDescriptionKind("owner", { summary: summary(false) })).toBe("readOnly");
  });

  test("a service before v0.6.28 sends no summary and stays read-only", () => {
    expect(filesDescriptionKind("owner", {})).toBe("readOnly");
    expect(filesDescriptionKind("owner", { summary: undefined })).toBe("readOnly");
  });

  test("the panel words its subtitle from the helper, not from writable alone", () => {
    expect(PANEL).toContain("filesDescriptionKind(area, listing)");
    expect(PANEL).toContain('description={describe === "owner" ? t("sfiles.descOwner") : t("sfiles.desc")}');
    expect(PANEL).not.toContain('description={writable ?');
  });
});

const HASH = "0123456789abcdef01234567";
function rec(over: Record<string, unknown>) {
  return {
    opId: "op-1", ts: 1000, phase: "", actor: "admin", action: "delete", area: "owner", count: 2, pathHashes: [HASH],
    outcome: "pending", deletedCount: 0, failedCount: 0, freedBytes: 0, ...over,
  };
}

describe("collapseAuditEntries", () => {
  test("a start record and its result collapse into the result (v0.6.32 records: no phase)", () => {
    const out = collapseAuditEntries([rec({ ts: 1200, outcome: "success", deletedCount: 2 }), rec({ ts: 1000 })]);
    expect(out).toHaveLength(1);
    expect(out[0]!.key).toBe("op-1");
    expect(out[0]!.final).toBe(true);
    expect(out[0]!.entry.outcome).toBe("success");
    expect(out[0]!.startTs).toBe(1000);
  });

  test("v0.6.33 phases collapse partial and failed results too", () => {
    for (const outcome of ["success", "partial", "failed"]) {
      const out = collapseAuditEntries([
        rec({ opId: "m", ts: 20, phase: "end", outcome, action: "move", destination: "temp", movedCount: 1 }),
        rec({ opId: "m", ts: 10, phase: "start", outcome: "pending", action: "move", destination: "temp" }),
      ]);
      expect(out.map((item) => [item.key, item.final, item.entry.outcome])).toEqual([["m", true, outcome]]);
    }
  });

  test("a start record without a result stays visible as an interrupted operation", () => {
    const out = collapseAuditEntries([rec({ opId: "crash", ts: 50, phase: "start" }), rec({ opId: "old", ts: 40 })]);
    expect(out.map((item) => [item.key, item.final])).toEqual([["crash", false], ["old", false]]);
    const rows = auditRows([rec({ opId: "crash", ts: 50, phase: "start", action: "move", count: 3 })]);
    expect(rows[0]!.outcome).toBe("pending");
    expect(auditSummary(rows[0]!)).toEqual([{ kind: "items", n: 3 }]);
  });

  test("records without an opId are never merged", () => {
    const out = collapseAuditEntries([
      rec({ opId: "", ts: 3, outcome: "success" }), rec({ opId: "", ts: 2 }), { ts: 1, action: "delete", outcome: "failed" },
    ]);
    expect(out.map((item) => item.key)).toEqual(["#0", "#1", "#2"]);
  });

  test("newest first, ties in the service's order, malformed records skipped", () => {
    const out = collapseAuditEntries([
      null, "x", [1],
      rec({ opId: "b", ts: 50, outcome: "success" }),
      rec({ opId: "a", ts: 90, outcome: "success" }),
      rec({ opId: "c", ts: 50, outcome: "success" }),
      rec({ opId: "b", ts: 40 }),
      rec({ opId: "a", ts: 80 }),
    ]);
    expect(out.map((item) => item.key)).toEqual(["a", "b", "c"]);
    expect(collapseAuditEntries(undefined)).toEqual([]);
    expect(collapseAuditEntries(null)).toEqual([]);
  });

  test("phase wins over outcome when both are given", () => {
    expect(isStartRecord({ phase: "start", outcome: "success" })).toBe(true);
    expect(isStartRecord({ phase: "end", outcome: "pending" })).toBe(false);
    expect(isStartRecord({ phase: "", outcome: "pending" })).toBe(true);
    expect(isStartRecord({ outcome: "success" })).toBe(false);
  });
});

/** Words a summary part as the panel does. */
function word(table: Record<string, string>, part: AuditPart, lang: "en" | "zh"): string {
  const fill = (key: string, n: number) => {
    let text = table[key]!;
    if (text.includes("|")) {
      const [one, other = one] = text.split("|") as [string, string?];
      text = lang === "en" && n === 1 ? one : other;
    }
    return text.replace("{n}", String(n));
  };
  return part.kind === "freed" ? "freed" : fill("sfiles.audit.part." + part.kind, part.n);
}

describe("rich action labels", () => {
  test("a move says where it went; a v0.6.32 move stays generic", () => {
    expect(auditAction("move", "admin", { destination: "temp" })).toBe("moveToTemp");
    expect(auditAction("move", "admin", { destination: "persistent" })).toBe("moveToPersistent");
    expect(auditAction("move", "admin", { destination: "" })).toBe("move");
    expect(auditAction("move", "admin")).toBe("move");
  });

  test("a clean-up says which kind ran; without cleanMode the actor decides as before", () => {
    expect(auditAction("clean-temp", "admin", { cleanMode: "all" })).toBe("emptyTmp");
    expect(auditAction("clean-temp", "admin", { cleanMode: "expired" })).toBe("cleanExpired");
    expect(auditAction("clean-temp", "scheduler", { cleanMode: "expired" })).toBe("cleanExpired");
    expect(auditAction("clean-temp", "admin", { cleanMode: "" })).toBe("cleanTemp");
    expect(auditAction("clean-temp", "scheduler")).toBe("cleanExpired");
    expect(auditAction("clean-temp", "admin")).toBe("cleanTemp");
  });

  test("the labels match the panel's buttons in both languages, without a middle dot", () => {
    const expected: Array<[AuditAction, string, string]> = [
      ["moveToTemp", "移到临时", "Move to Temp"],
      ["moveToPersistent", "永久保留", "Keep permanently"],
      ["move", "移动", "Move"],
      ["emptyTmp", "清空 tmp/", "Empty tmp/"],
      ["cleanExpired", "清理过期", "Clean expired"],
      ["cleanTemp", "清理 tmp/", "Clean up tmp/"],
    ];
    for (const [action, z, e] of expected) {
      const key = "sfiles.audit.action." + action;
      expect(zh[key], key).toBe(z);
      expect(en[key], key).toBe(e);
      expect(zh[key]).not.toContain("·");
      expect(en[key]).not.toContain("·");
      expect(PANEL, key).toContain(`"${key}"`);
    }
    expect(zh["sfiles.audit.action.moveToTemp"]).toBe(zh["sfiles.move.toTemp"]!);
    expect(en["sfiles.audit.action.moveToTemp"]).toBe(en["sfiles.move.toTemp"]!);
    expect(en["sfiles.audit.action.moveToPersistent"]).toBe(en["sfiles.move.toPersistent"]!);
    expect(en["sfiles.audit.action.emptyTmp"]).toBe(en["sfiles.tmp.empty"]!);
    expect(zh["sfiles.audit.action.emptyTmp"]).toBe(zh["sfiles.tmp.empty"]!);
  });

  test("rows from v0.6.33 records carry the rich action", () => {
    const rows = auditRows([
      rec({ opId: "e", ts: 60, phase: "end", outcome: "success", action: "clean-temp", cleanMode: "all", deletedCount: 3, freedBytes: 900 }),
      rec({ opId: "e", ts: 59, phase: "start", action: "clean-temp", cleanMode: "all" }),
      rec({ opId: "x", ts: 50, phase: "end", outcome: "success", actor: "scheduler", action: "clean-temp", cleanMode: "expired", deletedCount: 1 }),
      rec({ opId: "p", ts: 40, phase: "end", outcome: "success", action: "move", destination: "persistent", count: 2, movedCount: 2 }),
      rec({ opId: "t", ts: 30, phase: "end", outcome: "success", action: "move", destination: "temp", count: 1, movedCount: 1 }),
    ]);
    expect(rows.map((row) => row.action)).toEqual(["emptyTmp", "cleanExpired", "moveToPersistent", "moveToTemp"]);
  });
});

describe("moved counts", () => {
  const base: AuditRow = { key: "k", ts: 1, actor: "admin", action: "moveToTemp", outcome: "ok", count: 3, deletedCount: 0, failedCount: 0, freedBytes: 0 };

  test("the service's movedCount is said as it is", () => {
    expect(auditSummary({ ...base, movedCount: 3 })).toEqual([{ kind: "moved", n: 3 }]);
    expect(auditSummary({ ...base, outcome: "partial", movedCount: 2, failedCount: 1 })).toEqual([{ kind: "moved", n: 2 }, { kind: "failed", n: 1 }]);
    expect(auditSummary({ ...base, outcome: "error", movedCount: 0, failedCount: 3 })).toEqual([{ kind: "moved", n: 0 }, { kind: "failed", n: 3 }]);
  });

  test("a move never reads as removed or freed", () => {
    const parts = auditSummary({ ...base, action: "moveToPersistent", movedCount: 2, deletedCount: 0, freedBytes: 0 });
    expect(parts.some((part) => part.kind === "deleted" || part.kind === "freed")).toBe(false);
    expect(auditSummary({ ...base, movedCount: 1, freedBytes: 500 }).some((part) => part.kind === "freed")).toBe(false);
  });

  test("a v0.6.32 move without movedCount counts what did not fail", () => {
    expect(auditSummary({ ...base, action: "move", outcome: "partial", failedCount: 1 })).toEqual([{ kind: "moved", n: 2 }, { kind: "failed", n: 1 }]);
    const rows = auditRows([rec({ opId: "o", ts: 2, outcome: "success", action: "move", count: 2 }), rec({ opId: "o", ts: 1, action: "move", count: 2 })]);
    expect(rows[0]!.movedCount).toBeUndefined();
    expect(Object.keys(rows[0]!)).not.toContain("movedCount");
    expect(auditSummary(rows[0]!)).toEqual([{ kind: "moved", n: 2 }]);
  });

  test("movedCount reaches the row only from a result record", () => {
    const rows = auditRows([
      rec({ opId: "r", ts: 2, phase: "end", outcome: "success", action: "move", destination: "temp", count: 4, movedCount: 4 }),
      rec({ opId: "r", ts: 1, phase: "start", action: "move", destination: "temp", count: 4 }),
      rec({ opId: "s", ts: 0, phase: "start", action: "move", destination: "temp", count: 5, movedCount: 0 }),
    ]);
    expect(rows.map((row) => [row.key, row.movedCount])).toEqual([["r", 4], ["s", undefined]]);
    expect(auditSummary(rows[1]!)).toEqual([{ kind: "items", n: 5 }]);
  });

  test("worded in both languages without a middle dot", () => {
    const parts = auditSummary({ ...base, outcome: "partial", movedCount: 1, failedCount: 2 });
    expect(parts.map((part) => word(en, part, "en"))).toEqual(["1 item moved", "2 failed"]);
    expect(parts.map((part) => word(zh, part, "zh"))).toEqual(["移动 1 项", "2 项失败"]);
    expect(auditSummary({ ...base, movedCount: 3 }).map((part) => word(en, part, "en"))).toEqual(["3 items moved"]);
    for (const part of parts) {
      expect(word(en, part, "en")).not.toContain("·");
      expect(word(zh, part, "zh")).not.toContain("·");
    }
  });
});
