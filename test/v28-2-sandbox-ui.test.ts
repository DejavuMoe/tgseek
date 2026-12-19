/**
 * v0.6.28 Track 2: the rules behind the Sandbox → Files manager (`web-admin/src/views/system/sandbox-files.ts`) and the
 * shape of the panel that uses them. The browser run (`scripts/ui-e2e.ts`) drives the same flows against the service.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { EN, ZH } from "../web-admin/src/lib/i18n";
import {
  chosenEntries, deleteRequest, dotCounts, dotToggle, emptyReason, expiryOf, footerCounts, gonePaths, headerState, isSelectable,
  inTmp, keepFailed, keepListed, moveOptions, pathPreview, previewSurvives, selectablePaths, selectionTotals, tmpBar, toggleOne, toggleVisible, touches,
  visibleEntries, type FileEntry, type FilesSummary,
} from "../web-admin/src/views/system/sandbox-files";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

function entry(name: string, over: Partial<FileEntry> = {}): FileEntry {
  const dir = name.endsWith("/");
  const base = dir ? name.slice(0, -1) : name;
  return {
    name: base, type: dir ? "dir" : "file", size: dir ? 4096 : 100, mtimeMs: NOW, relPath: base, tier: "persistent",
    isDot: base.startsWith("."), isSystem: false, deletable: true, movable: true, expiresAt: null, etag: "e-" + base, ...over,
  };
}
const system = (name: string) => entry(name, { tier: "system", isSystem: true, deletable: false, movable: false, relPath: null });

function summary(over: Partial<FilesSummary> = {}, stats: Partial<FilesSummary["tmpStats"]> = {}): FilesSummary {
  return {
    area: "owner", writable: true, tmpState: "managed", retentionDays: 7,
    tmpStats: { fileCount: 0, totalBytes: 0, expiredCount: 0, expiredBytes: 0, ...stats },
    dotCount: 0, systemDotCount: 0, totalListed: 0, ...over,
  };
}

describe("selection", () => {
  const rows = [entry("a.txt"), entry("dir/"), system(".jobs"), entry("masked", { masked: true }), entry("tmp/", { tier: "temp", deletable: false, movable: false })];

  test("only deletable rows with a path are selectable; system, masked and the tmp/ root never are", () => {
    expect(rows.map(isSelectable)).toEqual([true, true, false, false, false]);
    expect(selectablePaths(rows)).toEqual(["a.txt", "dir"]);
    // A service before v0.6.28 sends no `deletable` and no `relPath`: nothing is selectable.
    expect(isSelectable({ name: "old.txt", type: "file", size: 1, mtimeMs: 0 })).toBe(false);
  });

  test("the header checkbox acts on the visible page only and keeps choices made elsewhere", () => {
    const page = [entry("a.txt"), entry("b.txt"), system(".cache")];
    const elsewhere = new Set(["later-page.txt"]);
    expect(headerState(page, elsewhere)).toBe("none");
    const all = toggleVisible(page, elsewhere);
    expect([...all].sort()).toEqual(["a.txt", "b.txt", "later-page.txt"]);
    expect(headerState(page, all)).toBe("all");
    expect(headerState(page, toggleOne(all, "a.txt", false))).toBe("some");
    // All chosen: the header clears the page, not the rest.
    expect([...toggleVisible(page, all)]).toEqual(["later-page.txt"]);
    // A page without selectable rows has nothing to choose.
    expect(headerState([system(".jobs")], new Set())).toBe("none");
    expect(toggleVisible([system(".jobs")], new Set()).size).toBe(0);
  });

  test("hidden dotfiles are not on the page, so select-all never picks them", () => {
    const found = [entry("a.txt"), entry(".env.local"), system(".jobs")];
    const page = visibleEntries(found, false);
    expect([...toggleVisible(page, new Set())]).toEqual(["a.txt"]);
    expect([...toggleVisible(visibleEntries(found, true), new Set())].sort()).toEqual([".env.local", "a.txt"]);
  });

  test("a reload keeps only listed, still selectable paths; a batch keeps only what failed", () => {
    const chosen = new Set(["a.txt", "gone.txt", ".jobs"]);
    expect([...keepListed(chosen, rows)]).toEqual(["a.txt"]);
    expect([...keepFailed([{ path: "dir" }])]).toEqual(["dir"]);
    expect(keepFailed(undefined).size).toBe(0);
    expect(chosenEntries(rows, new Set(["dir", "a.txt", ".jobs"])).map((item) => item.relPath)).toEqual(["a.txt", "dir"]);
  });

  test("totals count file bytes only and say whether a folder is included", () => {
    expect(selectionTotals([entry("a.txt", { size: 10 }), entry("b.txt", { size: 5 }), entry("dir/")])).toEqual({ count: 3, files: 2, dirs: 1, bytes: 15 });
    expect(selectionTotals([])).toEqual({ count: 0, files: 0, dirs: 0, bytes: 0 });
  });
});

describe("moves and deletes", () => {
  const saved = entry("report.txt");
  const temp = entry("tmp/x.log", { name: "x.log", relPath: "tmp/x.log", tier: "temp", expiresAt: NOW + DAY });

  test("Saved rows move to Temp, Temp rows are kept; a mix allows neither", () => {
    expect(moveOptions([saved], "managed")).toEqual({ toTemp: true, toPersistent: false });
    expect(moveOptions([temp], "managed")).toEqual({ toTemp: false, toPersistent: true });
    expect(moveOptions([saved, temp], "managed")).toEqual({ toTemp: false, toPersistent: false });
    expect(moveOptions([], "managed")).toEqual({ toTemp: false, toPersistent: false });
  });

  test("an unmanaged tmp/ blocks moving into it; a missing one is created by the move", () => {
    expect(moveOptions([saved], "unmanaged_existing").toTemp).toBe(false);
    expect(moveOptions([saved], "missing").toTemp).toBe(true);
    expect(moveOptions([temp], "unmanaged_existing").toPersistent).toBe(true);
  });

  test("a row that is not movable blocks the move", () => {
    expect(moveOptions([saved, entry("pinned.txt", { movable: false })], "managed").toTemp).toBe(false);
  });

  test("a delete sends the versions the operator saw and allows folder contents only with a folder", () => {
    const files = chosenEntries([saved, temp], new Set(["report.txt", "tmp/x.log"]));
    expect(deleteRequest(files)).toEqual({ area: "owner", paths: ["report.txt", "tmp/x.log"], expectedEtags: { "report.txt": "e-report.txt", "tmp/x.log": "e-tmp/x.log" } });
    const withDir = chosenEntries([saved, entry("scratch/")], new Set(["report.txt", "scratch"]));
    expect(deleteRequest(withDir)).toMatchObject({ paths: ["report.txt", "scratch"], allowNonEmptyDirs: true });
  });

  test("a confirmation names the first paths and counts the rest", () => {
    expect(pathPreview(["a", "b"])).toEqual({ shown: ["a", "b"], more: 0 });
    const many = Array.from({ length: 10 }, (_, i) => "f" + i);
    expect(pathPreview(many)).toEqual({ shown: many.slice(0, 6), more: 4 });
    expect(pathPreview(many, 3).more).toBe(7);
  });

  test("a preview closes when its file, or a folder around it, was removed or moved", () => {
    const gone = gonePaths({ deleted: ["a.txt"], moved: [{ from: "dir" }] });
    expect(gone).toEqual(["a.txt", "dir"]);
    expect(touches("a.txt", gone)).toBe(true);
    expect(touches("dir/inner/b.txt", gone)).toBe(true);
    expect(touches("dir2/b.txt", gone)).toBe(false);
  });
});

describe("expiry", () => {
  test("expired, under a day, or whole days left", () => {
    expect(expiryOf(null, NOW)).toBeNull();
    expect(expiryOf(undefined, NOW)).toBeNull();
    expect(expiryOf(Number.NaN, NOW)).toBeNull();
    expect(expiryOf(NOW, NOW)).toEqual({ kind: "expired" });
    expect(expiryOf(NOW - 1, NOW)).toEqual({ kind: "expired" });
    expect(expiryOf(NOW + 1, NOW)).toEqual({ kind: "soon" });
    expect(expiryOf(NOW + DAY - 1, NOW)).toEqual({ kind: "soon" });
    expect(expiryOf(NOW + DAY, NOW)).toEqual({ kind: "days", n: 1 });
    expect(expiryOf(NOW + 7 * DAY - 1, NOW)).toEqual({ kind: "days", n: 6 });
    expect(expiryOf(NOW + 7 * DAY, NOW)).toEqual({ kind: "days", n: 7 });
  });
});

describe("dotfiles and counts", () => {
  const found = [entry("a.txt"), entry("b.txt"), entry(".notes"), system(".jobs"), system(".cache")];

  test("dotfiles are counted with the system ones apart", () => {
    expect(dotCounts(found)).toEqual({ dots: 3, systemDots: 2 });
    // An older service sends no isDot: the name decides.
    expect(dotCounts([{ name: ".x", type: "file", size: 0, mtimeMs: 0 }])).toEqual({ dots: 1, systemDots: 0 });
  });

  test("the toggle says how many are hidden or shown, and is absent when there are none", () => {
    expect(dotToggle(0, false)).toEqual({ kind: "none" });
    expect(dotToggle(3, false)).toEqual({ kind: "hidden", n: 3 });
    expect(dotToggle(3, true)).toEqual({ kind: "shown", n: 3 });
  });

  test("an empty table says why, and a folder of dotfiles only offers to show them", () => {
    expect(emptyReason(0, [], false)).toBe("empty");
    expect(emptyReason(5, [], false)).toBe("noMatch");
    expect(emptyReason(2, [system(".jobs"), entry(".x")], false)).toBe("onlyDots");
    expect(emptyReason(2, [system(".jobs"), entry(".x")], true)).toBeNull();
    expect(emptyReason(5, found, false)).toBeNull();
  });

  test("the footer counts the rows shown, the dotfiles hidden or included, and the cap", () => {
    expect(footerCounts({ shown: 30, total: 50, dots: 2, showDotfiles: false, truncated: false }))
      .toEqual({ from: 1, to: 30, total: 50, dots: "hidden", dotCount: 2, capped: false });
    expect(footerCounts({ shown: 30, total: 52, dots: 2, showDotfiles: true, truncated: true }))
      .toEqual({ from: 1, to: 30, total: 52, dots: "included", dotCount: 2, capped: true });
    expect(footerCounts({ shown: 0, total: 0, dots: 0, showDotfiles: false, truncated: false }))
      .toEqual({ from: 0, to: 0, total: 0, dots: null, dotCount: 0, capped: false });
  });

  test("the footer words read as specified in both languages", () => {
    const say = (table: Record<string, string>, key: string, values: Record<string, string | number>) => {
      const [one, other = one] = table[key]!.split("|");
      const form = values.n === undefined ? table[key]! : Number(values.n) === 1 ? one! : other;
      return (form ?? "").replace(/\{(\w+)\}/g, (_, name: string) => String(values[name]));
    };
    // The facts are parted by space or by elements of their own, never by a middle dot (the console's design rule).
    expect(say(EN, "sfiles.showing", { from: 1, to: 30, total: 50 }) + " " + say(EN, "sfiles.hiddenDot", { n: 2 })).toBe("Showing 1–30 of 50 2 dotfiles hidden");
    expect(say(EN, "sfiles.showing", { from: 1, to: 30, total: 52 }) + " " + say(EN, "sfiles.dots.included", { n: 2 })).toBe("Showing 1–30 of 52 (incl. 2 dotfiles)");
    expect(say(EN, "sfiles.truncated", { max: "1,000" })).toBe("Capped at 1,000 items");
    expect(say(EN, "sfiles.dots.hidden", { n: 3 }) + " " + EN["sfiles.dots.show"]).toBe("3 hidden dotfiles Show");
    expect(say(EN, "sfiles.dots.shown", { n: 1 }) + " " + EN["sfiles.dots.hide"]).toBe("Showing 1 dotfile Hide");
    expect(say(ZH, "sfiles.dots.hidden", { n: 3 }) + " " + ZH["sfiles.dots.show"]).toBe("已隐藏 3 个点文件 显示");
    expect(say(ZH, "sfiles.dots.shown", { n: 3 }) + " " + ZH["sfiles.dots.hide"]).toBe("已显示 3 个点文件 隐藏");
    expect(say(EN, "sfiles.tmp.managed", { n: 7 })).toBe("Temporary (tmp/): auto-clean after 7 days");
    expect(say(EN, "sfiles.tmp.managed", { n: 1 })).toBe("Temporary (tmp/): auto-clean after 1 day");
    expect(EN["sfiles.tier.system"]).toBe("System (read-only)");
    expect(ZH["sfiles.tier.system"]).toBe("系统只读");
    const dot = String.fromCharCode(0xb7);
    expect(Object.entries(EN).concat(Object.entries(ZH)).filter(([key, text]) => key.startsWith("sfiles.") && text.includes(dot))).toEqual([]);
    expect([EN["sfiles.tier.temp"], EN["sfiles.tier.persistent"], ZH["sfiles.tier.temp"], ZH["sfiles.tier.persistent"]]).toEqual(["Temp", "Saved", "临时", "持久"]);
  });
});

describe("the tmp/ bar", () => {
  test("only for the owner workspace", () => {
    expect(tmpBar(undefined, ".")).toBeNull();
    expect(tmpBar(summary({ area: "all", writable: false }), ".")).toBeNull();
  });

  test("managed: open, clean expired and empty as the counts allow", () => {
    expect(tmpBar(summary({}, { fileCount: 3, expiredCount: 1 }), ".")).toEqual({ kind: "managed", open: true, cleanExpired: true, empty: true });
    expect(tmpBar(summary({}, { fileCount: 0 }), "tmp")).toEqual({ kind: "managed", open: false, cleanExpired: false, empty: false });
    expect(tmpBar(summary({}, { fileCount: 2 }), "tmp/sub")?.open).toBe(false);
  });

  test("paused, unmanaged and missing", () => {
    expect(tmpBar(summary({ tmpState: "disabled", retentionDays: 0 }, { fileCount: 2, expiredCount: 2 }), ".")).toEqual({ kind: "paused", open: true, cleanExpired: false, empty: false });
    expect(tmpBar(summary({ tmpState: "unmanaged_existing" }), ".")?.kind).toBe("adopt");
    expect(tmpBar(summary({ tmpState: "missing" }), ".")?.kind).toBe("enable");
  });
});

describe("clean-up of tmp/", () => {
  const fresh = entry("tmp/fresh.txt", { name: "fresh.txt", relPath: "tmp/fresh.txt", tier: "temp", expiresAt: NOW + 3 * DAY });

  test("cleaning expired files keeps the preview of a fresh file that is still listed", () => {
    expect(previewSurvives("expired", "tmp/fresh.txt", [fresh])).toBe(true);
  });

  test("cleaning expired files closes the preview of a file that is gone", () => {
    expect(previewSurvives("expired", "tmp/old.txt", [fresh])).toBe(false);
    expect(previewSurvives("expired", "tmp/old.txt", [])).toBe(false);
  });

  test("emptying tmp/ closes any preview inside it; a preview outside tmp/ is never touched", () => {
    expect(previewSurvives("all", "tmp/fresh.txt", [fresh])).toBe(false);
    expect(previewSurvives("all", "report.txt", [])).toBe(true);
    expect(previewSurvives("expired", "tmpfile.txt", [])).toBe(true);
    expect([inTmp("tmp"), inTmp("tmp/a/b"), inTmp("tmpx/a"), inTmp("a/tmp/b")]).toEqual([true, true, false, false]);
  });

  test("the confirmation counts files and, when there are any, folders", () => {
    const say = (table: Record<string, string>, key: string, values: Record<string, string | number>) => {
      const [one, other = one] = table[key]!.split("|");
      return (Number(values.n) === 1 ? one! : other ?? "").replace(/\{(\w+)\}/g, (_, name: string) => String(values[name]));
    };
    expect([say(EN, "sfiles.tmp.cleanBody", { n: 3, size: "4 KiB" }), say(EN, "sfiles.tmp.cleanDirs", { n: 2 }), EN["sfiles.delete.body"]].join(" "))
      .toBe("3 files (4 KiB) will be permanently deleted. 2 folders will be removed too. This cannot be undone.");
    expect(say(EN, "sfiles.tmp.cleanDirs", { n: 1 })).toBe("1 folder will be removed too.");
    expect(say(ZH, "sfiles.tmp.cleanBody", { n: 3, size: "4 KiB" }) + say(ZH, "sfiles.tmp.cleanDirs", { n: 2 }) + ZH["sfiles.delete.body"])
      .toBe("将永久删除 3 个文件（4 KiB）。还会删除 2 个文件夹。删除后无法恢复。");
  });
});

describe("the panel", () => {
  const root = resolve(import.meta.dir, "../web-admin/src");
  const panel = readFileSync(resolve(root, "views/system/SandboxFilesPanel.svelte"), "utf8");
  const helpers = readFileSync(resolve(root, "views/system/sandbox-files.ts"), "utf8");
  const tab = readFileSync(resolve(root, "views/system/SandboxTab.svelte"), "utf8");
  const dialog = readFileSync(resolve(root, "components/Dialog.svelte"), "utf8");

  test("no raw HTML and no style writes", () => {
    for (const source of [panel, helpers, tab, dialog]) {
      expect(source).not.toContain("{@html");
      expect(source).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/);
      expect(source).not.toMatch(/\.style\b|\sstyle=|cssText/);
    }
  });

  test("one interactive dotfile toggle, the writes the service offers, and the retention setting", () => {
    expect(panel).toMatch(/<button[^>]*aria-pressed=\{showDotfiles\}/);
    expect(panel).not.toContain('label={t("sfiles.hideDot")}');
    for (const route of ["sandbox/files/delete", "sandbox/files/move", "sandbox/files/clean-temp", "sandbox/files/adopt-tmp"]) expect(panel).toContain(route);
    expect(panel).toContain("dryRun: true");
    expect(panel).toContain('t("sfiles.tmp.cleanDirs"');
    expect(panel).toContain("previewSurvives(mode, preview.path, listing.entries)");
    expect(tab).toContain("sandboxTmpRetentionDays: form.tmpRetentionDays");
    expect(tab).toContain('t("sbx.tmpRetention")');
  });
});
