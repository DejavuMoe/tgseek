import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import net from "node:net";
import { errorText } from "../src/i18n";
import { BlockedUrlError } from "../src/web/ssrf";
import { FetchError, WebFetcher } from "../src/web/fetch";
import { parseProxyUrl, ProxyConfigError, SocksBridge, type SocksEndpoint } from "../src/web/socks";
import { silentLog } from "./helpers";

describe("WEB_PROXY parsing", () => {
  test("socks5h, socks5, http and credentials", () => {
    expect(parseProxyUrl("socks5h://warpsocks:1080")).toEqual({
      kind: "socks",
      socks: { host: "warpsocks", port: 1080, username: undefined, password: undefined, remoteDns: true },
    });
    expect(parseProxyUrl("socks5://u%40x:p%3Ass@[::1]")).toEqual({
      kind: "socks",
      socks: { host: "::1", port: 1080, username: "u@x", password: "p:ss", remoteDns: false },
    });
    expect(parseProxyUrl("http://proxy.lan:3128")).toEqual({ kind: "http", url: "http://proxy.lan:3128/" });
  });

  test("rejects other schemes and garbage without echoing credentials", () => {
    expect(() => parseProxyUrl("socks4://h:1080")).toThrow(ProxyConfigError);
    expect(() => parseProxyUrl("not a url")).toThrow(ProxyConfigError);
    // The message is English (logs, tool results) and is worded for a Chinese reader on request.
    const err = (() => { try { parseProxyUrl("socks4://u:pw@h:1080"); } catch (e) { return e; } })();
    expect((err as Error).message).toBe("WEB_PROXY supports only socks5h://, socks5://, http:// and https://, got socks4:");
    expect(errorText(err, "zh-CN")).toBe("WEB_PROXY 只支持 socks5h://、socks5://、http:// 和 https://，收到 socks4:");
  });
});

/** The error a promise rejects with, so a test can read it in either language. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected a rejection");
}

// ---------------------------------------------------------------------------
// A tiny SOCKS5 server (CONNECT only) that sends every destination to 127.0.0.1.

interface SocksLog {
  atyp: number;
  host: string;
  port: number;
}

function startSocksServer(opts: { auth?: { user: string; pass: string }; refuse?: boolean } = {}) {
  const seen: SocksLog[] = [];
  const server = net.createServer((client) => {
    client.on("error", () => client.destroy());
    let stage = 0;
    let buf = Buffer.alloc(0);
    client.on("data", (chunk: Buffer) => {
      if (stage === 3) return;
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 2 && buf.length >= 2 + buf[1]!) {
        const methods = [...buf.subarray(2, 2 + buf[1]!)];
        buf = buf.subarray(2 + buf[1]!);
        const want = opts.auth ? 2 : 0;
        client.write(Buffer.from([5, methods.includes(want) ? want : 0xff]));
        stage = opts.auth ? 1 : 2;
      }
      if (stage === 1 && buf.length >= 2) {
        const ulen = buf[1]!;
        if (buf.length < 3 + ulen) return;
        const plen = buf[2 + ulen]!;
        if (buf.length < 3 + ulen + plen) return;
        const user = buf.subarray(2, 2 + ulen).toString();
        const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString();
        buf = buf.subarray(3 + ulen + plen);
        const ok = user === opts.auth?.user && pass === opts.auth?.pass;
        client.write(Buffer.from([1, ok ? 0 : 1]));
        if (!ok) return void client.end();
        stage = 2;
      }
      if (stage === 2 && buf.length >= 5) {
        const atyp = buf[3]!;
        const len = atyp === 1 ? 10 : atyp === 4 ? 22 : 7 + buf[4]!;
        if (buf.length < len) return;
        const host =
          atyp === 1 ? [...buf.subarray(4, 8)].join(".") : atyp === 3 ? buf.subarray(5, 5 + buf[4]!).toString() : buf.subarray(4, 20).toString("hex");
        const port = buf.readUInt16BE(len - 2);
        seen.push({ atyp, host, port });
        const rest = buf.subarray(len);
        stage = 3;
        if (opts.refuse) {
          client.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0]));
          return;
        }
        const upstream = net.connect({ host: "127.0.0.1", port }, () => {
          client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          if (rest.length) upstream.write(rest);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on("error", () => client.destroy());
      }
    });
  });
  return new Promise<{ endpoint: (o?: Partial<SocksEndpoint>) => SocksEndpoint; seen: SocksLog[]; close: () => void }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      resolve({
        endpoint: (o = {}) => ({ host: "127.0.0.1", port, remoteDns: true, ...o }),
        seen,
        close: () => server.close(),
      });
    });
  });
}

let target: ReturnType<typeof Bun.serve>;
const targetHits: string[] = [];

beforeAll(() => {
  target = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      targetHits.push(`${req.headers.get("host")}${url.pathname}`);
      return new Response(`<html><head><title>T</title></head><body><p>hello ${url.pathname} from 198.51.100.7</p></body></html>`, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  });
});

afterAll(() => {
  target.stop(true);
});

const allowAll = () => true;

async function bridgeFor(socks: SocksEndpoint, isAllowedIp: (ip: string) => boolean = allowAll) {
  const bridge = new SocksBridge({ socks, log: silentLog, isAllowedIp, lookup: async () => ["127.0.0.1"], connectTimeoutMs: 2_000 });
  await bridge.start();
  return bridge;
}

/** Raw HTTP/1.1 exchange with the bridge, for checks fetch cannot express. */
async function rawExchange(port: number, payload: string, then?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: "127.0.0.1", port }, () => s.write(payload));
    let out = "";
    let sent = false;
    s.on("data", (d) => {
      out += d.toString("latin1");
      if (then && !sent && out.includes("\r\n\r\n")) {
        sent = true;
        s.write(then);
      }
    });
    s.on("end", () => resolve(out));
    s.on("error", reject);
    setTimeout(() => {
      s.destroy();
      resolve(out);
    }, 1500);
  });
}

