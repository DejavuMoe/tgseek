import { afterEach, describe, expect, test } from "bun:test";
import { ChannelDriverError, ChannelDriverRegistry, type ChannelEgress, type ChannelWebSocketConstructor } from "../src/channels/drivers";
import { ChannelRegistry } from "../src/channels/registry";
import { PluginPermissionError } from "../src/sdk/errors";
import { RuntimeSettings } from "../src/settings";
import { ProxyRouter, type BridgeLike, type EgressRoute } from "../src/web/proxy-router";
import { freshRepos, silentLog } from "./helpers";

const disposers: (() => unknown)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

const REGISTRATION = { pluginId: "gateway-plugin", hosts: ["gateway.example", "*.chat.example"] };
const PROXY = "http://127.0.0.1:3128";

type Opened = { url: string; init: Record<string, unknown> };

/** A WebSocket constructor that records what it was asked to open instead of connecting. */
function fakeWebSocket() {
  const opened: Opened[] = [];
  const Impl = class {
    constructor(url: string, init: Record<string, unknown>) {
      opened.push({ url, init });
    }
  } as unknown as ChannelWebSocketConstructor;
  return { opened, Impl };
}

function registry(egress: Omit<ChannelEgress, "webSocketImpl">) {
  const repos = freshRepos();
  disposers.push(() => repos.db.close());
  const fake = fakeWebSocket();
  const drivers = new ChannelDriverRegistry(new ChannelRegistry(silentLog), repos.channels, { ...egress, webSocketImpl: fake.Impl }, silentLog);
  return { drivers, opened: fake.opened };
}

/** The `ProxyRouter` contract for channels: `direct` never proxies, `proxy`/`inherit` fail closed when the proxy is broken. */
function routeWith(state: { working: boolean; configured: boolean }) {
  return (mode: string): EgressRoute => {
    if (mode === "direct") return { remoteDns: false, unavailable: false, directAccess: "all" };
    if (!state.configured) return mode === "proxy" ? { remoteDns: false, unavailable: true, directAccess: "none" } : { remoteDns: false, unavailable: false, directAccess: "all" };
    if (!state.working) return { remoteDns: false, unavailable: true, directAccess: "none" };
    return { proxy: PROXY, remoteDns: false, unavailable: false, directAccess: "all" };
  };
}

