/**
 * Plugin engine v2: real ES module bundles under a temporary DATA_DIR, loaded
 * with `import()`, sharing the host's `@tgseek/sdk`, `cordis` and `zod`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Context } from "cordis";
import { z } from "zod";
import { ChannelDriverRegistry } from "../src/channels/drivers";
import { ChannelRegistry } from "../src/channels/registry";
import type { AppConfig } from "../src/config";
import { ReadOnlyHttpClient } from "../src/connectors";
import type { Repos } from "../src/db/repo";
import { createKernel } from "../src/kernel";
import { PlaybookRegistry } from "../src/playbooks";
import { createPluginManager, MarketplaceService, OFFICIAL_SOURCE, PluginApprovalError, PluginEngine, PluginOperationError } from "../src/plugins";
import { HOST_MODULES, inspectBundle, registerHostVirtualModules } from "../src/plugins/esm-loader";
import { parseMarketplaceIndex } from "../src/plugins/marketplace";
import { LOCALIZED_TEXT_MIN_CORE_VERSION, SDK_MIN_CORE_VERSION } from "../src/sdk/contract/manifest";
import {
  assertApproved,
  diffPermissions,
  effectiveRisk,
  hostAllowed,
  minimumRisk,
  permissionsHash,
  pluginManifestSchema,
  pluginPermissionsSchema,
  type PermissionGrant,
} from "../src/plugins/permissions";
import * as sdk from "../src/sdk";
import { PluginPermissionError, type ChannelInstanceContext, type InboundSink, type PluginApi } from "../src/sdk";
import { SecretsVault } from "../src/secrets/vault";
import { ToolExecutor } from "../src/tools/executor";
import { TaskTracker } from "../src/util/tasks";
import { freshRepos, GROUP_ID, groupScope, makePort, makeServices, silentLog, TEST_KEY, toolCtx } from "./helpers";
import { ECHO_DRIVER, fullPermissions, manifestOf, pluginPackage, sha256Of, VERSION_TOOL, type BundleSpec, type TestPackage } from "./plugin-bundles";

registerHostVirtualModules();

/** What a test bundle exports besides its plugin. */
interface Seen {
  Context: unknown;
  hostZod: unknown;
  z: unknown;
  sdk: unknown;
  events: string[];
  api?: PluginApi<{ label: string }>;
  instance?: ChannelInstanceContext<{ greeting: string }>;
  sink?: InboundSink;
}

const disposers: Array<() => unknown> = [];
afterEach(async () => {
  while (disposers.length) await disposers.pop()!();
});

const CORE_VERSION = "0.4.0";

function world(shared?: { dataDir: string; repos: Repos }) {
  const dataDir = shared?.dataDir ?? mkdtempSync(join(tmpdir(), "tgseek-engine-"));
  const repos = shared?.repos ?? freshRepos();
  if (!shared) {
    disposers.push(() => rmSync(dataDir, { recursive: true, force: true }));
    disposers.push(() => repos.db.close());
  }
  const tools = new ToolExecutor([], silentLog);
  const playbooks = new PlaybookRegistry();
  const secrets = new SecretsVault(repos.secrets, { key: TEST_KEY });
  const channels = new ChannelRegistry(silentLog);
  const platformCalls: Array<{ url: string; method: string; proxy: unknown }> = [];
  const egress = {
    proxy: undefined as string | undefined,
    proxyUnavailable: false,
    fetchImpl: (async (input: URL, init?: RequestInit & { proxy?: unknown }) => {
      platformCalls.push({ url: String(input), method: init?.method ?? "GET", proxy: init?.proxy });
      return Response.json({ ok: true });
    }) as unknown as typeof fetch,
  };
  const channelDrivers = new ChannelDriverRegistry(channels, repos.channels, egress, silentLog);
  const ctx = createKernel({
    repos, tools, playbooks, secrets, channels, channelDrivers, http: new ReadOnlyHttpClient(), tasks: new TaskTracker(), log: silentLog,
    appConfig: { timeZone: "UTC" } as AppConfig,
  }, silentLog);
  const manager = createPluginManager(ctx, silentLog);
  const engine = new PluginEngine({ dataDir, manager, repos, log: silentLog, coreVersion: CORE_VERSION });
  disposers.push(async () => {
    await manager.disposeAll();
    await channelDrivers.stopAll();
  });
  const services = makeServices(repos, makePort(repos).port);
  const call = async (name: string) => {
    const result = await tools.execute({ id: "t", name, argumentsJson: "{}" }, toolCtx(services, { callerId: "7", caps: ["chat"], scopeKey: groupScope(GROUP_ID) }));
    return result.isError ? { error: result.content } : JSON.parse(result.content) as Record<string, unknown>;
  };
  /** The module instance the engine imported for one installed bundle. */
  const seenOf = async (id: string, sha256: string) =>
    ((await import(pathToFileURL(engine.store.bundleFile(id, sha256)).href)) as { seen: Seen; default: unknown });
  const files = (id: string) => {
    try { return readdirSync(join(dataDir, "plugins", id)).sort(); } catch { return []; }
  };
  return { dataDir, repos, tools, playbooks, secrets, channels, channelDrivers, ctx, manager, engine, egress, platformCalls, call, seenOf, files };
}

/** Approves exactly the permissions a package asks for. */
const approve = (pkg: TestPackage) => ({
  approval: { approved: true, permissionsHash: permissionsHash(pkg.manifest as unknown as PermissionGrant) },
});

const codeOf = async (work: Promise<unknown> | (() => unknown)): Promise<string | undefined> => {
  try {
    await (typeof work === "function" ? work() : work);
  } catch (err) {
    if (err instanceof PluginOperationError || err instanceof PluginApprovalError) return err.code;
    throw err;
  }
  return undefined;
};

const CHANNEL_PLUGIN: BundleSpec = {
  risk: "elevated",
  category: "channel",
  permissions: { channel: ["echo"], tools: ["demo_version"], storage: ["plugin"], network: ["api.echo.test"], secrets: ["bot_token"] },
  setup: `${VERSION_TOOL}${ECHO_DRIVER}
    api.onDispose(() => seen.events.push("dispose:late"));`,
};
const TOOL_PLUGIN: BundleSpec = { permissions: { tools: ["demo_version"] }, setup: VERSION_TOOL };

