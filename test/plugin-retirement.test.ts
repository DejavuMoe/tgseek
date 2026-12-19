/**
 * Retired marketplace items: which installed plugins and
 * skills are flagged, how the official index extends the compiled-in list,
 * how the catalog and the installer treat retired items, and the `retired`
 * field of the Web Admin plugin and skill lists. Operator-added sources can
 * never retire anything.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelDriverRegistry } from "../src/channels/drivers";
import { ChannelRegistry } from "../src/channels/registry";
import type { AppConfig } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import type { Repos } from "../src/db/repo";
import { createKernel } from "../src/kernel";
import { PlaybookRegistry } from "../src/playbooks";
import { createPluginManager, MarketplaceService, OFFICIAL_SOURCE, PluginEngine, PluginOperationError, registerHostVirtualModules } from "../src/plugins";
import { parseMarketplaceIndex } from "../src/plugins/marketplace";
import { permissionsHash, type PermissionGrant } from "../src/plugins/permissions";
import { BUILTIN_RETIREMENTS, MAX_RETIREMENTS, parseRetirements, RetirementRegistry, type RetirementNotice } from "../src/plugins/retired";
import { SecretsVault } from "../src/secrets/vault";
import { SkillManager } from "../src/skills/manager";
import { ToolExecutor } from "../src/tools/executor";
import { TaskTracker } from "../src/util/tasks";
import { WebAdminServer, type WebAdminDeps } from "../src/web-admin";
import type { MarketplaceResponse } from "../web-admin/src/lib/types";
import { freshRepos, silentLog, TEST_KEY, TEST_KEYS } from "./helpers";
import { pluginPackage, sha256Of, type TestPackage } from "./plugin-bundles";

registerHostVirtualModules();

const disposers: Array<() => unknown> = [];
afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
});

const ROOT = "https://raw.githubusercontent.com/DejavuMoe/tgseek-plugins/master/";
const COMMUNITY = "https://plugins.example.com/";
const CORE_VERSION = "0.4.0";
const RETIRED_PLUGINS = ["chat-notes", "web-toolkit"];
const RETIRED_SKILLS = ["code-review", "daily-briefing", "log-triage", "tech-translator"];
const DISCONTINUED: RetirementNotice = { reason: "discontinued" };

/** Where an official skill pack was installed from. */
const officialSkillUrl = (id: string, ref = "master") => `https://raw.githubusercontent.com/DejavuMoe/tgseek-plugins/${ref}/skills/${id}/SKILL.md`;
const skillText = (id: string) => `---\nname: ${id}\ndescription: The ${id} skill for tests.\n---\n\nFollow the ${id} steps.\n`;
/** Approves exactly the permissions a package asks for. */
const approvalFor = (pkg: TestPackage) => ({ approved: true, permissionsHash: permissionsHash(pkg.manifest as unknown as PermissionGrant) });

/** Status and code of a refused marketplace operation. */
async function refusal(work: Promise<unknown>): Promise<[number, string]> {
  const err = await work.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(PluginOperationError);
  const { status, code } = err as PluginOperationError;
  return [status, code];
}