const bridgePort = (b: SocksBridge) => Number(new URL(b.fetchProxy.url).port);

describe("SOCKS5 bridge", () => {
  test("socks5h: host names go to the proxy unresolved, plain http in absolute form", async () => {
    const socks = await startSocksServer();
    const bridge = await bridgeFor(socks.endpoint());
    let lookups = 0;
    const web = new WebFetcher({
      proxy: bridge.fetchProxy,
      remoteDns: true,
      lookup: async () => {
        lookups++;
        return ["127.0.0.1"];
      },
      directAccess: "none",
    });
    const r = await web.fetchClean(`http://site.example:${target.port}/page`, "article");
    expect(r.text).toContain("hello /page");
    expect(lookups).toBe(0);
    expect(socks.seen).toEqual([{ atyp: 3, host: "site.example", port: Number(target.port) }]);
    expect(targetHits.at(-1)).toBe(`site.example:${target.port}/page`);
    await bridge.stop();
    socks.close();
  });

  test("socks5: names are resolved and checked locally, the proxy gets the checked IP", async () => {
    const socks = await startSocksServer();
    const bridge = await bridgeFor(socks.endpoint({ remoteDns: false }));
    const web = new WebFetcher({ proxy: bridge.fetchProxy, isAllowedIp: allowAll, lookup: async () => ["127.0.0.1"] });
    await web.fetchClean(`http://site.example:${target.port}/v4`, "article");
    expect(socks.seen).toEqual([{ atyp: 1, host: "127.0.0.1", port: Number(target.port) }]);
    await bridge.stop();
    socks.close();
  });

  test("CONNECT tunnels with the bridge token; anything else is refused", async () => {
    const socks = await startSocksServer();
    const bridge = await bridgeFor(socks.endpoint());
    const port = bridgePort(bridge);
    const auth = bridge.fetchProxy.headers["proxy-authorization"];

    const tunnel = await rawExchange(
      port,
      `CONNECT 127.0.0.1:${target.port} HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\nProxy-Authorization: ${auth}\r\n\r\n`,
      `GET /tunnel HTTP/1.1\r\nHost: tunnel.example\r\nConnection: close\r\n\r\n`,
    );
    expect(tunnel).toStartWith("HTTP/1.1 200 Connection Established");
    expect(tunnel).toContain("hello /tunnel");

    const noToken = await rawExchange(port, `CONNECT 127.0.0.1:${target.port} HTTP/1.1\r\n\r\n`);
    expect(noToken).toStartWith("HTTP/1.1 407");
    const wrongToken = await rawExchange(port, `CONNECT 127.0.0.1:${target.port} HTTP/1.1\r\nProxy-Authorization: Bearer nope\r\n\r\n`);
    expect(wrongToken).toStartWith("HTTP/1.1 407");
    const https = await rawExchange(port, `GET https://x.example/ HTTP/1.1\r\nProxy-Authorization: ${auth}\r\n\r\n`);
    expect(https).toStartWith("HTTP/1.1 400");
    expect(socks.seen).toHaveLength(1);
    await bridge.stop();
    socks.close();
  });

  test("the bridge applies the address policy itself", async () => {
    const socks = await startSocksServer();
    const bridge = await bridgeFor(socks.endpoint({ remoteDns: false }), (ip) => ip !== "127.0.0.1");
    const auth = bridge.fetchProxy.headers["proxy-authorization"];
    const res = await rawExchange(bridgePort(bridge), `CONNECT 127.0.0.1:${target.port} HTTP/1.1\r\nProxy-Authorization: ${auth}\r\n\r\n`);
    expect(res).toStartWith("HTTP/1.1 403");
    const named = await rawExchange(bridgePort(bridge), `CONNECT db.internal:5432 HTTP/1.1\r\nProxy-Authorization: ${auth}\r\n\r\n`);
    expect(named).toStartWith("HTTP/1.1 403");
    expect(socks.seen).toEqual([]);
    await bridge.stop();
    socks.close();
  });

  test("IP literals are still checked when the proxy resolves names", async () => {
    const socks = await startSocksServer();
    const bridge = await bridgeFor(socks.endpoint());
    const web = new WebFetcher({ proxy: bridge.fetchProxy, remoteDns: true });
    await expect(web.fetchClean("http://10.1.2.3/admin")).rejects.toBeInstanceOf(BlockedUrlError);
    await expect(web.fetchClean("http://printer.local/")).rejects.toBeInstanceOf(BlockedUrlError);
    const auth = bridge.fetchProxy.headers["proxy-authorization"];
    const fqdn = await rawExchange(bridgePort(bridge), `CONNECT db.internal.:443 HTTP/1.1\r\nProxy-Authorization: ${auth}\r\n\r\n`);
    expect(fqdn).toStartWith("HTTP/1.1 403");
    expect(socks.seen).toEqual([]);
    await bridge.stop();
    socks.close();
  });

  test("SOCKS username and password", async () => {
    const socks = await startSocksServer({ auth: { user: "bot", pass: "s3cret" } });
    const good = await bridgeFor(socks.endpoint({ username: "bot", password: "s3cret" }));
    const web = new WebFetcher({ proxy: good.fetchProxy, remoteDns: true });
    expect((await web.fetchClean(`http://a.example:${target.port}/auth`, "article")).text).toContain("hello /auth");
    await good.stop();

    const bad = await bridgeFor(socks.endpoint({ username: "bot", password: "wrong" }));
    const web2 = new WebFetcher({ proxy: bad.fetchProxy, remoteDns: true });
    const denied = await rejection(web2.fetchClean(`http://a.example:${target.port}/denied`));
    expect(denied).toBeInstanceOf(FetchError);
    expect(errorText(denied, "zh-CN")).toContain("经代理请求失败：代理用户名或密码错误");
    expect((denied as Error).message).toContain("The request through the proxy failed: The proxy username or password is wrong");
    await bad.stop();

    const none = await bridgeFor(socks.endpoint());
    const web3 = new WebFetcher({ proxy: none.fetchProxy, remoteDns: true });
    const noAuth = await rejection(web3.fetchClean(`http://a.example:${target.port}/noauth`));
    expect(errorText(noAuth, "zh-CN")).toContain("代理要求认证");
    expect(errorText(noAuth, "en")).toContain("The proxy requires authentication");
    await none.stop();
    socks.close();
    expect(targetHits).not.toContain(`a.example:${target.port}/denied`);
  });

  test("a refused or unreachable proxy fails closed, never direct", async () => {
    const socks = await startSocksServer({ refuse: true });
    const bridge = await bridgeFor(socks.endpoint());
    const web = new WebFetcher({ proxy: bridge.fetchProxy, remoteDns: true, explainProxyError: (u) => bridge.explain(u) });
    const before = targetHits.length;
    const refused = await rejection(web.fetchClean(`http://b.example:${target.port}/refused`));
    expect(errorText(refused, "zh-CN")).toContain("代理无法连接目标：连接被拒绝");
    expect((refused as Error).message).toContain("The proxy could not reach the target: connection refused");
    // https goes through CONNECT; the bridge's refusal must surface the same way.
    const refusedTls = await rejection(web.fetchClean("https://b.example/refused"));
    expect(errorText(refusedTls, "zh-CN")).toContain("代理无法连接目标：连接被拒绝");
    expect((refusedTls as Error).message).toContain("The proxy could not reach the target: connection refused");
    await bridge.stop();
    socks.close();

    const dead = net.createServer();
    await new Promise<void>((r) => dead.listen(0, "127.0.0.1", () => r()));
    const deadPort = (dead.address() as net.AddressInfo).port;
    dead.close();
    const bridge2 = await bridgeFor({ host: "127.0.0.1", port: deadPort, remoteDns: true });
    const web2 = new WebFetcher({ proxy: bridge2.fetchProxy, remoteDns: true });
    const dead2 = await rejection(web2.fetchClean(`http://c.example:${target.port}/dead`));
    expect(errorText(dead2, "zh-CN")).toContain("经代理请求失败");
    expect((dead2 as Error).message).toContain("The request through the proxy failed");
    await bridge2.stop();
    expect(targetHits.length).toBe(before);
  });
});