describe("dynamic ESM bundles and host singletons", () => {
  test("a bundle in DATA_DIR shares the host's SDK, cordis and zod, and its tool and channel driver come and go with it", async () => {
    const w = world();
    const pkg = pluginPackage(CHANNEL_PLUGIN);
    expect(inspectBundle(pkg.bundle)).toEqual({ sha256: pkg.sha256, imports: ["@tgseek/sdk", "cordis", "zod"] });

    const installed = await w.engine.install(pkg, approve(pkg));
    // Content-addressed: the file is named after the SHA-256 of its bytes, next to the reviewed manifest.
    expect(w.files("demo")).toEqual([`${pkg.sha256}.mjs`, "manifest.json"]);
    expect(sha256Of(readFileSync(join(w.dataDir, "plugins", "demo", `${pkg.sha256}.mjs`)))).toBe(pkg.sha256);
    expect(JSON.parse(readFileSync(join(w.dataDir, "plugins", "demo", "manifest.json"), "utf8"))).toEqual(pkg.manifest);
    expect(w.repos.plugins.get("demo")).toMatchObject({
      enabled: false, version: "1.0.0", sha256: pkg.sha256, bundlePath: `plugins/demo/${pkg.sha256}.mjs`, risk: "elevated", sourceId: null,
    });
    // A new plugin never starts by itself.
    expect(installed).toMatchObject({
      id: "demo", version: "1.0.0", source: "installed", enabled: false, active: false, removable: true, risk: "elevated", category: "channel",
      permissions: fullPermissions(CHANNEL_PLUGIN.permissions), installed: { sha256: pkg.sha256, sourceId: null, author: "tests" },
    });
    expect(w.tools.has("demo_version")).toBe(false);

    // Singleton identity: the module saw the very objects the host uses.
    const { seen, default: plugin } = await w.seenOf("demo", pkg.sha256);
    expect(seen.Context).toBe(Context);
    expect(w.ctx).toBeInstanceOf(seen.Context as typeof Context);
    expect(seen.z).toBe(z);
    expect(seen.hostZod).toBe(z);
    // `import * as sdk` is a namespace of its own, but every export in it is the host's.
    expect(Object.keys(seen.sdk as object).sort()).toEqual(Object.keys(sdk).sort());
    for (const [name, value] of Object.entries(sdk)) expect((seen.sdk as Record<string, unknown>)[name], name).toBe(value);
    expect((seen.sdk as typeof sdk).definePlugin).toBe(sdk.definePlugin);
    expect(sdk.isPlugin(plugin)).toBe(true);
    expect(seen.events).toEqual([]);

    await w.channels.startAll(() => undefined);
    const enabled = await w.engine.enable("demo");
    expect(enabled).toMatchObject({ enabled: true, active: true, generation: 1, contributes: { tools: ["demo_version"], channels: ["echo"] } });
    expect(await w.call("demo_version")).toEqual({ version: "1.0.0", label: "demo" });
    // The settings schema is a host Zod schema: the host validated and defaulted the config.
    expect(seen.api?.config).toEqual({ label: "demo" });
    expect(w.channelDrivers.list()).toMatchObject([{ platform: "echo", pluginId: "demo", name: "Echo", configSchema: { type: "object" } }]);

    // One driver, any number of instances.
    for (const id of ["echo-a", "echo-b"]) {
      w.repos.channels.create({ id, pluginId: "demo", platform: "echo", name: id, enabled: true, config: id === "echo-b" ? { greeting: "hi" } : {} });
      await w.channelDrivers.apply(id);
    }
    expect(seen.events.slice(1)).toEqual(["start:echo-a:hello", "start:echo-b:hi"]);
    expect(w.channels.health()).toMatchObject({ ok: true, running: 2, total: 2 });
    expect(w.repos.channels.get("echo-a")?.status).toMatchObject({ state: "running" });
    const port = w.channels.port("echo-a");
    expect(port).toMatchObject({ instanceId: "echo-a", platform: "echo" });
    expect(port.identity).toMatchObject({ platform: "echo", id: "bot-echo-a" });
    // Capabilities are what the driver declares and its ports can really do.
    expect(port.capabilities).toMatchObject({ supportsEdit: true, supportsButtons: true, supportsDelete: false, supportsModeration: false });
    expect(await port.send("chat-1", { text: "x" } as never)).toBe("m1");
    expect(typeof port.answerAction).toBe("function");
    expect(port.deleteMessage).toBeUndefined();

    // Webhooks reach the instance they name.
    const hook = await w.channelDrivers.handleWebhook("echo-b", new Request("http://localhost/webhooks/channel/echo-b", { method: "POST", body: "ping" }));
    expect(await hook?.text()).toBe("hook:echo-b:ping");
    expect(await w.channelDrivers.handleWebhook("nope", new Request("http://localhost/webhooks/channel/nope", { method: "POST" }))).toBeNull();

    // An instance reaches its platform's hosts and nothing else; its vault consumer is `channel:<instanceId>`.
    const instance = seen.instance!;
    expect(instance).toMatchObject({ instanceId: "echo-b", platform: "echo", proxyMode: "inherit", webhookPath: "/webhooks/channel/echo-b", wsPath: "/ws/channel/echo-b", config: { greeting: "hi" } });
    await instance.http.fetch("https://api.echo.test/send", { method: "POST" });
    expect(w.platformCalls).toEqual([{ url: "https://api.echo.test/send", method: "POST", proxy: undefined }]);
    await expect(instance.http.fetch("https://evil.test/")).rejects.toBeInstanceOf(PluginPermissionError);
    w.secrets.set({ name: "echo-token", kind: "bot_token", value: "echo-fixture-token", allowedConsumers: ["channel:echo-b"] });
    w.secrets.set({ name: "other-kind", kind: "bearer", value: "echo-fixture-bearer", allowedConsumers: ["channel:echo-b"] });
    w.secrets.set({ name: "other-channel", kind: "bot_token", value: "echo-fixture-other", allowedConsumers: ["channel:echo-a"] });
    expect(instance.secrets.consumer).toBe("channel:echo-b");
    expect(instance.secrets.resolve("echo-token")).toBe("echo-fixture-token");
    expect(() => instance.secrets.resolve("other-kind")).toThrow(PluginPermissionError);
    expect(() => instance.secrets.resolve("other-channel")).toThrow();
    instance.storage.set("cursor", 7);
    expect(w.repos.pluginKv.get("demo", "channel:echo-b", "cursor")).toBe("7");

    // Disable: the fiber is torn down newest registration first, and everything has stopped when it returns.
    const before = seen.events.length;
    const disabled = await w.engine.disable("demo");
    expect(disabled).toMatchObject({ enabled: false, active: false, contributes: { tools: [], channels: [] } });
    const teardown = seen.events.slice(before);
    expect([...teardown].sort()).toEqual(["dispose:1.0.0", "dispose:late", "stop:echo-a", "stop:echo-b"]);
    expect(teardown.indexOf("dispose:late")).toBeLessThan(teardown.indexOf("dispose:1.0.0"));
    expect(w.tools.has("demo_version")).toBe(false);
    expect(w.channelDrivers.has("echo")).toBe(false);
    expect(w.channels.size).toBe(0);
    expect(instance.signal.aborted).toBe(true);
    expect(await w.call("demo_version")).toMatchObject({ error: expect.any(String) });
    expect(w.repos.channels.get("echo-a")?.status).toMatchObject({ state: "unavailable" });
    expect(w.repos.plugins.get("demo")).toMatchObject({ enabled: false });

    // A plugin that still has channel instances is not removed from under them.
    expect(await codeOf(w.engine.uninstall("demo"))).toBe("PLUGIN_HAS_CHANNELS");
    for (const id of ["echo-a", "echo-b"]) w.repos.channels.delete(id);
    expect(await w.engine.uninstall("demo", { purgeData: true })).toEqual({ removed: true, purgedData: true });
    expect(existsSync(join(w.dataDir, "plugins", "demo"))).toBe(false);
    expect(w.repos.plugins.get("demo")).toBeNull();
    expect(w.repos.pluginKv.count("demo")).toBe(0);
    expect(w.engine.list()).toEqual([]);
  });

  test("channel instances follow their proxy mode and fail closed", async () => {
    const w = world();
    const registration = { pluginId: "demo", hosts: ["api.echo.test"] };
    const send = (proxyMode: "inherit" | "direct" | "proxy") =>
      w.channelDrivers.httpFor(registration, { id: "echo-a", proxyMode }).fetch("https://api.echo.test/x");

    await send("inherit");
    await send("direct");
    await expect(send("proxy")).rejects.toThrow("requires the web proxy");
    w.egress.proxy = "http://proxy.test:8080";
    await send("inherit");
    await send("proxy");
    await send("direct");
    expect(w.platformCalls.map((call) => call.proxy)).toEqual([undefined, undefined, "http://proxy.test:8080", "http://proxy.test:8080", undefined]);

    // A configured but unusable proxy stops everything that should have used it.
    w.egress.proxyUnavailable = true;
    await expect(send("inherit")).rejects.toThrow("unusable");
    await expect(send("proxy")).rejects.toThrow("unusable");
    await send("direct");
    expect(w.platformCalls).toHaveLength(6);
    await expect(w.channelDrivers.httpFor(registration, { id: "echo-a", proxyMode: "direct" }).fetch("file:///etc/passwd")).rejects.toThrow("unsupported URL scheme");
  });

  test("a bundle built by `bun build` with the three externals installs and runs", async () => {
    const w = world();
    const dir = join(import.meta.dir, "fixtures", "plugins", "chat-notes");
    const built = await Bun.build({
      entrypoints: [join(dir, "index.ts")], target: "bun", format: "esm", external: Object.keys(HOST_MODULES),
    });
    expect(built.success).toBe(true);
    const bundle = new Uint8Array(await built.outputs[0]!.arrayBuffer());
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
    expect(inspectBundle(bundle).imports).toEqual(["@tgseek/sdk"]);

    const preview = w.engine.preview(w.engine.parseManifest(manifest), sha256Of(bundle));
    expect(preview).toMatchObject({ action: "install", requiresApproval: true, risk: "safe", compatible: true });
    await w.engine.install({ manifest, bundle }, { approval: { approved: true, permissionsHash: preview.permissionsHash } });
    expect((await w.engine.configure("chat-notes", { maxNotes: 3 })).config).toEqual({ maxNotes: 3 });
    expect(await w.engine.enable("chat-notes")).toMatchObject({ active: true, contributes: { tools: ["notes_add", "notes_list", "notes_clear"] } });
    expect(w.tools.has("notes_add")).toBe(true);
    // The manifest's JSON Schema is what the console renders as the settings form.
    expect(w.engine.get("chat-notes")?.configSchema).toEqual(manifest.configSchema as Record<string, unknown>);
  });
});

