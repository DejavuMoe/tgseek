import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSnapshotFor } from "../src/agent/wiring";
import { compileLauncher } from "../src/sandbox/launcher";
import { SandboxRunner, type SandboxActor } from "../src/sandbox/runner";
import { scopeFromKey } from "../src/scope";
import { RuntimeSettings, runtimeSettingsSchema } from "../src/settings";
import { ProxyRouter } from "../src/web/proxy-router";
import { hostMatchesAllowlist, SandboxEgress, SandboxProxyForwarder, type SandboxProxyForwarderOptions } from "../src/web/sandbox-proxy";
import { freshRepos, GROUP_SCOPE } from "./helpers";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

const allowed = ["allowed.example"];
const allowHost = (host: string) => hostMatchesAllowlist(host, allowed);
const connect = (host: string) => `CONNECT ${host}:443 HTTP/1.1\r\n\r\n`;
const get = (host: string) => `GET http://${host}/pkg?q=1 HTTP/1.1\r\nHost: other.example\r\nProxy-Authorization: user-value\r\n\r\n`;

test("member destinations default to none and normalize only valid DNS names and subdomain patterns", () => {
  const parse = (sandboxCodeAllowedHosts?: string[]) => runtimeSettingsSchema.parse({ sandboxCodeAllowedHosts }).sandboxCodeAllowedHosts;
  expect(parse()).toEqual([]);
  expect(parse([" PyPI.org ", "pypi.org", "*.Example.com", "files.pythonhosted.org"])).toEqual([
    "pypi.org", "*.example.com", "files.pythonhosted.org",
  ]);
  for (const name of [
    "", " ", "x .org", "*", "*.*", "*.com", "*.*.example.com", "foo.*.org", "127.0.0.1", "127.1", "0x7f.0x1",
    "*.127.0.0.1", "::1", "[::1]", "localhost", "*.localhost", "*.local", "*.internal", "*.home.arpa", "machine.lan",
    "redis", "warpsocks", "https://pypi.org", "pypi.org/path", "pypi.org:443", "a..org", "-a.org", "a-.org", "a_b.org",
    "a".repeat(64) + ".org", Array(4).fill("a".repeat(63)).join("."),
  ]) expect(() => parse([name])).toThrow();
  expect(() => parse(Array(101).fill("a.org"))).toThrow();
});

test("a wildcard requires a DNS label boundary and at least one extra label", () => {
  const patterns = [...allowed, "*.example.com"];
  for (const host of ["ALLOWED.example.", "files.Example.com.", "a.b.example.com"]) {
    expect(hostMatchesAllowlist(host, patterns)).toBe(true);
  }
  for (const host of ["example.com", "evil-example.com", "notexample.com", "x.allowed.example", "a..example.com", ".example.com"]) {
    expect(hostMatchesAllowlist(host, patterns)).toBe(false);
  }
  for (const host of ["", "localhost", "127.0.0.1", "1.1.1.1", "::1", "a.internal", "a.local", "a_b.example.com"]) {
    expect(hostMatchesAllowlist(host, [host])).toBe(false);
  }
  expect(hostMatchesAllowlist("example.com", ["*.com"])).toBe(false);
});

