import { afterEach, describe, expect, test } from "bun:test";
import { Logger, registerSecret } from "../src/logger";
import { hiddenMarker } from "../src/privacy";

import { RuntimeSettings } from "../src/settings";
import { checkWebProxy, createEgressTester, PROXY_CHECK_RETRY_MS, testEgress } from "../src/web/proxy-check";
import { ProxyRouter, type BridgeLike, type EgressRoute } from "../src/web/proxy-router";
import { freshRepos, logLines, silentLog } from "./helpers";

const TRACE = "fl=1\nip=104.28.1.2\ncolo=NRT\nwarp=on\n";

function linesFrom(start: number, tag: string): Array<{ level: string; msg: string; [k: string]: unknown }> {
  return logLines
    .slice(start)
    .map((l) => JSON.parse(l) as { level: string; msg: string; t?: string })
    .filter((l) => l.t === tag);
}

describe("web proxy self-check (§6.5)", () => {
  test("waits for a proxy that is still starting, then reports it ready", async () => {
    const start = logLines.length;
    let calls = 0;
    const result = await checkWebProxy({
      fetchTrace: async () => {
        calls++;
        if (calls < 3) throw new Error("经代理请求失败：connect ECONNREFUSED 172.18.0.2:1080");
        return TRACE;
      },
      log: new Logger({ t: "ready" }),
      signal: new AbortController().signal,
      retryMs: [1, 1, 1],
    });
    expect(result).toBe("ready");
    expect(calls).toBe(3);
    const lines = linesFrom(start, "ready");
    expect(lines.map((l) => [l.level, l.msg])).toEqual([
      ["info", "web proxy not reachable yet; retrying"],
      ["info", "web proxy not reachable yet; retrying"],
      ["info", "web proxy ready"],
    ]);
    expect(lines[0]?.reason).toContain("ECONNREFUSED");
    expect(lines[2]).toMatchObject({ warp: "on", colo: "NRT", attempt: 3 });
  });

  test("warns only after the last retry", async () => {
    const start = logLines.length;
    let calls = 0;
    const result = await checkWebProxy({
      fetchTrace: async () => {
        calls++;
        throw new Error("代理规则不允许该连接");
      },
      log: new Logger({ t: "failed" }),
      signal: new AbortController().signal,
      retryMs: [1, 1],
    });
    expect(result).toBe("failed");
    expect(calls).toBe(3);
    expect(linesFrom(start, "failed").map((l) => l.level)).toEqual(["info", "info", "warn"]);
  });

  test("a proxy that leaves from the server's own address is flagged", async () => {
    const result = await checkWebProxy({
      fetchTrace: async () => `ip=${hiddenMarker()}\nwarp=off\n`,
      log: new Logger({ t: "own" }),
      signal: new AbortController().signal,
    });
    expect(result).toBe("own-ip");
  });

  test("shutdown interrupts the wait between attempts", async () => {
    const stop = new AbortController();
    const started = performance.now();
    const pending = checkWebProxy({
      fetchTrace: async () => {
        throw new Error("down");
      },
      log: new Logger({ t: "abort" }),
      signal: stop.signal,
      retryMs: [60_000],
    });
    await Bun.sleep(10);
    stop.abort();
    expect(await pending).toBe("aborted");
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("the default schedule gives a starting proxy about two minutes", () => {
    const total = PROXY_CHECK_RETRY_MS.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThanOrEqual(90_000);
    expect(total).toBeLessThanOrEqual(180_000);
  });
});

describe("egress latency test (§6.5)", () => {
  const disposers: (() => unknown)[] = [];
  afterEach(async () => {
    for (const dispose of disposers.splice(0).reverse()) await dispose();
  });

  /** A real router with a fake SOCKS bridge, and a probe fetch that records the route of every request. */
  async function setup(opts: { bridgeError?: string; reply?: (route: EgressRoute, signal: AbortSignal) => Promise<string> } = {}) {
    const repos = freshRepos();
    const settings = new RuntimeSettings(repos.settings);
    const router = new ProxyRouter({
      settings, log: silentLog,
      createBridge: (): BridgeLike => ({
        fetchProxy: "http://127.0.0.1:40999",
        start: async () => { if (opts.bridgeError) throw new Error(opts.bridgeError); },
        stop: async () => {},
        explain: () => undefined,
      }),
    });
    await router.start();
    disposers.push(() => repos.db.close(), () => router.stop());
    const routes: EgressRoute[] = [];
    let tick = 0;
    const run = (timeoutMs?: number) => testEgress({
      router,
      fetchTrace: async (route, signal) => {
        routes.push(route);
        return opts.reply ? opts.reply(route, signal) : route.proxy ? TRACE : `ip=${hiddenMarker()}\ncolo=FRA\n`;
      },
      // Each probe "takes" 40 ms on this clock.
      clock: () => (tick += 20),
      now: () => 1_700_000_000_000,
      timeoutMs,
    });
    return { settings, router, routes, run };
  }

  test("without a proxy only the direct route is measured", async () => {
    const { run, routes } = await setup();
    const result = await run();
    expect(result).toMatchObject({
      testedAt: 1_700_000_000_000,
      proxy: { status: "skipped", reason: "notConfigured" },
      direct: { status: "ok", ms: 20, colo: "FRA", ownIp: false },
      directDomains: ["webAndPlugins", "llm", "channelsDefault", "sandbox"],
    });
    expect(routes).toHaveLength(1);
    expect(routes[0]?.proxy).toBeUndefined();
  });

  test("a saved proxy is measured, and the direct route only where a policy sends traffic directly", async () => {
    const { settings, router, routes, run } = await setup();
    settings.update({ webProxy: "socks5h://user:pw-secret-123@10.0.0.2:1080" });
    await router.settled();
    const result = await run();
    expect(result.proxy).toEqual({ status: "ok", ms: expect.any(Number), ownIp: false, warp: "on", colo: "NRT" });
    // Model providers go direct by default: that is the one direct domain.
    expect(result.directDomains).toEqual(["llm"]);
    expect(result.direct).toMatchObject({ status: "ok", ownIp: false });
    expect(routes.map((route) => route.proxy ?? "direct").sort()).toEqual(["direct", "http://127.0.0.1:40999"]);
    expect(JSON.stringify(result)).not.toContain("pw-secret-123");

    // Every domain through the proxy: nothing may leave directly, so the direct probe is not sent.
    settings.update({ proxyRouting: { ...settings.values.proxyRouting, llm: "proxy" } });
    routes.length = 0;
    const strict = await run();
    expect(strict.directDomains).toEqual([]);
    expect(strict.direct).toEqual({ status: "skipped", reason: "notAllowed" });
    expect(routes.map((route) => route.proxy)).toEqual(["http://127.0.0.1:40999"]);
  });

  test("a broken proxy fails closed: nothing is sent through or around it, and its password never shows", async () => {
    const { settings, router, routes, run } = await setup({ bridgeError: "handshake rejected for user:pw-secret-123" });
    settings.update({ webProxy: "socks5://user:pw-secret-123@10.0.0.2:1080", proxyRouting: { ...settings.values.proxyRouting, llm: "proxy" } });
    await router.settled();
    expect(router.status().broken).toBe(true);
    const result = await run();
    expect(result.proxy).toMatchObject({ status: "failed", reason: "unavailable" });
    expect(result.direct).toEqual({ status: "skipped", reason: "notAllowed" });
    expect(routes).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("pw-secret-123");
  });

  test("an unparsable proxy is broken too, and is not mistaken for no proxy", async () => {
    // A stored value that no longer parses (settings refuse new ones): the router reports kind "none" and broken.
    const routes: EgressRoute[] = [];
    const closed: EgressRoute = { remoteDns: false, unavailable: true, directAccess: "none" };
    const result = await testEgress({
      router: {
        status: () => ({ kind: "none", endpoint: null, broken: true, error: "invalid proxy URL", generation: 3, routing: { webAndPlugins: "inherit", llm: "direct", channelsDefault: "inherit", sandbox: "inherit", providers: {} }, directAccess: "none" }),
        route: (domain, override) => (domain === "llm" && override !== "proxy" ? { remoteDns: false, unavailable: false, directAccess: "all" } : closed),
      },
      fetchTrace: async (route) => { routes.push(route); return TRACE; },
    });
    expect(result).toMatchObject({ generation: 3, proxy: { status: "failed", reason: "unavailable", detail: "invalid proxy URL" }, directDomains: ["llm"], direct: { status: "ok" } });
    expect(routes).toEqual([{ remoteDns: false, unavailable: false, directAccess: "all" }]);
  });

  test("failures and timeouts are reported without secrets; the server's own exit through a proxy is flagged", async () => {
    const failing = await setup({
      reply: async (route) => {
        if (route.proxy) throw new Error("经代理请求失败：auth failed for pw-secret-123");
        return "ip=" + hiddenMarker() + "\n";
      },
    });
    registerSecret("pw-secret-123");
    failing.settings.update({ webProxy: "http://user:pw-secret-123@10.0.0.2:3128" });
    await failing.router.settled();
    const failed = await failing.run();
    expect(failed.proxy).toMatchObject({ status: "failed", reason: "error" });
    expect(JSON.stringify(failed)).not.toContain("pw-secret-123");
    expect(failed.direct).toMatchObject({ status: "ok", ownIp: false });

    const leaking = await setup({ reply: async () => "ip=" + hiddenMarker() + "\nwarp=off\n" });
    leaking.settings.update({ webProxy: "http://10.0.0.2:3128" });
    await leaking.router.settled();
    expect((await leaking.run()).proxy).toMatchObject({ status: "ok", ownIp: true, warp: "off" });

    const slow = await setup({ reply: (_route, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))) });
    expect((await slow.run(20)).direct).toEqual({ status: "failed", reason: "timeout", detail: "" });
  });

  test("one test runs at a time", async () => {
    let calls = 0;
    const { router } = await setup();
    const test = createEgressTester({ router, fetchTrace: async () => { calls++; await Bun.sleep(10); return TRACE; } });
    const [a, b] = await Promise.all([test(), test()]);
    expect(a).toBe(b);
    expect(calls).toBe(1);
    await test();
    expect(calls).toBe(2);
  });
});
