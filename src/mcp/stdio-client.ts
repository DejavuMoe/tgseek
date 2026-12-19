/**
 * MCP over stdio: a local child process speaking newline-delimited JSON-RPC 2.0.
 *
 * Only an operator-configured command from `STDIO_COMMANDS` is started, as an
 * argv array (no shell). It runs in its own working directory
 * `<DATA_DIR>/mcp-work/<id>` with a minimal environment: `PATH`, a private
 * `HOME`/cache directory, the operator's plain variables and the vault secrets
 * released to `mcp:<id>`. Nothing else of the host process environment leaks.
 * Every request has a timeout, every message a size cap, and closing the
 * session sends SIGTERM, then SIGKILL after a grace period.
 *
 * On Linux with the sandbox launcher (`src/sandbox/launcher.ts`) the child runs
 * confined (DU-82): `--exec` runs the program without a shell under Landlock,
 * writable only in its work directory, reading and running the toolbox but never
 * writing it, never reaching the key file, the database, plugins or sandbox
 * workspaces; with the seccomp filter, no core dumps, bounded processes and
 * memory, and a supervisor that ends every process it left when the session
 * closes. Its network follows the server's proxy mode: direct, through a
 * loopback forwarder to the configured proxy (whose address and credentials
 * stay in the service), or none when a required proxy is missing or broken.
 */
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { redact } from "../logger";
import { launcherAvailable, launcherPath } from "../sandbox/launcher";
import { SANDBOX_DIR, SANDBOX_TOOLBOX_DIR } from "../sandbox/runner";
import { toolboxSearchPaths } from "../sandbox/toolbox";
import { SandboxProxyForwarder, upstreamOf, type Upstream } from "../web/sandbox-proxy";
import {
  deliverNotification,
  MCP_MAX_BYTES,
  registerTransport,
  resultOf,
  rpcResponse,
  sizeLabel,
  type McpClientOptions,
  type McpTransport,
  type NotificationHandler,
} from "./client";
import { STDIO_COMMANDS, type McpServerConfig } from "./types";

/** Time a child gets to exit after SIGTERM before SIGKILL. */
export const STDIO_KILL_GRACE_MS = 2_000;
/** Bytes of stderr kept for diagnostics. */
const STDERR_TAIL = 2_048;
/** Total stdout a session may produce before it is killed. */
const MAX_STDOUT_TOTAL = 64 * 1024 * 1024;

/** The launcher's limits of a confined stdio server. */
export interface StdioSandboxLimits {
  /** Processes and threads at once. */
  maxProcs: number;
  /** Private memory of all its processes together. */
  maxMemBytes: number;
  /** CPU time of the whole server; 0 for none. */
  maxCpuSec: number;
  /** Scheduling priority, 0 to 19. */
  nice: number;
}

/** The bounds of a confined stdio server: it runs as long as the session, so there is no CPU-time limit. */
export const STDIO_SANDBOX_LIMITS: Readonly<StdioSandboxLimits> = Object.freeze({ maxProcs: 128, maxMemBytes: 1024 * 1024 * 1024, maxCpuSec: 0, nice: 10 });

/** Where and how a stdio server is confined; the defaults are the image's launcher and `STDIO_SANDBOX_LIMITS`. */
export interface StdioSandboxOptions {
  /** The launcher binary (tests build their own copy). */
  launcher?: string;
  /** Host platform; defaults to `process.platform` (tests override it). */
  platform?: NodeJS.Platform;
  limits?: Partial<StdioSandboxLimits>;
}

/** The launcher's network mode for a confined server. */
export type StdioNetwork = "direct" | "offline" | `proxy:${number}`;

/** `<DATA_DIR>/sandbox/toolbox`, the shared toolbox the sandbox fills. */
export function stdioToolboxDir(dataDir: string): string {
  return join(dataDir, SANDBOX_DIR, SANDBOX_TOOLBOX_DIR);
}

/** The toolbox's program directories, in the order a sandbox command searches them (`toolboxSearchPaths`). */
function toolboxBinDirs(toolbox: string): string[] {
  return [join(toolbox, "bin"), join(toolbox, "usr", "bin"), join(toolbox, "usr", "sbin")];
}

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  /** Largest response message this request accepts. */
  maxBytes: number;
}

type Child = Bun.Subprocess<"pipe", "pipe", "pipe">;