async function listen() {
  const requests: string[] = [];
  let connections = 0;
  const server = net.createServer((socket) => {
    connections++;
    socket.on("error", () => socket.destroy());
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
      if (!data.includes("\r\n\r\n")) return;
      requests.push(data);
      socket.end(data.startsWith("CONNECT ")
        ? "HTTP/1.1 200 OK\r\nX-Proxy: private\r\n\r\ntunneled"
        : "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { requests, port: (server.address() as net.AddressInfo).port, get connections() { return connections; } };
}

function exchange(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = new net.Socket().connect(port, "127.0.0.1");
    client.setTimeout(3000, () => client.destroy(new Error("proxy timed out")));
    let response = "";
    client.on("data", (chunk) => { response += chunk.toString(); });
    client.on("error", reject);
    client.on("close", () => resolve(response));
    client.write(request);
  });
}

async function start(options: SandboxProxyForwarderOptions) {
  const forwarder = new SandboxProxyForwarder({ allowHost, ...options });
  cleanup.push(() => forwarder.stop());
  return forwarder.start();
}

test("member requests are checked before any upstream socket and carry only the proxy's own authorization", async () => {
  const proxy = await listen();
  const authorization = "Basic ZmFrZQ==";
  const port = await start({ upstream: () => ({ url: new URL(`http://127.0.0.1:${proxy.port}`), authorization }) });
  for (const request of [get, connect]) {
    expect(await exchange(port, request("blocked.example"))).toStartWith("HTTP/1.1 403 Forbidden");
  }
  expect(proxy.connections).toBe(0);
  const tunnel = await exchange(port, connect("allowed.example"));
  expect(tunnel).toBe("HTTP/1.1 200 Connection established\r\n\r\ntunneled");
  const plain = await exchange(port, get("allowed.example") + get("blocked.example"));
  expect(plain).toContain("200 OK");
  expect(plain).not.toContain(authorization);
  expect(proxy.requests).toHaveLength(2);
  for (const head of proxy.requests) {
    expect(head).toContain(`Proxy-Authorization: ${authorization}`);
    expect(head).not.toMatch(/blocked|other\.example|user-value/);
  }
  expect(proxy.requests[1]).toStartWith("GET http://allowed.example/pkg?q=1 HTTP/1.1\r\nHost: allowed.example\r\n");
  for (const bad of ["Transfer-Encoding: chunked", "Content-Length: 0\r\nContent-Length: 1", "Content-Length: -1"]) {
    const request = `POST http://allowed.example/ HTTP/1.1\r\n${bad}\r\n\r\n`;
    expect(await exchange(port, request)).toContain("400 Bad Request");
  }
  expect(proxy.connections).toBe(2);
});

test("direct mode connects only to the checked public IP, preserving the HTTP host and clean CONNECT stream", async () => {
  const origin = await listen();
  const dial = spyOn(net, "connect").mockImplementation(() => new net.Socket().connect(origin.port, "127.0.0.1"));
  cleanup.push(() => dial.mockRestore());
  let ips = ["93.184.216.34"];
  const lookups: string[] = [];
  const port = await start({
    upstream: () => null, allowDirect: () => true,
    lookup: async (host) => { lookups.push(host); return ips; },
  });
  for (const request of [get, connect]) expect(await exchange(port, request("blocked.example"))).toContain("403 Forbidden");
  expect(lookups).toEqual([]);
  expect(await exchange(port, get("allowed.example:8080"))).toContain("200 OK");
  expect(origin.requests[0]).toStartWith("GET /pkg?q=1 HTTP/1.1\r\nHost: allowed.example:8080\r\n");
  expect(origin.requests[0]).not.toContain("Proxy-Authorization");
  expect(await exchange(port, connect("allowed.example") + "hello\r\n\r\n")).toContain("200 Connection established");
  expect(origin.requests[1]).toBe("hello\r\n\r\n");
  expect(lookups).toEqual(["allowed.example", "allowed.example"]);
  expect(dial).toHaveBeenCalledWith({ host: "93.184.216.34", port: 8080 });
  expect(dial).toHaveBeenCalledWith({ host: "93.184.216.34", port: 443 });
  for (ips of [[], ["127.0.0.1"], ["169.254.169.254"], ["10.0.0.1"], ["::1"], ["fd00::1"], ["1.1.1.1", "192.168.0.1"]]) {
    for (const request of [get, connect]) expect(await exchange(port, request("allowed.example"))).toContain("403 Forbidden");
  }
  expect(dial).toHaveBeenCalledTimes(2);
});

test("a required proxy cannot fall back to direct DNS or a direct connection", async () => {
  let lookups = 0;
  const port = await start({ upstream: () => null, allowDirect: () => false, lookup: async () => { lookups++; return []; } });
  for (const request of [get, connect]) expect(await exchange(port, request("allowed.example"))).toContain("502 Bad Gateway");
  expect(lookups).toBe(0);
});

test("without a router only members with a destination list use the loopback port, which closes on stop", async () => {
  const egress = new SandboxEgress();
  cleanup.push(() => egress.stop());
  expect(await egress.resolve()).toEqual({ mode: "direct" });
  const restricted = await egress.resolveMember(() => allowed);
  if (restricted.mode !== "proxy") throw new Error("no member proxy");
  expect(await exchange(restricted.port, get("blocked.example"))).toContain("403 Forbidden");
  await egress.stop();
  await expect(exchange(restricted.port, get("blocked.example"))).rejects.toThrow();
});

const member: SandboxActor = {
  scope: scopeFromKey(GROUP_SCOPE), caller: { id: "2000", isOwner: false, caps: new Set(["code"]) }, isOwnerDm: false,
};
const owner: SandboxActor = { ...member, caller: { id: "1000", isOwner: true, caps: new Set(["system"]) } };

async function fixture(webProxy: string | null = null) {
  const dataDir = mkdtempSync(join(tmpdir(), "tgseek-hosts-"));
  const repos = freshRepos();
  cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }), () => repos.db.close());
  const settings = new RuntimeSettings(repos.settings);
  settings.update({ sandboxMode: "owner_anywhere", sandboxCodeAllowedHosts: allowed, webProxy });
  const router = new ProxyRouter({ settings });
  await router.start();
  cleanup.push(() => router.stop());
  const launcher = join(dataDir, "launcher");
  if (process.platform === "linux") {
    const built = compileLauncher(launcher);
    if (!built.ok) throw new Error(built.stderr);
  }
  const runner = new SandboxRunner({ launcher, dataDir, egress: new SandboxEgress(router), settings: () => settings.values });
  cleanup.push(() => runner.close());
  const snapshot = createSnapshotFor({
    settings, sandbox: runner, goals: { store: repos.goals }, background: { list: () => [] },
    multimodal: { configured: () => false }, vault: { configured: false }, playbooks: { list: () => [] },
    kb: { list: () => [] }, kbIndex: { readableFor: (scopeKey) => ({ scopeKey, globalPaths: "all" }), mayRead: () => false },
    activePlugins: () => 0,
  });
  return { settings, runner, snapshot };
}

