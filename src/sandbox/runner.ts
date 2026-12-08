import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { redact } from "../logger";

/**
 * Owner-only sandbox (v0.4.2): shell commands and workspace files inside
 * `<DATA_DIR>/sandbox`.
 *
 * Security boundary, stated honestly: this is not a kernel-level sandbox. The
 * command runs in the same container as tgseek, as the same non-root user, so
 * the only hard guarantees are the ones the container itself gives (read-only
 * root, no capabilities, `no-new-privileges`). What this module adds is
 * defense in depth: the feature is off by default and only an owner in a
 * private chat can reach it (enforced by `ToolExecutor`), the child gets a
 * clean environment (never the parent's), its working directory and the file
 * operations are confined to the workspace, command lines naming the master
 * key or the database are refused, runs are time- and output-capped, and every
 * byte returned is passed through the secret redactor.
 */

export const SANDBOX_DIR = "sandbox";
export const SANDBOX_TIMEOUT_MIN_SEC = 1;
export const SANDBOX_TIMEOUT_MAX_SEC = 120;
export const SANDBOX_DEFAULT_TIMEOUT_SEC = 30;
export const SANDBOX_DEFAULT_MAX_OUTPUT = 65_536;
export const SANDBOX_MAX_OUTPUT_LIMIT = 262_144;
export const SANDBOX_MAX_WRITE_BYTES = 512 * 1024;
export const SANDBOX_MAX_READ_BYTES = 65_536;
export const SANDBOX_MAX_LIST_ENTRIES = 200;
const KILL_GRACE_MS = 1_000;
/** After the shell exits, how long to wait for grandchildren that still hold its pipes. */
const DRAIN_GRACE_MS = 500;
const TRUNCATED = "\n[truncated]";

/** File names of the data directory that no sandbox path or command may name. */
const PROTECTED_NAMES = [".secret_key", "tgseek.sqlite", "tgseek.sqlite-wal", "tgseek.sqlite-shm"] as const;
const PROTECTED_COMMAND_RE = /\.secret_key|tgseek\.sqlite/i;

export class SandboxError extends Error {
  override name = "SandboxError";
}

export interface SandboxSettings {
  sandboxEnabled: boolean;
  sandboxTimeoutSec: number;
  sandboxMaxOutputBytes: number;
}

export interface SandboxRunnerOptions {
  dataDir: string;
  /** Read on every call, so the Web Admin Console's changes apply at once. */
  settings: () => SandboxSettings;
  /** Extra scrubbing after `redact()` (e.g. the privacy guard). */
  scrub?: (text: string) => string;
}

export interface ExecOptions {
  /** Working directory relative to the workspace. */
  cwd?: string;
  timeoutSec?: number;
  maxOutputBytes?: number;
}

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
}

export interface SandboxEntry {
  name: string;
  type: "file" | "dir" | "symlink" | "other";
  size: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** The closest existing ancestor of `target` (or `target` itself), resolved through symlinks. */
function realExisting(target: string): string {
  let current = target;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync(current), ...rest.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return target;
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Resolves `relPath` inside `root` and refuses anything that escapes it,
 * lexically (`..`, absolute paths) or through a symlink, and anything naming
 * the master key, the database or the plugin store.
 */
export function resolveSandboxPath(root: string, relPath: string): string {
  if (typeof relPath !== "string" || relPath.includes("\0")) throw new SandboxError("Invalid path.");
  const absRoot = path.resolve(root);
  const target = path.resolve(absRoot, relPath || ".");
  if (!isInside(absRoot, target)) throw new SandboxError(`Path escapes the sandbox workspace: ${relPath}`);
  const segments = path.relative(absRoot, target).split(path.sep).map((s) => s.toLowerCase());
  if (segments.some((s) => (PROTECTED_NAMES as readonly string[]).includes(s))) {
    throw new SandboxError(`Path is protected: ${relPath}`);
  }
  if (/(^|[\\/])data[\\/]plugins([\\/]|$)/i.test(relPath)) throw new SandboxError(`Path is protected: ${relPath}`);
  // Symlinks: the real location of the closest existing part must stay inside the real root.
  const realRoot = existsSync(absRoot) ? realpathSync(absRoot) : absRoot;
  const real = realExisting(target);
  if (!isInside(realRoot, real)) throw new SandboxError(`Path escapes the sandbox workspace through a link: ${relPath}`);
  const dataDir = path.dirname(realRoot);
  const realSegments = path.relative(realRoot, real).split(path.sep).map((s) => s.toLowerCase());
  if (realSegments.some((s) => (PROTECTED_NAMES as readonly string[]).includes(s)) || isInside(path.join(dataDir, "plugins"), real)) {
    throw new SandboxError(`Path is protected: ${relPath}`);
  }
  return target;
}

/** A minimal environment: nothing of the parent's (credentials, tokens) is inherited. */
function childEnv(root: string): Record<string, string> {
  const env: Record<string, string> = {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: root,
    TMPDIR: path.join(root, ".tmp"),
    LANG: "C.UTF-8",
    TERM: "dumb",
  };
  if (process.platform === "win32") {
    // Local development only: cmd.exe needs these to find its own tools.
    env.PATH = process.env.PATH ?? "";
    env.SystemRoot = process.env.SystemRoot ?? "C:\\Windows";
    env.TEMP = env.TMPDIR!;
    env.TMP = env.TMPDIR!;
  }
  return env;
}

/** Reads a stream into a shared byte budget; bytes past the budget are drained and dropped. */
async function collect(
  stream: ReadableStream<Uint8Array>,
  budget: { left: number; truncated: boolean },
  readers: Array<{ cancel(): Promise<void> }>,
): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  readers.push(reader);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      if (budget.left <= 0) {
        budget.truncated = true;
        continue;
      }
      const part = value.length > budget.left ? value.subarray(0, budget.left) : value;
      if (part.length < value.length) budget.truncated = true;
      budget.left -= part.length;
      chunks.push(part);
    }
  } catch {
    // cancelled after the grace period
  }
  return chunks;
}

