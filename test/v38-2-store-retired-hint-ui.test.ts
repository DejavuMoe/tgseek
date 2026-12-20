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
import { clipChainShows, trapsFixed, type ClipStep, type ClipStyle, type FloatBox } from "../web-admin/src/lib/float";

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

describe("a Select anchor in a fixed drawer is clipped only by what contains it", () => {
  const rect = (top: number, bottom: number, left = 0, right = 1440): FloatBox => ({ top, bottom, left, right, width: right - left, height: bottom - top });
  const VIEW = rect(0, 900);
  const plain: ClipStyle = { position: "static", overflowX: "visible", overflowY: "visible", display: "block", transform: "none", perspective: "none", filter: "none" };
  const step = (style: Partial<ClipStyle>, box: FloatBox): ClipStep => ({ style: { ...plain, ...style }, rect: () => box });
  // KbSourceDrawer: the trigger sits in .drawer-body (scrolls) in .drawer (fixed), mounted in .workspace-body and .split.
  const drawerBody = step({ overflowX: "auto", overflowY: "auto" }, rect(60, 820, 1000, 1432));
  const drawer = step({ position: "fixed", overflowX: "hidden", overflowY: "hidden" }, rect(8, 892, 1000, 1432));
  const workspaceBody = step({ overflowX: "auto", overflowY: "auto" }, rect(243.5, 900, 300, 1440));
  const split = step({ overflowX: "hidden", overflowY: "hidden" }, rect(152.5, 900, 240, 1440));
  const chain = [drawerBody, step({}, rect(60, 400, 1000, 1432)), drawer, workspaceBody, split];

  test("a trigger above the panels the drawer is mounted in still shows", () => {
    expect(clipChainShows(rect(118.5, 150.5, 1020, 1400), VIEW, chain)).toBe(true);
    expect(clipChainShows(rect(196.5, 228.5, 1020, 1400), VIEW, chain)).toBe(true);
  });

  test("a trigger scrolled out of the drawer body is hidden", () => {
    expect(clipChainShows(rect(20, 52, 1020, 1400), VIEW, chain)).toBe(false);
    expect(clipChainShows(rect(830, 862, 1020, 1400), VIEW, chain)).toBe(false);
    expect(clipChainShows(rect(118.5, 150.5, 1020, 1400), rect(200, 900), chain)).toBe(false);
  });

  test("an ancestor that traps fixed descendants clips them again", () => {
    const trap = step({ transform: "matrix(1, 0, 0, 1, 10, 0)", overflowX: "hidden", overflowY: "hidden" }, rect(300, 900));
    expect(clipChainShows(rect(118.5, 150.5), VIEW, [drawerBody, drawer, trap])).toBe(false);
    expect(trapsFixed({ ...plain, contain: "paint" })).toBe(true);
    expect(trapsFixed({ ...plain, willChange: "transform" })).toBe(true);
    expect(trapsFixed({ ...plain, backdropFilter: "blur(4px)" })).toBe(true);
    expect(trapsFixed({ ...plain, willChange: "opacity", contain: "none", backdropFilter: "none" })).toBe(false);
    // A fixed trigger of its own escapes an ordinary clipping parent too.
    expect(clipChainShows(rect(118.5, 150.5), VIEW, [workspaceBody], "fixed")).toBe(true);
  });

  test("an element with display: contents clips nothing", () => {
    const contents = step({ display: "contents", overflowX: "hidden", overflowY: "hidden" }, rect(0, 0, 0, 0));
    expect(clipChainShows(rect(118.5, 150.5), VIEW, [contents])).toBe(true);
  });

  test("a clip-path clips on both axes; clip-path: none clips nothing", () => {
    const clipped = step({ clipPath: "inset(0px)" }, rect(300, 400, 0, 1440));
    expect(clipChainShows(rect(118.5, 150.5), VIEW, [clipped])).toBe(false);
    const sideways = step({ clipPath: "circle(50%)" }, rect(0, 900, 1500, 1600));
    expect(clipChainShows(rect(118.5, 150.5, 0, 200), VIEW, [sideways])).toBe(false);
    const around = step({ clipPath: "inset(0px)" }, rect(100, 200, 0, 1440));
    expect(clipChainShows(rect(118.5, 150.5), VIEW, [around])).toBe(true);
    const off = step({ clipPath: "none" }, rect(300, 400));
    expect(clipChainShows(rect(118.5, 150.5), VIEW, [off])).toBe(true);
  });

  test("a rectangle that is not finite never shows", () => {
    const ok = rect(118.5, 150.5);
    expect(clipChainShows({ ...ok, top: Number.NaN }, VIEW, [])).toBe(false);
    expect(clipChainShows({ ...ok, right: Number.POSITIVE_INFINITY }, VIEW, [])).toBe(false);
    expect(clipChainShows(ok, { ...VIEW, bottom: Number.NaN }, [])).toBe(false);
    expect(clipChainShows(ok, { ...VIEW, left: Number.NEGATIVE_INFINITY }, [])).toBe(false);
    const nanClip = step({ overflowX: "hidden", overflowY: "hidden" }, { ...rect(0, 900), top: Number.NaN });
    expect(clipChainShows(ok, VIEW, [nanClip])).toBe(false);
    const infClip = step({ overflowY: "auto" }, { ...rect(0, 900), bottom: Number.POSITIVE_INFINITY });
    expect(clipChainShows(ok, VIEW, [infClip])).toBe(false);
    // An ancestor that clips nothing is never measured, so its rectangle does not matter.
    expect(clipChainShows(ok, VIEW, [step({}, { ...rect(0, 900), top: Number.NaN })])).toBe(true);
  });

  test("an absolute box skips static clipping wrappers up to its positioned containing block", () => {
    const absolute = step({ position: "absolute" }, rect(100, 200));
    const wrapper = step({ overflowX: "hidden", overflowY: "hidden" }, rect(500, 600));
    const positioned = step({ position: "relative", overflowX: "hidden", overflowY: "hidden" }, rect(100, 400));
    expect(clipChainShows(rect(118.5, 150.5), VIEW, [absolute, wrapper, positioned])).toBe(true);
    const tight = step({ position: "relative", overflowX: "hidden", overflowY: "hidden" }, rect(300, 400));
    expect(clipChainShows(rect(118.5, 150.5), VIEW, [absolute, wrapper, tight])).toBe(false);
    // Only the axis that clips counts.
    const yOnly = step({ overflowY: "auto" }, rect(100, 200, 2000, 2100));
    expect(clipChainShows(rect(118.5, 150.5), VIEW, [yOnly])).toBe(true);
  });
});