/**
 * The program for a stdio command: the one on the service's `PATH`, and only for a confined server also the
 * toolbox's. A server that runs unconfined (no Linux launcher) runs as the service itself, so it never starts a
 * program (or loads a library) from a place a sandbox command can write: the shared toolbox is one (DU-80). There
 * `python3` works only where the image carries it, and a Python server is started with `uvx`, which keeps its own
 * Python under the server's work directory. A confined server (DU-82) reads and runs the toolbox but cannot write
 * it, as a member's sandbox command does, so a `python3` or `uvx` an owner installed there may start it.
 */
export function resolveStdioCommand(
  command: string,
  pathEnv: string = process.env.PATH ?? "",
  options: { toolboxDir?: string; confined?: boolean } = {},
): { executable: string } | null {
  const found = Bun.which(command, { PATH: pathEnv });
  if (found) return { executable: isAbsolute(found) ? found : resolve(found) };
  if (options.confined !== true || !options.toolboxDir || !isDirectory(options.toolboxDir)) return null;
  const inToolbox = Bun.which(command, { PATH: toolboxBinDirs(options.toolboxDir).join(":") });
  return inToolbox ? { executable: isAbsolute(inToolbox) ? inToolbox : resolve(inToolbox) } : null;
}

/** Whether a stdio server started now runs confined: Linux with a launcher that confirms Landlock. */
export function stdioConfined(sandbox: StdioSandboxOptions = {}): boolean {
  return launcherAvailable(launcherPath(sandbox.launcher), sandbox.platform ?? process.platform);
}

/** Allowed stdio commands that cannot be started now: the console says so before a server is saved. */
export function missingStdioCommands(dataDir: string | undefined, pathEnv: string = process.env.PATH ?? "", sandbox: StdioSandboxOptions = {}): string[] {
  if (!dataDir) return [];
  const options = { confined: stdioConfined(sandbox), toolboxDir: stdioToolboxDir(dataDir) };
  return STDIO_COMMANDS.filter((command) => resolveStdioCommand(command, pathEnv, options) === null);
}

/** What to tell an operator whose server needs a program the image does not have. */
export function missingCommandHelp(command: string, confined = false): string {
  if (command === "python3") {
    if (confined) {
      return "MCP stdio command python3 was not found: the image has no Python and the sandbox toolbox has none installed. " +
        "Install one into the toolbox from an owner's sandbox, or start a Python server with the command uvx instead (for example `uvx <package>`).";
    }
    return "MCP stdio command python3 was not found: the image has no Python, and a stdio server never uses a program from the sandbox toolbox. " +
      "Start a Python server with the command uvx instead (for example `uvx <package>`): it keeps its own Python in the server's work directory.";
  }
  return `MCP stdio command ${command} was not found.`;
}

/** What a confined server's environment adds: the toolbox's search paths and the loopback forwarder. */
export interface StdioConfinement {
  /** The toolbox (read and run only), when it exists. */
  toolboxDir?: string;
  /** The loopback forwarder's port, when the server's network goes through the proxy. */
  proxyPort?: number;
}

/**
 * The environment of a stdio server: nothing of the host's but `PATH` and the time zone. A confined server also
 * searches the toolbox after `PATH`, keeps its temporary files in its work directory, and with the proxy route
 * names only the forwarder on 127.0.0.1, never the configured proxy or its credentials.
 */
export function stdioEnvironment(config: McpServerConfig, workDir: string, secrets: Record<string, string>, confinement?: StdioConfinement): Record<string, string> {
  const home = join(workDir, "home");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    ...(process.env.TZ ? { TZ: process.env.TZ } : {}),
    LANG: "C.UTF-8",
    HOME: home,
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    npm_config_cache: join(home, ".npm"),
    BUN_INSTALL_CACHE_DIR: join(home, ".bun", "install", "cache"),
    UV_CACHE_DIR: join(home, ".cache", "uv"),
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    ...config.env,
    ...secrets,
  };
  if (!confinement) return env;
  // Only the work directory is writable for a confined server.
  env.TMPDIR = join(workDir, "tmp");
  if (confinement.toolboxDir) {
    const { LD_LIBRARY_PATH } = toolboxSearchPaths(confinement.toolboxDir);
    env.PATH = [env.PATH, ...toolboxBinDirs(confinement.toolboxDir)].filter(Boolean).join(":");
    if (LD_LIBRARY_PATH) env.LD_LIBRARY_PATH = LD_LIBRARY_PATH;
  }
  if (confinement.proxyPort !== undefined) {
    // The forwarder on 127.0.0.1; the configured proxy itself is never named here.
    const proxy = `http://127.0.0.1:${confinement.proxyPort}`;
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
      env[name] = proxy;
      env[name.toLowerCase()] = proxy;
    }
    // Nothing bypasses the forwarder: the launcher admits no other TCP destination.
    env.NO_PROXY = "";
    env.no_proxy = "";
    env.NODE_USE_ENV_PROXY = "1";
  }
  return env;
}