function decode(chunks: Uint8Array[]): string {
  return Buffer.concat(chunks).toString("utf8");
}

export class SandboxRunner {
  readonly root: string;

  constructor(private readonly opts: SandboxRunnerOptions) {
    this.root = path.resolve(opts.dataDir, SANDBOX_DIR);
  }

  get enabled(): boolean {
    return this.opts.settings().sandboxEnabled === true;
  }

  private assertEnabled(): void {
    if (!this.enabled) throw new SandboxError("The sandbox is disabled. An operator can turn it on in the Web Admin Console (System → General).");
  }

  /** Creates the workspace (mode 0700) when it does not exist yet. */
  ensureRoot(): string {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    mkdirSync(path.join(this.root, ".tmp"), { recursive: true, mode: 0o700 });
    return this.root;
  }

  resolve(relPath: string): string {
    return resolveSandboxPath(this.root, relPath);
  }

  private clean(text: string): string {
    const out = redact(text);
    return this.opts.scrub ? this.opts.scrub(out) : out;
  }

  async exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    this.assertEnabled();
    if (typeof command !== "string" || !command.trim()) throw new SandboxError("Empty command.");
    if (PROTECTED_COMMAND_RE.test(command)) throw new SandboxError("The command names a protected file (master key or database).");
    this.ensureRoot();
    const cwd = this.resolve(opts.cwd ?? ".");
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new SandboxError(`Working directory does not exist: ${opts.cwd ?? "."}`);
    const settings = this.opts.settings();
    const timeoutSec = clamp(opts.timeoutSec ?? settings.sandboxTimeoutSec ?? SANDBOX_DEFAULT_TIMEOUT_SEC, SANDBOX_TIMEOUT_MIN_SEC, SANDBOX_TIMEOUT_MAX_SEC);
    const maxOutput = clamp(opts.maxOutputBytes ?? settings.sandboxMaxOutputBytes ?? SANDBOX_DEFAULT_MAX_OUTPUT, 1, SANDBOX_MAX_OUTPUT_LIMIT);
    const argv = process.platform === "win32" ? ["cmd", "/d", "/s", "/c", command] : ["/bin/sh", "-c", command];

