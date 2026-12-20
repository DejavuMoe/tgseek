import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectHealthHints, describeHint, dismissHint, healthHints, hintId, isHintId, restoreHint } from "../src/features/health";
import { handleOnboardingApi } from "../src/web-admin/onboarding-routes";
import { MarketplaceService } from "../src/plugins/marketplace";
import { RetirementRegistry } from "../src/plugins/retired";
import { createContextInspectTool } from "../src/tools/inspect";
import { sysStatus } from "../src/tools/system";
import { createToolExecutor } from "../src/tools";
import { freshRepos, makePort, makeServices, OWNER_DM, silentLog, toolCtx } from "./helpers";
import { manifestOf, pluginPackage, sha256Of } from "./plugin-bundles";

const CORE = "0.6.38";
const OFFICIAL = "https://raw.githubusercontent.com/DejavuMoe/tgseek-plugins/master/marketplace.json";
const COMMUNITY = "https://community.example/marketplace.json";
const dirs: string[] = [];
const reposList: ReturnType<typeof freshRepos>[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  while (reposList.length) reposList.pop()!.db.close();
});

function item(id: string, version: string, over: Record<string, unknown> = {}) {
  const pkg = pluginPackage({ id, version, minCoreVersion: (over.minCoreVersion as string | undefined) ?? "0.4.0", kind: (over.kind as "plugin" | "template" | undefined) ?? "plugin" });
  const { entry: _entry, ...fields } = pkg.manifest;
  return {
    ...fields,
    manifestUrl: `https://packages.example/${id}/plugin.json`,
    sha256: sha256Of(JSON.stringify(pkg.manifest)),
    bundleUrl: `https://packages.example/${id}/${pkg.sha256}.mjs`,
    bundleSha256: pkg.sha256,
    ...over,
  };
}

function skill(id: string) {
  return {
    id, kind: "skill", schemaVersion: 2, version: "9.0.0", minCoreVersion: "0.4.0", risk: "safe", category: "productivity",
    name: id, description: id, author: "tests", skillUrl: `https://packages.example/skills/${id}.md`, skillSha256: "a".repeat(64),
  };
}

function world(indexes: Record<string, unknown[]>, installed: Array<{ id: string; version?: string; sourceId?: string | null }> = []) {
  const repos = freshRepos();
  reposList.push(repos);
  const dataDir = mkdtempSync(join(tmpdir(), "tgseek-v38-1-"));
  dirs.push(dataDir);
  const calls: string[] = [];
  const settings = [{ id: "official", name: "Official", url: OFFICIAL, builtin: true, enabled: true },
    { id: "community", name: "Community", url: COMMUNITY, builtin: false, enabled: true }];
  repos.settings.set("marketplace.sources", JSON.stringify(settings));
  const http = {
    assertPublicDestination: async () => undefined,
    getBytes: async ({ url }: { url: string }) => {
      calls.push(url);
      const source = url === OFFICIAL ? "official" : "community";
      return { ok: true, status: 200, bytes: new TextEncoder().encode(JSON.stringify({ schemaVersion: 2, id: source, name: source, items: indexes[source] ?? [] })) };
    },
  } as unknown as ConstructorParameters<typeof MarketplaceService>[1];
  const live = installed.map((plugin) => ({ id: plugin.id, version: plugin.version, installed: { sourceId: plugin.sourceId ?? "official" } }));
  const engine = {
    list: () => live,
    preview: () => ({ compatible: true }),
  } as unknown as ConstructorParameters<typeof MarketplaceService>[2];
  const marketplace = new MarketplaceService(repos.settings, http, engine, silentLog, { coreVersion: CORE, retirements: new RetirementRegistry([]) });
  return { repos, marketplace, calls, live, engine };
}