describe("names and descriptions in other languages (DU-103)", () => {
  const LOCALIZED = { names: { "zh-CN": "回声通道" }, descriptions: { "zh-CN": "用于测试的回环通道。" } };

  test("a manifest may carry them for the console's languages only", () => {
    expect(pluginManifestSchema.parse(manifestOf({ manifestExtra: LOCALIZED }))).toMatchObject(LOCALIZED);
    for (const bad of [{ names: { fr: "Écho" } }, { descriptions: { "zh-CN": "" } }, { names: { "zh-CN": "x".repeat(81) } }, { names: "回声" }]) {
      expect(pluginManifestSchema.safeParse(manifestOf({ manifestExtra: bad })).success).toBe(false);
    }
  });

  test("the plugin view and its channel driver carry them", async () => {
    const w = world();
    const pkg = pluginPackage({ ...CHANNEL_PLUGIN, manifestExtra: LOCALIZED });
    expect(await w.engine.install(pkg, approve(pkg))).toMatchObject({ name: "Plugin demo", ...LOCALIZED });
    await w.channels.startAll(() => undefined);
    await w.engine.enable("demo");
    expect(w.engine.list().find((plugin) => plugin.id === "demo")).toMatchObject(LOCALIZED);
    expect(w.channelDrivers.list()).toMatchObject([{ platform: "echo", name: "Echo", description: "Loopback channel.", descriptions: LOCALIZED.descriptions }]);
  });

  test("a plugin of several platforms keeps its description off its drivers", async () => {
    const w = world();
    const pkg = pluginPackage({ ...CHANNEL_PLUGIN, permissions: { ...CHANNEL_PLUGIN.permissions, channel: ["echo", "echo-two"] }, manifestExtra: LOCALIZED });
    await w.engine.install(pkg, approve(pkg));
    await w.channels.startAll(() => undefined);
    await w.engine.enable("demo");
    const [driver] = w.channelDrivers.list();
    expect(driver).toMatchObject({ platform: "echo", description: "Loopback channel." });
    expect(driver?.descriptions).toBeUndefined();
  });

  test("the build tool writes them from definePlugin and refuses a language the console does not speak", async () => {
    const { buildPlugin, PluginBuildError } = await import("../packages/sdk/src/build-plugin");
    const project = (spec: string) => {
      const dir = mkdtempSync(join(tmpdir(), "tgseek-locales-"));
      disposers.push(() => rmSync(dir, { recursive: true, force: true }));
      mkdirSync(join(dir, "src"));
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "loc-demo", author: "tests" }));
      writeFileSync(join(dir, "src", "index.ts"), `import { definePlugin } from "@tgseek/sdk";\nexport default definePlugin({ id: "loc-demo", name: "Demo", description: "Demo plugin.", version: "1.0.0", ${spec} setup() {} });\n`);
      return dir;
    };
    const built = await buildPlugin({ cwd: project(`names: { "zh-CN": "演示" }, descriptions: { "zh-CN": "演示插件。" },`) });
    expect(built.manifest).toMatchObject({ name: "Demo", names: { "zh-CN": "演示" }, descriptions: { "zh-CN": "演示插件。" } });
    // An older core would refuse the manifest, so the build says which core it needs.
    expect(built.manifest.minCoreVersion).toBe(LOCALIZED_TEXT_MIN_CORE_VERSION);
    expect(built.warnings).toEqual([]);
    const pinned = await buildPlugin({ cwd: project(`descriptions: { en: "Demo plugin." },`), minCoreVersion: "0.6.5" });
    expect(pinned.manifest.minCoreVersion).toBe(LOCALIZED_TEXT_MIN_CORE_VERSION);
    expect(pinned.warnings.join(" ")).toContain("raised");
    const plain = await buildPlugin({ cwd: project("") });
    expect(plain.manifest.minCoreVersion).toBe(SDK_MIN_CORE_VERSION);
    expect(plain.manifest.names).toBeUndefined();
    expect(await buildPlugin({ cwd: project(`names: { fr: "Démo" },`) }).catch((err: unknown) => err)).toBeInstanceOf(PluginBuildError);
  });

  test("a marketplace entry keeps them; a malformed one is dropped without hiding the item", () => {
    const pkg = pluginPackage({ id: "demo" });
    const base = "https://plugins.example.com/";
    const entry = (extra: Record<string, unknown>) => {
      const { entry: _entry, ...fields } = pkg.manifest;
      return { ...fields, manifestUrl: `${base}demo/plugin.json`, sha256: sha256Of(JSON.stringify(pkg.manifest)), bundleUrl: `${base}demo/${pkg.sha256}.mjs`, bundleSha256: pkg.sha256, ...extra };
    };
    const good = parseMarketplaceIndex({ schemaVersion: 2, id: "s", name: "S", items: [entry(LOCALIZED)] });
    expect(good.items).toHaveLength(1);
    expect(good.items[0]).toMatchObject(LOCALIZED);
    const bad = parseMarketplaceIndex({ schemaVersion: 2, id: "s", name: "S", items: [entry({ names: { fr: "Démo" }, descriptions: 3 })] });
    expect(bad.items).toHaveLength(1);
    expect(bad.items[0]!.names).toBeUndefined();
    expect(bad.items[0]!.descriptions).toBeUndefined();
  });
});

