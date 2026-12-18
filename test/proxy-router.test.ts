import { afterEach, describe, expect, test } from "bun:test";
import { requestJson, setLlmEgress } from "../src/llm/adapters/http";
import { LlmError } from "../src/llm/types";
import { RuntimeSettings } from "../src/settings";
import { FetchError, WebFetcher } from "../src/web/fetch";
import { ProxyRouter, ProxyUnavailableError, type BridgeLike } from "../src/web/proxy-router";
import { freshRepos, silentLog } from "./helpers";

const disposers: (() => unknown)[] = [];
afterEach(async () => {
  setLlmEgress(null);
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

/** A fake SOCKS bridge: records its lifecycle and can be told to fail on start. */
function bridges() {
  const created: { endpoint: string; started: boolean; stopped: boolean }[] = [];
  let failNext = false;
  return {
    created,
    failNextStart() { failNext = true; },
    create: (socks: { host: string; port: number }): BridgeLike => {
      const record = { endpoint: `${socks.host}:${socks.port}`, started: false, stopped: false };
      created.push(record);
      const fail = failNext;
      failNext = false;
      return {
        fetchProxy: `http://127.0.0.1:${40000 + created.length}`,
        async start() {
          if (fail) throw new Error("connection refused");
          record.started = true;
        },
        async stop() { record.stopped = true; },
        explain: () => "socks said no",
      };
    },
  };
}

async function setup() {
  const repos = freshRepos();
  const settings = new RuntimeSettings(repos.settings);
  const fake = bridges();
  const router = new ProxyRouter({ settings, log: silentLog, createBridge: fake.create });
  await router.start();
  disposers.push(() => repos.db.close(), () => router.stop());
  /** Saves settings the way the console does, then waits for the swap. */
  const save = async (patch: Parameters<RuntimeSettings["update"]>[0]) => {
    settings.update(patch);
    await router.settled();
  };
  return { settings, router, fake, save };
}

describe("ProxyRouter", () => {
  test("defaults: no proxy, the web and channels go direct, LLM traffic is direct", async () => {
    const { router } = await setup();
    expect(router.status()).toMatchObject({ kind: "none", endpoint: null, broken: false, directAccess: "owner" });
    expect(router.route("webAndPlugins")).toEqual({ remoteDns: false, unavailable: false, directAccess: "owner" });
    expect(router.route("llm")).toEqual({ remoteDns: false, unavailable: false, directAccess: "all" });
    expect(router.fetchOptions("channelsDefault")).toEqual({});
    // An explicit `proxy` policy without a proxy fails closed.
    expect(router.route("channelsDefault", "proxy").unavailable).toBe(true);
    expect(() => router.fetchOptions("llm", "proxy")).toThrow(ProxyUnavailableError);
  });

  test("provider and instance overrides requiring a proxy fail closed even on direct domains", async () => {
    const { router, settings, fake, save } = await setup();
    await save({ proxyRouting: { ...settings.values.proxyRouting, llm: "direct", channelsDefault: "direct", providers: { remote: "proxy" } } });
    const check = () => {
      const provider = settings.values.proxyRouting.providers.remote;
      for (const [domain, override] of [["llm", provider], ["channelsDefault", "proxy"]] as const) {
        expect(router.fetchOptions(domain, "inherit")).toEqual({});
        expect(router.route(domain, override)).toEqual({ remoteDns: false, unavailable: true, directAccess: "none" });
        expect(() => router.fetchOptions(domain, override)).toThrow(ProxyUnavailableError);
      }
    };
    check();
    fake.failNextStart();
    await save({ webProxy: "socks5h://10.0.0.2:1080" });
    expect(router.status().broken).toBe(true);
    check();
  });

  test("saving a proxy swaps the bridge at once; removing it stops the bridge", async () => {
    const { router, fake, save } = await setup();
    const changes: number[] = [];
    router.onChange((status) => changes.push(status.generation));
    await save({ webProxy: "socks5h://user:secret-pass@10.0.0.2:1080" });
    expect(fake.created).toEqual([{ endpoint: "10.0.0.2:1080", started: true, stopped: false }]);
    expect(router.status()).toMatchObject({ kind: "socks5h", endpoint: "10.0.0.2:1080", broken: false });
    expect(JSON.stringify(router.status())).not.toContain("secret-pass");
    const web = router.route("webAndPlugins");
    expect(web).toMatchObject({ proxy: "http://127.0.0.1:40001", remoteDns: true, unavailable: false });
    expect(web.explainProxyError?.(new URL("https://x.example"))).toBe("socks said no");
    // LLM providers stay direct by default, channels inherit the proxy.
    expect(router.fetchOptions("llm")).toEqual({});
    expect(router.fetchOptions("channelsDefault")).toEqual({ proxy: "http://127.0.0.1:40001" });
    // Per-provider / per-instance overrides win over the domain policy.
    expect(router.fetchOptions("llm", "proxy")).toEqual({ proxy: "http://127.0.0.1:40001" });
    expect(router.fetchOptions("channelsDefault", "direct")).toEqual({});

    // A new endpoint replaces the bridge; the old one stops after the swap.
    await save({ webProxy: "socks5://10.0.0.3:1081" });
    expect(fake.created.map((b) => [b.endpoint, b.started, b.stopped])).toEqual([["10.0.0.2:1080", true, true], ["10.0.0.3:1081", true, false]]);
    expect(router.route("webAndPlugins")).toMatchObject({ proxy: "http://127.0.0.1:40002", remoteDns: false });

    // An HTTP proxy needs no bridge.
    await save({ webProxy: "http://proxy.example:3128" });
    expect(fake.created[1]!.stopped).toBe(true);
    expect(router.route("webAndPlugins").proxy).toEqual({ url: "http://proxy.example:3128/", respectNoProxy: false } as never);

    // Reloading an unchanged, working proxy keeps it.
    const generation = router.status().generation;
    await router.reload();
    expect(router.status().generation).toBe(generation);

    await save({ webProxy: null });
    expect(router.status().kind).toBe("none");
    expect(router.route("webAndPlugins").proxy).toBeUndefined();
    expect(changes.length).toBeGreaterThanOrEqual(4);
  });

  test("policy changes apply to the next request without a restart", async () => {
    const { router, settings, save } = await setup();
    await save({ webProxy: "socks5h://10.0.0.2:1080" });
    const generation = router.status().generation;
    settings.update({ proxyRouting: { ...settings.values.proxyRouting, llm: "proxy", webAndPlugins: "direct", providers: { local: "direct" } } });
    expect(router.status().generation).toBe(generation + 1);
    expect(router.fetchOptions("llm")).toEqual({ proxy: "http://127.0.0.1:40001" });
    expect(router.fetchOptions("llm", settings.values.proxyRouting.providers.local)).toEqual({});
    expect(router.route("webAndPlugins").proxy).toBeUndefined();
    expect(() => settings.update({ proxyRouting: { ...settings.values.proxyRouting, llm: "sometimes" as never } })).toThrow();
  });

  test("a broken proxy fails closed for every proxied domain and closes direct web access", async () => {
    const { router, fake, save } = await setup();
    fake.failNextStart();
    await save({ webProxy: "socks5h://10.0.0.9:1080" });
    expect(router.status()).toMatchObject({ kind: "socks5h", broken: true, directAccess: "none", error: expect.stringContaining("connection refused") });
    expect(router.route("webAndPlugins")).toEqual({ remoteDns: false, unavailable: true, directAccess: "none" });
    expect(() => router.fetchOptions("channelsDefault")).toThrow(ProxyUnavailableError);
    // A broken proxy is tried again on reload.
    fake.failNextStart();
    await router.reload();
    expect(fake.created.map((b) => b.started)).toEqual([false, false]);
    // Direct domains keep working (LLM by default); the web domain never silently goes direct.
    expect(router.fetchOptions("llm")).toEqual({});
    expect(router.route("webAndPlugins", "direct")).toMatchObject({ unavailable: false, directAccess: "none" });

    // Consumers ask per request: the fetcher refuses while broken and works after a fix.
    const fetchImpl = (async () => new Response("<html><title>ok</title></html>", { headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
    const fetcher = new WebFetcher({ route: () => router.route("webAndPlugins"), fetchImpl });
    await expect(fetcher.fetchDocument("https://example.com/", undefined, { byOwner: true })).rejects.toBeInstanceOf(FetchError);
    await save({ webProxy: "socks5h://10.0.0.10:1080" });
    expect(router.status().broken).toBe(false);
    expect((await fetcher.fetchDocument("https://example.com/", undefined, { byOwner: true })).body).toContain("ok");
  });

  test("LLM requests ask the router per request and are refused instead of going direct", async () => {
    const { router, settings, save } = await setup();
    settings.update({ proxyRouting: { ...settings.values.proxyRouting, llm: "proxy" } });
    setLlmEgress((providerId) => router.fetchOptions("llm", providerId ? settings.values.proxyRouting.providers[providerId] ?? null : null));
    const signal = AbortSignal.timeout(5_000);
    const refused = (await requestJson("POST", "http://127.0.0.1:9/v1/chat", {}, {}, signal, "gateway").catch((err: unknown) => err)) as Error;
    expect(refused).toBeInstanceOf(LlmError);
    expect(String(refused.message)).toStartWith("egress refused");
    await save({ webProxy: "socks5h://10.0.0.2:1080" });
    // A provider marked direct skips the proxy even when the domain policy asks for it.
    using server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ ok: true }) });
    settings.update({ proxyRouting: { ...settings.values.proxyRouting, providers: { local: "direct" } } });
    expect(await requestJson("POST", `http://127.0.0.1:${server.port}/v1/chat`, {}, {}, signal, "local")).toEqual({ ok: true });
  });
});