export class StdioTransport implements McpTransport {
  private child: Child | undefined;
  private starting: Promise<Child> | null = null;
  /** The loopback forwarder of a confined server whose network goes through the proxy. */
  private forwarder: SandboxProxyForwarder | null = null;
  private readonly sandbox: StdioSandboxOptions;
  /** The server runs inside the Linux sandbox launcher (DU-82); false off Linux or without the launcher. */
  readonly confined: boolean;
  /** The launcher's network mode of the running confined server (diagnostics and tests). */
  network: StdioNetwork | null = null;
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;
  private failure: Error | null = null;
  private stderrTail = "";
  private closing = false;
  onDead?: (error: Error) => void;
  onNotification?: NotificationHandler;
  readonly secrets: string[] = [];

  constructor(private readonly config: McpServerConfig, private readonly options: McpClientOptions, sandbox?: StdioSandboxOptions) {
    this.sandbox = sandbox ?? options.stdioSandbox ?? {};
    this.confined = stdioConfined(this.sandbox);
  }

  /** The loopback forwarder's port while a confined server's network goes through it (tests). */
  get proxyPort(): number | null {
    return this.forwarder?.port ?? null;
  }

  /** Diagnostic tail of the child's stderr, scrubbed of its secrets. */
  get stderr(): string {
    return this.scrub(this.stderrTail);
  }

  /** The child's process id while it runs (tests). */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  close(): void {
    this.closing = true;
    this.stop(new Error("MCP session closed."));
  }