describe("content-addressed hot upgrade", () => {
  test("v1.0.0 → v1.1.0 swaps the running code without a restart and survives one", async () => {
    const w = world();
    const v1 = pluginPackage({ ...TOOL_PLUGIN, version: "1.0.0" });
    const v2 = pluginPackage({ ...TOOL_PLUGIN, version: "1.1.0" });
    expect(v2.sha256).not.toBe(v1.sha256);

    await w.engine.install(v1, approve(v1));
    await w.engine.configure("demo", { label: "kept" });
    await w.engine.enable("demo");
    expect(await w.call("demo_version")).toEqual({ version: "1.0.0", label: "kept" });
    const first = await w.seenOf("demo", v1.sha256);

    // Same permissions, newer version: nothing to approve.
    expect(w.engine.preview(w.engine.parseManifest(v2.manifest), v2.sha256)).toMatchObject({
      action: "upgrade", installedVersion: "1.0.0", version: "1.1.0", requiresApproval: false,
      diff: { requiresApproval: false, riskEscalated: false, addedDomains: [], summary: ["Permissions are unchanged."] },
    });
    const upgraded = await w.engine.install(v2);
    expect(upgraded).toMatchObject({ version: "1.1.0", enabled: true, active: true, generation: 2, config: { label: "kept" }, installed: { sha256: v2.sha256 } });

    // The old fiber is gone, the new module is another instance, and the old file was cleaned up.
    expect(first.seen.events).toEqual(["setup:1.0.0:kept", "dispose:1.0.0"]);
    const second = await w.seenOf("demo", v2.sha256);
    expect(second.seen).not.toBe(first.seen);
    expect(second.seen.events).toEqual(["setup:1.1.0:kept"]);
    expect(await w.call("demo_version")).toEqual({ version: "1.1.0", label: "kept" });
    expect(w.files("demo")).toEqual([`${v2.sha256}.mjs`, "manifest.json"]);
    expect(w.repos.plugins.get("demo")).toMatchObject({ version: "1.1.0", sha256: v2.sha256, bundlePath: `plugins/demo/${v2.sha256}.mjs`, enabled: true, config: { label: "kept" } });
    expect(w.engine.manifestOf("demo")?.version).toBe("1.1.0");

    // Installing the same bytes again changes nothing and needs nothing.
    expect(w.engine.preview(w.engine.parseManifest(v2.manifest), v2.sha256)).toMatchObject({ action: "current", requiresApproval: false });

    // A version that does not start is rolled back: the running one answers again.
    const broken = pluginPackage({ ...TOOL_PLUGIN, version: "1.2.0", setup: `${VERSION_TOOL}\n    throw new Error("boom in 1.2.0");` });
    const failure = await w.engine.install(broken).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(PluginOperationError);
    expect(failure).toMatchObject({ code: "PLUGIN_START_FAILED", status: 409 });
    expect((failure as Error).message).toContain("boom in 1.2.0");
    expect(await w.call("demo_version")).toEqual({ version: "1.1.0", label: "kept" });
    expect(w.files("demo")).toEqual([`${v2.sha256}.mjs`, "manifest.json"]);
    expect(w.repos.plugins.get("demo")).toMatchObject({ version: "1.1.0", sha256: v2.sha256, enabled: true });
    expect(w.engine.get("demo")).toMatchObject({ version: "1.1.0", active: true });

    // Going back to an older version is possible, but never silently.
    expect(await codeOf(w.engine.install(v1))).toBe("APPROVAL_REQUIRED");
    expect(w.engine.preview(w.engine.parseManifest(v1.manifest), v1.sha256)).toMatchObject({ action: "downgrade", requiresApproval: true });

    // A restart finds the upgraded bundle, verifies its digest and starts it enabled.
    const restarted = world({ dataDir: w.dataDir, repos: w.repos });
    await restarted.engine.loadInstalled();
    expect(restarted.engine.list()).toMatchObject([{ id: "demo", version: "1.1.0", enabled: false, active: false, source: "installed" }]);
    await restarted.engine.startEnabled();
    expect(await restarted.call("demo_version")).toEqual({ version: "1.1.0", label: "kept" });
    expect(restarted.engine.get("demo")).toMatchObject({ enabled: true, active: true });
  });

  test("a bundle modified on disk is not loaded", async () => {
    const w = world();
    const pkg = pluginPackage(TOOL_PLUGIN);
    await w.engine.install(pkg, approve(pkg));
    await w.engine.enable("demo");
    writeFileSync(w.engine.store.bundleFile("demo", pkg.sha256), pkg.source + "\n// tampered\n");

    const restarted = world({ dataDir: w.dataDir, repos: w.repos });
    await restarted.engine.loadInstalled();
    await restarted.engine.startEnabled();
    expect(restarted.tools.has("demo_version")).toBe(false);
    expect(restarted.engine.list()).toMatchObject([{
      id: "demo", state: "error", enabled: false, active: false, removable: true, lastError: { code: "bundle_unusable" },
    }]);
    expect(await codeOf(restarted.engine.enable("demo"))).toBe("PLUGIN_BROKEN");
    // Reinstalling the reviewed bytes repairs it; different bytes under the same version would need approval.
    const repaired = await restarted.engine.install(pkg, approve(pkg));
    expect(repaired).toMatchObject({ enabled: true, active: true, state: "active" });
    expect(await restarted.call("demo_version")).toEqual({ version: "1.0.0", label: "demo" });
  });
});