describe("v0.6.38 marketplace update hints", () => {
  test("lists cloned retirements and exposes merged catalog retirement metadata", async () => {
    const builtin = [{ id: "builtin-demo", kind: "plugin" as const, reason: "discontinued" as const }];
    const registry = new RetirementRegistry(builtin);
    registry.setOnline([{ id: "builtin-demo", kind: "plugin", reason: "merged", replacedBy: "replacement" }, { id: "online-demo", kind: "skill", reason: "builtin" }]);
    const listed = registry.list();
    expect(listed).toEqual([{ id: "builtin-demo", kind: "plugin", reason: "merged", replacedBy: "replacement" }, { id: "online-demo", kind: "skill", reason: "builtin" }]);
    listed[0]!.reason = "discontinued";
    expect(registry.list()[0]!.reason).toBe("merged");

    const w = world({ official: [item("online-demo", "1.0.0")] });
    const market = new MarketplaceService(w.repos.settings, {
      assertPublicDestination: async () => undefined,
      getBytes: async () => ({ ok: true, status: 200, bytes: new TextEncoder().encode(JSON.stringify({ schemaVersion: 2, id: "official", name: "Official", items: [], retired: [{ id: "online-demo", kind: "plugin" }] })) }),
    } as unknown as ConstructorParameters<typeof MarketplaceService>[1], w.engine, silentLog, { coreVersion: CORE, retirements: new RetirementRegistry(builtin) });
    const catalog = await market.fetchCatalog({ force: true });
    expect(catalog.retired).toEqual([{ id: "online-demo", kind: "plugin", reason: "discontinued" }, { id: "builtin-demo", kind: "plugin", reason: "discontinued" }]);
  });

  test("scans only warm enabled caches, filters incompatible entries, and deduplicates highest versions", async () => {
    const w = world({
      official: [item("zeta", "1.5.0"), item("alpha", "2.0.0"), item("old", "3.0.0"), item("retired-one", "9.0.0"), item("incompatible", "2.0.0", { minCoreVersion: "99.0.0" }), item("template", "4.0.0", { kind: "template" }), skill("skill-one")],
      community: [item("zeta", "2.0.0"), item("disabled", "9.0.0")],
    }, [{ id: "zeta", version: "1.0.0" }, { id: "alpha", version: "1.0.0" }, { id: "old", version: "3.0.0" }, { id: "retired-one", version: "1.0.0" }, { id: "incompatible", version: "1.0.0" }]);
    expect(w.marketplace.cachedPluginUpdates()).toEqual([]);
    expect(w.calls).toEqual([]);
    await w.marketplace.fetchCatalog({ force: true });
    w.marketplace.retirements.setOnline([{ id: "retired-one", kind: "plugin", reason: "discontinued" }]);
    expect(w.marketplace.cachedItems().map((x) => x.id)).toContain("alpha");
    expect(w.marketplace.cachedPluginUpdates()).toEqual([
      { id: "alpha", installedVersion: "1.0.0", latestVersion: "2.0.0" },
      { id: "zeta", installedVersion: "1.0.0", latestVersion: "2.0.0" },
    ]);
    const callsAfterWarmCache = [...w.calls];
    w.repos.settings.set("marketplace.sources", JSON.stringify([
      { id: "official", name: "Official", url: OFFICIAL, builtin: true, enabled: true },
      { id: "community", name: "Community", url: COMMUNITY, builtin: false, enabled: false },
    ]));
    expect(w.marketplace.cachedPluginUpdates()).toEqual([{ id: "alpha", installedVersion: "1.0.0", latestVersion: "2.0.0" }, { id: "zeta", installedVersion: "1.0.0", latestVersion: "1.5.0" }]);
    expect(w.calls).toEqual(callsAfterWarmCache);
    w.repos.settings.set("marketplace.sources", JSON.stringify([
      { id: "official", name: "Official", url: OFFICIAL, builtin: true, enabled: true },
      { id: "community", name: "Community", url: COMMUNITY, builtin: false, enabled: true },
    ]));
    w.live.splice(0, 1);
    expect(w.marketplace.cachedPluginUpdates().map((u) => u.id)).toEqual(["alpha"]);
    w.live.push({ id: "alpha", version: "2.0.0", installed: { sourceId: "official" } });
    expect(w.marketplace.cachedPluginUpdates()).toEqual([]);
  });

  test("health, onboarding, sys_status, and context_inspect carry a stable plugin update hint", async () => {
    const repos = freshRepos();
    reposList.push(repos);
    const ids = () => [" zeta ", "alpha", "alpha", ""];
    const deps = { repos, pluginUpdates: ids };
    expect(healthHints(deps)).toContainEqual({ code: "plugin_updates", count: 2, pluginIds: ["alpha", "zeta"] });
    const hint = healthHints(deps).find((entry) => entry.code === "plugin_updates")!;
    expect(hintId(hint)).toBe("plugin_updates");
    expect(isHintId("plugin_updates")).toBe(true);
    expect(isHintId("plugin_updates:extra")).toBe(false);
    expect(describeHint(hint)).toContain("alpha, zeta");
    expect(dismissHint(repos.settings, "plugin_updates")).toBe(true);
    expect(collectHealthHints(deps)).toMatchObject({ hints: [], dismissedCount: 1, dismissedIds: ["plugin_updates"] });
    expect(restoreHint(repos.settings, "plugin_updates")).toBe(true);
    expect(collectHealthHints(deps).hints[0]).toMatchObject({ code: "plugin_updates", id: "plugin_updates" });
    expect(healthHints({ repos, pluginUpdates: () => [] }).some((entry) => entry.code === "plugin_updates")).toBe(false);

    const onboarding = await handleOnboardingApi(new Request("http://localhost/api/onboarding"), new URL("http://localhost/api/onboarding"), { repos, pluginUpdates: ids });
    const onboardingBody = await onboarding!.json();
    expect(onboardingBody).toMatchObject({ hints: [{ code: "plugin_updates", count: 2, pluginIds: ["alpha", "zeta"] }] });

    const { port } = makePort(repos);
    const executor = createToolExecutor(silentLog);
    executor.register(createContextInspectTool({ executor, skills: { activeFor: () => [] }, sandbox: () => ({ available: false, isOwner: false, networkAllowed: false, timeoutMaxSec: 0, mountEnabled: false, limits: { maxProcs: 0, maxCpuSec: 0, maxMemMiB: 0 } }) }));
    const services = makeServices(repos, port, { tools: executor, pluginUpdates: ids, llm: { cooldowns: () => [], keyCooldowns: () => [] } as never });
    const ctx = toolCtx(services, { scopeKey: OWNER_DM });
    const status = await sysStatus.execute(sysStatus.schema.parse({}), ctx);
    expect((status as { hints: string[] }).hints).toContain("2 installed plugin(s) have updates available (alpha, zeta). Review and upgrade them under Extensions → Installed in the console.");
    const inspect = await executor.specs().find((spec) => spec.name === "context_inspect")!.execute({ section: "system" }, ctx) as { system: { healthHintCount: number } };
    expect(inspect.system.healthHintCount).toBeGreaterThanOrEqual(1);
  });
});