describe("direct access policy and redaction", () => {
  const page = async () =>
    new Response("<html><body><p>your ip is 198.51.100.7</p></body></html>", { headers: { "content-type": "text/html" } });
  const fetchImpl = (async () => page()) as unknown as typeof fetch;
  const lookup = async () => ["93.184.216.34"];

  test("without a proxy only the owner may fetch by default", async () => {
    const web = new WebFetcher({ fetchImpl, lookup, directAccess: "owner" });
    const ownerOnly = await rejection(web.fetchClean("https://example.com/"));
    expect(errorText(ownerOnly, "zh-CN")).toContain("只有主人");
    expect((ownerOnly as Error).message).toContain("only the owner");
    expect((await web.fetchClean("https://example.com/", "article", undefined, { byOwner: true })).text).toContain("your ip");
    const none = new WebFetcher({ fetchImpl, lookup, directAccess: "none" });
    const blocked = await rejection(none.fetchClean("https://example.com/", "auto", undefined, { byOwner: true }));
    expect(errorText(blocked, "zh-CN")).toContain("已禁止直接访问");
    expect((blocked as Error).message).toContain("does not open outside websites directly");
    const all = new WebFetcher({ fetchImpl, lookup, directAccess: "all" });
    expect((await all.fetchClean("https://example.com/", "article")).text).toContain("your ip");
  });

  test("with a proxy everyone may fetch", async () => {
    const web = new WebFetcher({ fetchImpl, lookup, directAccess: "none", proxy: { url: "http://127.0.0.1:9" } });
    expect(web.proxied).toBe(true);
    expect((await web.fetchClean("https://example.com/", "article")).text).toContain("your ip");
  });

  test("fetched bodies pass through the redactor before parsing", async () => {
    const web = new WebFetcher({ fetchImpl, lookup, redact: (t) => t.replaceAll("198.51.100.7", "[已隐藏]") });
    expect((await web.fetchClean("https://example.com/", "article")).text).toBe("your ip is [已隐藏]");
  });
});
