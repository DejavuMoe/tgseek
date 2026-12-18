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
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { redact } from "../logger";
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

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  /** Largest response message this request accepts. */
  maxBytes: number;
}

type Child = Bun.Subprocess<"pipe", "pipe", "pipe">;

/**
 * The program for a stdio command: the one on the service's `PATH`, nothing else. A stdio server runs outside the
 * sandbox, as the service itself, so it never starts a program (or loads a library) from a place a sandbox command
 * can write: the shared toolbox is one (DU-80). `python3` therefore works only where the image carries it; a
 * Python server is started with `uvx`, which keeps its own Python under the server's work directory.
 */
export function resolveStdioCommand(command: string, pathEnv: string = process.env.PATH ?? ""): { executable: string } | null {
  const found = Bun.which(command, { PATH: pathEnv });
  return found ? { executable: found } : null;
}

/** Allowed stdio commands that cannot be started now: the console says so before a server is saved. */
export function missingStdioCommands(dataDir: string | undefined, pathEnv: string = process.env.PATH ?? ""): string[] {
  if (!dataDir) return [];
  return STDIO_COMMANDS.filter((command) => resolveStdioCommand(command, pathEnv) === null);
}

/** What to tell an operator whose server needs a program the image does not have. */
export function missingCommandHelp(command: string): string {
  if (command === "python3") {
    return "MCP stdio command python3 was not found: the image has no Python, and a stdio server never uses a program from the sandbox toolbox. " +
      "Start a Python server with the command uvx instead (for example `uvx <package>`): it keeps its own Python in the server's work directory.";
  }
  return `MCP stdio command ${command} was not found.`;
}

/** The environment of a stdio server: nothing of the host's but `PATH` and the time zone. */
export function stdioEnvironment(config: McpServerConfig, workDir: string, secrets: Record<string, string>): Record<string, string> {
  const home = join(workDir, "home");
  return {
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
}

export class StdioTransport implements McpTransport {
  private child: Child | undefined;
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;
  private failure: Error | null = null;
  private stderrTail = "";
  private closing = false;
  onDead?: (error: Error) => void;
  onNotification?: NotificationHandler;
  readonly secrets: string[] = [];

  constructor(private readonly config: McpServerConfig, private readonly options: McpClientOptions) {}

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
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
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

  /** Resolves once the child has exited (after `close`). */
  async exited(): Promise<void> {
    await this.child?.exited;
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
      this.write({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
      return await answer;
    } finally {
      signal.removeEventListener("abort", onAbort);
      this.pending.delete(id);
    }
  }

  async notify(method: string, params: object | undefined, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new Error("MCP request timed out or was cancelled.");
    this.write({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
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

  private write(message: object): void {
    if (this.failure) throw this.failure;
    const child = this.spawn();
    child.stdin.write(`${JSON.stringify(message)}\n`);
    void child.stdin.flush();
  }

  private spawn(): Child {
    if (this.child) return this.child;
    const { config } = this;
    if (!config.command || !(STDIO_COMMANDS as readonly string[]).includes(config.command)) {
      throw new Error("MCP stdio command is not allowed.");
    }
    if (!this.options.dataDir) throw new Error("MCP stdio servers need a data directory.");
    const resolved = resolveStdioCommand(config.command);
    if (!resolved) throw new Error(missingCommandHelp(config.command));
    const executable = resolved.executable;
    const workDir = join(this.options.dataDir, "mcp-work", config.id);
    mkdirSync(join(workDir, "home"), { recursive: true, mode: 0o700 });
    const secrets: Record<string, string> = {};
    for (const [name, secretName] of Object.entries(config.envSecrets)) {
      const value = this.options.vault.resolveForMcp(secretName, config.id).value;
      secrets[name] = value;
      if (!this.secrets.includes(value)) this.secrets.push(value);
    }
    const child = Bun.spawn([executable, ...config.args], {
      cwd: workDir,
      env: stdioEnvironment(config, workDir, secrets),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    }) as Child;
    this.child = child;
    void this.readStdout(child);
    void this.readStderr(child);
    void child.exited.then((code) => {
      this.fail(new Error(this.closing ? "MCP session closed." : `MCP process exited (${code}).`));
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
        void this.child?.stdin.flush();
      } catch { /* closing */ }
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
