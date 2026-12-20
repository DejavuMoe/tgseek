/**
 * v0.6.38 Track 2: the dashboard's `plugin_updates` health hint and the store's guidance when a search names a retired
 * official item (`matchingRetired` in `web-admin/src/views/extensions/retired-search.ts`). The browser run
 * (`scripts/ui-e2e.ts`) shows both at three widths.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { EN as EN_TABLE, ZH as ZH_TABLE } from "../web-admin/src/lib/i18n";
import type { MarketplaceItem, MarketplaceRetiredItem } from "../web-admin/src/lib/types";
import { matchingRetired, offersItem } from "../web-admin/src/views/extensions/retired-search";

const ROOT = resolve(import.meta.dir, "..");
const read = (path: string) => readFileSync(resolve(ROOT, path), "utf8");
const DASHBOARD = read("web-admin/src/views/Dashboard.svelte");
const MARKET = read("web-admin/src/views/extensions/MarketTab.svelte");
const DASH_I18N = read("web-admin/src/lib/i18n/dashboard.ts");
const EXT_I18N = read("web-admin/src/lib/i18n/extensions.ts");
const MIDDLE_DOT = String.fromCharCode(0xb7);
const ZH = ZH_TABLE as Record<string, string>;
const EN = EN_TABLE as Record<string, string>;

const RETIRED: MarketplaceRetiredItem[] = [
  { id: "release-watch", kind: "plugin", reason: "merged", replacedBy: "feed-watch" },
  { id: "rss-watch", kind: "plugin", reason: "merged", replacedBy: "feed-watch" },
  { id: "old-notes", kind: "skill", reason: "discontinued" },
  { id: "Echo-Tool", kind: "plugin", reason: "builtin" },
];

function plugin(id: string, kind: "plugin" | "template" = "plugin"): MarketplaceItem {
  return {
    sourceId: "official", schemaVersion: 2, kind, id, name: id, description: "", version: "1.0.0", minCoreVersion: "0.6.0",
    risk: "safe", category: "utility", author: "tgseek",
    permissions: { channel: [], tools: [], storage: [], network: [], secrets: [], automation: [] },
    installedVersion: null, updateAvailable: false, compatible: true, installable: true,
    manifestUrl: "", sha256: "", bundleUrl: "", bundleSha256: "",
  } as unknown as MarketplaceItem;
}
function skill(id: string): MarketplaceItem {
  return { ...plugin(id), kind: "skill", skillUrl: "", skillSha256: "" } as unknown as MarketplaceItem;
}

describe("matchingRetired", () => {
  test("a query shorter than two characters names nothing", () => {
    expect(matchingRetired(RETIRED, [], "")).toEqual([]);
    expect(matchingRetired(RETIRED, [], "r")).toEqual([]);
    expect(matchingRetired(RETIRED, [], "  r  ")).toEqual([]);
  });

  test("an exact search finds the retired item and its replacement", () => {
    expect(matchingRetired(RETIRED, [plugin("feed-watch")], "release-watch")).toEqual([
      { id: "release-watch", kind: "plugin", reason: "merged", replacedBy: "feed-watch" },
    ]);
  });

  test("a match is a case-insensitive substring of the id", () => {
    expect(matchingRetired(RETIRED, [], "WATCH").map((entry) => entry.id)).toEqual(["release-watch", "rss-watch"]);
    expect(matchingRetired(RETIRED, [], " echo ").map((entry) => entry.id)).toEqual(["Echo-Tool"]);
  });

  test("an item an active source still offers is not reported as gone", () => {
    expect(matchingRetired(RETIRED, [plugin("release-watch")], "watch").map((entry) => entry.id)).toEqual(["rss-watch"]);
    // A template counts as a plugin; a skill of the same id does not hide a plugin.
    expect(matchingRetired(RETIRED, [plugin("rss-watch", "template"), skill("release-watch")], "watch").map((entry) => entry.id)).toEqual(["release-watch"]);
    expect(matchingRetired(RETIRED, [skill("old-notes")], "notes")).toEqual([]);
  });

  test("the list is capped", () => {
    const many: MarketplaceRetiredItem[] = Array.from({ length: 9 }, (_, i) => ({ id: "gone-" + i, kind: "plugin", reason: "discontinued" }));
    expect(matchingRetired(many, [], "gone")).toHaveLength(5);
    expect(matchingRetired(many, [], "gone", 2).map((entry) => entry.id)).toEqual(["gone-0", "gone-1"]);
  });

  test("an older service without a retired list names nothing", () => {
    expect(matchingRetired(undefined, [], "release-watch")).toEqual([]);
  });

  test("offersItem matches id and kind", () => {
    expect(offersItem([plugin("feed-watch")], "feed-watch", "plugin")).toBe(true);
    expect(offersItem([plugin("feed-watch")], "feed-watch", "skill")).toBe(false);
    expect(offersItem([plugin("feed-watch", "template")], "feed-watch", "plugin")).toBe(true);
    expect(offersItem([], "feed-watch", "plugin")).toBe(false);
  });
});

describe("dashboard plugin_updates hint", () => {
  test("is worded, guarded against an empty list and links to the Installed tab", () => {
    expect(DASHBOARD).toContain('case "plugin_updates":');
    expect(DASHBOARD).toContain('t("dash.hint.plugin_updates", { n: hint.count, plugins: hint.pluginIds.join(t("common.listSep")) })');
    expect(DASHBOARD).toContain('navigate("extensions", "installed")');
    expect(DASHBOARD).toContain('hint.code !== "plugin_updates" || (hint.pluginIds.length > 0 && hint.count > 0)');
  });

  test("copy in both languages", () => {
    expect(ZH["dash.hint.plugin_updates"]).toBe("{n} 个已安装插件有可用更新：{plugins}。");
    expect(ZH["dash.hint.plugin_updatesCta"]).toBe("查看已安装");
    expect(EN["dash.hint.plugin_updates"]).toBe("{n} installed plugin has an update available: {plugins}.|{n} installed plugins have updates available: {plugins}.");
    expect(EN["dash.hint.plugin_updatesCta"]).toBe("Review installed");
  });
});

describe("store retired guidance", () => {
  test("renders through the helper, the existing reason text and a replacement button, with no raw HTML or inline style", () => {
    expect(MARKET).toContain("matchingRetired(store?.retired, store?.items ?? [], query)");
    expect(MARKET).toContain("retirementText(entry)");
    expect(MARKET).toContain('<Notice tone="info">');
    expect(MARKET).toContain('query = target; category = "all";');
    expect(MARKET).toContain('t("market.retiredView", { id: target })');
    expect(MARKET).not.toContain("{@html");
    expect(MARKET).not.toMatch(/\sstyle=/);
    expect(MARKET).not.toMatch(/\sstyle:[a-z-]+=/);
  });

  test("copy in both languages", () => {
    for (const key of ["market.retiredTitle", "market.retiredView"]) {
      expect(ZH[key]).toBeTruthy();
      expect(EN[key]).toBeTruthy();
    }
    expect(EN["market.retiredView"]).toBe("View {id}");
    expect(ZH["market.retiredView"]).toBe("查看 {id}");
  });
});

describe("i18n files", () => {
  test("zh-CN and EN keys match and no copy has a middle dot", () => {
    expect(Object.keys(ZH).sort()).toEqual(Object.keys(EN).sort());
    for (const source of [DASH_I18N, EXT_I18N]) expect(source).not.toContain(MIDDLE_DOT);
    for (const key of ["dash.hint.plugin_updates", "dash.hint.plugin_updatesCta", "market.retiredTitle", "market.retiredView"]) {
      expect(ZH[key]).not.toContain(MIDDLE_DOT);
      expect(EN[key]).not.toContain(MIDDLE_DOT);
    }
  });
});