describe("ChannelInstanceContext.ws", () => {
  test("rejects schemes other than ws/wss and hosts outside permissions.network", () => {
    const { drivers, opened } = registry({ route: routeWith({ working: true, configured: true }) });
    const ws = drivers.wsFor(REGISTRATION, { id: "alpha", proxyMode: "direct" });
    for (const url of ["https://gateway.example/", "http://gateway.example/", "file:///etc/passwd", "javascript:alert(1)"]) {
      expect(() => ws.connect(url)).toThrow(ChannelDriverError);
    }
    expect(() => ws.connect("wss://evil.example/socket")).toThrow(PluginPermissionError);
    expect(() => ws.connect("wss://gateway.example.evil.example/")).toThrow(PluginPermissionError);
    expect(() => ws.connect("not a url")).toThrow();
    expect(opened).toHaveLength(0);
    ws.connect("wss://gateway.example/socket");
    ws.connect("ws://eu.chat.example:8080/socket");
    expect(opened.map((o) => o.url)).toEqual(["wss://gateway.example/socket", "ws://eu.chat.example:8080/socket"]);
  });

  test("proxy mode with a working proxy passes it to the WebSocket constructor, with headers and protocols", () => {
    const { drivers, opened } = registry({ route: routeWith({ working: true, configured: true }) });
    const ws = drivers.wsFor(REGISTRATION, { id: "alpha", proxyMode: "proxy" });
    ws.connect("wss://gateway.example/?v=10", { headers: { Authorization: "Bot x" }, protocols: ["json"] });
    ws.connect("wss://gateway.example/plain");
    expect(opened).toEqual([
      { url: "wss://gateway.example/?v=10", init: { headers: { Authorization: "Bot x" }, protocols: ["json"], proxy: PROXY } },
      { url: "wss://gateway.example/plain", init: { proxy: PROXY } },
    ]);
  });

  test("proxy and inherit modes fail closed when the proxy is broken or missing", () => {
    const broken = { working: false, configured: true };
    const { drivers, opened } = registry({ route: routeWith(broken) });
    for (const proxyMode of ["proxy", "inherit"] as const) {
      expect(() => drivers.wsFor(REGISTRATION, { id: "alpha", proxyMode }).connect("wss://gateway.example/")).toThrow(ChannelDriverError);
    }
    const missing = registry({ route: routeWith({ working: true, configured: false }) });
    expect(() => missing.drivers.wsFor(REGISTRATION, { id: "alpha", proxyMode: "proxy" }).connect("wss://gateway.example/")).toThrow("requires the web proxy");
    // Without a router (legacy egress) the same rules hold.
    const legacyBroken = registry({ proxy: PROXY, proxyUnavailable: true });
    expect(() => legacyBroken.drivers.wsFor(REGISTRATION, { id: "a", proxyMode: "inherit" }).connect("wss://gateway.example/")).toThrow(ChannelDriverError);
    const legacyMissing = registry({});
    expect(() => legacyMissing.drivers.wsFor(REGISTRATION, { id: "a", proxyMode: "proxy" }).connect("wss://gateway.example/")).toThrow("none is configured");
    expect([...opened, ...missing.opened, ...legacyBroken.opened, ...legacyMissing.opened]).toHaveLength(0);
  });

  test("direct mode connects without a proxy even when a global proxy is configured", () => {
    const { drivers, opened } = registry({ route: routeWith({ working: true, configured: true }) });
    drivers.wsFor(REGISTRATION, { id: "beta", proxyMode: "direct" }).connect("wss://gateway.example/");
    const legacy = registry({ proxy: PROXY, proxyUnavailable: true });
    legacy.drivers.wsFor(REGISTRATION, { id: "beta", proxyMode: "direct" }).connect("wss://gateway.example/");
    expect([...opened, ...legacy.opened]).toEqual([
      { url: "wss://gateway.example/", init: {} },
      { url: "wss://gateway.example/", init: {} },
    ]);
  });

  test("inherit mode follows the channelsDefault policy of the ProxyRouter", async () => {
    const repos = freshRepos();
    const settings = new RuntimeSettings(repos.settings);
    const bridge: BridgeLike = { fetchProxy: "http://127.0.0.1:40001", async start() {}, async stop() {}, explain: () => "" };
    const router = new ProxyRouter({ settings, log: silentLog, createBridge: () => bridge });
    await router.start();
    disposers.push(() => repos.db.close(), () => router.stop());
    const fake = fakeWebSocket();
    const drivers = new ChannelDriverRegistry(new ChannelRegistry(silentLog), repos.channels, {
      route: (mode) => router.route("channelsDefault", mode), webSocketImpl: fake.Impl,
    }, silentLog);
    const inherit = drivers.wsFor(REGISTRATION, { id: "alpha", proxyMode: "inherit" });
    const save = async (patch: Parameters<RuntimeSettings["update"]>[0]) => { settings.update(patch); await router.settled(); };

    // No proxy configured: inherit goes direct.
    inherit.connect("wss://gateway.example/1");
    await save({ webProxy: "socks5h://10.0.0.2:1080" });
    // A configured proxy with the default `inherit` policy: through the bridge.
    inherit.connect("wss://gateway.example/2");
    // channelsDefault = direct: inherit instances skip the proxy.
    await save({ proxyRouting: { ...settings.values.proxyRouting, channelsDefault: "direct" } });
    inherit.connect("wss://gateway.example/3");
    expect(fake.opened).toEqual([
      { url: "wss://gateway.example/1", init: {} },
      { url: "wss://gateway.example/2", init: { proxy: "http://127.0.0.1:40001" } },
      { url: "wss://gateway.example/3", init: {} },
    ]);
    // channelsDefault = proxy without a proxy: fails closed.
    await save({ webProxy: null, proxyRouting: { ...settings.values.proxyRouting, channelsDefault: "proxy" } });
    expect(() => inherit.connect("wss://gateway.example/4")).toThrow(ChannelDriverError);
    expect(fake.opened).toHaveLength(3);
  });
});
