/**
 * Deprecated marketplace items (PL-6): an index may mark an item `deprecated`
 * and name its successor in `replacedBy`. Both fields are advisory: garbage in
 * them is dropped without hiding the item, and an installed plugin's notice
 * comes from the cached index of the source it was installed from first.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelDriverRegistry } from "../src/channels/drivers";
import { ChannelRegistry } from "../src/channels/registry";
import type { AppConfig } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import { createKernel } from "../src/kernel";
import { PlaybookRegistry } from "../src/playbooks";
import { createPluginManager, MarketplaceService, PluginEngine, registerHostVirtualModules } from "../src/plugins";
import { parseMarketplaceIndex } from "../src/plugins/marketplace";
import { RetirementRegistry } from "../src/plugins/retired";
import { SecretsVault } from "../src/secrets/vault";
import { ToolExecutor } from "../src/tools/executor";
import { TaskTracker } from "../src/util/tasks";
import { freshRepos, silentLog, TEST_KEY } from "./helpers";
import { pluginPackage, sha256Of } from "./plugin-bundles";

registerHostVirtualModules();

const disposers: Array<() => unknown> = [];
afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
});

const OFFICIAL = "https://raw.githubusercontent.com/DejavuMoe/tgseek-plugins/master/";
const COMMUNITY = "https://plugins.example.com/";

/** An index entry of a plugin, the way `scripts/build-plugins.ts` writes it. */
function item(id: string, over: Record<string, unknown> = {}, base = OFFICIAL): Record<string, unknown> {
  const pkg = pluginPackage({ id });
  const { entry: _entry, ...fields } = pkg.manifest;
  return {
    ...fields, manifestUrl: `${base}plugins/${id}/plugin.json`, sha256: sha256Of(JSON.stringify(pkg.manifest)),
    bundleUrl: `${base}dist/${id}/${pkg.sha256}.mjs`, bundleSha256: pkg.sha256, ...over,
  };
}

const skillItem = (id: string, over: Record<string, unknown> = {}) => ({
  id, kind: "skill", schemaVersion: 2, name: id, description: `Skill ${id}.`, version: "1.0.0", minCoreVersion: "0.4.0",
  risk: "safe", category: "productivity", author: "tests", skillUrl: `${OFFICIAL}skills/${id}/SKILL.md`, skillSha256: "a".repeat(64), ...over,
});

const index = (items: unknown[]) => ({ schemaVersion: 2, id: "source", name: "Source", items });

function world() {
  const dataDir = mkdtempSync(join(tmpdir(), "tgseek-deprecated-"));
  const repos = freshRepos();
  disposers.push(() => rmSync(dataDir, { recursive: true, force: true }), () => repos.db.close());
  const served = new Map<string, string>();
  const http = new ReadOnlyHttpClient({
    lookup: async () => ["93.184.216.34"],
    fetchImpl: (async (url: URL) => {
      const body = served.get(url.href);
      return body === undefined ? new Response(null, { status: 404 }) : new Response(body);
    }) as unknown as typeof fetch,
  });
  const channels = new ChannelRegistry(silentLog);
  const channelDrivers = new ChannelDriverRegistry(channels, repos.channels, {}, silentLog);
  const manager = createPluginManager(createKernel({
    repos, playbooks: new PlaybookRegistry(), http, channels, channelDrivers, log: silentLog, tasks: new TaskTracker(), tools: new ToolExecutor([], silentLog),
    secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }), appConfig: { timeZone: "UTC" } as AppConfig,
  }, silentLog), silentLog);
  disposers.push(async () => { await manager.disposeAll(); await channelDrivers.stopAll(); });
  const engine = new PluginEngine({ dataDir, manager, repos, log: silentLog, coreVersion: "0.6.4" });
  // No retired items, so the official index lists exactly what a test publishes.
  const marketplace = new MarketplaceService(repos.settings, http, engine, silentLog, { coreVersion: "0.6.4", retirements: new RetirementRegistry([]) });
  const publish = (base: string, items: unknown[]) => served.set(`${base}marketplace.json`, JSON.stringify(index(items)));
  return { repos, marketplace, publish };
}

const installedFrom = (id: string, sourceId: string | null) => ({ id, installed: { sourceId } });

describe("parsing deprecated items", () => {
  test("deprecated and replacedBy are kept when well-formed", () => {
    const parsed = parseMarketplaceIndex(index([
      item("old-watch", { deprecated: true, replacedBy: "new-watch" }),
      item("plain"),
      item("kept", { deprecated: false }),
      skillItem("old-skill", { deprecated: true, replacedBy: "new-skill" }),
    ]));
    expect(parsed.skipped).toBe(0);
    expect(parsed.items.map((entry) => [entry.id, entry.deprecated, entry.replacedBy])).toEqual([
      ["old-watch", true, "new-watch"],
      ["plain", undefined, undefined],
      ["kept", false, undefined],
      ["old-skill", true, "new-skill"],
    ]);
  });

  test("garbage in either field is dropped without hiding the item", () => {
    const garbage: Array<Record<string, unknown>> = [
      { deprecated: "yes", replacedBy: "Bad Id!" },
      { deprecated: 1, replacedBy: 42 },
      { deprecated: null, replacedBy: null },
      { deprecated: { nested: true }, replacedBy: ["new-watch"] },
      { deprecated: true, replacedBy: `x${"a".repeat(64)}` },
      { deprecated: true, replacedBy: "-leading-dash" },
      { deprecated: true, replacedBy: "" },
    ];
    const parsed = parseMarketplaceIndex(index(garbage.map((fields, i) => item(`demo-${i}`, fields))));
    expect(parsed.skipped).toBe(0);
    expect(parsed.items).toHaveLength(garbage.length);
    expect(parsed.items.map((entry) => [entry.deprecated, entry.replacedBy])).toEqual([
      [undefined, undefined],
      [undefined, undefined],
      [undefined, undefined],
      [undefined, undefined],
      [true, undefined],
      [true, undefined],
      [true, undefined],
    ]);
    // The rest of the entry is still checked as strictly as before.
    expect(parseMarketplaceIndex(index([item("bad-digest", { deprecated: true, bundleSha256: "abc" })]))).toMatchObject({ items: [], skipped: 1 });
  });
});

