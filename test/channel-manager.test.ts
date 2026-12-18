import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { ChannelDriverRegistry, type DriverRegistration, type InstanceBase } from "../src/channels/drivers";
import { ChannelManager, ChannelManagerError } from "../src/channels/manager";
import { ChannelRegistry } from "../src/channels/registry";
import type { ChannelCommand, InboundEvent } from "../src/channels/types";
import { errorText } from "../src/i18n";
import type { ChannelInstanceContext } from "../src/sdk/types";
import type { EgressRoute } from "../src/web/proxy-router";
import { freshRepos, inbound, silentLog } from "./helpers";

const CAPABILITIES = {
  richFormat: "plain", maxMessageLength: 1000, supportsThreads: false, supportsEdit: false, supportsDelete: false,
  supportsFiles: false, supportsTyping: false, supportsButtons: false, supportsModeration: false,
} as const;

const disposers: (() => unknown)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

/** A driver registered the way the SDK runtime would, recording every instance context it receives. */
function harness(egress: ConstructorParameters<typeof ChannelDriverRegistry>[2] = {}) {
  const repos = freshRepos();
  disposers.push(() => repos.db.close());
  const tokens = new Map([
    ["tok-a", { kind: "verify", scopeKey: "alpha:chat:-1", expiresAt: Date.now() + 60_000 }],
    ["tok-b", { kind: "verify", scopeKey: "beta:chat:-2", expiresAt: Date.now() + 60_000 }],
  ]);
  const pending = new Set(["alpha:chat:-1/u1", "beta:chat:-2/u1"]);
  const channels = new ChannelRegistry(silentLog);
  const drivers = new ChannelDriverRegistry(channels, repos.channels, egress, silentLog, {
    actions: { get: (token) => tokens.get(token) },
    verifications: { get: (scopeKey, userId) => (pending.has(`${scopeKey}/${userId}`) ? { expiresAt: Date.now() + 1000 } : null) },
  });
  const contexts = new Map<string, InstanceBase>();
  const sinks = new Map<string, (event: InboundEvent) => Promise<void> | void>();
  const events: string[] = [];
  const registration: DriverRegistration = {
    pluginId: "multi-plugin",
    hosts: ["api.multi.example"],
    secretKinds: ["multi_token"],
    driver: {
      platform: "multi",
      name: "Multi",
      description: "Test driver with many accounts.",
      capabilities: CAPABILITIES,
      instanceConfigSchema: z.object({ token: z.string().min(3), mode: z.enum(["poll", "hook"]).default("poll") }),
      createInstance(ctx: ChannelInstanceContext) {
        const id = ctx.instanceId;
        return {
          async start(sink: (event: InboundEvent) => Promise<void> | void) { sinks.set(id, sink); events.push(`start:${id}`); },
          async stop() { events.push(`stop:${id}`); },
          async handleWebhook(req: Request) { return new Response(`hook:${id}:${new URL(req.url).pathname}`); },
          port: { identity: { platform: "multi", id: `bot-${id}`, name: id }, async send() { return "1"; } },
        };
      },
    },
    context(base) {
      contexts.set(base.instance.id, base);
      return {
        instanceId: base.instance.id, platform: base.instance.platform, name: base.instance.name, config: base.config,
        proxyMode: base.instance.proxyMode, signal: base.signal, http: base.http, webhookPath: base.webhookPath, wsPath: base.wsPath,
        inbound: base.inbound, actions: base.actions, verification: base.verification, reportStatus: base.reportStatus,
      } as unknown as ChannelInstanceContext;
    },
  };
  const manager = new ChannelManager({ drivers, repo: repos.channels, channels, log: silentLog });
  disposers.push(() => drivers.stopAll());
  return { repos, channels, drivers, manager, registration, contexts, events, sinks };
}

