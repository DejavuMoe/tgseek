/**
 * DU-82: a stdio MCP server runs inside the Linux sandbox launcher (`--exec`), with the launcher's Landlock rules,
 * limits and supervisor, and its network through the loopback forwarder when its proxy mode names a proxy.
 * The confinement cases need Linux with Landlock and a C compiler; the rest run everywhere.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileLauncher, probeLauncher } from "../src/sandbox/launcher";
import { missingStdioCommands, resolveStdioCommand, StdioTransport, stdioEnvironment } from "../src/mcp/stdio-client";
import { mcpServerConfigSchema } from "../src/mcp/types";
import { SecretsVault } from "../src/secrets/vault";
import { RuntimeSettings } from "../src/settings";
import { ProxyRouter } from "../src/web/proxy-router";
import { freshRepos, silentLog, TEST_KEY } from "./helpers";

const linux = process.platform === "linux";
const posix = process.platform !== "win32";
const root = mkdtempSync(join(tmpdir(), "v22-1-mcp-"));
const launcher = join(root, "tgseek-sandbox-exec");
// Built once at load, so the cases that need Landlock can be skipped where the kernel has none.
if (linux) {
  const built = compileLauncher(launcher);
  if (!built.ok) throw new Error(built.stderr);
}
const landlock = linux && probeLauncher(launcher).available;
afterAll(() => rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

/**
 * A minimal MCP server in POSIX sh, installed as the toolbox's `python3`: newline-delimited JSON-RPC on stdin and
 * stdout. `probe` reports what the confinement lets it do; `spawnmany` starts more processes than it may.
 */
const SERVER = String.raw`#!/bin/sh
PATH=/usr/bin:/bin
export PATH
outcome() { if grep -q "Permission denied" "$PWD/err.txt"; then echo EACCES; else echo other; fi; }
try_read() { if cat "$1" >/dev/null 2>"$PWD/err.txt"; then echo ok; else outcome; fi; }
try_write() { if (: > "$1") 2>"$PWD/err.txt"; then echo ok; else outcome; fi; }
while IFS= read -r line; do
  id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  [ -n "$id" ] || continue
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2025-06-18","capabilities":{},"serverInfo":{"name":"sh","version":"1"}}}\n' "$id" ;;
    *'"method":"probe"'*)
      env > "$PWD/env.txt"
      setsid sh -c 'echo $$ > "$PWD/detached.pid"; exec sleep 300' </dev/null >/dev/null 2>&1 &
      printf '{"jsonrpc":"2.0","id":%s,"result":{"secretKey":"%s","database":"%s","ownerFile":"%s","plugin":"%s","toolboxWrite":"%s","workWrite":"%s","core":"%s"}}\n' "$id" \
        "$(try_read "$T_DATA/.secret_key")" "$(try_read "$T_DATA/tgseek.sqlite")" "$(try_read "$T_DATA/sandbox/owner/secret.txt")" \
        "$(try_read "$T_DATA/plugins/p/manifest.json")" "$(try_write "$T_DATA/sandbox/toolbox/bin/planted")" "$(try_write "$PWD/mine.txt")" \
        "$(ulimit -c)" ;;
    *'"method":"spawnmany"'*)
      for i in 1 2 3 4 5 6 7 8 9 10 11 12; do sleep 30 & done
      wait ;;
    *)
      printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32601,"message":"unknown"}}\n' "$id" ;;
  esac
done
`;

interface Fixture { dataDir: string; toolbox: string; python: string }

/** A data directory with the files a server must never reach, and the sh server as the toolbox's `python3`. */
function fixture(): Fixture {
  const dataDir = mkdtempSync(join(root, "data-"));
  writeFileSync(join(dataDir, ".secret_key"), "00".repeat(32), { mode: 0o600 });
  writeFileSync(join(dataDir, "tgseek.sqlite"), "database");
  mkdirSync(join(dataDir, "sandbox", "owner"), { recursive: true });
  writeFileSync(join(dataDir, "sandbox", "owner", "secret.txt"), "owner workspace");
  mkdirSync(join(dataDir, "plugins", "p"), { recursive: true });
  writeFileSync(join(dataDir, "plugins", "p", "manifest.json"), "{}");
  const toolbox = join(dataDir, "sandbox", "toolbox");
  mkdirSync(join(toolbox, "bin"), { recursive: true });
  const python = join(toolbox, "bin", "python3");
  writeFileSync(python, SERVER);
  chmodSync(python, 0o755);
  return { dataDir, toolbox, python };
}

function config(id: string) {
  return mcpServerConfigSchema.parse({ id, name: id, transport: "stdio", command: "python3", timeoutMs: 10_000 });
}

