import { afterEach, describe, expect, test } from "bun:test";
import net from "node:net";
import { RuntimeSettings } from "../src/settings";
import { ProxyRouter } from "../src/web/proxy-router";
import { SandboxEgress, SandboxProxyForwarder, sandboxUpstream, type Upstream } from "../src/web/sandbox-proxy";
import { freshRepos, silentLog } from "./helpers";

const disposers: (() => unknown)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

const USER = "relay-user";
const PASS = "relay-pass-7731";
const REALM = "secret-proxy.example";

/**
 * A small HTTP proxy standing in for the operator's: it checks Basic credentials, answers `CONNECT`
 * with an echo tunnel and a plain request with the request line it saw. Every request head is kept.
 */
async function upstreamProxy(opts: { user?: string; pass?: string; status?: number } = {}) {
  const heads: string[] = [];
  const server = net.createServer((sock) => {
    sock.on("error", () => undefined);
    let buffered = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf("\r\n\r\n");
      if (end < 0) return;
      sock.off("data", onData);
      const head = buffered.subarray(0, end).toString("latin1");
      const rest = buffered.subarray(end + 4);
      heads.push(head);
      const auth = /\r\nproxy-authorization: ([^\r\n]*)/i.exec(head)?.[1];
      const expected = opts.user ? `Basic ${Buffer.from(`${opts.user}:${opts.pass}`).toString("base64")}` : undefined;
      if (expected && auth !== expected) {
        sock.end(`HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="${REALM}"\r\nContent-Length: 0\r\n\r\n`);
        return;
      }
      if (opts.status) {
        sock.end(`HTTP/1.1 ${opts.status} Refused by ${REALM}\r\nContent-Length: 0\r\n\r\n`);
        return;
      }
      if (head.startsWith("CONNECT ")) {
        sock.write("HTTP/1.1 200 Connection established\r\n\r\n");
        if (rest.length) sock.write(rest);
        sock.on("data", (data) => sock.write(data));
        return;
      }
      const body = `upstream saw: ${head.split("\r\n")[0]}`;
      sock.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
    };
    sock.on("data", onData);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  disposers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { port, heads, url: opts.user ? `http://${opts.user}:${opts.pass}@127.0.0.1:${port}` : `http://127.0.0.1:${port}` };
}

/**
 * Sends `request` to the forwarder and collects the answer until the connection closes. With `then`,
 * once the answer head has arrived, `then.send` goes down the same connection and collection stops as
 * soon as `then.expect` came back.
 */
function exchange(port: number, request: string, then?: { send: string; expect: string }): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ port, host: "127.0.0.1" });
    let text = "";
    let sent = false;
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`no answer; got ${JSON.stringify(text)}`));
    }, 5_000);
    const finish = () => {
      clearTimeout(timer);
      sock.destroy();
      resolve(text);
    };
    sock.on("data", (chunk) => {
      text += chunk.toString("latin1");
      if (!then || !text.includes("\r\n\r\n")) return;
      if (!sent) {
        sent = true;
        sock.write(then.send);
      }
      if (text.includes(then.expect)) finish();
    });
    sock.on("error", () => undefined);
    sock.on("close", finish);
    sock.write(request);
  });
}

async function forwarder(upstream: () => Upstream | null) {
  const f = new SandboxProxyForwarder({ upstream, log: silentLog });
  disposers.push(() => f.stop());
  return { f, port: await f.start() };
}

async function router(patch: Parameters<RuntimeSettings["update"]>[0], createBridge?: ConstructorParameters<typeof ProxyRouter>[0]["createBridge"]) {
  const repos = freshRepos();
  const settings = new RuntimeSettings(repos.settings);
  settings.update(patch);
  const r = new ProxyRouter({ settings, log: silentLog, ...(createBridge ? { createBridge } : {}) });
  await r.start();
  disposers.push(() => repos.db.close(), () => r.stop());
  return { settings, router: r };
}

