import { afterEach, describe, expect, test } from "bun:test";
import { BlockedUrlError } from "../src/web/ssrf";
import { ReadOnlyHttpClient } from "../src/connectors/http-ro";
import { DEFAULT_RUNTIME_SETTINGS, RUNTIME_SETTINGS_KEY, RuntimeSettings } from "../src/settings";
import { WebFetcher } from "../src/web/fetch";
import { ProxyRouter } from "../src/web/proxy-router";
import { freshRepos, silentLog } from "./helpers";

type TestFetchInit = RequestInit & { tls?: { serverName?: string } };

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

describe("v0.6.36 infrastructure security", () => {
  test("pins a direct connector request to the checked IPv4 address", async () => {
    const seen: { url: string; host: string | null; serverName?: string }[] = [];
    const http = new ReadOnlyHttpClient({
      lookup: async (host) => host === "rebind.example" ? ["203.0.113.10"] : [],
      isAllowedIp: () => true,
      pin: true,
      fetchImpl: (async (url: URL, init: TestFetchInit) => {
        seen.push({ url: url.toString(), host: new Headers(init.headers).get("host"), serverName: init.tls?.serverName });
        return Response.json({ ok: true });
      }) as unknown as typeof fetch,
    });

    await expect(http.requestJson({ url: "https://rebind.example/api?q=1" })).resolves.toMatchObject({ ok: true });
    expect(seen).toEqual([{ url: "https://203.0.113.10/api?q=1", host: "rebind.example", serverName: "rebind.example" }]);
  });

  test("re-resolves and pins every redirect hop, rejecting a private redirect target", async () => {
    const addresses: Record<string, string[]> = {
      "a.example": ["93.184.216.34"],
      "b.example": ["93.184.216.35"],
    };
    const seen: string[] = [];
    const http = new ReadOnlyHttpClient({
      lookup: async (host) => addresses[host] ?? [],
      isAllowedIp: () => true,
      pin: true,
      fetchImpl: (async (url: URL) => {
        seen.push(url.toString());
        return url.hostname === "93.184.216.34"
          ? new Response(null, { status: 302, headers: { location: "https://b.example/final" } })
          : Response.json({ ok: true });
      }) as unknown as typeof fetch,
    });
    await expect(http.requestJson({ url: "https://a.example/" })).resolves.toMatchObject({ data: { ok: true } });
    expect(seen).toEqual(["https://93.184.216.34/", "https://93.184.216.35/final"]);

    addresses["b.example"] = ["127.0.0.1"];
    const rejected = new ReadOnlyHttpClient({
      lookup: async (host) => addresses[host] ?? [],
      pin: true,
      fetchImpl: (async () => new Response(null, { status: 302, headers: { location: "https://b.example/final" } })) as unknown as typeof fetch,
    });
    await expect(rejected.requestJson({ url: "https://a.example/" })).rejects.toBeInstanceOf(BlockedUrlError);
  });

  test("pins IPv6 with brackets while retaining the original Host", async () => {
    const seen: { url: string; host: string | null; serverName?: string }[] = [];
    const http = new ReadOnlyHttpClient({
      lookup: async () => ["2001:4860:4860::8888"],
      isAllowedIp: () => true,
      pin: true,
      fetchImpl: (async (url: URL, init: TestFetchInit) => {
        seen.push({ url: url.toString(), host: new Headers(init.headers).get("host"), serverName: init.tls?.serverName });
        return Response.json({ ok: true });
      }) as unknown as typeof fetch,
    });
    await http.requestJson({ url: "https://v6.example:8443/final" });
    expect(seen).toEqual([{ url: "https://[2001:4860:4860::8888]:8443/final", host: "v6.example:8443", serverName: "v6.example" }]);
  });

  test("strips brackets from literal IPv6 TLS server names", async () => {
    const seen: { host: string | null; serverName?: string }[] = [];
    const http = new ReadOnlyHttpClient({
      isAllowedIp: () => true,
      pin: true,
      fetchImpl: (async (_url: URL, init: TestFetchInit) => {
        seen.push({ host: new Headers(init.headers).get("host"), serverName: init.tls?.serverName });
        return Response.json({ ok: true });
      }) as unknown as typeof fetch,
    });
    await http.requestJson({ url: "https://[2001:db8::1]:8443/path" });
    expect(seen).toEqual([{ host: "[2001:db8::1]:8443", serverName: "2001:db8::1" }]);
  });

  test("WebFetcher preserves literal IPv6 URLs and pins IPv6 hostnames without bracketed SNI", async () => {
    const seen: { url: string; host: string | null; serverName?: string }[] = [];
    const fetchImpl = (async (url: URL, init: TestFetchInit) => {
      seen.push({ url: url.toString(), host: new Headers(init.headers).get("host"), serverName: init.tls?.serverName });
      return new Response("<html><body>ok</body></html>", { headers: { "content-type": "text/html" } });
    }) as never;
    const literal = new WebFetcher({
      isAllowedIp: () => true,
      pin: true,
      fetchImpl,
    });
    await literal.fetchDocument("https://[2001:db8::1]:8443/path");
    expect(seen).toEqual([{ url: "https://[2001:db8::1]:8443/path", host: null, serverName: undefined }]);

    seen.length = 0;
    const hostname = new WebFetcher({
      lookup: async () => ["2001:db8::1"],
      isAllowedIp: () => true,
      pin: true,
      fetchImpl,
    });
    await hostname.fetchDocument("https://ipv6.example:8443/path");
    expect(seen).toEqual([{ url: "https://[2001:db8::1]:8443/path", host: "ipv6.example:8443", serverName: "ipv6.example" }]);
  });

  test("defaults pinning on for the real fetch and off for injected mocks", async () => {
    const logicalUrls: string[] = [];
    const mock = new ReadOnlyHttpClient({
      lookup: async () => ["203.0.113.10"],
      isAllowedIp: () => true,
      fetchImpl: (async (url: URL) => {
        logicalUrls.push(url.toString());
        return Response.json({ ok: true });
      }) as unknown as typeof fetch,
    });
    await mock.requestJson({ url: "https://rebind.example/mock" });
    expect(logicalUrls).toEqual(["https://rebind.example/mock"]);

    let host = "";
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        host = request.headers.get("host") ?? "";
        return Response.json({ ok: true });
      },
    });
    const real = new ReadOnlyHttpClient({
      lookup: async () => ["127.0.0.1"],
      isAllowedIp: () => true,
    });
    await expect(real.requestJson({ url: `http://default-pin.example:${server.port}/real` })).resolves.toMatchObject({ data: { ok: true } });
    expect(host).toBe(`default-pin.example:${server.port}`);
  });

  test("keeps absent settings at defaults and fails closed for corrupt persisted settings", async () => {
    const fresh = freshRepos();
    closers.push(() => fresh.db.close());
    expect(new RuntimeSettings(fresh.settings).values).toEqual(DEFAULT_RUNTIME_SETTINGS);

    fresh.settings.set(RUNTIME_SETTINGS_KEY, "{\"webDirectAccess\":\"all\"");
    const settings = new RuntimeSettings(fresh.settings);
    expect(settings.values).toMatchObject({ webDirectAccess: "none", webProxy: null, proxyRouting: { webAndPlugins: "proxy", sandbox: "proxy", llm: "proxy", channelsDefault: "proxy" } });
    const router = new ProxyRouter({ settings, log: silentLog });
    await router.start();
    closers.push(() => router.stop());
    for (const domain of ["webAndPlugins", "sandbox", "llm", "channelsDefault"] as const) expect(router.route(domain).unavailable).toBe(true);
  });

  test("fails closed for schema-invalid settings and recovers after a valid update", async () => {
    const repos = freshRepos();
    closers.push(() => repos.db.close());
    repos.settings.set(RUNTIME_SETTINGS_KEY, JSON.stringify({ proxyRouting: { webAndPlugins: "sometimes" } }));
    const settings = new RuntimeSettings(repos.settings);
    expect(settings.values).toMatchObject({ webDirectAccess: "none", proxyRouting: { webAndPlugins: "proxy", sandbox: "proxy", llm: "proxy", channelsDefault: "proxy" } });
    const router = new ProxyRouter({ settings, log: silentLog });
    await router.start();
    closers.push(() => router.stop());
    for (const domain of ["webAndPlugins", "sandbox", "llm", "channelsDefault"] as const) expect(router.route(domain).unavailable).toBe(true);

    settings.update({
      webDirectAccess: "owner",
      proxyRouting: { ...settings.values.proxyRouting, webAndPlugins: "inherit", sandbox: "inherit", llm: "inherit", channelsDefault: "inherit" },
    });
    await router.settled();
    expect(router.route("webAndPlugins")).toEqual({ remoteDns: false, unavailable: false, directAccess: "owner" });
    for (const domain of ["sandbox", "llm", "channelsDefault"] as const) expect(router.route(domain).unavailable).toBe(false);
  });
});