describe("six permission domains and the approval gate", () => {
  test("manifests name all six domains with entries the core can enforce", () => {
    const valid = manifestOf({
      permissions: {
        channel: ["telegram"], tools: ["b_tool", "a_tool", "a_tool"], storage: ["plugin", "chat"],
        network: ["api.example.com", "*.example.org"], secrets: ["bot_token"], automation: ["interval", "playbook:demo-watch"],
      },
    });
    const parsed = pluginManifestSchema.parse(valid);
    // Canonical: sorted, without duplicates.
    expect(parsed.permissions).toEqual({
      channel: ["telegram"], tools: ["a_tool", "b_tool"], storage: ["chat", "plugin"],
      network: ["*.example.org", "api.example.com"], secrets: ["bot_token"], automation: ["interval", "playbook:demo-watch"],
    });
    expect(Object.keys(pluginPermissionsSchema.shape)).toEqual([...sdk.PERMISSION_DOMAINS] as string[]);
    expect(sdk.PERMISSION_DOMAINS).toEqual(["channel", "tools", "storage", "network", "secrets", "automation"]);

    const reject = (change: Record<string, unknown>) => pluginManifestSchema.safeParse({ ...valid, ...change }).success;
    const permissions = valid.permissions as Record<string, string[]>;
    const { automation: _automation, ...five } = permissions;
    expect(reject({ permissions: five })).toBe(false); // every domain is required
    expect(reject({ permissions: { ...permissions, shell: ["sh"] } })).toBe(false); // and there is no seventh
    for (const [domain, entry] of [
      ["channel", "Tele Gram"], ["tools", "sys_shutdown"], ["tools", "*"], ["storage", "global"], ["network", "https://example.com/x"],
      ["network", "exa mple.com"], ["secrets", "has space"], ["automation", "cron"], ["automation", "playbook:Bad Id"],
    ] as const) {
      expect(reject({ permissions: { ...permissions, [domain]: [entry] } })).toBe(false);
    }
    expect(reject({ schemaVersion: 1 })).toBe(false);
    expect(reject({ risk: "dangerous" })).toBe(false);
    expect(reject({ category: "games" })).toBe(false);
    expect(reject({ id: "core" })).toBe(false);
    expect(reject({ version: "1.0" })).toBe(false);
    expect(reject({ entry: "../outside.ts" })).toBe(false);
    expect(reject({ unknownField: true })).toBe(false);
    expect(reject({})).toBe(true);
  });

  test("diffPermissions reports what is new and whether the operator must approve it", () => {
    const grant = (risk: PermissionGrant["risk"], permissions: Parameters<typeof fullPermissions>[0] = {}): PermissionGrant =>
      ({ risk, permissions: fullPermissions(permissions) });
    const base = grant("standard", { tools: ["a_tool"], network: ["*.example.com"], storage: ["chat"] });

    // A first installation is always reviewed.
    expect(diffPermissions(null, base)).toMatchObject({
      requiresApproval: true, riskEscalated: false, addedDomains: ["tools", "storage", "network"], addedTools: ["a_tool"],
      addedNetworkDomains: ["*.example.com"], addedSecrets: [], risk: { from: null, to: "standard" },
    });
    // Unchanged permissions: a patch goes through by itself.
    expect(diffPermissions(base, base)).toEqual({
      requiresApproval: false, riskEscalated: false, addedDomains: [], addedNetworkDomains: [], addedSecrets: [], addedTools: [],
      added: fullPermissions(), removed: fullPermissions(), risk: { from: "standard", to: "standard" }, summary: ["Permissions are unchanged."],
    } as unknown as ReturnType<typeof diffPermissions>);
    // Order and duplicates do not matter; hosts a wildcard already covers are not new.
    expect(diffPermissions(base, grant("standard", { tools: ["a_tool", "a_tool"], network: ["api.example.com", "*.example.com"], storage: ["chat"] })).requiresApproval).toBe(false);
    // Dropping permissions never needs approval.
    expect(diffPermissions(base, grant("standard", { tools: ["a_tool"], network: ["*.example.com"] }))).toMatchObject({
      requiresApproval: false, removed: { storage: ["chat"] }, summary: ["No longer uses storage scopes: chat."],
    });

    // A new network host.
    expect(diffPermissions(base, grant("standard", { tools: ["a_tool"], network: ["*.example.com", "api.other.net"], storage: ["chat"] }))).toMatchObject({
      requiresApproval: true, riskEscalated: false, addedDomains: ["network"], addedNetworkDomains: ["api.other.net"],
      summary: ["New network hosts: api.other.net."],
    });
    // `*` is more than any list of hosts.
    expect(diffPermissions(base, grant("standard", { ...base.permissions, network: ["*"] })).addedNetworkDomains).toEqual(["*"]);
    // New tools, secrets and the tier that comes with them.
    expect(diffPermissions(base, grant("standard", { ...base.permissions, tools: ["a_tool", "b_tool"], secrets: ["bearer"] }))).toMatchObject({
      requiresApproval: true, riskEscalated: true, addedDomains: ["tools", "secrets"], addedTools: ["b_tool"], addedSecrets: ["bearer"],
      risk: { from: "standard", to: "elevated" },
    });
    // A higher declared tier alone is an escalation.
    expect(diffPermissions(grant("safe", { tools: ["a_tool"] }), grant("elevated", { tools: ["a_tool"] }))).toMatchObject({
      requiresApproval: true, riskEscalated: true, addedDomains: [], summary: ["Risk level rises from safe to elevated."],
    });
    expect(diffPermissions(grant("elevated"), grant("safe")).requiresApproval).toBe(false);

    // The tier a manifest states is a floor, never a discount.
    expect(minimumRisk(fullPermissions())).toBe("safe");
    expect(minimumRisk(fullPermissions({ network: ["example.com"] }))).toBe("standard");
    expect(minimumRisk(fullPermissions({ channel: ["telegram"] }))).toBe("elevated");
    expect(effectiveRisk(grant("safe", { secrets: ["*"] }))).toBe("elevated");
    expect(effectiveRisk(grant("elevated"))).toBe("elevated");
    expect(hostAllowed(["*.example.com"], "example.com")).toBe(false);
    expect(hostAllowed(["*.example.com"], "evilexample.com")).toBe(false);
    expect(hostAllowed(["*.example.com"], "API.Example.com.")).toBe(true);

    // The approval token is bound to the reviewed set, not to how it was written.
    expect(permissionsHash(base)).toBe(permissionsHash(grant("standard", { storage: ["chat"], network: ["*.example.com"], tools: ["a_tool"] })));
    expect(permissionsHash(base)).not.toBe(permissionsHash(grant("elevated", base.permissions)));
    expect(() => assertApproved(true, base, undefined)).toThrow(PluginApprovalError);
    expect(() => assertApproved(true, base, { approved: true })).not.toThrow();
    expect(() => assertApproved(true, base, { approved: true, permissionsHash: permissionsHash(base) })).not.toThrow();
    expect(() => assertApproved(false, base, { permissionsHash: "0".repeat(64) })).toThrow("changed since they were reviewed");
    expect(() => assertApproved(false, base, undefined)).not.toThrow();
  });

  test("installation and permission-expanding upgrades wait for approval; unchanged patches do not", async () => {
    const w = world();
    const v1 = pluginPackage({ ...TOOL_PLUGIN, version: "1.0.0" });

    // No approval, no installation: nothing reaches the disk or the database.
    expect(await codeOf(w.engine.install(v1))).toBe("APPROVAL_REQUIRED");
    expect(await codeOf(w.engine.install(v1, { approval: { approved: false } }))).toBe("APPROVAL_REQUIRED");
    // Approving something other than what would be installed does not count.
    expect(await codeOf(w.engine.install(v1, { approval: { approved: true, permissionsHash: "f".repeat(64) } }))).toBe("PERMISSIONS_CHANGED");
    expect(w.files("demo")).toEqual([]);
    expect(w.repos.plugins.get("demo")).toBeNull();
    expect(w.engine.list()).toEqual([]);

    await w.engine.install(v1, approve(v1));
    await w.engine.enable("demo");

    // Patch release with the same permissions: auto-approved.
    const patch = pluginPackage({ ...TOOL_PLUGIN, version: "1.0.1" });
    expect(await w.engine.install(patch)).toMatchObject({ version: "1.0.1", active: true });

    // An upgrade that starts using the network is held back, and the running version stays.
    const networked = pluginPackage({ ...TOOL_PLUGIN, version: "1.1.0", risk: "standard", permissions: { tools: ["demo_version"], network: ["api.example.com"] } });
    const preview = w.engine.preview(w.engine.parseManifest(networked.manifest), networked.sha256);
    expect(preview).toMatchObject({
      action: "upgrade", requiresApproval: true, risk: "standard",
      diff: { requiresApproval: true, riskEscalated: true, addedDomains: ["network"], addedNetworkDomains: ["api.example.com"], risk: { from: "safe", to: "standard" } },
    });
    expect(await codeOf(w.engine.install(networked))).toBe("APPROVAL_REQUIRED");
    expect(await codeOf(w.engine.install(networked, { approval: { approved: true, permissionsHash: permissionsHash(v1.manifest as unknown as PermissionGrant) } }))).toBe("PERMISSIONS_CHANGED");
    expect(await w.call("demo_version")).toEqual({ version: "1.0.1", label: "demo" });
    expect(w.files("demo")).toEqual([`${patch.sha256}.mjs`, "manifest.json"]);
    expect(w.engine.get("demo")).toMatchObject({ version: "1.0.1", permissions: { network: [] } });

    // Raising the tier without a new permission is held back just the same.
    const riskier = pluginPackage({ ...TOOL_PLUGIN, version: "1.0.2", risk: "elevated" });
    expect(w.engine.preview(w.engine.parseManifest(riskier.manifest))).toMatchObject({ requiresApproval: true, diff: { riskEscalated: true, addedDomains: [] } });
    expect(await codeOf(w.engine.install(riskier))).toBe("APPROVAL_REQUIRED");

    // With the reviewed hash it goes through, hot.
    const approved = await w.engine.install(networked, { approval: { approved: true, permissionsHash: preview.permissionsHash } });
    expect(approved).toMatchObject({ version: "1.1.0", risk: "standard", active: true, permissions: { network: ["api.example.com"] }, installed: { permissionsHash: preview.permissionsHash } });
    expect(await w.call("demo_version")).toEqual({ version: "1.1.0", label: "demo" });
    expect(w.repos.plugins.get("demo")).toMatchObject({ risk: "standard", permissions: { network: ["api.example.com"] } });
  });

  test("the manifest is the grant: code cannot claim more, and cannot use more", async () => {
    const w = world();
    // The code declares a tool the manifest does not list.
    const lying = pluginPackage({ permissions: { tools: [] }, declared: { permissions: { tools: ["demo_version"] } }, setup: VERSION_TOOL });
    expect(await codeOf(w.engine.install(lying, approve(lying)))).toBe("MANIFEST_MISMATCH");
    const wrongVersion = pluginPackage({ declared: { version: "9.9.9" } });
    expect(await codeOf(w.engine.install(wrongVersion, approve(wrongVersion)))).toBe("MANIFEST_MISMATCH");
    const wrongRisk = pluginPackage({ risk: "standard", declared: { risk: "safe" } });
    expect(await codeOf(w.engine.install(wrongRisk, approve(wrongRisk)))).toBe("MANIFEST_MISMATCH");
    expect(w.files("demo")).toEqual([]);

    // The code declares nothing and simply tries: the facade refuses at run time.
    const quiet = pluginPackage({ undeclared: true, permissions: { storage: ["plugin"] }, setup: VERSION_TOOL });
    await w.engine.install(quiet, approve(quiet));
    const failure = await w.engine.enable("demo").catch((err: unknown) => err);
    expect(failure).toMatchObject({ code: "PLUGIN_START_FAILED" });
    expect((failure as Error).message).toContain('no "tools" permission for demo_version');
    expect(w.tools.has("demo_version")).toBe(false);
    expect(w.engine.get("demo")).toMatchObject({ enabled: false, active: false });
    expect(w.repos.plugins.get("demo")).toMatchObject({ enabled: false });
  });

  test("kinds and cores this build cannot serve are refused before anything is stored", async () => {
    const w = world();
    const template = pluginPackage({ kind: "template" });
    expect(await codeOf(w.engine.install(template, approve(template)))).toBe("UNSUPPORTED_KIND");
    const future = pluginPackage({ minCoreVersion: "9.0.0" });
    expect(w.engine.preview(w.engine.parseManifest(future.manifest))).toMatchObject({ compatible: false });
    expect(await codeOf(w.engine.install(future, approve(future)))).toBe("CORE_TOO_OLD");
    expect(await codeOf(w.engine.install({ manifest: { ...manifestOf(), id: "web-admin" }, bundle: pluginPackage().bundle }))).toBe("INVALID_MANIFEST");
    expect(await codeOf(w.engine.install({ manifest: { id: "demo" }, bundle: pluginPackage().bundle }))).toBe("INVALID_MANIFEST");
    expect(existsSync(join(w.dataDir, "plugins"))).toBe(false);
  });
});

