/**
 * Development mode of the plugin engine (SDK 2.2): `install(pkg, { devReupload: true })`
 * replaces the code of an installed plugin under the approval it already has,
 * and only then. Also the `onUninstalled` hook the host uses to drop what it
 * keeps about a plugin outside the plugin's own storage.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelDriverRegistry } from "../src/channels/drivers";
import { ChannelRegistry } from "../src/channels/registry";
import type { AppConfig } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import { createKernel } from "../src/kernel";
import { PlaybookRegistry } from "../src/playbooks";
import { createPluginManager, PluginApprovalError, PluginEngine, PluginOperationError, registerHostVirtualModules } from "../src/plugins";
import { permissionsHash, type PermissionGrant } from "../src/plugins/permissions";
import { SecretsVault } from "../src/secrets/vault";
import { ToolExecutor } from "../src/tools/executor";
import { TaskTracker } from "../src/util/tasks";
import { freshRepos, GROUP_ID, groupScope, makePort, makeServices, silentLog, TEST_KEY, toolCtx } from "./helpers";
import { pluginPackage, VERSION_TOOL, type BundleSpec, type TestPackage } from "./plugin-bundles";

registerHostVirtualModules();

const disposers: Array<() => unknown> = [];
afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
});

function world(opts: { onUninstalled?: (id: string, purgedData: boolean) => void } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "tgseek-dev-"));
  const repos = freshRepos();
  disposers.push(() => rmSync(dataDir, { recursive: true, force: true }), () => repos.db.close());
  const tools = new ToolExecutor([], silentLog);
  const channels = new ChannelRegistry(silentLog);
  const channelDrivers = new ChannelDriverRegistry(channels, repos.channels, {}, silentLog);
  const ctx = createKernel({
    repos, tools, playbooks: new PlaybookRegistry(), secrets: new SecretsVault(repos.secrets, { key: TEST_KEY }), channels, channelDrivers,
    http: new ReadOnlyHttpClient(), tasks: new TaskTracker(), log: silentLog, appConfig: { timeZone: "UTC" } as AppConfig,
  }, silentLog);
  const manager = createPluginManager(ctx, silentLog);
  const engine = new PluginEngine({ dataDir, manager, repos, log: silentLog, coreVersion: "0.6.4", ...(opts.onUninstalled ? { onUninstalled: opts.onUninstalled } : {}) });
  disposers.push(async () => {
    await manager.disposeAll();
    await channelDrivers.stopAll();
  });
  const services = makeServices(repos, makePort(repos).port);
  const call = async (name: string) => {
    const result = await tools.execute({ id: "t", name, argumentsJson: "{}" }, toolCtx(services, { callerId: "7", caps: ["chat"], scopeKey: groupScope(GROUP_ID) }));
    return result.isError ? { error: result.content } : (JSON.parse(result.content) as Record<string, unknown>);
  };
  const files = (id: string) => {
    try { return readdirSync(join(dataDir, "plugins", id)).sort(); } catch { return []; }
  };
  return { dataDir, repos, tools, manager, engine, call, files };
}

const approve = (pkg: TestPackage) => ({ approval: { approved: true, permissionsHash: permissionsHash(pkg.manifest as unknown as PermissionGrant) } });
const dev = { devReupload: true } as const;

const codeOf = async (work: Promise<unknown>): Promise<string | undefined> => {
  try {
    await work;
  } catch (err) {
    if (err instanceof PluginOperationError || err instanceof PluginApprovalError) return err.code;
    throw err;
  }
  return undefined;
};

const TOOL_PLUGIN: BundleSpec = { permissions: { tools: ["demo_version"] }, setup: VERSION_TOOL };

describe("development re-upload", () => {
  test("a plugin that is not installed is refused, approval or not", async () => {
    const w = world();
    const pkg = pluginPackage(TOOL_PLUGIN);
    expect(await codeOf(w.engine.install(pkg, dev))).toBe("DEV_NOT_INSTALLED");
    expect(await codeOf(w.engine.install(pkg, { ...dev, ...approve(pkg) }))).toBe("DEV_NOT_INSTALLED");
    expect(w.repos.plugins.get("demo")).toBeNull();
    expect(w.files("demo")).toEqual([]);
  });

  test("a build with exactly the installed permissions and risk replaces the running code without approval and stays enabled", async () => {
    const w = world();
    const v1 = pluginPackage({ ...TOOL_PLUGIN, version: "1.0.0" });
    await w.engine.install({ ...v1, sourceId: "official" }, approve(v1));
    await w.engine.configure("demo", { label: "kept" });
    await w.engine.enable("demo");
    expect(await w.call("demo_version")).toEqual({ version: "1.0.0", label: "kept" });

    // A newer build: no approval passed at all.
    const v2 = pluginPackage({ ...TOOL_PLUGIN, version: "1.0.1" });
    const upgraded = await w.engine.install({ ...v2, sourceId: null }, dev);
    expect(upgraded).toMatchObject({ version: "1.0.1", enabled: true, active: true, config: { label: "kept" }, installed: { sha256: v2.sha256, sourceId: "official" } });
    expect(await w.call("demo_version")).toEqual({ version: "1.0.1", label: "kept" });
    // The row keeps the marketplace source, so upgrades from it are still offered.
    expect(w.repos.plugins.get("demo")).toMatchObject({ version: "1.0.1", sha256: v2.sha256, enabled: true, sourceId: "official" });
    expect(w.files("demo")).toEqual([`${v2.sha256}.mjs`, "manifest.json"]);

    // The same version rebuilt with other bytes is the usual development loop: also no approval.
    const rebuilt = pluginPackage({ ...TOOL_PLUGIN, version: "1.0.1", head: "// rebuilt" });
    expect(rebuilt.sha256).not.toBe(v2.sha256);
    expect(await codeOf(w.engine.install(rebuilt))).toBe("APPROVAL_REQUIRED");
    const again = await w.engine.install({ ...rebuilt, sourceId: "somewhere-else" }, dev);
    expect(again).toMatchObject({ version: "1.0.1", enabled: true, active: true, installed: { sha256: rebuilt.sha256, sourceId: "official" } });
    expect(w.files("demo")).toEqual([`${rebuilt.sha256}.mjs`, "manifest.json"]);
  });

  test("an upload that waited is refused when the mode went off or the token was replaced meanwhile", async () => {
    const w = world();
    const v1 = pluginPackage({ ...TOOL_PLUGIN, version: "1.0.0" });
    await w.engine.install(v1, approve(v1));
    await w.engine.enable("demo");
    const v2 = pluginPackage({ ...TOOL_PLUGIN, version: "1.0.1" });
    let asked = 0;
    const refused = w.engine.install(v2, {
      ...dev,
      guard: () => {
        asked++;
        throw new PluginOperationError(403, "DEV_MODE_OFF", "Development mode is off.");
      },
    });
    expect(await codeOf(refused)).toBe("DEV_MODE_OFF");
    expect(asked).toBe(1);
    // Nothing of the refused build was evaluated or stored.
    expect(await w.call("demo_version")).toMatchObject({ version: "1.0.0" });
    expect(w.files("demo")).toEqual([`${v1.sha256}.mjs`, "manifest.json"]);
    expect((await w.engine.install(v2, { ...dev, guard: () => undefined })).version).toBe("1.0.1");
  });

  test("a disabled plugin stays disabled after a development re-upload", async () => {
    const w = world();
    const v1 = pluginPackage({ ...TOOL_PLUGIN, version: "1.0.0" });
    await w.engine.install(v1, approve(v1));
    const v2 = pluginPackage({ ...TOOL_PLUGIN, version: "1.1.0" });
    const replaced = await w.engine.install(v2, dev);
    expect(replaced).toMatchObject({ version: "1.1.0", enabled: false, active: false, installed: { sourceId: null } });
    expect(w.repos.plugins.get("demo")).toMatchObject({ enabled: false, version: "1.1.0" });
    expect(w.tools.has("demo_version")).toBe(false);
  });

  test("a build that asks for other permissions or another risk tier is sent to the console, even with an approval", async () => {
    const w = world();
    const v1 = pluginPackage({ ...TOOL_PLUGIN, version: "1.0.0" });
    await w.engine.install(v1, approve(v1));
    await w.engine.enable("demo");

    const candidates: Array<[string, TestPackage]> = [
      ["an added tool", pluginPackage({ ...TOOL_PLUGIN, version: "1.1.0", permissions: { tools: ["demo_version", "demo_other"] } })],
      ["network access", pluginPackage({ ...TOOL_PLUGIN, version: "1.1.0", risk: "standard", permissions: { tools: ["demo_version"], network: ["api.example.com"] } })],
      // Fewer permissions are still a different grant from the one approved.
      ["a removed tool", pluginPackage({ version: "1.1.0", permissions: {} })],
      ["a higher tier", pluginPackage({ ...TOOL_PLUGIN, version: "1.1.0", risk: "standard" })],
    ];
    for (const [label, pkg] of candidates) {
      const err = await w.engine.install(pkg, dev).catch((e: unknown) => e);
      expect(err, label).toBeInstanceOf(PluginApprovalError);
      expect((err as PluginApprovalError).code, label).toBe("APPROVAL_REQUIRED");
      // An approval of the new grant does not turn development mode into an installer.
      expect(await codeOf(w.engine.install(pkg, { ...dev, ...approve(pkg) })), label).toBe("APPROVAL_REQUIRED");
    }
    // Nothing changed: the approved build is still the one running.
    expect(await w.call("demo_version")).toEqual({ version: "1.0.0", label: "demo" });
    expect(w.repos.plugins.get("demo")).toMatchObject({ version: "1.0.0", sha256: v1.sha256, enabled: true });
    expect(w.files("demo")).toEqual([`${v1.sha256}.mjs`, "manifest.json"]);
  });

  test("an older build is refused with DEV_DOWNGRADE", async () => {
    const w = world();
    const v2 = pluginPackage({ ...TOOL_PLUGIN, version: "1.2.0" });
    await w.engine.install(v2, approve(v2));
    await w.engine.enable("demo");
    const v1 = pluginPackage({ ...TOOL_PLUGIN, version: "1.1.9" });
    const err = await w.engine.install(v1, dev).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PluginOperationError);
    expect(err).toMatchObject({ code: "DEV_DOWNGRADE", status: 409 });
    expect(await w.call("demo_version")).toEqual({ version: "1.2.0", label: "demo" });
    expect(w.repos.plugins.get("demo")).toMatchObject({ version: "1.2.0", sha256: v2.sha256 });
  });

  test("a build that does not start leaves the installed one running", async () => {
    const w = world();
    const v1 = pluginPackage({ ...TOOL_PLUGIN, version: "1.0.0" });
    await w.engine.install(v1, approve(v1));
    await w.engine.enable("demo");
    const broken = pluginPackage({ ...TOOL_PLUGIN, version: "1.0.1", setup: `${VERSION_TOOL}\n    throw new Error("dev build broke");` });
    expect(await codeOf(w.engine.install(broken, dev))).toBe("PLUGIN_START_FAILED");
    expect(await w.call("demo_version")).toEqual({ version: "1.0.0", label: "demo" });
    expect(w.repos.plugins.get("demo")).toMatchObject({ version: "1.0.0", sha256: v1.sha256, enabled: true });
    expect(w.files("demo")).toEqual([`${v1.sha256}.mjs`, "manifest.json"]);
  });
});

describe("onUninstalled", () => {
  test("is told about every uninstallation and whether the plugin's data was purged", async () => {
    const calls: Array<[string, boolean]> = [];
    const w = world({ onUninstalled: (id, purgedData) => void calls.push([id, purgedData]) });
    const pkg = pluginPackage(TOOL_PLUGIN);

    await w.engine.install(pkg, approve(pkg));
    expect(await w.engine.uninstall("demo")).toEqual({ removed: true, purgedData: false });
    expect(calls).toEqual([["demo", false]]);

    await w.engine.install(pkg, approve(pkg));
    await w.engine.enable("demo");
    expect(await w.engine.uninstall("demo", { purgeData: true })).toEqual({ removed: true, purgedData: true });
    expect(calls).toEqual([["demo", false], ["demo", true]]);

    // Nothing to uninstall: nothing to tell.
    expect(await codeOf(w.engine.uninstall("demo"))).toBe("PLUGIN_NOT_INSTALLED");
    expect(calls).toHaveLength(2);
  });

  test("a failing hook does not undo or block the uninstallation", async () => {
    const w = world({ onUninstalled: () => { throw new Error("cleanup failed"); } });
    const pkg = pluginPackage(TOOL_PLUGIN);
    await w.engine.install(pkg, approve(pkg));
    expect(await w.engine.uninstall("demo", { purgeData: true })).toEqual({ removed: true, purgedData: true });
    expect(w.repos.plugins.get("demo")).toBeNull();
    expect(w.files("demo")).toEqual([]);
  });

  test("the plugin is already gone from the engine when the hook runs", async () => {
    let seenDuringHook: unknown = "not called";
    const holder: { engine?: PluginEngine } = {};
    const w = world({ onUninstalled: (id) => { seenDuringHook = holder.engine!.get(id) ?? null; } });
    holder.engine = w.engine;
    const pkg = pluginPackage(TOOL_PLUGIN);
    await w.engine.install(pkg, approve(pkg));
    await w.engine.enable("demo");
    await w.engine.uninstall("demo");
    expect(seenDuringHook).toBeNull();
  });
});