describe("ChannelManager", () => {
  test("runs several instances of one driver side by side, each with its own lifecycle", async () => {
    const { channels, drivers, manager, registration, contexts, events, sinks } = harness();
    const received: InboundEvent[] = [];
    await channels.startAll((event) => { received.push(event); });

    // Without the driver nothing can be created.
    await expect(manager.create({ id: "alpha", platform: "multi", name: "A" })).rejects.toMatchObject({ status: 409, code: "CHANNEL_DRIVER_MISSING" });
    drivers.register(registration);
    expect(manager.drivers()).toMatchObject([{ platform: "multi", pluginId: "multi-plugin", configSchema: { type: "object" }, secretKinds: ["multi_token"] }]);

    // Settings are validated against the driver's Zod schema; the preview shows defaults, while stored inputs remain unchanged.
    expect(manager.validateConfig("multi", { token: "abc" })).toEqual({ ok: true, config: { token: "abc", mode: "poll" } });
    expect(manager.validateConfig("multi", { token: "x" })).toMatchObject({ ok: false, error: expect.stringContaining("token") });
    expect(manager.validateConfig("nope", {})).toMatchObject({ ok: false });
    await expect(manager.create({ id: "alpha", platform: "multi", name: "A", config: { token: "x" } })).rejects.toMatchObject({ status: 400, code: "CHANNEL_CONFIG_INVALID" });
    await expect(manager.create({ id: "Not Valid", platform: "multi", name: "A" })).rejects.toBeInstanceOf(ChannelManagerError);
    // The console words the error for the operator; its message (logs, API fallback) is English.
    const invalid = await manager.create({ id: "Not Valid", platform: "multi", name: "A" }).catch((err: unknown) => err);
    expect(invalid).toMatchObject({ name: "ChannelManagerError", status: 400, code: "CHANNEL_ID_INVALID" });
    expect((invalid as Error).message).toBe("A channel instance ID may contain only lowercase letters, digits and hyphens.");
    expect(errorText(invalid, "zh-CN")).toBe("通道实例编号只能包含小写字母、数字和连字符。");

    const alpha = await manager.create({ id: "alpha", platform: "multi", name: "A", config: { token: "aaa" }, enabled: true });
    const beta = await manager.create({ id: "beta", platform: "multi", name: "B", config: { token: "bbb", mode: "hook" }, enabled: true, proxyMode: "direct" });
    expect(alpha).toMatchObject({ id: "alpha", state: "running", running: true, driverAvailable: true, config: { token: "aaa" }, webhookPath: "/webhooks/channel/alpha", wsPath: "/ws/channel/alpha" });
    expect(beta).toMatchObject({ id: "beta", state: "running", proxyMode: "direct", config: { mode: "hook" } });
    await expect(manager.create({ id: "beta", platform: "multi", name: "B2", config: { token: "bbb" } })).rejects.toMatchObject({ code: "CHANNEL_EXISTS" });
    // A created-but-disabled instance stays off.
    expect(await manager.create({ id: "gamma", platform: "multi", name: "C", config: { token: "ccc" } })).toMatchObject({ enabled: false, state: "disabled", running: false });
    expect(manager.list().map((row) => [row.id, row.state])).toEqual([["alpha", "running"], ["beta", "running"], ["gamma", "disabled"]]);
    expect(events).toEqual(["start:alpha", "start:beta"]);

    // Each instance gets its own paths and a dispatcher that only accepts its own events.
    const a = contexts.get("alpha")!;
    expect([a.webhookPath, a.wsPath]).toEqual(["/webhooks/channel/alpha", "/ws/channel/alpha"]);
    expect(await a.inbound.dispatch({ type: "message", message: inbound({ text: "hi", instanceId: "alpha" }) })).toBe(true);
    expect(received).toHaveLength(1);
    await expect(a.inbound.dispatch({ type: "message", message: inbound({ text: "spoof", instanceId: "beta" }) })).rejects.toThrow("cannot dispatch events of beta");
    expect(received).toHaveLength(1);
    // The sink handed to start() checks the same: a service event naming another instance never reaches its rules.
    const service = { instanceId: "beta", platform: "multi", chatId: "-2", chatType: "group", chatTitle: "B", messageId: "9", kind: "other", timestampMs: 1 } as const;
    await expect(Promise.resolve(sinks.get("alpha")!({ type: "service", service }))).rejects.toThrow("cannot deliver events of beta");
    await sinks.get("alpha")!({ type: "message", message: inbound({ text: "own", instanceId: "alpha" }) });
    expect(received).toHaveLength(2);

    // Button tokens and pending verifications of other instances are invisible.
    expect(a.actions.lookup("tok-a")).toMatchObject({ kind: "verify", scopeKey: "alpha:chat:-1" });
    expect(a.actions.lookup("tok-b")).toBeNull();
    expect(a.actions.lookup("missing")).toBeNull();
    expect(a.verification.isPending("alpha:chat:-1", "u1")).toBe(true);
    expect(a.verification.isPending("beta:chat:-2", "u1")).toBe(false);
    expect(contexts.get("beta")!.verification.isPending("beta:chat:-2", "u1")).toBe(true);

    // Webhooks reach the right instance.
    const hook = await manager.handleWebhook("beta", new Request("http://x/webhooks/channel/beta/events", { method: "POST" }));
    expect(await hook!.text()).toBe("hook:beta:/webhooks/channel/beta/events");
    expect(await manager.handleWebhook("gamma", new Request("http://x/"))).toBeNull();
    expect(await manager.handleWebhook("../etc", new Request("http://x/"))).toBeNull();

    // Stopping one instance leaves the other running; its old context goes dead.
    expect(await manager.stop("alpha")).toMatchObject({ enabled: false, state: "disabled", running: false });
    expect(a.signal.aborted).toBe(true);
    expect(await a.inbound.dispatch({ type: "message", message: inbound({ text: "late", instanceId: "alpha" }) })).toBe(false);
    expect(channels.has("alpha")).toBe(false);
    expect(channels.has("beta")).toBe(true);
    await expect(manager.restart("alpha")).rejects.toMatchObject({ status: 409, code: "CHANNEL_DISABLED" });

    // Restart builds a new adapter with the stored settings; a settings change is validated first.
    const before = contexts.get("beta");
    await manager.restart("beta");
    expect(events.slice(-2)).toEqual(["stop:beta", "start:beta"]);
    expect(contexts.get("beta")).not.toBe(before);
    await expect(manager.update("beta", { config: { token: "" } })).rejects.toMatchObject({ code: "CHANNEL_CONFIG_INVALID" });
    expect(await manager.update("beta", { config: { token: "newtoken" }, name: "Beta" })).toMatchObject({ name: "Beta", config: { token: "newtoken" }, state: "running" });
    expect(await manager.start("alpha")).toMatchObject({ enabled: true, state: "running" });
    expect(contexts.get("alpha")).not.toBe(a);

    expect(await manager.delete("beta")).toBe(true);
    expect(await manager.delete("beta")).toBe(false);
    expect(channels.has("beta")).toBe(false);
    expect(manager.get("beta")).toBeNull();
    await expect(manager.start("beta")).rejects.toMatchObject({ status: 404, code: "CHANNEL_NOT_FOUND" });
  });

  test("an instance whose driver goes away is shown as unavailable and starts again with it", async () => {
    const { channels, drivers, manager, registration } = harness();
    await channels.startAll(() => undefined);
    const unregister = drivers.register(registration);
    await manager.create({ id: "alpha", platform: "multi", name: "A", config: { token: "aaa" }, enabled: true });
    await unregister();
    expect(manager.get("alpha")).toMatchObject({ enabled: true, state: "unavailable", driverAvailable: false, running: false });
    drivers.register(registration);
    await Bun.sleep(10);
    expect(manager.get("alpha")).toMatchObject({ state: "running", running: true });
  });

  test("a driver waiting for a QR scan surfaces awaiting_qr with the QR content", async () => {
    const { channels, drivers, manager, registration, contexts } = harness();
    await channels.startAll(() => undefined);
    drivers.register(registration);
    await manager.create({ id: "alpha", platform: "multi", name: "A", config: { token: "aaa" }, enabled: true });
    contexts.get("alpha")!.reportStatus({ state: "awaiting_qr", qr: "https://example.test/qr", qrStatus: "wait" });
    expect(manager.get("alpha")).toMatchObject({ state: "awaiting_qr", status: { qr: "https://example.test/qr", qrStatus: "wait" } });
    contexts.get("alpha")!.reportStatus({ state: "running" });
    expect(manager.get("alpha")).toMatchObject({ state: "running" });
  });

  test("a credential in what a driver reports is masked before it is stored or shown (DU-80)", async () => {
    const { channels, drivers, manager, registration, contexts, repos } = harness();
    await channels.startAll(() => undefined);
    drivers.register(registration);
    await manager.create({ id: "alpha", platform: "multi", name: "A", config: { token: "aaa" }, enabled: true });
    const token = "123456789:" + "A".repeat(35);
    contexts.get("alpha")!.reportStatus({
      state: "error", lastError: `request to https://api.example/bot${token}/getMe failed`,
      problems: [{ code: "net", message: `Authorization: Bearer ${"b".repeat(24)}` }],
    });
    const stored = JSON.stringify(repos.channels.get("alpha")?.status);
    expect(stored).not.toContain(token);
    expect(stored).not.toContain("b".repeat(24));
    expect(stored).toContain("getMe failed");
    expect(JSON.stringify(manager.get("alpha"))).not.toContain(token);

    // An error thrown while starting takes another road to the console (the registry's health) and is masked too.
    const create = registration.driver.createInstance.bind(registration.driver);
    registration.driver.createInstance = (ctx: ChannelInstanceContext) => ({
      ...create(ctx), async start() { throw new Error(`request to https://api.example/bot${token}/getMe failed`); },
    });
    await manager.create({ id: "beta", platform: "multi", name: "B", config: { token: "bbb" }, enabled: true }).catch(() => undefined);
    const shown = JSON.stringify(manager.get("beta"));
    expect(shown).toContain("getMe failed");
    expect(shown).not.toContain(token);
  });

  test("OP-41 publishes changed and empty command menus only for drivers that support them", async () => {
    const { channels, drivers, manager, registration } = harness();
    await channels.startAll(() => undefined);
    const menus: (readonly ChannelCommand[])[] = [];
    const create = registration.driver.createInstance.bind(registration.driver);
    registration.driver.createInstance = async (ctx: ChannelInstanceContext) => {
      const adapter = await create(ctx);
      if (ctx.instanceId === "alpha") {
        adapter.port.setCommands = async (commands) => {
          ctx.signal.throwIfAborted();
          menus.push(commands);
        };
      }
      return adapter;
    };
    drivers.register(registration);
    for (const id of ["alpha", "beta"]) {
      await manager.create({ id, platform: "multi", name: id, config: { token: "abc" }, enabled: true });
    }
    expect(channels.port("beta").setCommands).toBeUndefined();
    const port = channels.port("alpha");
    expect(port.setCommands).toBeFunction();
    const initial = [{ name: "help", description: "Help" }];
    const changed = [...initial, { name: "status", description: "Status" }];
    await port.setCommands!(initial);
    await port.setCommands!(changed);
    await port.setCommands!([]);

    await manager.stop("alpha");
    expect(channels.findPort("alpha")).toBeUndefined();
    await expect(port.setCommands!(initial)).rejects.toThrow();
    expect(menus).toEqual([initial, changed, []]);
  });

  test("what a driver reports while it starts is kept, not replaced by a bare running", async () => {
    const { channels, drivers, manager, registration } = harness();
    await channels.startAll(() => undefined);
    const create = registration.driver.createInstance.bind(registration.driver);
    registration.driver.createInstance = (ctx: ChannelInstanceContext) => {
      const adapter = create(ctx);
      return { ...adapter, async start() { ctx.reportStatus({ state: "connected", account: "@bot", problems: [{ code: "group_privacy", message: "Group privacy mode is on." }] }); } };
    };
    drivers.register(registration);
    await manager.create({ id: "alpha", platform: "multi", name: "A", config: { token: "aaa" }, enabled: true });
    expect(manager.get("alpha")).toMatchObject({ status: { state: "connected", account: "@bot", problems: [{ code: "group_privacy" }] } });
    // A restart goes the same way.
    await manager.restart("alpha");
    expect(manager.get("alpha")).toMatchObject({ status: { state: "connected", problems: [{ code: "group_privacy" }] } });
  });

  test("instance HTTP follows the proxy router: per-instance mode, fail closed, only the plugin's hosts", async () => {
    const seen: { url: string; proxy: unknown }[] = [];
    let proxyWorking = true;
    const route = (mode: string): EgressRoute => {
      if (mode === "direct") return { remoteDns: false, unavailable: false, directAccess: "all" };
      if (!proxyWorking) return { remoteDns: false, unavailable: true, directAccess: "none" };
      return { proxy: "http://127.0.0.1:3128", remoteDns: false, unavailable: false, directAccess: "all" };
    };
    const fetchImpl = (async (input: URL, init?: RequestInit & { proxy?: unknown }) => {
      seen.push({ url: String(input), proxy: init?.proxy });
      return new Response("ok");
    }) as unknown as typeof fetch;
    const { channels, drivers, manager, registration, contexts } = harness({ route, fetchImpl });
    await channels.startAll(() => undefined);
    drivers.register(registration);
    await manager.create({ id: "alpha", platform: "multi", name: "A", config: { token: "aaa" }, enabled: true });
    await manager.create({ id: "beta", platform: "multi", name: "B", config: { token: "bbb" }, enabled: true, proxyMode: "direct" });
    const alpha = contexts.get("alpha")!.http;
    const beta = contexts.get("beta")!.http;
    await alpha.fetch("https://api.multi.example/a");
    await beta.fetch("https://api.multi.example/b");
    expect(seen).toEqual([
      { url: "https://api.multi.example/a", proxy: "http://127.0.0.1:3128" },
      { url: "https://api.multi.example/b", proxy: undefined },
    ]);
    // The route is resolved per request: a broken proxy is noticed without a restart, and never bypassed.
    proxyWorking = false;
    await expect(alpha.fetch("https://api.multi.example/a")).rejects.toThrow("requires the web proxy");
    await beta.fetch("https://api.multi.example/b");
    expect(seen).toHaveLength(3);
    await expect(beta.fetch("https://elsewhere.example/")).rejects.toThrow();
  });
});