describe("sandbox proxy route", () => {
  test("inherits the web proxy, carries its credentials only inside the process, and can be set apart", async () => {
    const up = await upstreamProxy({ user: USER, pass: PASS });
    const { settings, router: r } = await router({ webProxy: up.url });
    const upstream = sandboxUpstream(r)!;
    expect(upstream.url.port).toBe(String(up.port));
    expect(upstream.authorization).toBe(`Basic ${Buffer.from(`${USER}:${PASS}`).toString("base64")}`);
    const egress = new SandboxEgress(r, silentLog);
    disposers.push(() => egress.stop());
    expect(egress.peek()).toBe("proxy");
    const first = await egress.resolve();
    expect(first).toMatchObject({ mode: "proxy" });
    expect(await egress.resolve()).toEqual(first);

    settings.update({ proxyRouting: { ...settings.values.proxyRouting, sandbox: "direct" } });
    expect(sandboxUpstream(r)).toBeNull();
    expect(egress.peek()).toBe("direct");
    expect(await egress.resolve()).toEqual({ mode: "direct" });
  });

  test("without a proxy the route is direct, and a required proxy that is missing blocks the network", async () => {
    const { settings, router: r } = await router({});
    const egress = new SandboxEgress(r, silentLog);
    disposers.push(() => egress.stop());
    expect(await egress.resolve()).toEqual({ mode: "direct" });
    settings.update({ proxyRouting: { ...settings.values.proxyRouting, sandbox: "proxy" } });
    expect(egress.peek()).toBe("blocked");
    expect(await egress.resolve()).toEqual({ mode: "blocked" });
  });

  test("a broken proxy blocks the sandbox route instead of going direct", async () => {
    const failing = () => ({
      fetchProxy: "http://127.0.0.1:9",
      start: async () => {
        throw new Error("bridge failed");
      },
      stop: async () => undefined,
      explain: () => undefined,
    });
    const { router: r } = await router({ webProxy: "socks5://127.0.0.1:1" }, failing);
    const egress = new SandboxEgress(r, silentLog);
    disposers.push(() => egress.stop());
    expect(egress.peek()).toBe("blocked");
    expect(await egress.resolve()).toEqual({ mode: "blocked" });
  });

  test("the route the console sees follows a proxy change once it has been applied", async () => {
    const up = await upstreamProxy();
    const { settings, router: r } = await router({});
    const egress = new SandboxEgress(r, silentLog);
    disposers.push(() => egress.stop());
    expect(egress.peek()).toBe("direct");
    settings.update({ webProxy: up.url });
    await egress.settled();
    expect(egress.peek()).toBe("proxy");
    settings.update({ webProxy: null });
    await egress.settled();
    expect(egress.peek()).toBe("direct");
  });
});