/** A service `PATH` that holds no `python3`: the toolbox's is the only one. */
function emptyPath(): void {
  const saved = process.env.PATH;
  process.env.PATH = mkdtempSync(join(root, "path-"));
  cleanup.push(() => { process.env.PATH = saved; });
}

function transport(f: Fixture, id: string, egress?: ConstructorParameters<typeof StdioTransport>[1]["egress"], limits?: { maxProcs?: number }) {
  const vault = new SecretsVault(freshRepos().secrets, { key: TEST_KEY });
  const cfg = { ...config(id), env: { T_DATA: f.dataDir } };
  const t = new StdioTransport(cfg, { vault, dataDir: f.dataDir, ...(egress ? { egress } : {}) }, { launcher, ...(limits ? { limits } : {}) });
  cleanup.push(async () => {
    t.close();
    await t.exited();
  });
  return t;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await Bun.sleep(25);
  }
}

const deadline = () => AbortSignal.timeout(10_000);

describe("toolbox programs for stdio servers", () => {
  test.skipIf(!posix)("a toolbox python3 is found only for a confined server (DU-80 kept unconfined)", () => {
    const f = fixture();
    expect(resolveStdioCommand("python3", "", { confined: true, toolboxDir: f.toolbox })).toEqual({ executable: f.python });
    expect(resolveStdioCommand("python3", "", { confined: false, toolboxDir: f.toolbox })).toBeNull();
    expect(resolveStdioCommand("python3", "", { confined: true })).toBeNull();
    expect(resolveStdioCommand("python3", "", { toolboxDir: f.toolbox })).toBeNull();
    expect(resolveStdioCommand("python3", "", { confined: true, toolboxDir: join(f.dataDir, "nowhere") })).toBeNull();
    // Off Linux there is no launcher, so the console still lists python3 as missing.
    expect(missingStdioCommands(f.dataDir, "", { platform: "darwin", launcher })).toContain("python3");
  });

  test("the confined environment searches the toolbox after PATH and names only the forwarder", () => {
    const cfg = { ...config("env"), env: { HTTP_PROXY: "http://operator:pw@proxy.example:3128", NO_PROXY: "example.com" } };
    const workDir = join("/data", "mcp-work", "env");
    const plain = stdioEnvironment(cfg, workDir, {});
    expect(plain.PATH).not.toContain("toolbox");
    expect(plain.LD_LIBRARY_PATH).toBeUndefined();
    const env = stdioEnvironment(cfg, workDir, {}, { toolboxDir: "/data/sandbox/toolbox", proxyPort: 4567 });
    expect(env.PATH!.split(":").slice(-3)).toEqual(["/data/sandbox/toolbox/bin", "/data/sandbox/toolbox/usr/bin", "/data/sandbox/toolbox/usr/sbin"]);
    expect(env.TMPDIR).toBe(join(workDir, "tmp"));
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) expect(env[name]).toBe("http://127.0.0.1:4567");
    expect(env.NO_PROXY).toBe("");
    expect(JSON.stringify(env)).not.toContain("operator:pw");
  });

  test("a server is confined only on Linux with a launcher that confirms Landlock", () => {
    const f = fixture();
    const vault = new SecretsVault(freshRepos().secrets, { key: TEST_KEY });
    expect(new StdioTransport(config("mac"), { vault, dataDir: f.dataDir }, { launcher, platform: "darwin" }).confined).toBe(false);
    expect(new StdioTransport(config("none"), { vault, dataDir: f.dataDir }, { launcher: join(root, "missing"), platform: "linux" }).confined).toBe(false);
  });
});