  /** Rejects pending requests with `error` and stops the child: SIGTERM, then SIGKILL after the grace period. */
  private stop(error: Error): void {
    if (this.failure) return;
    this.fail(error);
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      // No server left (or none started yet): nothing may use the forwarder any more.
      if (!this.starting) void this.releaseForwarder();
      return;
    }
    try {
      child.kill("SIGTERM");
    } catch { /* already gone */ }
    const timer = setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      } catch { /* already gone */ }
    }, STDIO_KILL_GRACE_MS);
    timer.unref?.();
    void child.exited.then(() => clearTimeout(timer));
  }

  /** Resolves once the child has exited (after `close`) and its forwarder is closed. */
  async exited(): Promise<void> {
    await this.starting?.catch(() => undefined);
    await this.child?.exited;
    await this.releaseForwarder();
  }

  private async releaseForwarder(): Promise<void> {
    const forwarder = this.forwarder;
    if (!forwarder) return;
    this.forwarder = null;
    await forwarder.stop().catch(() => undefined);
  }

  /** stdout accepts a longer line only while a request that allows one is waiting. */
  private lineLimit(): number {
    let max = MCP_MAX_BYTES;
    for (const entry of this.pending.values()) max = Math.max(max, entry.maxBytes);
    return max;
  }

  async request(method: string, params: object | undefined, signal: AbortSignal, maxBytes = MCP_MAX_BYTES): Promise<unknown> {
    const id = ++this.nextId;
    const answer = new Promise<unknown>((resolve, reject) => this.pending.set(id, { resolve, reject, maxBytes }));
    answer.catch(() => undefined);
    const onAbort = () => this.pending.get(id)?.reject(new Error("MCP request timed out or was cancelled."));
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      if (signal.aborted) throw new Error("MCP request timed out or was cancelled.");
      await this.write({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
      return await answer;
    } finally {
      signal.removeEventListener("abort", onAbort);
      this.pending.delete(id);
    }
  }

  async notify(method: string, params: object | undefined, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new Error("MCP request timed out or was cancelled.");
    await this.write({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
  }

  private scrub(text: string): string {
    let out = text;
    for (const secret of this.secrets) if (secret) out = out.replaceAll(secret, "<redacted>");
    return redact(out);
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    for (const entry of this.pending.values()) entry.reject(this.failure);
    this.pending.clear();
    if (!this.closing) this.onDead?.(error);
  }

  private async write(message: object): Promise<void> {
    if (this.failure) throw this.failure;
    const child = this.child ?? await this.start();
    if (this.failure) throw this.failure;
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`);
      await Promise.resolve(child.stdin.flush());
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.stop(failure);
      throw failure;
    }
  }

  /** Starts the child once; concurrent first requests wait for the same start, in order. */
  private start(): Promise<Child> {
    this.starting ??= this.spawn().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  /** The proxy the server's proxy mode names now; null for a direct route. Throws when a required proxy is missing. */
  private proxyNow(): Parameters<typeof upstreamOf>[0] | null {
    if (this.options.egress) return this.options.egress(this.config.proxyMode).proxy ?? null;
    return this.options.proxy || null;
  }

  /** The configured proxy as the forwarder uses it, asked for every connection; null closes the route. */
  private upstream(): Upstream | null {
    try {
      const proxy = this.proxyNow();
      return proxy ? upstreamOf(proxy) : null;
    } catch {
      return null;
    }
  }

  /**
   * The network of a confined server: direct when its proxy mode goes direct, through the loopback forwarder when it
   * names a proxy, and offline when a required proxy is missing, broken or unusable. Never direct in place of a proxy.
   */
  private async route(): Promise<StdioNetwork> {
    let proxy: ReturnType<StdioTransport["proxyNow"]>;
    try {
      proxy = this.proxyNow();
    } catch {
      return "offline";
    }
    if (!proxy) return "direct";
    if (!upstreamOf(proxy)) return "offline";
    const forwarder = new SandboxProxyForwarder({ upstream: () => this.upstream() });
    this.forwarder = forwarder;
    try {
      return `proxy:${await forwarder.start()}`;
    } catch {
      await this.releaseForwarder();
      return "offline";
    }
  }

  private async spawn(): Promise<Child> {
    const { config } = this;
    if (!config.command || !(STDIO_COMMANDS as readonly string[]).includes(config.command)) {
      throw new Error("MCP stdio command is not allowed.");
    }
    if (!this.options.dataDir) throw new Error("MCP stdio servers need a data directory.");
    const dataDir = this.options.dataDir;
    const toolboxDir = stdioToolboxDir(dataDir);
    const toolbox = this.confined && isDirectory(toolboxDir) ? realpathSync(toolboxDir) : undefined;
    const resolved = resolveStdioCommand(config.command, process.env.PATH ?? "", { confined: this.confined, ...(toolbox ? { toolboxDir: toolbox } : {}) });
    if (!resolved) throw new Error(missingCommandHelp(config.command, this.confined));
    const executable = resolved.executable;
    const workDir = join(dataDir, "mcp-work", config.id);
    mkdirSync(join(workDir, "home"), { recursive: true, mode: 0o700 });
    const secrets: Record<string, string> = {};
    for (const [name, secretName] of Object.entries(config.envSecrets)) {
      const value = this.options.vault.resolveForMcp(secretName, config.id).value;
      secrets[name] = value;
      if (!this.secrets.includes(value)) this.secrets.push(value);
    }
    let argv = [executable, ...config.args];
    let env: Record<string, string>;
    if (this.confined) {
      mkdirSync(join(workDir, "tmp"), { recursive: true, mode: 0o700 });
      const network = await this.route();
      const limits = { ...STDIO_SANDBOX_LIMITS, ...this.sandbox.limits };
      // Landlock rules name real paths; the private-data guard compares against the real data directory.
      argv = [launcherPath(this.sandbox.launcher), "--exec", "--workspace", realpathSync(workDir), "--data", realpathSync(dataDir),
        ...(toolbox ? ["--toolbox", toolbox] : []), "--net", network,
        "--max-procs", String(limits.maxProcs), "--max-mem", String(limits.maxMemBytes),
        "--max-cpu", String(limits.maxCpuSec), "--nice", String(limits.nice), "--", ...argv];
      env = stdioEnvironment(config, workDir, secrets, {
        ...(toolbox ? { toolboxDir: toolbox } : {}),
        ...(network.startsWith("proxy:") ? { proxyPort: Number(network.slice(6)) } : {}),
      });
      this.network = network;
      // Closed while the route was being prepared: nothing is started.
      if (this.failure) {
        await this.releaseForwarder();
        throw this.failure;
      }
    } else {
      env = stdioEnvironment(config, workDir, secrets);
    }
    let child: Child;
    try {
      child = Bun.spawn(argv, { cwd: workDir, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" }) as Child;
    } catch (error) {
      await this.releaseForwarder();
      throw error;
    }
    this.child = child;
    void this.readStdout(child);
    void this.readStderr(child);
    void child.exited.then((code) => {
      this.fail(new Error(this.closing ? "MCP session closed." : `MCP process exited (${code}).`));
      void this.releaseForwarder();
    });
    return child;
  }

  private async readStdout(child: Child): Promise<void> {
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    let lineBytes = 0;
    let total = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          // Let a simultaneous process exit report its exit code first.
          await Promise.race([child.exited, Bun.sleep(20)]);
          if (!this.closing) this.stop(new Error("MCP process closed stdout."));
          return;
        }
        total += value.byteLength;
        if (total > MAX_STDOUT_TOTAL) throw new Error("MCP process produced too much output.");
        for (let start = 0; start < value.length;) {
          const newline = value.indexOf(10, start);
          const end = newline < 0 ? value.length : newline;
          lineBytes += end - start;
          const limit = this.lineLimit();
          if (lineBytes > limit) throw new Error(`MCP response exceeded ${sizeLabel(limit)}.`);
          pending += decoder.decode(value.subarray(start, end), { stream: newline < 0 });
          if (newline < 0) break;
          if (pending) this.handleLine(pending, lineBytes);
          pending = "";
          lineBytes = 0;
          start = newline + 1;
        }
      }
    } catch (error) {
      this.stop(error instanceof Error && error.message.startsWith("MCP ") ? error : new Error("MCP process output failed."));
    } finally {
      void reader.cancel().catch(() => undefined);
    }
  }

  private async readStderr(child: Child): Promise<void> {
    const reader = child.stderr.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        const tail = Buffer.from((this.stderrTail + decoder.decode(value, { stream: true })).slice(-STDERR_TAIL));
        let start = Math.max(0, tail.length - STDERR_TAIL);
        while ((tail[start]! & 0xc0) === 0x80) start++;
        this.stderrTail = tail.toString("utf8", start);
      }
    } catch { /* the child is gone */ }
  }

  private handleLine(line: string, bytes: number): void {
    let payload: unknown;
    try {
      payload = JSON.parse(line);
    } catch {
      return; // A log line on stdout is not a protocol message.
    }
    if (!payload || typeof payload !== "object") return;
    const message = payload as { id?: unknown; method?: unknown };
    // A notification (a method and no id): handed over unless larger than an ordinary message.
    if (bytes <= MCP_MAX_BYTES && deliverNotification((m, p) => this.onNotification?.(m, p), payload)) return;
    // A request from the server (ping, roots/list, sampling…): answer ping, refuse the rest.
    if (typeof message.method === "string" && (typeof message.id === "number" || typeof message.id === "string")) {
      const reply = message.method === "ping"
        ? { jsonrpc: "2.0", id: message.id, result: {} }
        : { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not supported by this client" } };
      try {
        this.child?.stdin.write(`${JSON.stringify(reply)}\n`);
        void Promise.resolve(this.child?.stdin.flush()).catch((error) => {
          this.stop(error instanceof Error ? error : new Error(String(error)));
        });
      } catch (error) {
        this.stop(error instanceof Error ? error : new Error(String(error)));
      }
      return;
    }
    const parsed = rpcResponse.safeParse(payload);
    if (!parsed.success || typeof parsed.data.id !== "number") return;
    const entry = this.pending.get(parsed.data.id);
    if (!entry) return;
    if (bytes > entry.maxBytes) {
      entry.reject(new Error(`MCP response exceeded ${sizeLabel(entry.maxBytes)}.`));
      return;
    }
    try {
      entry.resolve(resultOf(payload, parsed.data.id));
    } catch (error) {
      entry.reject(error as Error);
    }
  }
}

registerTransport("stdio", (config, options) => new StdioTransport(config, options));