describe("MarketplaceService.deprecationFor", () => {
  test("is null before any index was loaded and for a plugin that is not installed", async () => {
    const w = world();
    w.publish(OFFICIAL, [item("old-watch", { deprecated: true, replacedBy: "new-watch" })]);
    expect(w.marketplace.deprecationFor(installedFrom("old-watch", "official"))).toBeNull();
    await w.marketplace.fetchCatalog();
    expect(w.marketplace.deprecationFor({ id: "old-watch", installed: null })).toBeNull();
    expect(w.marketplace.deprecationFor({ id: "old-watch" })).toBeNull();
    expect(w.marketplace.deprecationFor(installedFrom("old-watch", "official"))).toEqual({ replacedBy: "new-watch" });
  });

  test("names the successor when there is one, null as successor when there is none, and nothing for a current item", async () => {
    const w = world();
    w.publish(OFFICIAL, [
      item("old-watch", { deprecated: true, replacedBy: "new-watch" }),
      item("orphan", { deprecated: true }),
      item("current"),
      item("kept", { deprecated: false, replacedBy: "ignored" }),
      item("odd", { deprecated: "yes", replacedBy: "new-watch" }),
      skillItem("skill-twin", { deprecated: true, replacedBy: "x" }),
    ]);
    const catalog = await w.marketplace.fetchCatalog();
    // The catalog carries the fields to the console.
    expect(catalog.items.find((entry) => entry.id === "old-watch")).toMatchObject({ deprecated: true, replacedBy: "new-watch", installable: true });

    expect(w.marketplace.deprecationFor(installedFrom("old-watch", "official"))).toEqual({ replacedBy: "new-watch" });
    expect(w.marketplace.deprecationFor(installedFrom("orphan", "official"))).toEqual({ replacedBy: null });
    expect(w.marketplace.deprecationFor(installedFrom("current", "official"))).toBeNull();
    expect(w.marketplace.deprecationFor(installedFrom("kept", "official"))).toBeNull();
    expect(w.marketplace.deprecationFor(installedFrom("odd", "official"))).toBeNull();
    // An uploaded plugin is matched against the indexes too.
    expect(w.marketplace.deprecationFor(installedFrom("old-watch", null))).toEqual({ replacedBy: "new-watch" });
    // A plugin that no index lists, and a skill pack that shares a plugin's id, say nothing.
    expect(w.marketplace.deprecationFor(installedFrom("unknown", "official"))).toBeNull();
    expect(w.marketplace.deprecationFor(installedFrom("skill-twin", "official"))).toBeNull();
  });

  test("the source a plugin came from speaks first; another source's opinion does not override it", async () => {
    const w = world();
    const sources = await w.marketplace.addSource("Community", `${COMMUNITY}marketplace.json`);
    const community = sources[1]!.id;
    w.publish(OFFICIAL, [item("shared", { deprecated: true, replacedBy: "official-next" }), item("only-official")]);
    w.publish(COMMUNITY, [item("shared", {}, COMMUNITY), item("only-official", { deprecated: true, replacedBy: "community-next" }, COMMUNITY)]);
    await w.marketplace.fetchCatalog();

    // Installed from the community source, which still maintains it.
    expect(w.marketplace.deprecationFor(installedFrom("shared", community))).toBeNull();
    // Installed from the official source, which deprecated it.
    expect(w.marketplace.deprecationFor(installedFrom("shared", "official"))).toEqual({ replacedBy: "official-next" });
    // The official source still maintains this one; the community's notice does not apply to it.
    expect(w.marketplace.deprecationFor(installedFrom("only-official", "official"))).toBeNull();
    expect(w.marketplace.deprecationFor(installedFrom("only-official", community))).toEqual({ replacedBy: "community-next" });
    // A source that is gone or unknown: the enabled sources are asked in their order.
    expect(w.marketplace.deprecationFor(installedFrom("shared", "source-removed"))).toEqual({ replacedBy: "official-next" });
  });

  test("a disabled source is not asked", async () => {
    const w = world();
    const sources = await w.marketplace.addSource("Community", `${COMMUNITY}marketplace.json`);
    const community = sources[1]!.id;
    w.publish(OFFICIAL, [item("shared")]);
    w.publish(COMMUNITY, [item("shared", { deprecated: true, replacedBy: "next" }, COMMUNITY), item("community-only", { deprecated: true }, COMMUNITY)]);
    await w.marketplace.fetchCatalog();
    expect(w.marketplace.deprecationFor(installedFrom("community-only", community))).toEqual({ replacedBy: null });

    w.marketplace.setSourceEnabled(community, false);
    expect(w.marketplace.deprecationFor(installedFrom("shared", community))).toBeNull();
    expect(w.marketplace.deprecationFor(installedFrom("community-only", community))).toBeNull();
  });
});
