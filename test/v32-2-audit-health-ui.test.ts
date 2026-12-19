/**
 * v0.6.32 Track 2: the Sandbox → Files management log (`auditRows` and friends in
 * `web-admin/src/views/system/sandbox-files.ts`), its wording, and the dashboard's wording of the three v0.6.32 health
 * hints. The browser run (`scripts/ui-e2e.ts`) opens the log after real writes at three widths.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { EN, ZH } from "../web-admin/src/lib/i18n";
import {
  AUDIT_LIMIT, auditAction, auditActor, auditOutcome, auditRows, auditSummary, auditTone, type AuditRow,
} from "../web-admin/src/views/system/sandbox-files";

const ROOT = resolve(import.meta.dir, "..");
const read = (path: string) => readFileSync(resolve(ROOT, path), "utf8");
const PANEL = read("web-admin/src/views/system/SandboxFilesPanel.svelte");
const DASHBOARD = read("web-admin/src/views/Dashboard.svelte");
const HASH = "0123456789abcdef01234567";

function record(over: Record<string, unknown>) {
  return {
    opId: "op-1", ts: 1000, phase: "", actor: "admin", action: "delete", area: "owner", count: 2, pathHashes: [HASH, HASH],
    outcome: "pending", deletedCount: 0, failedCount: 0, freedBytes: 0, ...over,
  };
}

describe("management log rows", () => {
  test("a pending record and its result make one row that shows the result", () => {
    // Newest first, as the service answers: the result, then its pending record.
    const rows = auditRows([
      record({ ts: 1200, outcome: "success", deletedCount: 2, freedBytes: 4096 }),
      record({ ts: 1000 }),
    ]);
    expect(rows).toEqual([{
      key: "op-1", ts: 1200, actor: "admin", action: "delete", outcome: "ok", count: 2, deletedCount: 2, failedCount: 0, freedBytes: 4096,
    }]);
  });

  test("a pending record without a result is an operation that never reported back", () => {
    const rows = auditRows([record({ opId: "op-2", ts: 3000, action: "move", count: 3 })]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.outcome).toBe("pending");
    expect(auditSummary(rows[0]!)).toEqual([{ kind: "items", n: 3 }]);
  });

  test("operations are ordered newest first and kept apart by opId", () => {
    const rows = auditRows([
      record({ opId: "b", ts: 50, action: "move", outcome: "partial", count: 3, failedCount: 1 }),
      record({ opId: "a", ts: 90, actor: "scheduler", action: "clean-temp", outcome: "success", deletedCount: 4, freedBytes: 10 }),
      record({ opId: "b", ts: 40, action: "move" }),
      record({ opId: "a", ts: 80, actor: "scheduler", action: "clean-temp" }),
    ]);
    expect(rows.map((row) => [row.key, row.action, row.outcome])).toEqual([["a", "cleanExpired", "ok"], ["b", "move", "partial"]]);
    expect(auditSummary(rows[1]!)).toEqual([{ kind: "moved", n: 2 }, { kind: "failed", n: 1 }]);
    expect(auditSummary(rows[0]!)).toEqual([{ kind: "deleted", n: 4 }, { kind: "freed", bytes: 10 }]);
  });

  test("unknown actors, actions and outcomes fall back safely; malformed records are skipped", () => {
    const rows = auditRows([
      null, 7, "line", [1, 2],
      { opId: "x", ts: "soon", actor: "root", action: "chmod", outcome: "weird", count: -3, deletedCount: Number.NaN, failedCount: 2.7, freedBytes: Infinity },
    ]);
    expect(rows).toEqual([{ key: "x", ts: 0, actor: "unknown", action: "unknown", outcome: "unknown", count: 0, deletedCount: 0, failedCount: 2, freedBytes: 0 }]);
    expect(auditRows(undefined)).toEqual([]);
    expect(auditRows(null)).toEqual([]);
  });

  test("records without an opId stay separate rows", () => {
    const rows = auditRows([{ ts: 2, action: "delete", outcome: "failed" }, { ts: 1, action: "delete", outcome: "failed" }]);
    expect(rows.map((row) => row.key)).toEqual(["#0", "#1"]);
    expect(rows.every((row) => row.outcome === "error")).toBe(true);
  });

  test("no row carries a path or a path hash", () => {
    const rows = auditRows([record({ outcome: "success", deletedCount: 2 }), record({})]);
    const text = JSON.stringify(rows) + JSON.stringify(rows.map(auditSummary));
    expect(text).not.toContain(HASH);
    expect(text).not.toContain("pathHashes");
    for (const row of rows) expect(Object.keys(row).sort()).toEqual(["action", "actor", "count", "deletedCount", "failedCount", "freedBytes", "key", "outcome", "ts"]);
  });

  test("labels, tones and the clean-up kind", () => {
    expect(auditActor("admin")).toBe("admin");
    expect(auditActor("scheduler")).toBe("scheduler");
    expect(auditActor(undefined)).toBe("unknown");
    expect(auditAction("clean-temp", "scheduler")).toBe("cleanExpired");
    expect(auditAction("clean-temp", "admin")).toBe("cleanTemp");
    expect(auditAction("adopt-tmp", "admin")).toBe("adoptTmp");
    expect(auditAction(42, "admin")).toBe("unknown");
    expect(["success", "partial", "conflict", "failed", "pending", "?"].map(auditOutcome)).toEqual(["ok", "partial", "conflict", "error", "pending", "unknown"]);
    expect((["ok", "partial", "conflict", "error", "pending", "unknown"] as const).map(auditTone)).toEqual(["ok", "warn", "warn", "danger", "neutral", "neutral"]);
    expect(AUDIT_LIMIT).toBe(30);
  });

  test("an adoption has nothing to count; a pending delete counts what it was asked to remove", () => {
    const adopt: AuditRow = { key: "a", ts: 1, actor: "admin", action: "adoptTmp", outcome: "ok", count: 1, deletedCount: 0, failedCount: 0, freedBytes: 0 };
    expect(auditSummary(adopt)).toEqual([]);
    expect(auditSummary({ ...adopt, action: "delete", outcome: "pending", count: 5 })).toEqual([{ kind: "items", n: 5 }]);
    expect(auditSummary({ ...adopt, action: "delete", outcome: "error", failedCount: 1 })).toEqual([{ kind: "deleted", n: 0 }, { kind: "failed", n: 1 }]);
  });
});

const AUDIT_KEYS = [
  "sfiles.audit.title", "sfiles.audit.tip", "sfiles.audit.list", "sfiles.audit.empty", "sfiles.audit.emptyHint",
  "sfiles.audit.actor.admin", "sfiles.audit.actor.scheduler", "sfiles.audit.actor.unknown",
  "sfiles.audit.action.delete", "sfiles.audit.action.move", "sfiles.audit.action.cleanTemp", "sfiles.audit.action.cleanExpired",
  "sfiles.audit.action.adoptTmp", "sfiles.audit.action.unknown",
  "sfiles.audit.outcome.ok", "sfiles.audit.outcome.partial", "sfiles.audit.outcome.conflict", "sfiles.audit.outcome.error",
  "sfiles.audit.outcome.pending", "sfiles.audit.outcome.unknown", "sfiles.audit.pendingTip",
  "sfiles.audit.part.deleted", "sfiles.audit.part.moved", "sfiles.audit.part.items", "sfiles.audit.part.failed", "sfiles.audit.part.freed",
];
const HINT_KEYS = [
  "dash.hint.sandbox_tmp_unmanaged", "dash.hint.sandbox_tmp_unmanagedCta",
  "dash.hint.slot_provider_disabled", "dash.hint.slot_provider_disabledCta",
  "dash.hint.media_slot_failing", "dash.hint.media_slot_failingCta",
];

describe("wording", () => {
  const zh = ZH as Record<string, string>;
  const en = EN as Record<string, string>;
  test("every key exists in both languages, without a middle dot", () => {
    for (const key of [...AUDIT_KEYS, ...HINT_KEYS]) {
      expect(zh[key], key).toBeString();
      expect(en[key], key).toBeString();
      expect(zh[key]).not.toContain("·");
      expect(en[key]).not.toContain("·");
    }
  });

  test("the actor and action labels read as specified", () => {
    expect([zh["sfiles.audit.title"], zh["sfiles.audit.actor.admin"], zh["sfiles.audit.actor.scheduler"]]).toEqual(["管理记录", "管理员", "定时清理"]);
    expect([en["sfiles.audit.actor.admin"], en["sfiles.audit.actor.scheduler"]]).toEqual(["Admin", "Scheduler"]);
    expect(["ok", "partial", "conflict", "error", "pending"].map((k) => en["sfiles.audit.outcome." + k])).toEqual(["OK", "Partial", "Conflict", "Error", "Pending"]);
  });

  test("the panel and the dashboard use every key they add", () => {
    for (const key of AUDIT_KEYS) expect(PANEL, key).toContain(`"${key}"`);
    for (const key of HINT_KEYS) expect(DASHBOARD, key).toContain(`"${key}"`);
  });
});

describe("panel and dashboard source", () => {
  test("no markup strings, no inline style, no raw svg", () => {
    for (const source of [PANEL, DASHBOARD]) {
      expect(source).not.toContain("{@html");
      expect(source).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/);
      expect(source).not.toMatch(/\.style\b|style=/);
      expect(source).not.toContain("<svg");
      expect(source).not.toContain("·");
    }
  });

  test("the log is lazy, refreshes after a write while open, and uses Kubai icons", () => {
    expect(PANEL).toContain("sandbox/files/audit?limit=${AUDIT_LIMIT}");
    expect(PANEL).toMatch(/if \(auditOpen\) void loadAudit\(\)/);
    expect(PANEL).toContain('<Icon name="history"');
    expect(PANEL).toContain('<Icon name="chevron-down"');
    expect(PANEL).toContain("aria-expanded={auditOpen}");
    expect(PANEL).not.toContain("pathHashes");
  });

  test("the hint types match the service's shapes exactly", () => {
    const types = read("web-admin/src/lib/types.ts");
    expect(types).toContain('| { code: "sandbox_tmp_unmanaged" }');
    expect(types).toContain('| { code: "slot_provider_disabled"; slots: SlotName[] }');
    expect(types).toContain('| { code: "media_slot_failing"; slots: Array<{ slot: MultimodalSlotName; providerId: string; modelId: string }> }');
  });

  test("slot lists are joined with the language's list separator", () => {
    expect(DASHBOARD).toContain('hint.slots.map(slotNameLabel).join(t("common.listSep"))');
    expect(DASHBOARD).toContain('hint.slots.map((s) => `${slotNameLabel(s.slot)} (${s.providerId}/${s.modelId})`).join(t("common.listSep"))');
    const zh = ZH as Record<string, string>;
    const en = EN as Record<string, string>;
    expect(zh["common.listSep"]).toBe("、");
    expect(en["common.listSep"]).toBe(", ");
    for (const key of ["dash.hint.slot_provider_disabled", "dash.hint.media_slot_failing"]) {
      expect(zh[key]).toContain("{slots}");
      expect(en[key]).toContain("{slots}");
      expect(en[key]).not.toContain("|");
    }
  });

  test("a slot hint without slots is left out rather than worded with an empty list", () => {
    expect(DASHBOARD).toContain('.filter((hint) => !("slots" in hint) || hint.slots.length > 0)');
  });

  test("the three hints link where they are fixed", () => {
    expect(DASHBOARD).toMatch(/case "sandbox_tmp_unmanaged":[\s\S]*?navigate\("system", "sandbox\?part=files"\)/);
    expect(DASHBOARD).toMatch(/case "slot_provider_disabled":[\s\S]*?navigate\("models"\)/);
    expect(DASHBOARD).toMatch(/case "media_slot_failing":[\s\S]*?navigate\("models"\)/);
  });
});