function world() {
  const dataDir = mkdtempSync(join(tmpdir(), "tgseek-retired-"));
  const repos = freshRepos();
  disposers.push(() => rmSync(dataDir, { recursive: true, force: true }), () => repos.db.close());
  const served = new Map<string, TestPackage["bundle"] | string>();
  const calls: string[] = [];
  const http = new ReadOnlyHttpClient({
    lookup: async () => ["93.184.216.34"],
    fetchImpl: (async (url: URL) => {
      calls.push(url.href);
      const body = served.get(url.href);
      return body === undefined ? new Response(null, { status: 404 }) : new Response(body);
    }) as unknown as typeof fetch,
  });
  const playbooks = new PlaybookRegistry();
  const channels = new ChannelRegistry(silentLog);
  const channelDrivers = new ChannelDriverRegistry(channels, repos.channels, {}, silentLog);
  const manager = createPluginManager(createKernel({
    repos, playbooks, http, channels, channelDrivers, log: silentLog, tasks: new TaskTracker(), tools: new ToolExecutor([], silentLog),
    secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }), appConfig: { timeZone: "UTC" } as AppConfig,
  }, silentLog), silentLog);
  disposers.push(async () => { await manager.disposeAll(); await channelDrivers.stopAll(); });
  const engine = new PluginEngine({ dataDir, manager, repos, log: silentLog, coreVersion: CORE_VERSION });
  const skills = new SkillManager({ repo: repos.skills, dataDir, log: silentLog });
  const marketplace = new MarketplaceService(repos.settings, http, engine, silentLog, { skills, coreVersion: CORE_VERSION });

  /** Serves a plugin package the way the plugin repository lays it out and returns its index entry. */
  const plugin = (base: string, pkg: TestPackage) => {
    const id = String(pkg.manifest.id);
    const manifestText = JSON.stringify(pkg.manifest);
    const manifestUrl = `${base}plugins/${id}/plugin.json`;
    const bundleUrl = `${base}dist/${id}/${pkg.sha256}.mjs`;
    served.set(manifestUrl, manifestText);
    served.set(bundleUrl, pkg.bundle);
    const { entry: _entry, ...fields } = pkg.manifest;
    return { ...fields, manifestUrl, sha256: sha256Of(manifestText), bundleUrl, bundleSha256: pkg.sha256 };
  };
  /** Serves a `SKILL.md` pack and returns its index entry. */
  const skill = (base: string, id: string) => {
    const skillUrl = `${base}skills/${id}/SKILL.md`;
    const content = skillText(id);
    served.set(skillUrl, content);
    return {
      id, kind: "skill", schemaVersion: 2, name: id, description: `Skill ${id}.`, version: "1.0.0", minCoreVersion: CORE_VERSION,
      risk: "safe", category: "productivity", author: "tests", skillUrl, skillSha256: sha256Of(content),
    };
  };
  /** Publishes `<base>marketplace.json`. */
  const index = (base: string, items: unknown[], extra: Record<string, unknown> = {}) => {
    served.set(`${base}marketplace.json`, JSON.stringify({ schemaVersion: 2, id: "source", name: "Source", items, ...extra }));
  };
  return { dataDir, repos, served, calls, engine, skills, marketplace, plugin, skill, index };
}

