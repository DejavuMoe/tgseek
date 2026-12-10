import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readdirSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { redact } from "../logger";
import { globalSubjectId, type Capability, type Scope } from "../scope";
import { SANDBOX_CODE_OUTPUT_MAX_BYTES, SANDBOX_CODE_TIMEOUT_MAX_SEC, SANDBOX_TIMEOUT_MAX_SEC, type RuntimeSettingsValues } from "../settings";
import { ChatRateLimiter } from "../util/ratelimit";

export const SANDBOX_DIR = "sandbox";
export const SANDBOX_TIMEOUT_MIN_SEC = 1;
export const SANDBOX_MAX_OUTPUT_LIMIT = 262_144;
export const SANDBOX_MAX_WRITE_BYTES = 512 * 1024;
export const SANDBOX_MAX_READ_BYTES = 65_536;
export const SANDBOX_MAX_LIST_ENTRIES = 200;
const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;
/** Where files a user sent in chat are saved, inside the caller's own workspace. */
export const SANDBOX_INBOX_DIR = ".inbox";
export const SANDBOX_INBOX_MAX_BYTES = 4 * 1024 * 1024;
export const SANDBOX_CODE_DISK_BYTES = 50 * 1024 * 1024;
const CODE_EXEC_PER_MIN = 6;
const MOUNT_PREFIX = "@workspace";
const KILL_GRACE_MS = 1_000;
/** After the shell exits, how long to wait for grandchildren that still hold its pipes. */
const DRAIN_GRACE_MS = 500;
const TRUNCATED = "\n[truncated]";

const PROTECTED_FILE = /^(?:\.secret_key$|tgseek\.sqlite)/i;
const PROTECTED_STORAGE_PATH = /(^|[\\/])data[\\/](?:plugins|skills|memory)([\\/]|$)/i;
const PROTECTED_COMMAND_RE = /\.secret_key|tgseek\.sqlite/i;

export class SandboxError extends Error {
  override name = "SandboxError";
}

export type SandboxSettings = Pick<RuntimeSettingsValues, "sandboxMode" | "sandboxTimeoutSec" | "sandboxMaxOutputBytes" |
  "sandboxMountEnabled" | "sandboxCodeTimeoutSec" | "sandboxCodeMaxOutputBytes" | "sandboxCodeAllowNetwork">;

/** Supplied only by the tool executor's trusted context. No actor means an internal owner operation. */
export interface SandboxActor {
  caller: { id: string | null; isOwner: boolean; caps: ReadonlySet<Capability> };
  scope: Scope;
  isOwnerDm: boolean;
  job?: { id: string };
}

export interface SandboxRunnerOptions {
  dataDir: string;
  /** Read on every call, so the Web Admin Console's changes apply at once. */
  settings: () => SandboxSettings;
  mountRoot?: string;
  /** Trusted launcher path. The hardened container installs it into /usr/local/bin. */
  launcher?: string;
  /** Host platform for the launcher policy; defaults to `process.platform` (tests override it). */
  platform?: NodeJS.Platform;
  /** Extra scrubbing after `redact()` (e.g. the privacy guard). */
  scrub?: (text: string) => string;
}

export interface ExecOptions {
  /** Working directory relative to the workspace. */
  cwd?: string;
  timeoutSec?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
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
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** The closest existing ancestor of `target` (or `target` itself), resolved through symlinks. */
function realExisting(target: string): string {
  let current = target;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync(current), ...rest.reverse());
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new SandboxError("Path contains a dangling link.");
      }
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
  const segments = path.relative(absRoot, target).split(path.sep);
  if (segments.some((s) => PROTECTED_FILE.test(s)) || PROTECTED_STORAGE_PATH.test(relPath)) {
    throw new SandboxError(`Path is protected: ${relPath}`);
  }
  // Symlinks: the real location of the closest existing part must stay inside the real root.
  const realRoot = existsSync(absRoot) ? realpathSync(absRoot) : absRoot;
  const real = realExisting(target);
  if (!isInside(realRoot, real)) throw new SandboxError(`Path escapes the sandbox workspace through a link: ${relPath}`);
  const realRel = path.relative(realRoot, real);
  if (realRel.split(path.sep).some((s) => PROTECTED_FILE.test(s)) || PROTECTED_STORAGE_PATH.test(realRel)) {
    throw new SandboxError(`Path is protected: ${relPath}`);
  }
  return target;
}