test.skipIf(process.platform !== "linux")("real member commands can reach only their own pinned port and permitted destinations", async () => {
  const proxy = await listen();
  const { runner, settings, snapshot } = await fixture(`http://127.0.0.1:${proxy.port}`);
  const caps = runner.capabilities();
  expect(caps.available).toBe(true);
  if (caps.landlockAbi < 4) {
    expect(snapshot(member)).toContain("offline");
    return;
  }
  expect(snapshot(member)).toContain("allowed.example");
  expect(snapshot(member)).toContain("Landlock ABI 4+ pins TCP");
  expect(snapshot(owner)).not.toContain("allowed.example");
  const ownerUrl = (await runner.exec("echo $HTTP_PROXY", {}, owner)).stdout.trim();
  expect(ownerUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  const request = (host: string) => `bash -c 'exec 3<>/dev/tcp/127.0.0.1/\${HTTP_PROXY##*:} && printf "GET http://${host}/ HTTP/1.1\\r\\nHost: ${host}\\r\\n\\r\\n" >&3 && cat <&3'`;
  const result = await runner.exec([
    'echo "$HTTP_PROXY|$HTTPS_PROXY|$all_proxy"',
    `bash -c 'echo x >/dev/tcp/127.0.0.1/${proxy.port}'`,
    `bash -c 'echo x >/dev/tcp/127.0.0.1/${new URL(ownerUrl).port}'`,
    request("blocked.example"), request("allowed.example"),
  ].join("; "), {}, member);
  expect(result.stderr.match(/Permission denied/g)?.length).toBeGreaterThanOrEqual(2);
  const memberUrl = result.stdout.split("|")[0]!;
  expect(memberUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(memberUrl).not.toBe(ownerUrl);
  expect(result.stdout).toStartWith([memberUrl, memberUrl, memberUrl].join("|"));
  expect(result.stdout).toContain("403 Forbidden");
  expect(result.stdout).toContain("200 OK");
  expect(proxy.connections).toBe(1);
  expect(proxy.requests[0]).toContain("http://allowed.example/");
  settings.update({ sandboxCodeAllowedHosts: ["new.example"] });
  expect(await exchange(Number(new URL(memberUrl).port), get("allowed.example"))).toContain("403 Forbidden");
  settings.update({ sandboxCodeAllowNetwork: true });
  expect((await runner.exec("echo $HTTP_PROXY", {}, member)).stdout.trim()).toBe(ownerUrl);
  expect(snapshot(member)).not.toContain("new.example");
  settings.update({ sandboxCodeAllowNetwork: false, webProxy: null, proxyRouting: { ...settings.values.proxyRouting, sandbox: "proxy" } });
  const offline = await runner.exec('echo "[$HTTP_PROXY]"', {}, member);
  expect(offline.stdout.trim()).toBe("[]");
  expect(offline.notice).toContain("Network access is off");
  expect(snapshot(member)).toContain("required web proxy is unavailable");
  expect(await exchange(Number(new URL(memberUrl).port), get("new.example"))).toContain("502 Bad Gateway");
});

test("without confirmed TCP pinning a member stays offline and only that member sees the bounded list", async () => {
  const { runner, settings, snapshot } = await fixture();
  spyOn(runner, "capabilities").mockReturnValue({
    available: true, landlockAbi: 3, procVisible: false, proxyKernelEnforced: false, signalScope: false,
  });
  settings.update({ sandboxCodeAllowedHosts: Array.from({ length: 22 }, (_, i) => `host${i}.example`) });
  const text = snapshot(member);
  expect(text).toContain("host19.example and 2 more");
  expect(text).not.toContain("host20.example");
  expect(text).toContain("offline because Landlock ABI 4+ TCP port pinning is unavailable");
  expect(snapshot(owner)).not.toContain("host0.example");
  expect(snapshot({ ...member, caller: { ...member.caller, caps: new Set() } })).not.toContain("host0.example");
  if (process.platform === "linux") {
    const proxy = await listen();
    const out = await runner.exec(`echo "[$HTTP_PROXY]"; bash -c 'echo x >/dev/tcp/127.0.0.1/${proxy.port}'`, {}, member);
    expect(out.notice).toContain("Landlock ABI 4+");
    expect(out.stdout.trim()).toBe("[]");
    expect(out.exitCode).not.toBe(0);
    expect(proxy.connections).toBe(0);
  }
});