describe("SHA-256 verification and Marketplace v2", () => {
  test("a bundle that is not the expected one, or reaches outside the host modules, is rejected", async () => {
    const w = world();
    const pkg = pluginPackage(TOOL_PLUGIN);
    const other = pluginPackage({ ...TOOL_PLUGIN, head: "// one byte of difference" });

    expect(await codeOf(w.engine.install({ ...pkg, expectedSha256: other.sha256 }, approve(pkg)))).toBe("BUNDLE_SHA256_MISMATCH");
    expect(await codeOf(w.engine.install({ ...pkg, bundle: other.bundle, expectedSha256: pkg.sha256 }, approve(pkg)))).toBe("BUNDLE_SHA256_MISMATCH");
    expect(() => w.engine.store.saveBundle("demo", other.sha256, pkg.bundle)).toThrow("does not match its SHA-256");
    expect(w.files("demo")).toEqual([]);
    expect(w.repos.plugins.get("demo")).toBeNull();

    const bytes = (source: string) => new TextEncoder().encode(source);
    const inspect = (source: string) => codeOf(() => inspectBundle(bytes(source)));
    expect(await inspect(`import { readFileSync } from "node:fs"; export default 1;`)).toBe("BUNDLE_FORBIDDEN_IMPORT");
    expect(await inspect(`import { spawn } from "child_process"; export default 1;`)).toBe("BUNDLE_FORBIDDEN_IMPORT");
    expect(await inspect(`import x from "./sibling.mjs"; export default x;`)).toBe("BUNDLE_FORBIDDEN_IMPORT");
    expect(await inspect(`import x from "https://example.com/x.mjs"; export default x;`)).toBe("BUNDLE_FORBIDDEN_IMPORT");
    expect(await inspect(`export default await import("cordis");`)).toBe("BUNDLE_FORBIDDEN_IMPORT");
    expect(await inspect(`const fs = require("fs"); export default fs;`)).toBe("BUNDLE_FORBIDDEN_IMPORT");
    expect(await inspect(`export default {`)).toBe("BUNDLE_INVALID");
    expect(await inspect("")).toBe("BUNDLE_INVALID");
    expect(inspectBundle(bytes(`import { createHash } from "node:crypto"; import { z } from "zod"; export default z;`)).imports).toEqual(["node:crypto", "zod"]);

    // Valid JavaScript whose default export did not come from the host's definePlugin is not a plugin.
    const bare = pluginPackage();
    const plain = bytes(`export default { id: "demo", version: "1.0.0", schemaVersion: 2, sdk: 2, setup() {} };`);
    expect(await codeOf(w.engine.install({ manifest: bare.manifest, bundle: plain }, approve(bare)))).toBe("BUNDLE_NO_PLUGIN");
    const throwing = bytes(`throw new Error("top-level failure");\nexport default 1;`);
    expect(await codeOf(w.engine.install({ manifest: bare.manifest, bundle: throwing }, approve(bare)))).toBe("BUNDLE_LOAD_FAILED");
    expect(w.files("demo")).toEqual([]);
    expect(w.engine.list()).toEqual([]);
  });

  test("a v2 index is parsed entry by entry", () => {
    const pkg = pluginPackage(TOOL_PLUGIN);
    const entry = (over: Record<string, unknown> = {}) => {
      const { entry: _entry, ...manifest } = pkg.manifest;
      return {
        ...manifest, manifestUrl: "https://plugins.example.com/demo/plugin.json", sha256: sha256Of(JSON.stringify(pkg.manifest)),
        bundleUrl: `https://plugins.example.com/dist/demo/${pkg.sha256}.mjs`, bundleSha256: pkg.sha256.toUpperCase(), ...over,
      };
    };
    const parsed = parseMarketplaceIndex({
      schemaVersion: 2, id: "official", name: "tgseek Official", updatedAt: "2026-12-01T00:00:00Z",
      items: [
        entry(),
        entry({ id: "second", permissions: fullPermissions({ network: ["b.example.com", "a.example.com"] }), risk: "standard" }),
        { schemaVersion: 1, id: "legacy-declarative", kind: "plugin", name: "Old", description: "v1", version: "1.0.0", manifestUrl: "https://x.example.com/p.json", sha256: "0".repeat(64) },
        entry(), // duplicate id
        entry({ id: "no-digest", bundleSha256: "abc" }),
        entry({ id: "plain-http", bundleUrl: "http://plugins.example.com/x.mjs" }),
        entry({ id: "core" }),
        entry({ id: "bad-perms", permissions: { tools: [] } }),
        null,
      ],
    });
    expect(parsed.items.map((item) => item.id)).toEqual(["demo", "second"]);
    expect(parsed).toMatchObject({ legacy: 2, skipped: 5 });
    expect(parsed.items[0]).toMatchObject({ schemaVersion: 2, kind: "plugin", version: "1.0.0", minCoreVersion: "0.4.0", bundleSha256: pkg.sha256, permissions: fullPermissions(TOOL_PLUGIN.permissions) });
    expect(parsed.items[1]?.permissions.network).toEqual(["a.example.com", "b.example.com"]);
    // The v1 index format is not read at all.
    expect(() => parseMarketplaceIndex({ schemaVersion: 1, id: "official", name: "Old", items: [] })).toThrow();
    expect(() => parseMarketplaceIndex({ schemaVersion: 2, id: "official", name: "No items" })).toThrow();
  });

  test("the marketplace installs and upgrades only what matches the digests of its index", async () => {
    const w = world();
    expect(OFFICIAL_SOURCE.url).toBe("https://raw.githubusercontent.com/DejavuMoe/tgseek-plugins/master/marketplace.json");
    const root = "https://raw.githubusercontent.com/DejavuMoe/tgseek-plugins/master/";
    const custom = "https://plugins.example.com/";
    const served = new Map<string, TestPackage["bundle"] | string>();
    const requests: string[] = [];
    const http = new ReadOnlyHttpClient({
      lookup: async () => ["93.184.216.34"],
      fetchImpl: (async (url: URL) => {
        requests.push(url.href);
        const body = served.get(url.href);
        return body === undefined ? new Response(null, { status: 404 }) : new Response(body);
      }) as unknown as typeof fetch,
    });
    /** Publishes packages the way `scripts/build-plugins.ts` lays them out, and returns the index. */
    const publish = (base: string, packages: TestPackage[], tamper: { bundle?: boolean; manifest?: boolean } = {}) => {
      const items = packages.map((pkg) => {
        const id = String(pkg.manifest.id);
        const manifestText = JSON.stringify(pkg.manifest, null, 2);
        const manifestUrl = `${base}plugins/${id}/plugin.json`;
        const bundleUrl = `${base}dist/${id}/${pkg.sha256}.mjs`;
        served.set(manifestUrl, tamper.manifest ? manifestText.replace("Test plugin", "Other plugin") : manifestText);
        served.set(bundleUrl, tamper.bundle ? pkg.source + "\n// swapped on the server\n" : pkg.bundle);
        const { entry: _entry, ...fields } = pkg.manifest;
        return { ...fields, manifestUrl, sha256: sha256Of(manifestText), bundleUrl, bundleSha256: pkg.sha256 };
      });
      served.set(`${base}marketplace.json`, JSON.stringify({ schemaVersion: 2, id: "source", name: "Source", items }));
    };
    const market = new MarketplaceService(w.repos.settings, http, w.engine, silentLog);

    const v1 = pluginPackage({ ...TOOL_PLUGIN, version: "1.0.0" });
    const template = pluginPackage({ id: "daily-digest", kind: "template" });
    const future = pluginPackage({ id: "from-the-future", minCoreVersion: "9.0.0" });
    publish(root, [v1, template, future]);
    served.set(`${root}marketplace.json`, JSON.stringify({
      ...JSON.parse(String(served.get(`${root}marketplace.json`))) as { items: unknown[] },
      items: [...(JSON.parse(String(served.get(`${root}marketplace.json`))) as { items: unknown[] }).items, { schemaVersion: 1, id: "old-style" }],
    }));

    const catalog = await market.fetchCatalog();
    expect(requests).toEqual([OFFICIAL_SOURCE.url]);
    expect(catalog.sources).toMatchObject([{ id: "official", builtin: true, enabled: true, legacy: 1, skipped: 0, fetchedAt: expect.any(Number) }]);
    expect(catalog.items.map(({ id, installable, compatible, installedVersion, updateAvailable }) => ({ id, installable, compatible, installedVersion, updateAvailable }))).toEqual([
      { id: "demo", installable: true, compatible: true, installedVersion: null, updateAvailable: false },
      { id: "daily-digest", installable: false, compatible: true, installedVersion: null, updateAvailable: false },
      { id: "from-the-future", installable: false, compatible: false, installedVersion: null, updateAvailable: false },
    ]);
    expect(market.cachedItems().map((item) => item.id)).toEqual(["demo", "daily-digest", "from-the-future"]);

    // Review, then install with the reviewed hash. Nothing is downloaded for a review.
    const { preview } = await market.inspect("official", "demo");
    expect(preview).toMatchObject({ action: "install", requiresApproval: true, sha256: v1.sha256, permissions: fullPermissions(TOOL_PLUGIN.permissions) });
    expect(requests).toHaveLength(1);
    expect(await codeOf(market.install("official", "demo"))).toBe("APPROVAL_REQUIRED");
    expect(await codeOf(market.install("official", "daily-digest", { approved: true }))).toBe("UNSUPPORTED_KIND");
    expect(await codeOf(market.install("official", "from-the-future", { approved: true }))).toBe("CORE_TOO_OLD");
    expect(await codeOf(market.install("official", "missing", { approved: true }))).toBe("ITEM_NOT_FOUND");
    expect(w.engine.list()).toEqual([]);
    const installed = await market.install("official", "demo", { approved: true, permissionsHash: preview.permissionsHash });
    expect(installed).toMatchObject({ id: "demo", version: "1.0.0", enabled: false, installed: { sourceId: "official", sha256: v1.sha256 } });
    await w.engine.enable("demo");
    expect((await market.fetchCatalog()).items[0]).toMatchObject({ id: "demo", installedVersion: "1.0.0", updateAvailable: false });
    expect(await market.upgradeFor("demo")).toBeNull();
    expect(await codeOf(market.upgradeFor("absent"))).toBe("PLUGIN_NOT_INSTALLED");

    // A source whose files do not match its own index installs nothing.
    const v2 = pluginPackage({ ...TOOL_PLUGIN, version: "1.1.0" });
    publish(root, [v2], { bundle: true });
    expect((await market.fetchCatalog({ force: true })).items).toMatchObject([{ id: "demo", version: "1.1.0", installedVersion: "1.0.0", updateAvailable: true }]);
    expect(await codeOf(market.install("official", "demo"))).toBe("BUNDLE_SHA256_MISMATCH");
    publish(root, [v2], { manifest: true });
    await market.fetchCatalog({ force: true });
    expect(await codeOf(market.install("official", "demo"))).toBe("MANIFEST_SHA256_MISMATCH");
    expect(await w.call("demo_version")).toEqual({ version: "1.0.0", label: "demo" });
    expect(w.files("demo")).toEqual([`${v1.sha256}.mjs`, "manifest.json"]);

    // The honest v1.1.0 has the same permissions: a hot upgrade without another approval.
    publish(root, [v2]);
    await market.fetchCatalog({ force: true });
    const upgrade = await market.upgradeFor("demo");
    expect(upgrade).toMatchObject({ sourceId: "official", item: { version: "1.1.0" }, preview: { action: "upgrade", requiresApproval: false } });
    expect(await market.install("official", "demo")).toMatchObject({ version: "1.1.0", active: true, installed: { sha256: v2.sha256 } });
    expect(await w.call("demo_version")).toEqual({ version: "1.1.0", label: "demo" });

    // Custom sources: added, switched off, removed. The official one can only be switched off.
    const v3 = pluginPackage({ ...TOOL_PLUGIN, version: "1.2.0", risk: "standard", permissions: { tools: ["demo_version"], network: ["api.example.com"] } });
    publish(custom, [v3]);
    expect(await codeOf(market.addSource("Plain", "http://plugins.example.com/marketplace.json"))).toBe("INVALID_SOURCE");
    const sources = await market.addSource("Community", `${custom}marketplace.json`);
    const communityId = sources[1]!.id;
    expect(sources).toMatchObject([{ id: "official" }, { name: "Community", builtin: false, enabled: true }]);
    expect(await codeOf(market.addSource("Again", `${custom}marketplace.json`))).toBe("SOURCE_EXISTS");
    // The newer version in the other source expands permissions: found, but not installed without approval.
    const offered = await market.upgradeFor("demo");
    expect(offered).toMatchObject({ sourceId: communityId, item: { version: "1.2.0" }, preview: { requiresApproval: true, diff: { addedNetworkDomains: ["api.example.com"] } } });
    expect(await codeOf(market.install(communityId, "demo"))).toBe("APPROVAL_REQUIRED");
    expect(market.setSourceEnabled(communityId, false)).toMatchObject([{ id: "official" }, { id: communityId, enabled: false }]);
    expect(await codeOf(market.install(communityId, "demo", { approved: true }))).toBe("SOURCE_DISABLED");
    expect((await market.fetchCatalog()).items.map((item) => item.sourceId)).toEqual(["official"]);
    expect(market.removeSource(communityId)).toEqual([OFFICIAL_SOURCE]);
    expect(await codeOf(() => market.removeSource(communityId))).toBe("SOURCE_NOT_FOUND");
    expect(market.removeSource("official")).toEqual([{ ...OFFICIAL_SOURCE, enabled: false }]);
    expect((await market.fetchCatalog()).items).toEqual([]);

    // Direct HTTPS URLs: reviewed first, then installed only if the server still sends those bytes.
    const urls = { manifestUrl: `${custom}plugins/demo/plugin.json`, bundleUrl: `${custom}dist/demo/${v3.sha256}.mjs` };
    const direct = await market.previewUrl(urls);
    expect(direct).toMatchObject({ action: "upgrade", version: "1.2.0", sha256: v3.sha256, requiresApproval: true });
    expect(await codeOf(market.previewUrl({ ...urls, bundleUrl: "http://plugins.example.com/x.mjs" }))).toBe("INVALID_URL");
    expect(await codeOf(market.installUrl({ ...urls, bundleSha256: v2.sha256 }, { approved: true, permissionsHash: direct.permissionsHash }))).toBe("BUNDLE_SHA256_MISMATCH");
    served.set(urls.bundleUrl, v3.source + "\n// swapped\n");
    expect(await codeOf(market.previewUrl(urls))).toBe("BUNDLE_SHA256_MISMATCH"); // the file name is a digest too
    served.set(urls.bundleUrl, v3.bundle);
    expect(await codeOf(market.installUrl({ ...urls, bundleSha256: v3.sha256 }))).toBe("APPROVAL_REQUIRED");
    expect(await market.installUrl({ ...urls, bundleSha256: v3.sha256 }, { approved: true, permissionsHash: direct.permissionsHash }))
      .toMatchObject({ version: "1.2.0", risk: "standard", active: true, installed: { sourceId: null, sha256: v3.sha256 } });
    expect(await w.call("demo_version")).toEqual({ version: "1.2.0", label: "demo" });
    expect(await codeOf(market.previewUrl({ manifestUrl: `${custom}missing.json`, bundleUrl: urls.bundleUrl }))).toBe("DOWNLOAD_FAILED");
  });
});