describe.skipIf(!linux)("the launcher's --exec mode", () => {
  test("usage errors fail closed with status 125", () => {
    const f = fixture();
    const base = [launcher, "--workspace", f.toolbox, "--data", f.dataDir, "--net", "offline"];
    const run = (...rest: string[]) => Bun.spawnSync([...base, ...rest], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const none = run("--exec", "--");
    expect(none.exitCode).toBe(125);
    expect(none.stderr.toString()).toContain("expected a program after --");
    const relative = run("--exec", "--", "sh", "-c", "true");
    expect(relative.exitCode).toBe(125);
    expect(relative.stderr.toString()).toContain("absolute path");
    // The shell mode still takes exactly one command.
    expect(run("--", "true", "extra").exitCode).toBe(125);
  });

  test.skipIf(!landlock)("a shell command reads /dev/null whatever standard input the launcher was given", async () => {
    const f = fixture();
    const work = join(f.dataDir, "mcp-work", "shell");
    mkdirSync(work, { recursive: true });
    const child = Bun.spawn([launcher, "--workspace", work, "--data", f.dataDir, "--net", "offline", "--max-cpu", "10", "--",
      "if IFS= read -r line; then echo \"GOT:$line\"; else echo EOF; fi"], { cwd: work, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    // The pipe stays open and holds a line: only /dev/null in its place gives the command an immediate end of input.
    child.stdin.write("hello from the service\n");
    await child.stdin.flush();
    const out = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(out.trim()).toBe("EOF");
    await child.stdin.end();
  });

  test.skipIf(!landlock)("a program runs without a shell and speaks JSON-RPC over the kept standard input", async () => {
    const f = fixture();
    const work = join(f.dataDir, "mcp-work", "raw");
    mkdirSync(work, { recursive: true });
    const child = Bun.spawn([launcher, "--exec", "--workspace", work, "--data", f.dataDir, "--toolbox", f.toolbox, "--net", "offline",
      "--max-cpu", "0", "--max-procs", "64", "--", "/bin/sh", f.python], { cwd: work, env: { T_DATA: f.dataDir }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "initialize", params: {} })}\n`);
    await child.stdin.flush();
    const reader = child.stdout.getReader();
    let text = "";
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    expect(JSON.parse(text.split("\n")[0]!)).toMatchObject({ id: 7, result: { protocolVersion: "2025-06-18" } });
    await child.stdin.end();
    expect(await child.exited).toBe(0);
  });
});

describe.skipIf(!landlock)("a confined stdio MCP server (DU-82)", () => {
  test("cannot read the key file, the database, plugins or a workspace, nor write the toolbox; writes its own directory", async () => {
    const f = fixture();
    emptyPath();
    const t = transport(f, "hostile");
    expect(t.confined).toBe(true);
    expect(await t.request("initialize", {}, deadline())).toMatchObject({ protocolVersion: "2025-06-18" });
    expect(t.network).toBe("direct");
    const probe = await t.request("probe", {}, deadline()) as Record<string, string>;
    expect(probe).toMatchObject({
      secretKey: "EACCES", database: "EACCES", ownerFile: "EACCES", plugin: "EACCES", toolboxWrite: "EACCES", workWrite: "ok", core: "0",
    });
    expect(existsSync(join(f.toolbox, "bin", "planted"))).toBe(false);
    expect(readFileSync(join(f.dataDir, "mcp-work", "hostile", "mine.txt"), "utf8")).toBe("");
    const env = readFileSync(join(f.dataDir, "mcp-work", "hostile", "env.txt"), "utf8");
    expect(env).toContain(`TMPDIR=${join(f.dataDir, "mcp-work", "hostile", "tmp")}`);
    expect(env).not.toContain("HTTP_PROXY");
  }, 20_000);

  test("closing the session ends a process the server detached from it", async () => {
    const f = fixture();
    emptyPath();
    const t = transport(f, "detach");
    await t.request("probe", {}, deadline());
    const pidFile = join(f.dataDir, "mcp-work", "detach", "detached.pid");
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
    const detached = Number(readFileSync(pidFile, "utf8"));
    expect(alive(detached)).toBe(true);
    t.close();
    await t.exited();
    await until(() => !alive(detached));
  }, 20_000);

  test("the process limit still applies without a CPU-time limit", async () => {
    const f = fixture();
    emptyPath();
    const t = transport(f, "many", undefined, { maxProcs: 6 });
    await t.request("initialize", {}, deadline());
    await expect(t.request("spawnmany", {}, deadline())).rejects.toThrow(/exited/);
  }, 20_000);

  test("a proxy route goes through a loopback forwarder that alone holds the credentials, and closes with the session", async () => {
    const f = fixture();
    emptyPath();
    // The configured proxy: answers CONNECT and remembers what it was sent.
    const seen: string[] = [];
    const upstream = net.createServer((socket) => {
      socket.once("data", (chunk) => {
        seen.push(chunk.toString("latin1"));
        socket.end("HTTP/1.1 200 Connection established\r\n\r\n");
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    const upstreamPort = (upstream.address() as net.AddressInfo).port;
    const t = transport(f, "proxied", () => ({ proxy: `http://mcp-user:s3cret-pass@127.0.0.1:${upstreamPort}` }));
    await t.request("probe", {}, deadline());
    const port = t.proxyPort!;
    expect(port).toBeGreaterThan(0);
    expect(t.network).toBe(`proxy:${port}`);
    const env = readFileSync(join(f.dataDir, "mcp-work", "proxied", "env.txt"), "utf8");
    expect(env).toContain(`HTTPS_PROXY=http://127.0.0.1:${port}`);
    expect(env).toContain(`ALL_PROXY=http://127.0.0.1:${port}`);
    expect(env).not.toContain("s3cret-pass");
    expect(env).not.toContain("mcp-user");
    expect(env).not.toContain(String(upstreamPort));
    // The forwarder adds the proxy's credentials on the way out.
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1", () => socket.write("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n"));
      socket.once("data", (chunk) => {
        resolve(chunk.toString("latin1"));
        socket.destroy();
      });
      socket.once("error", reject);
    });
    expect(answer).toStartWith("HTTP/1.1 200");
    expect(seen[0]).toContain(`Proxy-Authorization: Basic ${Buffer.from("mcp-user:s3cret-pass").toString("base64")}`);
    t.close();
    await t.exited();
    expect(t.proxyPort).toBeNull();
    const refused = await new Promise<boolean>((resolve) => {
      const socket = net.connect(port, "127.0.0.1", () => {
        socket.destroy();
        resolve(false);
      });
      socket.once("error", () => resolve(true));
    });
    expect(refused).toBe(true);
  }, 20_000);

  test("a socks5h proxy configured in the ProxyRouter reaches the server through the forwarder and the bridge", async () => {
    const f = fixture();
    emptyPath();
    // A SOCKS5 proxy with a user name and password: it records the login and the CONNECT target, then accepts.
    const logins: string[] = [];
    const targets: string[] = [];
    const socks = net.createServer((socket) => {
      let buffered = Buffer.alloc(0);
      const waiters: (() => void)[] = [];
      socket.on("data", (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk]);
        while (waiters.length) waiters.shift()!();
      });
      socket.on("error", () => socket.destroy());
      const take = async (n: number): Promise<Buffer> => {
        while (buffered.length < n) await new Promise<void>((resolve) => waiters.push(resolve));
        const out = buffered.subarray(0, n);
        buffered = buffered.subarray(n);
        return out;
      };
      void (async () => {
        const [, methods = 0] = await take(2);
        const offered = [...await take(methods)];
        if (!offered.includes(2)) return socket.end(Buffer.from([5, 0xff]));
        socket.write(Buffer.from([5, 2]));
        const [, userLength = 0] = await take(2);
        const user = (await take(userLength)).toString();
        const [passLength = 0] = await take(1);
        logins.push(`${user}:${(await take(passLength)).toString()}`);
        socket.write(Buffer.from([1, 0]));
        const [, , , kind] = await take(4);
        if (kind !== 3) return socket.end(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0]));
        const [nameLength = 0] = await take(1);
        const name = (await take(nameLength)).toString();
        const port = (await take(2)).readUInt16BE(0);
        targets.push(`${name}:${port}`);
        socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
      })().catch(() => socket.destroy());
    });
    await new Promise<void>((resolve) => socks.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => socks.close(() => resolve())));
    const socksPort = (socks.address() as net.AddressInfo).port;

    const repos = freshRepos();
    const settings = new RuntimeSettings(repos.settings);
    settings.update({ webProxy: `socks5h://socks-user:socks-pass@127.0.0.1:${socksPort}` });
    const router = new ProxyRouter({ settings, log: silentLog });
    await router.start();
    cleanup.push(async () => {
      await router.stop();
      repos.db.close();
    });
    expect(router.status()).toMatchObject({ kind: "socks5h", broken: false });
    // As the service wires MCP egress (src/index.ts).
    const t = transport(f, "bridged", (mode) => router.fetchOptions("webAndPlugins", mode));
    await t.request("probe", {}, deadline());
    const port = t.proxyPort!;
    expect(port).toBeGreaterThan(0);
    expect(t.network).toBe(`proxy:${port}`);
    const env = readFileSync(join(f.dataDir, "mcp-work", "bridged", "env.txt"), "utf8");
    expect(env).toContain(`HTTPS_PROXY=http://127.0.0.1:${port}`);
    for (const hidden of ["socks-pass", "socks-user", "socks5", String(socksPort)]) expect(env).not.toContain(hidden);
    // The bridge's own token stays in the service too.
    expect(env).not.toContain("Bearer");
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1", () => socket.write("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n"));
      socket.once("data", (chunk) => {
        resolve(chunk.toString("latin1"));
        socket.destroy();
      });
      socket.once("error", reject);
    });
    expect(answer).toStartWith("HTTP/1.1 200");
    expect(targets).toEqual(["example.com:443"]);
    expect(logins).toEqual(["socks-user:socks-pass"]);
  }, 20_000);

  test("a required proxy that is missing or unusable leaves the server offline, never direct", async () => {
    const f = fixture();
    emptyPath();
    const broken = transport(f, "broken", () => {
      throw new Error("the web proxy is required for this request but is not configured or not working");
    });
    expect(await broken.request("probe", {}, deadline())).toMatchObject({ workWrite: "ok" });
    expect(broken.network).toBe("offline");
    expect(broken.proxyPort).toBeNull();
    expect(readFileSync(join(f.dataDir, "mcp-work", "broken", "env.txt"), "utf8")).not.toContain("HTTP_PROXY");
    const socks = transport(f, "socks", () => ({ proxy: "socks5://127.0.0.1:1080" }));
    await socks.request("initialize", {}, deadline());
    expect(socks.network).toBe("offline");
  }, 20_000);
});