describe("SandboxProxyForwarder", () => {
  test("CONNECT tunnels through the configured proxy with its credentials", async () => {
    const up = await upstreamProxy({ user: USER, pass: PASS });
    const { router: r } = await router({ webProxy: up.url });
    const { port } = await forwarder(() => sandboxUpstream(r));
    const text = await exchange(port, "CONNECT example.org:443 HTTP/1.1\r\nHost: example.org:443\r\n\r\n",
      { send: "ping-through", expect: "ping-through" });
    expect(text).toStartWith("HTTP/1.1 200 Connection established\r\n\r\n");
    expect(text).toContain("ping-through");
    expect(up.heads[0]).toStartWith("CONNECT example.org:443 HTTP/1.1");
    expect(up.heads[0]).toContain(`Proxy-Authorization: Basic ${Buffer.from(`${USER}:${PASS}`).toString("base64")}`);
    for (const leak of [PASS, USER, String(up.port)]) expect(text).not.toContain(leak);
  });

  test("a plain request is forwarded in absolute form; the command's own proxy credentials are dropped", async () => {
    const up = await upstreamProxy({ user: USER, pass: PASS });
    const { router: r } = await router({ webProxy: up.url });
    const { port } = await forwarder(() => sandboxUpstream(r));
    const text = await exchange(port, "GET http://example.org/path?q=1 HTTP/1.1\r\nHost: example.org\r\nProxy-Authorization: Basic Y21kOmd1ZXNz\r\nUser-Agent: sbx\r\n\r\n");
    expect(text).toContain("upstream saw: GET http://example.org/path?q=1 HTTP/1.1");
    expect(up.heads[0]).not.toContain("Y21kOmd1ZXNz");
    expect(up.heads[0]).toContain("User-Agent: sbx");
    expect(up.heads[0]!.match(/proxy-authorization/gi)).toHaveLength(1);
    for (const leak of [PASS, USER]) expect(text).not.toContain(leak);
  });

  test("a refusal by the proxy reaches the command as a generic 502 that names nothing", async () => {
    const wrong = await upstreamProxy({ user: USER, pass: PASS });
    const { port } = await forwarder(() => ({ url: new URL(`http://127.0.0.1:${wrong.port}`), authorization: "Basic d3Jvbmc6d3Jvbmc=" }));
    const denied = await exchange(port, "CONNECT example.org:443 HTTP/1.1\r\n\r\n");
    expect(denied).toStartWith("HTTP/1.1 502 Bad Gateway (proxy authentication failed)\r\n");
    const refusing = await upstreamProxy({ status: 403 });
    const second = await forwarder(() => ({ url: new URL(`http://127.0.0.1:${refusing.port}`) }));
    const forbidden = await exchange(second.port, "CONNECT example.org:443 HTTP/1.1\r\n\r\n");
    expect(forbidden).toStartWith("HTTP/1.1 502 Bad Gateway\r\n");
    for (const text of [denied, forbidden]) {
      expect(text).not.toContain(REALM);
      expect(text).not.toContain(String(wrong.port));
      expect(text).not.toContain(String(refusing.port));
    }
  });

  test("fails closed: no route or an unreachable proxy never connects anywhere else", async () => {
    const { port } = await forwarder(() => null);
    expect(await exchange(port, "CONNECT example.org:443 HTTP/1.1\r\n\r\n")).toStartWith("HTTP/1.1 502 Bad Gateway\r\n");
    expect(await exchange(port, "GET http://example.org/ HTTP/1.1\r\nHost: example.org\r\n\r\n")).toBe("");
    const closed = net.createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const deadPort = (closed.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const dead = await forwarder(() => ({ url: new URL(`http://${USER}:${PASS}@127.0.0.1:${deadPort}`), authorization: "Basic eA==" }));
    const text = await exchange(dead.port, "CONNECT example.org:443 HTTP/1.1\r\n\r\n");
    expect(text).toStartWith("HTTP/1.1 502 Bad Gateway\r\n");
    expect(text).not.toContain(String(deadPort));
    expect(text).not.toContain(PASS);
  });

  test("malformed requests are refused before any proxy is asked", async () => {
    let asked = 0;
    const { port } = await forwarder(() => {
      asked++;
      return null;
    });
    for (const request of [
      "GET /relative HTTP/1.1\r\n\r\n",
      "GET https://example.org/ HTTP/1.1\r\n\r\n",
      "GET http://user:pw@example.org/ HTTP/1.1\r\n\r\n",
      "CONNECT bad\thost:443 HTTP/1.1\r\n\r\n",
      "CONNECT example.org:443 HTTP/2.0\r\n\r\n",
    ]) {
      expect(await exchange(port, request)).toStartWith("HTTP/1.1 400 Bad Request\r\n");
    }
    expect(asked).toBe(0);
  });

  test("stops cleanly and can start again", async () => {
    const up = await upstreamProxy();
    const { f, port } = await forwarder(() => ({ url: new URL(up.url) }));
    expect(f.port).toBe(port);
    await f.stop();
    expect(f.port).toBeNull();
    const again = await f.start();
    expect(f.port).toBe(again);
    expect(await exchange(again, "GET http://example.org/ HTTP/1.1\r\nHost: example.org\r\n\r\n")).toContain("upstream saw: GET http://example.org/");
  });
});