/** A file name for an upload: one path segment of plain characters, never hidden, option-like or reserved. */
export function sanitizeUploadName(name: string | undefined): string {
  const leaf = (name ?? "").split(/[\\/]/).pop() ?? "";
  let clean = leaf.normalize("NFC").replace(/[^\p{L}\p{N}._ +()\-]/gu, "_").replace(/ +/g, " ").trim().replace(/^[.\-\s_]+/, "");
  const ext = path.extname(clean).slice(0, 16);
  clean = clean.slice(0, clean.length - ext.length).slice(0, 100 - ext.length).trim() + ext;
  if (!clean || clean === ext) clean = `upload${ext}`;
  return PROTECTED_FILE.test(clean) ? `upload-${clean}` : clean;
}

/** A minimal environment: nothing of the parent's (credentials, tokens) is inherited. */
function childEnv(root: string): Record<string, string> {
  const cache = path.join(root, ".cache");
  const env: Record<string, string> = {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: root,
    TMPDIR: path.join(root, ".tmp"),
    XDG_CACHE_HOME: cache,
    UV_CACHE_DIR: path.join(cache, "uv"),
    NPM_CONFIG_CACHE: path.join(cache, "npm"),
    BUN_INSTALL_CACHE_DIR: path.join(cache, "bun"),
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    LANG: "C.UTF-8",
    TERM: "dumb",
  };
  if (process.platform === "win32") {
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
  private readonly base: string;
  private readonly running = new Set<string>();
  private readonly limits = new ChatRateLimiter({ limits: { chatPerMin: 0, userPerMin: CODE_EXEC_PER_MIN } });

  constructor(private readonly opts: SandboxRunnerOptions) {
    this.base = path.resolve(opts.dataDir, SANDBOX_DIR);
    this.root = path.join(this.base, "owner");
  }

  canUse(actor?: SandboxActor): boolean {
    const mode = this.opts.settings().sandboxMode;
    if (mode === "off") return false;
    if (!actor) return true;
    if (actor.scope.type !== "dm" && actor.scope.type !== "chat") return false;
    if (actor.caller.isOwner) return mode === "owner_anywhere" || (actor.isOwnerDm && !actor.job);
    return actor.caller.id !== null && actor.caller.caps.has("code");
  }

  private memberId(actor?: SandboxActor): string | null {
    return actor && !actor.caller.isOwner ? actor.caller.id : null;
  }

  private workspace(actor?: SandboxActor): string {
    const user = this.memberId(actor);
    if (user === null) return this.root;
    const hash = createHash("sha256").update(`${actor!.scope.key}:${user}`).digest("hex").slice(0, 24);
    return path.join(this.base, "scopes", hash);
  }

  /** Move the v1 tree intact, including names reserved by v2. The staged rename can resume after a restart. */
  private ensureLayout(): void {
    const stage = `${this.base}.v1-migration`;
    const marker = path.join(this.base, ".layout-v2");
    for (const dir of [this.base, stage]) {
      const existing = lstatSync(dir, { throwIfNoEntry: false });
      if (existing && !existing.isDirectory()) throw new SandboxError("Invalid sandbox layout.");
    }
    if (!lstatSync(marker, { throwIfNoEntry: false })) {
      if (!existsSync(stage) && existsSync(this.base)) renameSync(this.base, stage);
      mkdirSync(this.base, { recursive: true, mode: 0o700 });
      writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
    }
    if (existsSync(stage)) renameSync(stage, this.root);
  }

  ensureRoot(actor?: SandboxActor): string {
    this.ensureLayout();
    const root = this.workspace(actor);
    for (const dir of [path.dirname(root), root, path.join(root, ".tmp"), path.join(root, ".cache")]) {
      const existing = lstatSync(dir, { throwIfNoEntry: false });
      if (existing && !existing.isDirectory()) throw new SandboxError("Invalid sandbox workspace directory.");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    return root;
  }

  private prepare(actor?: SandboxActor): string {
    if (!this.canUse(actor)) throw new SandboxError("The sandbox is disabled for this caller or conversation.");
    const root = this.workspace(actor);
    if (this.running.has(root)) throw new SandboxError("The sandbox workspace already has a running command.");
    return this.ensureRoot(actor);
  }

  private mount(actor?: SandboxActor): string | undefined {
    if ((actor && !actor.caller.isOwner) || !this.opts.settings().sandboxMountEnabled) return undefined;
    const mountPath = path.resolve(this.opts.mountRoot ?? "/workspace");
    if (!lstatSync(mountPath, { throwIfNoEntry: false })?.isDirectory()) return undefined;
    const mount = realpathSync(mountPath);
    const data = realpathSync(this.opts.dataDir);
    if (isInside(data, mount) || isInside(mount, data)) throw new SandboxError("The external workspace overlaps private data.");
    return mount;
  }

  private target(root: string, relPath: string, mount?: string): { file: string; display: string } {
    const external = relPath === MOUNT_PREFIX || relPath.startsWith(`${MOUNT_PREFIX}/`);
    if (external && !mount) throw new SandboxError("The external workspace is unavailable.");
    const base = external ? mount! : root;
    const file = resolveSandboxPath(base, external ? relPath.slice(MOUNT_PREFIX.length + 1) || "." : relPath);
    const relative = path.relative(base, file).split(path.sep).join("/");
    const display = external ? (relative ? `${MOUNT_PREFIX}/${relative}` : MOUNT_PREFIX) : relative || ".";
    return { file, display };
  }

  private clean(text: string): string {
    const out = redact(text);
    return this.opts.scrub ? this.opts.scrub(out) : out;
  }

  async exec(command: string, opts: ExecOptions = {}, actor?: SandboxActor): Promise<ExecResult> {
    opts.signal?.throwIfAborted();
    const root = this.prepare(actor);
    if (typeof command !== "string" || !command.trim()) throw new SandboxError("Empty command.");
    if (PROTECTED_COMMAND_RE.test(command)) throw new SandboxError("The command names a protected file (master key or database).");
    const mount = this.mount(actor);
    const { file: cwd } = this.target(root, opts.cwd ?? ".", mount);
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new SandboxError(`Working directory does not exist: ${opts.cwd ?? "."}`);
    const settings = this.opts.settings();
    const user = this.memberId(actor);
    const member = user !== null;
    const launcher = this.opts.launcher ?? "/usr/local/bin/tgseek-sandbox-exec";
    const linux = (this.opts.platform ?? process.platform) === "linux";
    const isolated = linux && existsSync(launcher);
    if (member && !isolated) throw new SandboxError("Member sandbox execution requires the Linux Landlock launcher.");
    // Only a non-Linux development host may fall back to the unconfined local shell.
    if (linux && !isolated) throw new SandboxError("Sandbox execution on Linux requires the Landlock launcher, which is not installed.");
    const maxTime = member ? Math.min(settings.sandboxCodeTimeoutSec, SANDBOX_CODE_TIMEOUT_MAX_SEC) : SANDBOX_TIMEOUT_MAX_SEC;
    const outputLimit = member ? Math.min(settings.sandboxCodeMaxOutputBytes, SANDBOX_CODE_OUTPUT_MAX_BYTES) : SANDBOX_MAX_OUTPUT_LIMIT;
    const timeoutSec = clamp(opts.timeoutSec ?? (member ? maxTime : settings.sandboxTimeoutSec), SANDBOX_TIMEOUT_MIN_SEC, maxTime);
    const maxOutput = clamp(opts.maxOutputBytes ?? (member ? outputLimit : settings.sandboxMaxOutputBytes), 1, outputLimit);
    if (member) {
      this.assertQuota(root);
      if (!this.limits.check(actor!.scope.key, globalSubjectId(actor!.scope.instanceId, user)).allowed) {
        throw new SandboxError(`Sandbox execution rate limit exceeded (${CODE_EXEC_PER_MIN} commands per minute).`);
      }
    }
    const network = !member || settings.sandboxCodeAllowNetwork;
    // Off Linux a missing launcher allows the local owner shell. A failed launcher never retries unsandboxed.
    const shell = process.platform === "win32" ? ["cmd", "/d", "/s", "/c"] : ["/bin/sh", "-c"];
    const argv = isolated
      ? [launcher, realpathSync(root), mount ?? "", realpathSync(this.opts.dataDir),
        network ? "network" : "offline", member ? String(SANDBOX_CODE_DISK_BYTES) : "0", command]
      : [...shell, command];

    this.running.add(root);
    try {
      const result = await this.run(argv, cwd, root, timeoutSec, maxOutput, isolated, opts.signal);
      if (member) this.assertQuota(root);
      opts.signal?.throwIfAborted();
      return result;
    } finally {
      this.running.delete(root);
    }
  }

  private async run(argv: string[], cwd: string, root: string, timeoutSec: number, maxOutput: number, isolated: boolean, signal?: AbortSignal): Promise<ExecResult> {
    const started = performance.now();
    const proc = Bun.spawn(argv, {
      cwd,
      env: childEnv(realpathSync(root)),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const kill = (signal: NodeJS.Signals) => {
      if (isolated) {
        try {
          process.kill(-proc.pid, signal);
          return;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
        }
      }
      if (proc.exitCode === null && proc.signalCode === null) proc.kill(signal);
    };
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const terminate = () => {
      if (killTimer !== undefined) return;
      kill("SIGTERM");
      killTimer = setTimeout(() => kill("SIGKILL"), KILL_GRACE_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutSec * 1000);
    signal?.addEventListener("abort", terminate, { once: true });

    const budget = { left: maxOutput, truncated: false };
    const readers: Array<{ cancel(): Promise<void> }> = [];
    const outP = collect(proc.stdout as ReadableStream<Uint8Array>, budget, readers);
    const errP = collect(proc.stderr as ReadableStream<Uint8Array>, budget, readers);
    let exitCode: number | null;
    try {
      exitCode = await proc.exited;
    } finally {
      signal?.removeEventListener("abort", terminate);
      clearTimeout(timer);
      clearTimeout(killTimer);
      kill("SIGKILL");
    }
    // Background children may keep the pipes open: give them a moment, then stop reading.
    const drained = Promise.all([outP, errP]);
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<void>((resolve) => { graceTimer = setTimeout(resolve, DRAIN_GRACE_MS); });
    await Promise.race([drained, grace]);
    clearTimeout(graceTimer);
    for (const reader of readers) reader.cancel().catch(() => {});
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

  private readBytes(file: string, limit: number): { bytes: Buffer; size: number } {
    const real = realpathSync(file);
    const before = lstatSync(real);
    if (!before.isFile() || before.nlink !== 1) throw new SandboxError("Not a regular file with a single link.");
    const fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || st.ino !== before.ino || st.dev !== before.dev) {
        throw new SandboxError("File changed before it could be read.");
      }
      const buf = Buffer.alloc(Math.min(st.size, limit));
      let read = 0;
      while (read < buf.length) {
        const n = readSync(fd, buf, read, buf.length - read, read);
        if (n <= 0) break;
        read += n;
      }
      return { bytes: buf.subarray(0, read), size: st.size };
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Saves a file the user sent in chat as `.inbox/<sanitized name>` in the
   * caller's own workspace and returns that workspace path. The bytes are
   * written as they are (at most 4 MiB, member quota applies); a file with the
   * same name and content is reused instead of saved again.
   */
  stageUpload(filename: string | undefined, bytes: Uint8Array, actor?: SandboxActor): string {
    if (!this.canUse(actor)) throw new SandboxError("The sandbox is disabled for this caller or conversation.");
    if (bytes.byteLength === 0) throw new SandboxError("The upload is empty.");
    if (bytes.byteLength > SANDBOX_INBOX_MAX_BYTES) throw new SandboxError("The upload is too large (at most 4 MiB).");
    const root = this.ensureRoot(actor);
    const dir = path.join(root, SANDBOX_INBOX_DIR);
    const existingDir = lstatSync(dir, { throwIfNoEntry: false });
    if (existingDir && !existingDir.isDirectory()) throw new SandboxError("Invalid inbox directory.");
    const member = this.memberId(actor) !== null;
    if (member) this.assertQuota(root, Math.max(bytes.byteLength, 4096) + (existingDir ? 0 : 4096));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const realDir = realpathSync(dir);
    if (!isInside(realpathSync(root), realDir)) throw new SandboxError("Invalid inbox directory.");
    const original = sanitizeUploadName(filename);
    const ext = path.extname(original);
    const stem = original.slice(0, original.length - ext.length);
    for (let n = 0; n < 100; n++) {
      const name = n === 0 ? original : `${stem}-${n}${ext}`;
      const rel = `${SANDBOX_INBOX_DIR}/${name}`;
      const file = path.join(realDir, name);
      resolveSandboxPath(root, rel);
      const current = lstatSync(file, { throwIfNoEntry: false });
      if (current) {
        if (current.isFile() && current.nlink === 1 && current.size === bytes.byteLength
          && Buffer.compare(this.readBytes(file, SANDBOX_INBOX_MAX_BYTES).bytes, bytes) === 0) return rel;
        continue;
      }
      try {
        writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
        return rel;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    }
    throw new SandboxError("Too many uploads with the same name.");
  }

  readFile(relPath: string, maxBytes = SANDBOX_MAX_READ_BYTES, actor?: SandboxActor) {
    const { file, display } = this.target(this.prepare(actor), relPath, this.mount(actor));
    if (!existsSync(file)) throw new SandboxError(`File not found: ${relPath}`);
    const limit = clamp(maxBytes, 1, SANDBOX_MAX_OUTPUT_LIMIT);
    const { bytes, size } = this.readBytes(file, limit);
    const truncated = size > limit;
    const content = bytes.toString("utf8") + (truncated ? TRUNCATED : "");
    return { path: display, content: this.clean(content), size, truncated };
  }

  /**
   * A workspace file to deliver to the conversation (at most 10 MiB). UTF-8
   * text is redacted before it leaves; binary files (images, audio, PDF, …) are
   * returned as they are.
   */
  readArtifact(relPath: string, actor?: SandboxActor): { name: string; bytes: Uint8Array; text: boolean } {
    const { file } = this.target(this.prepare(actor), relPath, this.mount(actor));
    const { bytes, size } = this.readBytes(file, MAX_ARTIFACT_BYTES);
    if (size > MAX_ARTIFACT_BYTES) throw new SandboxError("File is too large (at most 10 MiB).");
    const name = this.clean(path.basename(file)).replace(/[\x00-\x1F\x7F]/g, "_");
    let content: string | undefined;
    try {
      content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      // not text
    }
    if (content === undefined || content.startsWith("%PDF-") || /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(content)) {
      return { name, bytes: new Uint8Array(bytes), text: false };
    }
    const scrubbed = new Uint8Array(Buffer.from(this.clean(content), "utf8"));
    if (scrubbed.byteLength > MAX_ARTIFACT_BYTES) throw new SandboxError("The redacted file is too large (at most 10 MiB).");
    return { name, bytes: scrubbed, text: true };
  }

  private decodeText(bytes: Buffer): string {
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new SandboxError("The file is not valid UTF-8 text.");
    }
  }

  writeFile(relPath: string, content: string, actor?: SandboxActor): { path: string; bytes: number } {
    if (typeof content !== "string") throw new SandboxError("Content must be text.");
    const root = this.prepare(actor);
    const mount = this.mount(actor);
    return this.store(root, relPath, mount, content, this.memberId(actor) !== null);
  }

  editFile(relPath: string, oldText: string, newText: string, opts: { replaceAll?: boolean } = {}, actor?: SandboxActor) {
    if (!oldText) throw new SandboxError("The search text must not be empty.");
    const root = this.prepare(actor);
    const mount = this.mount(actor);
    const { file } = this.target(root, relPath, mount);
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new SandboxError("Editing requires a regular file.");
    const { bytes, size } = this.readBytes(file, SANDBOX_MAX_WRITE_BYTES);
    if (size > SANDBOX_MAX_WRITE_BYTES) throw new SandboxError("File is too large to edit (at most 512 KiB).");
    const original = this.decodeText(bytes);
    const first = original.indexOf(oldText);
    if (first < 0) throw new SandboxError("The exact search text was not found.");
    if (!opts.replaceAll && original.includes(oldText, first + 1)) {
      throw new SandboxError("The exact search text is ambiguous. Use a longer match or set replaceAll.");
    }
    let replacements = 1;
    if (opts.replaceAll) {
      for (let i = original.indexOf(oldText, first + oldText.length); i !== -1; i = original.indexOf(oldText, i + oldText.length)) {
        replacements++;
      }
    }
    const editedSize = size + replacements * (Buffer.byteLength(newText) - Buffer.byteLength(oldText));
    if (editedSize > SANDBOX_MAX_WRITE_BYTES) throw new SandboxError("Edited content is too large (at most 512 KiB).");
    const edited = original.replaceAll(oldText, () => newText);
    return { ...this.store(root, relPath, mount, edited, this.memberId(actor) !== null), replacements };
  }

  private store(root: string, relPath: string, mount: string | undefined, content: string, member: boolean) {
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > SANDBOX_MAX_WRITE_BYTES) throw new SandboxError(`Content is too large (${bytes} bytes; at most ${SANDBOX_MAX_WRITE_BYTES}).`);
    const { file, display } = this.target(root, relPath, mount);
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new SandboxError(`Not a regular file: ${relPath}`);
    if (member) {
      let added = Math.max(bytes, 4096) - (existing ? Math.max(existing.size, 4096) : 0);
      for (let parent = path.dirname(file); !existsSync(parent); parent = path.dirname(parent)) added += 4096;
      this.assertQuota(root, added);
    }
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const parent = realpathSync(path.dirname(this.target(root, relPath, mount).file));
    const tmp = path.join(parent, `.sandbox-write-${randomUUID()}`);
    try {
      writeFileSync(tmp, content, { flag: "wx", mode: existing ? existing.mode & 0o777 : 0o600 });
      renameSync(tmp, path.join(parent, path.basename(file)));
    } finally {
      rmSync(tmp, { force: true });
    }
    return { path: display, bytes };
  }

  listFiles(relPath = ".", maxEntries = SANDBOX_MAX_LIST_ENTRIES, actor?: SandboxActor): { path: string; entries: SandboxEntry[]; truncated: boolean } {
    const { file: dir, display } = this.target(this.prepare(actor), relPath, this.mount(actor));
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
    return { path: display, entries, truncated: names.length > limit };
  }

  /** Resets the owner workspace even when execution is disabled. */
  resetWorkspace(): void {
    if (this.running.has(this.root)) throw new SandboxError("The owner sandbox workspace has a running command.");
    this.ensureLayout();
    rmSync(this.root, { recursive: true, force: true });
    this.ensureRoot();
  }

  private assertQuota(root: string, delta = 0): void {
    // shortcut: checks between operations and a per-file shell limit, use a dedicated filesystem quota for a hard live cap.
    let bytes = delta;
    const pending = [root];
    while (pending.length) {
      const dir = opendirSync(pending.pop()!);
      try {
        for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
          const file = path.join(dir.path, entry.name);
          const stat = lstatSync(file);
          bytes += Math.max(stat.isFile() ? stat.size : 0, 4096);
          if (bytes > SANDBOX_CODE_DISK_BYTES) throw new SandboxError("Sandbox disk quota exceeded (50 MiB per workspace).");
          if (stat.isDirectory()) pending.push(file);
        }
      } finally {
        dir.closeSync();
      }
    }
  }
}