describe("RetirementRegistry", () => {
  test("the compiled-in list retires the dropped official plugins and skill packs, by kind", () => {
    expect(BUILTIN_RETIREMENTS.map(({ kind, id }) => `${kind}:${id}`).sort()).toEqual([
      "plugin:release-watch", "plugin:rss-watch", ...RETIRED_PLUGINS.map((id) => `plugin:${id}`), ...RETIRED_SKILLS.map((id) => `skill:${id}`),
    ].sort());
    // Every compiled-in entry is one the online parser would accept too.
    expect(parseRetirements(BUILTIN_RETIREMENTS)).toEqual([...BUILTIN_RETIREMENTS]);

    const registry = new RetirementRegistry();
    for (const id of ["release-watch", "rss-watch"]) {
      expect(registry.forPlugin({ id, installed: { sourceId: "official" } })).toEqual({ reason: "merged", replacedBy: "feed-watch" });
    }
    for (const id of RETIRED_PLUGINS) expect(registry.isRetired("plugin", id)).toBe(true);
    for (const id of RETIRED_SKILLS) expect(registry.isRetired("skill", id)).toBe(true);
    // The kind is part of the key.
    expect(registry.isRetired("skill", "chat-notes")).toBe(false);
    expect(registry.isRetired("plugin", "code-review")).toBe(false);
    expect(registry.isRetired("plugin", "github-watch")).toBe(false);
    // A registry built with another list knows only that list.
    expect(new RetirementRegistry([]).isRetired("plugin", "chat-notes")).toBe(false);
  });

  test("forPlugin flags copies from the official marketplace only, never an upload, another source's plugin or one that is not installed", () => {
    const registry = new RetirementRegistry();
    for (const id of RETIRED_PLUGINS) {
      // Installed from the official marketplace before it was retired.
      expect(registry.forPlugin({ id, installed: { sourceId: "official" } })).toStrictEqual(DISCONTINUED);
      // Uploaded by hand or installed from two URLs: the operator's own build (the SDK guide's example is called `chat-notes`).
      expect(registry.forPlugin({ id, installed: { sourceId: null } })).toBeNull();
      // Someone else's plugin under the same id.
      expect(registry.forPlugin({ id, installed: { sourceId: "source-0123456789ab" } })).toBeNull();
      // Not installed (a compiled-in plugin or a catalog entry).
      expect(registry.forPlugin({ id, installed: null })).toBeNull();
    }
    expect(registry.forPlugin({ id: "github-watch", installed: { sourceId: "official" } })).toBeNull();
    // A retired skill id says nothing about a plugin of that name.
    expect(registry.forPlugin({ id: "code-review", installed: { sourceId: "official" } })).toBeNull();
  });

  test("forSkill flags only an official skill pack URL that names the same id", () => {
    const registry = new RetirementRegistry();
    for (const id of RETIRED_SKILLS) {
      expect(registry.forSkill({ id, sourceUrl: officialSkillUrl(id) })).toStrictEqual(DISCONTINUED);
      // Any ref of the official repository counts.
      expect(registry.forSkill({ id, sourceUrl: officialSkillUrl(id, "v0.5.0") })).toStrictEqual(DISCONTINUED);
    }
    const notFlagged: Array<[string, string | null]> = [
      // Written by hand in the console.
      ["code-review", null],
      ["code-review", ""],
      // Another host, another owner, another repository.
      ["code-review", "https://example.com/DejavuMoe/tgseek-plugins/master/skills/code-review/SKILL.md"],
      ["code-review", "https://raw.githubusercontent.com.evil.test/DejavuMoe/tgseek-plugins/master/skills/code-review/SKILL.md"],
      ["code-review", "https://raw.githubusercontent.com/someone-else/tgseek-plugins/master/skills/code-review/SKILL.md"],
      ["code-review", "https://raw.githubusercontent.com/DejavuMoe/tgseek-skills/master/skills/code-review/SKILL.md"],
      // Not HTTPS, or not exactly the SKILL.md of the pack.
      ["code-review", "http://raw.githubusercontent.com/DejavuMoe/tgseek-plugins/master/skills/code-review/SKILL.md"],
      ["code-review", `${officialSkillUrl("code-review")}?ref=x`],
      ["code-review", "https://raw.githubusercontent.com/DejavuMoe/tgseek-plugins/master/extra/skills/code-review/SKILL.md"],
      ["code-review", "https://raw.githubusercontent.com/DejavuMoe/tgseek-plugins/master/skills/code-review/README.md"],
      // The official file of another pack imported under this id, and the other way round.
      ["code-review", officialSkillUrl("log-triage")],
      ["my-review", officialSkillUrl("code-review")],
      // An official pack that is still maintained.
      ["release-notes", officialSkillUrl("release-notes")],
    ];
    for (const [id, sourceUrl] of notFlagged) expect(registry.forSkill({ id, sourceUrl }), `${id} from ${sourceUrl}`).toBeNull();
  });

  test("the online list adds retirements and overrides the built-in reason; replacing it forgets old online entries only", () => {
    const registry = new RetirementRegistry();
    registry.setOnline(parseRetirements([
      { id: "chat-notes", kind: "plugin", reason: "merged", replacedBy: "notes-plus" },
      { id: "rss-watch", kind: "plugin", reason: "builtin" },
      { id: "release-notes", kind: "skill", reason: "merged", replacedBy: "changelog" },
    ]));
    const official = (id: string) => ({ id, installed: { sourceId: "official" } });
    expect(registry.forPlugin(official("chat-notes"))).toStrictEqual({ reason: "merged", replacedBy: "notes-plus" });
    expect(registry.forPlugin(official("rss-watch"))).toStrictEqual({ reason: "builtin" });
    expect(registry.forSkill({ id: "release-notes", sourceUrl: officialSkillUrl("release-notes") })).toStrictEqual({ reason: "merged", replacedBy: "changelog" });
    // Compiled-in entries the online list does not name still apply.
    expect(registry.forPlugin(official("web-toolkit"))).toStrictEqual(DISCONTINUED);
    expect(registry.forSkill({ id: "log-triage", sourceUrl: officialSkillUrl("log-triage") })).toStrictEqual(DISCONTINUED);
    // Operator-added sources stay exempt whatever the online list says.
    expect(registry.forPlugin({ id: "rss-watch", installed: { sourceId: "source-0123456789ab" } })).toBeNull();

    registry.setOnline([]);
    expect(registry.forPlugin(official("rss-watch"))).toEqual({ reason: "merged", replacedBy: "feed-watch" });
    expect(registry.isRetired("skill", "release-notes")).toBe(false);
    expect(registry.forPlugin(official("chat-notes"))).toStrictEqual(DISCONTINUED);
  });

  test("parseRetirements keeps the valid entries and drops malformed ones one by one", () => {
    for (const input of [undefined, null, "chat-notes", 7, { id: "chat-notes", kind: "plugin" }]) expect(parseRetirements(input)).toEqual([]);

    const parsed = parseRetirements([
      { id: "chat-notes", kind: "plugin", reason: "merged", replacedBy: "notes-plus" },
      // No reason, or one this core does not know: still retired, as discontinued.
      { id: "code-review", kind: "skill" },
      { id: "log-triage", kind: "skill", reason: "deprecated" },
      // Unknown fields are dropped, not the entry.
      { id: "rss-watch", kind: "plugin", reason: "builtin", note: "ignored" },
      // Malformed.
      null, 7, "web-toolkit", [], {},
      { kind: "plugin" },
      { id: 42, kind: "plugin" },
      { id: "Bad Id", kind: "plugin" },
      { id: "x", kind: "plugin" },
      { id: "github-watch" },
      { id: "github-watch", kind: "template" },
      { id: "github-watch", kind: "plugin", replacedBy: "Not An Id" },
      { id: "github-watch", kind: "plugin", replacedBy: 7 },
      // The first entry for a kind and id wins; the other kind is another entry.
      { id: "chat-notes", kind: "plugin", reason: "builtin" },
      { id: "chat-notes", kind: "skill", reason: "builtin" },
    ]);
    expect(parsed).toStrictEqual([
      { id: "chat-notes", kind: "plugin", reason: "merged", replacedBy: "notes-plus" },
      { id: "code-review", kind: "skill", reason: "discontinued" },
      { id: "log-triage", kind: "skill", reason: "discontinued" },
      { id: "rss-watch", kind: "plugin", reason: "builtin" },
      { id: "chat-notes", kind: "skill", reason: "builtin" },
    ]);

    // A huge list is cut, not refused.
    const many = Array.from({ length: MAX_RETIREMENTS + 50 }, (_, i) => ({ id: `item-${i}`, kind: "plugin" }));
    expect(parseRetirements(many)).toHaveLength(MAX_RETIREMENTS);

    // The index parser reads the list the same way and never fails on it.
    const base = { schemaVersion: 2, id: "official", name: "Official", items: [] };
    expect(parseMarketplaceIndex({ ...base, retired: "chat-notes" })).toMatchObject({ items: [], retired: [], skipped: 0, legacy: 0 });
    expect(parseMarketplaceIndex(base).retired).toEqual([]);
    expect(parseMarketplaceIndex({ ...base, retired: [{ id: "rss-watch", kind: "plugin" }, { id: "Bad" }] }).retired)
      .toEqual([{ id: "rss-watch", kind: "plugin", reason: "discontinued" }]);
  });

  test("an official skill pack with any valid skill id can be retired", () => {
    // Skill ids follow `skillIdSchema` (up to 64 characters, may start with a digit), which the
    // plugin repository and the marketplace index accept; the official list must be able to name them.
    const long = "incident-postmortem-writer-for-on-call-teams";
    const digit = "2fa-recovery";
    const parsed = parseRetirements([{ id: long, kind: "skill" }, { id: digit, kind: "skill" }]);
    expect(parsed.map((entry) => entry.id)).toEqual([long, digit]);
    const registry = new RetirementRegistry();
    registry.setOnline(parsed);
    expect(registry.forSkill({ id: long, sourceUrl: officialSkillUrl(long) })).toStrictEqual(DISCONTINUED);
    expect(registry.forSkill({ id: digit, sourceUrl: officialSkillUrl(digit) })).toStrictEqual(DISCONTINUED);
  });
});