    const started = performance.now();
    const proc = Bun.spawn(argv, {
      cwd,
      env: childEnv(this.root),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGTERM");
      killTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
      }, KILL_GRACE_MS);
    }, timeoutSec * 1000);

    const budget = { left: maxOutput, truncated: false };
    const readers: Array<{ cancel(): Promise<void> }> = [];
    const outP = collect(proc.stdout as ReadableStream<Uint8Array>, budget, readers);
    const errP = collect(proc.stderr as ReadableStream<Uint8Array>, budget, readers);
    let exitCode: number | null;
    try {
      exitCode = await proc.exited;
    } finally {
      clearTimeout(timer);
    }
    // Background children may keep the pipes open: give them a moment, then stop reading.
    const drained = Promise.all([outP, errP]);
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<void>((resolve) => { graceTimer = setTimeout(resolve, DRAIN_GRACE_MS); });
    await Promise.race([drained, grace]);
    clearTimeout(graceTimer);
    for (const reader of readers) reader.cancel().catch(() => {});
    clearTimeout(killTimer);
    const [out, err] = await drained;

    let stdout = decode(out);
    let stderr = decode(err);
    if (budget.truncated) {
      if (stderr) stderr += TRUNCATED;
      else stdout += TRUNCATED;
    }
    stdout = this.clean(stdout);
    stderr = this.clean(stderr);
    return {
      exitCode: timedOut ? null : exitCode,
      stdout,
      stderr,
      timedOut,
      truncated: budget.truncated,
      durationMs: Math.round(performance.now() - started),
    };
  }

  readFile(relPath: string, maxBytes = SANDBOX_MAX_READ_BYTES): { path: string; content: string; size: number; truncated: boolean } {
    this.assertEnabled();
    this.ensureRoot();
    const file = this.resolve(relPath);
    const st = statSync(file, { throwIfNoEntry: false });
    if (!st) throw new SandboxError(`File not found: ${relPath}`);
    if (!st.isFile()) throw new SandboxError(`Not a regular file: ${relPath}`);
    const limit = clamp(maxBytes, 1, SANDBOX_MAX_OUTPUT_LIMIT);
    const length = Math.min(st.size, limit);
    const buf = Buffer.alloc(length);
    const fd = openSync(file, "r");
    let read = 0;
    try {
      while (read < length) {
        const n = readSync(fd, buf, read, length - read, read);
        if (n <= 0) break;
        read += n;
      }
    } finally {
      closeSync(fd);
    }
    const truncated = st.size > limit;
    const content = buf.subarray(0, read).toString("utf8") + (truncated ? TRUNCATED : "");
    return { path: this.display(file), content: this.clean(content), size: st.size, truncated };
  }

  writeFile(relPath: string, content: string): { path: string; bytes: number } {
    this.assertEnabled();
    if (typeof content !== "string") throw new SandboxError("Content must be text.");
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > SANDBOX_MAX_WRITE_BYTES) throw new SandboxError(`Content is too large (${bytes} bytes; at most ${SANDBOX_MAX_WRITE_BYTES}).`);
    this.ensureRoot();
    const file = this.resolve(relPath);
    if (file === this.root) throw new SandboxError("A file path is required.");
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) throw new SandboxError(`Not a regular file: ${relPath}`);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // Re-check after creating the parents: nothing may have turned into a link that leaves the workspace.
    this.resolve(relPath);
    writeFileSync(file, content, { encoding: "utf8", mode: 0o600 });
    return { path: this.display(file), bytes };
  }

  listFiles(relPath = ".", maxEntries = SANDBOX_MAX_LIST_ENTRIES): { path: string; entries: SandboxEntry[]; truncated: boolean } {
    this.assertEnabled();
    this.ensureRoot();
    const dir = this.resolve(relPath);
    const st = statSync(dir, { throwIfNoEntry: false });
    if (!st) throw new SandboxError(`Directory not found: ${relPath}`);
    if (!st.isDirectory()) throw new SandboxError(`Not a directory: ${relPath}`);
    const limit = clamp(maxEntries, 1, 1000);
    const names = readdirSync(dir).sort();
    const entries: SandboxEntry[] = [];
    for (const name of names.slice(0, limit)) {
      const info = lstatSync(path.join(dir, name), { throwIfNoEntry: false });
      if (!info) continue;
      const type = info.isFile() ? "file" : info.isDirectory() ? "dir" : info.isSymbolicLink() ? "symlink" : "other";
      entries.push({ name, type, size: type === "file" ? info.size : 0 });
    }
    return { path: this.display(dir), entries, truncated: names.length > limit };
  }

  /** Deletes everything inside the workspace and recreates it empty. Works while the sandbox is disabled. */
  resetWorkspace(): void {
    if (existsSync(this.root)) {
      for (const name of readdirSync(this.root)) rmSync(path.join(this.root, name), { recursive: true, force: true });
    }
    this.ensureRoot();
  }

  /** Workspace-relative path with forward slashes, for results shown to the model. */
  private display(abs: string): string {
    const rel = path.relative(this.root, abs).split(path.sep).join("/");
    return rel || ".";
  }
}