describe("marketplace", () => {
  test("the catalog hides retired official items and installing one answers 410 ITEM_RETIRED before anything is downloaded", async () => {
    const w = world();
    const live = pluginPackage({ id: "demo" });
    const retiredPlugins = RETIRED_PLUGINS.map((id) => pluginPackage({ id }));
    w.index(ROOT, [
      w.plugin(ROOT, live), ...retiredPlugins.map((pkg) => w.plugin(ROOT, pkg)),
      w.skill(ROOT, "release-notes"), ...RETIRED_SKILLS.map((id) => w.skill(ROOT, id)),
    ]);

    const catalog = await w.marketplace.fetchCatalog({ force: true });
    // Retired entries are neither listed nor counted as broken.
    expect(catalog.sources).toMatchObject([{ id: "official", legacy: 0, skipped: 0 }]);
    expect(catalog.sources[0]!.error).toBeUndefined();
    expect(catalog.items.map(({ id, sourceId }) => `${sourceId}:${id}`)).toEqual(["official:demo", "official:release-notes"]);
    expect(w.calls).toEqual([OFFICIAL_SOURCE.url]);

    for (const pkg of retiredPlugins) {
      const id = String(pkg.manifest.id);
      expect(await refusal(w.marketplace.inspect("official", id))).toEqual([410, "ITEM_RETIRED"]);
      expect(await refusal(w.marketplace.kindOf("official", id))).toEqual([410, "ITEM_RETIRED"]);
      expect(await refusal(w.marketplace.install("official", id, approvalFor(pkg)))).toEqual([410, "ITEM_RETIRED"]);
    }
    for (const id of RETIRED_SKILLS) {
      expect(await refusal(w.marketplace.kindOf("official", id))).toEqual([410, "ITEM_RETIRED"]);
      expect(await refusal(w.marketplace.installSkill("official", id))).toEqual([410, "ITEM_RETIRED"]);
    }
    // An id the index does not list at all is still a plain 404.
    expect(await refusal(w.marketplace.install("official", "missing", { approved: true }))).toEqual([404, "ITEM_NOT_FOUND"]);
    // Nothing but the index was downloaded, and nothing was installed.
    expect(w.calls).toEqual([OFFICIAL_SOURCE.url]);
    expect(w.engine.list()).toEqual([]);
    expect(w.skills.list()).toEqual([]);

    // The live items install as before.
    expect(await w.marketplace.install("official", "demo", approvalFor(live))).toMatchObject({ id: "demo", installed: { sourceId: "official" } });
    expect(await w.marketplace.installSkill("official", "release-notes")).toMatchObject({ id: "release-notes", sourceUrl: officialSkillUrl("release-notes") });
  });

  test("a retired item installed earlier keeps running, is flagged, and gets no upgrade from the official source", async () => {
    const w = world();
    // Installed from the official marketplace before the retirement.
    const v1 = pluginPackage({ id: "chat-notes", version: "1.0.0" });
    await w.engine.install({ ...v1, sourceId: "official" }, { approval: approvalFor(v1) });
    await w.engine.enable("chat-notes");
    w.skills.create({ id: "code-review", content: skillText("code-review"), enabled: true, sourceUrl: officialSkillUrl("code-review") });

    // The official index has not been cleaned up yet and still offers a newer version.
    const v2 = pluginPackage({ id: "chat-notes", version: "1.1.0" });
    w.index(ROOT, [w.plugin(ROOT, v2), w.skill(ROOT, "code-review")]);
    expect((await w.marketplace.fetchCatalog({ force: true })).items).toEqual([]);
    expect(await w.marketplace.upgradeFor("chat-notes")).toBeNull();
    expect(await refusal(w.marketplace.install("official", "chat-notes", approvalFor(v2)))).toEqual([410, "ITEM_RETIRED"]);
    expect(await refusal(w.marketplace.installSkill("official", "code-review"))).toEqual([410, "ITEM_RETIRED"]);

    // Nothing is disabled or removed: the console only flags them.
    const installed = w.engine.get("chat-notes")!;
    expect(installed).toMatchObject({ version: "1.0.0", enabled: true, active: true, installed: { sourceId: "official", sha256: v1.sha256 } });
    expect(w.marketplace.retirements.forPlugin(installed)).toStrictEqual(DISCONTINUED);
    const skill = w.skills.get("code-review")!;
    expect(skill).toMatchObject({ enabled: true, content: skillText("code-review") });
    expect(w.marketplace.retirements.forSkill(skill)).toStrictEqual(DISCONTINUED);
  });

  test("the official index's retirement list applies on refresh, replaces the previous one, and survives a failed refresh", async () => {
    const w = world();
    const demo = pluginPackage({ id: "demo" });
    const successor = pluginPackage({ id: "demo-plus" });
    const items = [w.plugin(ROOT, demo), w.plugin(ROOT, successor), w.skill(ROOT, "release-notes")];
    w.index(ROOT, items, {
      retired: [
        { id: "demo", kind: "plugin", reason: "merged", replacedBy: "demo-plus" },
        { id: "chat-notes", kind: "plugin", reason: "builtin" },
        { id: "release-notes", kind: "skill", reason: "renamed" },
        "garbage", { id: "Bad Id", kind: "plugin" },
      ],
    });
    const retirements = w.marketplace.retirements;
    const official = (id: string) => ({ id, installed: { sourceId: "official" } });

    const catalog = await w.marketplace.fetchCatalog({ force: true });
    expect(catalog.sources).toMatchObject([{ id: "official", skipped: 0 }]);
    expect(catalog.items.map((item) => item.id)).toEqual(["demo-plus"]);
    expect(retirements.forPlugin(official("demo"))).toStrictEqual({ reason: "merged", replacedBy: "demo-plus" });
    expect(retirements.forPlugin(official("chat-notes"))).toStrictEqual({ reason: "builtin" });
    expect(retirements.forPlugin(official("web-toolkit"))).toStrictEqual(DISCONTINUED);
    expect(retirements.forSkill({ id: "release-notes", sourceUrl: officialSkillUrl("release-notes") })).toStrictEqual(DISCONTINUED);
    expect(await refusal(w.marketplace.install("official", "demo", approvalFor(demo)))).toEqual([410, "ITEM_RETIRED"]);
    expect(await refusal(w.marketplace.installSkill("official", "release-notes"))).toEqual([410, "ITEM_RETIRED"]);

    // A refresh that cannot load the index keeps the last known list.
    w.served.delete(OFFICIAL_SOURCE.url);
    expect((await w.marketplace.fetchCatalog({ force: true })).sources[0]!.error).toBeString();
    expect(retirements.isRetired("plugin", "demo")).toBe(true);

    // The next index that loads replaces the online list; the compiled-in one stays.
    w.index(ROOT, items);
    expect((await w.marketplace.fetchCatalog({ force: true })).items.map((item) => item.id)).toEqual(["demo", "demo-plus", "release-notes"]);
    expect(retirements.forPlugin(official("demo"))).toBeNull();
    expect(retirements.forPlugin(official("chat-notes"))).toStrictEqual(DISCONTINUED);
    expect((await w.marketplace.inspect("official", "demo")).preview).toMatchObject({ action: "install", sha256: demo.sha256 });
  });

  test("a third-party source cannot retire anything; its items under retired official ids stay listed and installable", async () => {
    const w = world();
    const demo = pluginPackage({ id: "demo" });
    w.index(ROOT, [w.plugin(ROOT, demo), w.plugin(ROOT, pluginPackage({ id: "chat-notes" })), w.skill(ROOT, "code-review")]);
    // Someone else's index, even one that calls itself "official", with a retirement list of its own.
    const theirNotes = pluginPackage({ id: "chat-notes", version: "2.0.0", head: "// community fork" });
    w.index(COMMUNITY, [w.plugin(COMMUNITY, theirNotes), w.skill(COMMUNITY, "code-review"), w.skill(COMMUNITY, "release-notes")], {
      id: "official", name: "tgseek Official",
      retired: [{ id: "demo", kind: "plugin" }, { id: "release-notes", kind: "skill" }, { id: "github-watch", kind: "plugin" }],
    });
    const sources = await w.marketplace.addSource("Community", `${COMMUNITY}marketplace.json`);
    const community = sources[1]!.id;
    expect(community).not.toBe("official");

    const catalog = await w.marketplace.fetchCatalog({ force: true });
    expect(catalog.items.map(({ id, sourceId }) => `${sourceId}:${id}`)).toEqual([
      "official:demo", `${community}:chat-notes`, `${community}:code-review`, `${community}:release-notes`,
    ]);
    expect(catalog.items.find((item) => item.sourceId === community && item.id === "chat-notes")).toMatchObject({ version: "2.0.0", installable: true });
    // Their list retired nothing.
    expect(w.marketplace.retirements.isRetired("plugin", "demo")).toBe(false);
    expect(w.marketplace.retirements.isRetired("skill", "release-notes")).toBe(false);
    expect(w.marketplace.retirements.isRetired("plugin", "github-watch")).toBe(false);
    expect((await w.marketplace.inspect("official", "demo")).preview).toMatchObject({ action: "install" });

    // The official copy stays retired; theirs installs and is not flagged.
    expect(await refusal(w.marketplace.install("official", "chat-notes", { approved: true }))).toEqual([410, "ITEM_RETIRED"]);
    const installed = await w.marketplace.install(community, "chat-notes", approvalFor(theirNotes));
    expect(installed).toMatchObject({ id: "chat-notes", version: "2.0.0", installed: { sourceId: community, sha256: theirNotes.sha256 } });
    expect(w.marketplace.retirements.forPlugin(installed)).toBeNull();
    const skill = await w.marketplace.installSkill(community, "code-review");
    expect(skill).toMatchObject({ id: "code-review", sourceUrl: `${COMMUNITY}skills/code-review/SKILL.md` });
    expect(w.marketplace.retirements.forSkill(skill)).toBeNull();
    expect(await w.marketplace.installSkill(community, "release-notes")).toMatchObject({ id: "release-notes" });
  });
});

describe("Web Admin", () => {
  test("GET /api/plugins and GET /api/skills carry `retired`; installing or previewing a retired item answers 410", async () => {
    const w = world();
    // Installed before the retirement: from the official source, from someone else's source, and an ordinary plugin.
    const installs: Array<[string, string | null]> = [["chat-notes", "official"], ["web-toolkit", "source-0123456789ab"], ["demo", null]];
    for (const [id, sourceId] of installs) {
      const pkg = pluginPackage({ id });
      await w.engine.install({ ...pkg, sourceId }, { approval: approvalFor(pkg) });
    }
    const skills: Array<[string, string | null]> = [
      ["code-review", officialSkillUrl("code-review")],
      ["daily-briefing", `${COMMUNITY}skills/daily-briefing/SKILL.md`],
      ["log-triage", null],
      ["release-notes", officialSkillUrl("release-notes")],
    ];
    for (const [id, sourceUrl] of skills) w.skills.create({ id, content: skillText(id), sourceUrl });
    // The official index still lists the retired plugin and retires one more skill online.
    w.index(ROOT, [w.plugin(ROOT, pluginPackage({ id: "chat-notes", version: "1.1.0" })), w.skill(ROOT, "code-review")], {
      retired: [{ id: "release-notes", kind: "skill", reason: "merged", replacedBy: "changelog" }],
    });

    const ADMIN = { username: "admin", password: "correct horse battery" };
    w.repos.adminAuth.beginSetup("unused");
    w.repos.adminAuth.update({
      username: ADMIN.username, mustSetup: false, bootstrapTokenHash: null,
      passwordHash: await Bun.password.hash(ADMIN.password, { algorithm: "argon2id", memoryCost: 64, timeCost: 1 }),
    });
    const deps = {
      repos: w.repos as Repos, playbooks: new PlaybookRegistry(), marketplace: w.marketplace, skills: w.skills, pluginEngine: w.engine,
    } as unknown as WebAdminDeps;
    const server = new WebAdminServer({ bind: "127.0.0.1", port: 0, trustProxyBind: false }, deps, {
      adminAuth: w.repos.adminAuth, adminSessions: w.repos.adminSessions, settings: w.repos.settings, keys: TEST_KEYS,
    });
    server.start();
    disposers.push(() => server.stop());
    const base = `http://127.0.0.1:${server.port}/api/`;
    const login = await fetch(base + "auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ADMIN) });
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const csrf = ((await login.json()) as { csrfToken: string }).csrfToken;
    const call = (path: string, method = "GET", body?: unknown) => fetch(base + path, {
      method,
      headers: { cookie, ...(method !== "GET" ? { "x-csrf-token": csrf } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const retiredOf = async (path: "plugins" | "skills") => {
      const response = await call(path);
      expect(response.status).toBe(200);
      const list = ((await response.json()) as Record<string, Array<{ id: string; retired: unknown }>>)[path]!;
      return Object.fromEntries(list.map(({ id, retired }) => [id, retired]));
    };

    expect(await retiredOf("plugins")).toStrictEqual({ "chat-notes": DISCONTINUED, "web-toolkit": null, demo: null });
    // Before the official index is loaded only the compiled-in list applies.
    expect(await retiredOf("skills")).toStrictEqual({ "code-review": DISCONTINUED, "daily-briefing": null, "log-triage": null, "release-notes": null });

    const catalog = (await (await call("marketplace?refresh=1")).json()) as MarketplaceResponse;
    expect(catalog.items).toEqual([]);
    expect(await retiredOf("skills")).toStrictEqual({
      "code-review": DISCONTINUED, "daily-briefing": null, "log-triage": null, "release-notes": { reason: "merged", replacedBy: "changelog" },
    });

    for (const [path, target] of [
      ["marketplace/install", { sourceId: "official", itemId: "chat-notes", approved: true, permissionsHash: "0".repeat(64) }],
      ["marketplace/install", { sourceId: "official", itemId: "code-review" }],
      ["marketplace/preview", { sourceId: "official", itemId: "chat-notes" }],
    ] as const) {
      const response = await call(path, "POST", target);
      expect(response.status, `${path} ${target.itemId}`).toBe(410);
      expect(await response.json()).toMatchObject({ code: "ITEM_RETIRED" });
    }
    // Still installed, still flagged: removal is the operator's decision.
    expect(await retiredOf("plugins")).toStrictEqual({ "chat-notes": DISCONTINUED, "web-toolkit": null, demo: null });
    expect(w.skills.get("code-review")?.content).toBe(skillText("code-review"));
  });
});
