import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, readdirSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync, type Stats } from "node:fs";
import path from "node:path";
import type { PrivacyGuard } from "../privacy";
import { containsRegisteredSecret, longestSecret, redact, secretAround, unfinishedSecretHead, unfinishedSecretTail } from "../logger";
import { capBytes, capBytesEnd, type SandboxRunChanges } from "../db/repo/sandbox-runs";
import { CHANGES_DIR_MAX_BYTES, listWorkspace, workspaceChanges } from "./changes";
import { globalSubjectId, type Capability, type Scope } from "../scope";
import { DEFAULT_RUNTIME_SETTINGS, SANDBOX_CODE_OUTPUT_MAX_BYTES, SANDBOX_CODE_TIMEOUT_MAX_SEC, SANDBOX_TIMEOUT_MAX_SEC, sandboxEnvKeyReserved, type RuntimeSettingsValues } from "../settings";
import { ChatRateLimiter } from "../util/ratelimit";
import type { SandboxRoute } from "../web/sandbox-proxy";
import { GIB, ToolboxManager, toolboxEnvironment, toolboxSearchPaths, type ToolboxSummary } from "./toolbox";
import { SkillScriptMirror, SKILLS_DIR_ENV, type ScriptSet } from "./skill-scripts";
import { WorkspaceSnapshotManager } from "./snapshots";

export const SANDBOX_DIR = "sandbox";
/**
 * The shared toolbox, `<DATA_DIR>/sandbox/toolbox`: programs, libraries and fonts an owner installs once
 * for every later command. Owners write it; a member's command reads and runs it (D8).
 */
export const SANDBOX_TOOLBOX_DIR = "toolbox";
export const SANDBOX_TIMEOUT_MIN_SEC = 1;
export const SANDBOX_MAX_OUTPUT_LIMIT = 262_144;
export const SANDBOX_MAX_WRITE_BYTES = 512 * 1024;
export const SANDBOX_MAX_READ_BYTES = 65_536;
/** One page of `sandbox_read_file` when no length is asked for: what a tool result carries without being cut. */
export const SANDBOX_READ_PAGE_BYTES = 16_384;
export const SANDBOX_MAX_LIST_ENTRIES = 200;
/** The console's file view: entries per directory and bytes of a text preview. */
export const SANDBOX_VIEW_MAX_ENTRIES = 1000;
export const SANDBOX_VIEW_MAX_BYTES = 262_144;
export const SANDBOX_VIEW_AREAS = ["owner", "all"] as const;
export type SandboxViewArea = (typeof SANDBOX_VIEW_AREAS)[number];
export interface SandboxViewEntry {
  /** As shown: a registered secret in the name is masked, and such an entry cannot be opened by this name. */
  name: string;
  /** The name was masked: the console lists the entry and offers nothing to open. */
  masked?: true;
  type: "file" | "dir" | "symlink" | "other";
  size: number;
  mtimeMs: number;
}
const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;
/** An owner may send what a channel takes at most (`MAX_MEDIA_BYTES` of the action port): a video, a recording. */
const OWNER_ARTIFACT_BYTES = 50 * 1024 * 1024;
/** Where files a user sent in chat are saved, inside the caller's own workspace. */
export const SANDBOX_INBOX_DIR = ".inbox";
export const SANDBOX_INBOX_MAX_BYTES = 4 * 1024 * 1024;
/** The default disk quota of a member workspace (`sandboxCodeDiskMiB`). */
export const SANDBOX_CODE_DISK_BYTES = 50 * 1024 * 1024;
const MOUNT_PREFIX = "@workspace";
/** The launcher ends what a stopped command left within ~0.5 s; this is the backstop. */
const KILL_GRACE_MS = 2_000;
/** After the launcher exits, how long to wait for anything that still holds its pipes. */
const DRAIN_GRACE_MS = 500;
const MIB = 1024 * 1024;
/** Lower priority than the service: owners 10, members 15 (SB-6). */
const OWNER_NICE = 10;
const MEMBER_NICE = 15;
/** The address-space cap per process (RLIMIT_DATA): twice the command's memory, at least this much. */
const OWNER_DATA_MIN = 4096 * MIB;
const MEMBER_DATA_MIN = 1024 * MIB;
const LIMIT_REPORT_RE = /\n?(tgseek-limit-[0-9a-f]{32}) limit=(memory|cpu|procs|fsize)\n?$/;
const TRUNCATED = "\n[truncated]";
/** Bounds on the launcher's own diagnostic stderr in `--job-log` mode. */
const JOB_DIAG_READ_BYTES = 16_384;
const JOB_DIAG_MAX_BYTES = 4_096;

const PROTECTED_FILE = /^(?:\.secret_key$|tgseek\.sqlite)/i;
const PROTECTED_STORAGE_PATH = /(^|[\\/])data[\\/](?:plugins|skills|memory)([\\/]|$)/i;
const PROTECTED_COMMAND_RE = /\.secret_key|tgseek\.sqlite/i;
/**
 * Narrower command check used only under confirmed Linux Landlock confinement (ABI >= 1), where kernel
 * rules already deny access to private data outside the workspace: keeps blocking path and redirection
 * targets naming the master key or database without falsely blocking harmless text mentions in comments,
 * `echo`, or `grep` over user notes.
 */
const PROTECTED_PATH_COMMAND_RE =
  /(?:[\\/]|<[<>]?\s*|>>?\s*|\b(?:if|of)=)['"]?(?:\.secret_key(?=$|[^A-Za-z0-9_-])|tgseek\.sqlite)/i;

export class SandboxError extends Error {
  override name = "SandboxError";
}

export type SandboxSettings = Pick<RuntimeSettingsValues, "sandboxMode" | "sandboxTimeoutSec" | "sandboxMaxOutputBytes" |
  "sandboxMountEnabled" | "sandboxCodeTimeoutSec" | "sandboxCodeMaxOutputBytes" | "sandboxCodeAllowNetwork"> &
  Partial<Pick<RuntimeSettingsValues, "sandboxEnv" | "sandboxMaxProcs" | "sandboxMaxCpuSec" | "sandboxMaxMemMiB" |
    "sandboxCodeMaxProcs" | "sandboxCodeMaxCpuSec" | "sandboxCodeMaxMemMiB" | "sandboxToolboxMaxGiB" | "sandboxCodeDiskMiB" | "sandboxCodeExecPerMin">>;

/** A workspace directory opened to create files in it (`openWriteDir`). */
interface WriteDir {
  /** Its canonical path. */
  real: string;
  /** The path that reaches `name` inside it: through its descriptor on Linux, so a swapped segment is not followed. */
  at(name: string): string;
  /** Checks again that it is still the directory that was opened. */
  verify(): void;
  close(): void;
}

/** The live quotas of a member workspace (`sandboxCodeDiskMiB`, `sandboxCodeExecPerMin`). */
export interface SandboxMemberQuotas {
  diskMiB: number;
  diskBytes: number;
  execPerMin: number;
}

/** A limit the launcher ended a command for. */
export type SandboxLimit = "memory" | "cpu" | "procs" | "fsize";

const LIMIT_TEXT: Record<SandboxLimit, (l: CommandLimits) => string> = {
  memory: (l) => `The command was stopped: its processes together held more than ${Math.round(l.maxMemBytes / MIB)} MiB of private memory.`,
  cpu: (l) => `The command was stopped: its processes together used more than ${l.maxCpuSec} s of CPU time.`,
  procs: (l) => `The command was stopped: it ran more than ${l.maxProcs} processes and threads at once.`,
  fsize: (l) => l.maxFileBytes
    ? `The command was stopped: a process tried to write a file larger than ${Math.round(l.maxFileBytes / MIB)} MiB.`
    : "The command was stopped: a process passed the file size limit.",
};

interface CommandLimits { maxProcs: number; maxCpuSec: number; maxMemBytes: number; dataBytes: number; maxFileBytes: number; nice: number }

/** What the installed launcher reports about this kernel (`--probe`). */
export interface SandboxCapabilities {
  /** The launcher answered; false off Linux, without a launcher, or with one that predates the probe. */
  available: boolean;
  landlockAbi: number;
  /** An owner's command may read /proc (the service and PID 1 are not dumpable). */
  procVisible: boolean;
  /** Landlock limits TCP connections to the forwarder's port (ABI 4 and later). */
  proxyKernelEnforced: boolean;
  /** Signals and abstract Unix sockets are scoped to the command (ABI 6 and later). */
  signalScope: boolean;
}

/** The sandbox as the console and the runtime state describe it. */
export interface SandboxEnvironment extends SandboxCapabilities {
  /** How a command with network access reaches it now. */
  network: SandboxRoute["mode"];
}

/** Routes sandbox network access (`src/web/sandbox-proxy.ts`). Without one, network access is direct. */
export interface SandboxEgressLike {
  resolve(): Promise<SandboxRoute>;
  peek(): SandboxRoute["mode"];
  /** Resolves once a proxy change that is still being applied has taken effect. */
  settled?(): Promise<void>;
}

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
  privacy?: PrivacyGuard;
  /** The `sandbox` proxy route. Without it, a command with network access connects directly. */
  egress?: SandboxEgressLike;
  /**
   * The scripts of the skills enabled for a conversation (`SkillManager.scriptsFor`). A command of a caller in that
   * conversation finds them read-only under `TGSEEK_SKILLS_DIR` (SK-2). Without it no skill script is visible.
   */
  skillScripts?: (scopeKey: string) => ScriptSet[];
  /** Clock of the member rate limit (tests). */
  now?: () => number;
}

export interface ExecOptions {
  /** Working directory relative to the workspace. */
  cwd?: string;
  timeoutSec?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  /** Record a completed or stopped command even if the workspace check fails. */
  onRan?: (result: ExecResult, stopped: boolean, overQuota: boolean) => void;
}

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
  /**
   * When the output passed the budget: the redacted end of each stream as it really ended (up to
   * `RECORD_TAIL_RAW_BYTES` raw bytes, redacted before any cut), for the record only, never shown to the model.
   */
  recordTail?: { stdout: string; stderr: string };
  /** The files the command created or changed in its workspace (DU-51), for the record only, never shown to the model. */
  changes?: SandboxRunChanges;
  /** The command was stopped for passing this limit. */
  limitExceeded?: SandboxLimit;
  /** Something the caller should know about how the command ran (a passed limit, a closed network route). */
  notice?: string;
}

/** A long-running job's process (SB-7): its output goes to a log file in the owner workspace. */
export interface SandboxJobProcess {
  /** The log as the workspace names it (`.jobs/<id>.log`). */
  logPath: string;
  /** Resolves when the job ended: by itself, at its time limit, for a resource limit, or stopped. */
  done: Promise<SandboxJobExit>;
  /** Ends the job and everything it started. Idempotent. */
  stop(): void;
}

export interface SandboxJobExit {
  logFailed?: boolean;
  exitCode: number | null;
  timedOut: boolean;
  stopped: boolean;
  durationMs: number;
  limitExceeded?: SandboxLimit;
  /** Text for the model about a passed limit or a closed network route. */
  notice?: string;
}

export interface SandboxJobOptions {
  /** `job_<hex>`: names the log file. */
  jobId: string;
  cwd?: string;
  timeoutSec: number;
}

/** Bounds of a long-running job's time limit (D12). */
export const SANDBOX_JOB_TIMEOUT_MIN_SEC = 10;
export const SANDBOX_JOB_TIMEOUT_MAX_SEC = 3600;
/** Where a job's log lives in the owner workspace. */
export const SANDBOX_JOBS_DIR = ".jobs";
const JOB_ID_RE = /^job_[0-9a-f]{8}$/;
const LIMIT_LINE_RE = /^tgseek-limit-[0-9a-f]{32} limit=(?:memory|cpu|procs|fsize)\r?$/gm;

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

function safeLstat(target: string): Stats | undefined {
  try {
    return lstatSync(target, { throwIfNoEntry: false });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw err;
  }
}

function hasProtectedSegment(relPath: string): boolean {
  const segments = relPath.split(/[\\/]/);
  return segments.some((s) => PROTECTED_FILE.test(s)) || PROTECTED_STORAGE_PATH.test(relPath);
}

function canonicalRoots(roots: readonly string[]): string[] {
  const out: string[] = [];
  for (const root of roots) {
    try {
      out.push(realpathSync(path.resolve(root)));
    } catch {
      // Missing root cannot contain any open descriptor.
    }
  }
  return out;
}

/**
 * Verifies a canonical filesystem path stays strictly inside one of `realRoots`
 * and carries no protected segment (master key, database, or private storage).
 */
function assertConfinedPath(
  resolvedPath: string,
  realRoots: readonly string[],
  message = "Path escapes the sandbox workspace through a link.",
): { root: string; rel: string } {
  if (!path.isAbsolute(resolvedPath)) throw new SandboxError(message);
  for (const root of realRoots) {
    if (!isInside(root, resolvedPath)) continue;
    const rel = path.relative(root, resolvedPath);
    if (hasProtectedSegment(rel) || resolvedPath.split(/[\\/]/).some((s) => PROTECTED_FILE.test(s))) {
      throw new SandboxError(`Path is protected: ${rel || "."}`);
    }
    return { root, rel };
  }
  throw new SandboxError(message);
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
  if (hasProtectedSegment(realRel)) {
    throw new SandboxError(`Path is protected: ${relPath}`);
  }
  return target;
}

/** A file name for an upload: one path segment of plain characters, never hidden, option-like or reserved. */
export function sanitizeUploadName(name: string | undefined): string {
  const leaf = (name ?? "").split(/[\\/]/).pop() ?? "";
  let clean = leaf.normalize("NFC").replace(/[^\p{L}\p{N}._ +()\-]/gu, "_").replace(/ +/g, " ").trim().replace(/^[.\-\s_]+/, "");
  if (PROTECTED_FILE.test(clean)) clean = `upload-${clean}`;
  const suffix = path.extname(clean);
  const ext = Array.from(suffix).slice(0, 16).join("");
  const stem = Array.from(clean.slice(0, clean.length - suffix.length)).slice(0, 100 - ext.length);
  // Reserve "-99" even on filesystems that count UTF-8 bytes.
  while (Buffer.byteLength(stem.join("") + ext) > 252) stem.pop();
  clean = stem.join("").trim() + ext;
  if (!clean || clean === ext) clean = `upload${ext}`;
  return clean;
}

/** A minimal environment: nothing of the parent's (credentials, tokens) is inherited. */
function childEnv(root: string, toolbox: string, extra: Record<string, string> = {}, proxyPort?: number, toolboxMaxBytes?: number): Record<string, string> {
  const cache = path.join(root, ".cache");
  const env: Record<string, string> = {
    LANG: "C.UTF-8",
    TERM: "dumb",
    XDG_CACHE_HOME: cache,
    UV_CACHE_DIR: path.join(cache, "uv"),
    NPM_CONFIG_CACHE: path.join(cache, "npm"),
    BUN_INSTALL_CACHE_DIR: path.join(cache, "bun"),
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    // Installers never wait for an answer nobody can give.
    DEBIAN_FRONTEND: "noninteractive",
    PIP_NO_INPUT: "1",
    NPM_CONFIG_YES: "true",
    CI: "true",
    GIT_TERMINAL_PROMPT: "0",
    // What an owner installs lands in the toolbox and stays for later commands (TB-1).
    ...toolboxEnvironment(toolbox),
    // Only an owner installs, so only an owner's command learns the cap `tgseek-pkg` enforces (TB-4).
    ...(toolboxMaxBytes !== undefined ? { TGSEEK_TOOLBOX_MAX_BYTES: String(toolboxMaxBytes) } : {}),
  };
  // The operator's variables, then what the sandbox itself decides (never the operator's to replace).
  for (const [key, value] of Object.entries(extra)) {
    if (!sandboxEnvKeyReserved(key) && !containsRegisteredSecret(value)) env[key] = value;
  }
  Object.assign(env, toolboxSearchPaths(toolbox), {
    HOME: root,
    TMPDIR: path.join(root, ".tmp"),
  });
  if (proxyPort !== undefined) {
    // The forwarder on 127.0.0.1; the configured proxy itself is never named here.
    const proxy = `http://127.0.0.1:${proxyPort}`;
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
      env[name] = proxy;
      env[name.toLowerCase()] = proxy;
    }
    env.NODE_USE_ENV_PROXY = "1";
    env.NODE_NO_WARNINGS = "1";
  }
  if (process.platform === "win32") {
    env.PATH = process.env.PATH ?? "";
    delete env.LD_LIBRARY_PATH;
    env.SystemRoot = process.env.SystemRoot ?? "C:\\Windows";
    env.TEMP = env.TMPDIR!;
    env.TMP = env.TMPDIR!;
  }
  return env;
}

/** Bytes kept from the end of stderr whatever the budget: the launcher's limit report is the last line. */
const REPORT_TAIL_BYTES = 128;
/**
 * Raw bytes kept from the end of each stream whatever the budget, for the record's last 4 KiB (SB-8, D14): twice
 * that, so the text can be redacted before it is cut and a protected value across the cut is never half-masked.
 */
export const RECORD_TAIL_RAW_BYTES = 8_192;

/** Reads a stream into a shared byte budget; bytes past the budget are drained and dropped. */
async function collect(
  stream: ReadableStream<Uint8Array>,
  budget: { left: number; truncated: boolean },
  readers: Array<{ cancel(): Promise<void> }>,
  tail?: { bytes: Buffer; max: number },
): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  readers.push(reader);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      if (tail) {
        const joined = Buffer.concat([tail.bytes, value]);
        tail.bytes = joined.subarray(Math.max(0, joined.length - tail.max));
      }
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

/** How far from an open edge a line break is looked for: a log is lines, and a configured literal does not span two. */
const EDGE_LINE_CHARS = 256;

/** Check raw edges first: masking a nested value can hide the surrounding partial match. */
function protectedAround(text: string, at: number, privacy?: PrivacyGuard) {
  return privacy ? privacy.protectedAround(text, at) : secretAround(text, at);
}

function settled(text: string, privacy?: PrivacyGuard): string {
  const end = text.length - (privacy ? privacy.unfinishedTail(text) : unfinishedSecretTail(text));
  if (end === text.length) return text;
  // A value may begin and end alike. Never split a complete match at the new cut.
  return text.slice(0, protectedAround(text, end, privacy)?.from ?? end);
}

function openEnd(out: string): string {
  const line = out.lastIndexOf("\n");
  return line !== -1 && out.length - line <= EDGE_LINE_CHARS ? out.slice(0, line + 1) : out;
}

/** How far around a page `readRange` looks for a protected value one of its edges would cut. */
const READ_SECRET_MARGIN_BYTES = 16_384;

/** The shortest beginning of a protected value that is taken off a cut end. */
const CUT_MIN_CHARS = 4;

/**
 * A raw text that a size limit cut off: without the half character and the beginning of a protected value at
 * its end. (A whole line is not dropped here: what a reader asked for ends where the limit fell.)
 */
function cutEnd(raw: string, privacy?: PrivacyGuard): string {
  const out = raw.replace(/\uFFFD+$/, "");
  // A few characters tell nothing, and ordinary text often ends in the first letters of some value: those stay.
  const safe = settled(out, privacy);
  return out.length - safe.length >= CUT_MIN_CHARS ? safe : out;
}

/** The same for a window whose start was cut out of a longer one. */
function trimHead(raw: string, privacy?: PrivacyGuard): string {
  const start = privacy ? privacy.unfinishedHead(raw) : unfinishedSecretHead(raw);
  return start ? raw.slice(protectedAround(raw, start, privacy)?.to ?? start) : raw;
}

function openStart(out: string): string {
  const line = out.indexOf("\n");
  // (Not when that would leave nothing: a short read whose only line break ends it.)
  return line !== -1 && line < EDGE_LINE_CHARS && line + 1 < out.length ? out.slice(line + 1) : out;
}

export class SandboxRunner {
  readonly root: string;
  /** The shared toolbox (`<DATA_DIR>/sandbox/toolbox`). */
  readonly toolbox: string;
  /** Its manifest, size cap and removal (TB-3, TB-4). */
  readonly tools: ToolboxManager;
  readonly snapshots: WorkspaceSnapshotManager;
  private startingJobs = 0;
  private jobGeneration = 0;
  private readonly base: string;
  private readonly running = new Set<string>();
  /** Long-running jobs (SB-7): they run beside ordinary commands, so they do not hold `running`. */
  private readonly jobProcs = new Set<SandboxJobProcess>();
  /** Member commands per minute (`sandboxCodeExecPerMin`), read on every check; a sliding 60-second window per member. */
  private readonly limits: ChatRateLimiter;
  private probed: SandboxCapabilities | undefined;
  private readonly skillMirror: SkillScriptMirror;

  constructor(private readonly opts: SandboxRunnerOptions) {
    this.base = path.resolve(opts.dataDir, SANDBOX_DIR);
    this.root = path.join(this.base, "owner");
    this.toolbox = path.join(this.base, SANDBOX_TOOLBOX_DIR);
    const busy = () => this.running.has(this.root) || this.startingJobs > 0 || this.jobProcs.size > 0;
    this.tools = new ToolboxManager({
      toolbox: this.toolbox,
      maxBytes: () => Math.floor((opts.settings().sandboxToolboxMaxGiB ?? DEFAULT_RUNTIME_SETTINGS.sandboxToolboxMaxGiB) * GIB),
      busy: () => busy() || this.snapshots.busy,
      extraBytes: () => this.snapshots.totalBytes,
    });
    this.snapshots = new WorkspaceSnapshotManager({
      dir: path.join(this.base, "snapshots"),
      // Before v2 migration even "snapshots/.tmp-*" belongs to the old workspace.
      ready: () => lstatSync(this.base, { throwIfNoEntry: false })?.isDirectory() === true && existsSync(path.join(this.base, ".layout-v2")),
      owner: () => this.ensureRoot(),
      toolbox: this.tools,
      busy,
    });
    this.snapshots.recover(this.root);
    this.skillMirror = new SkillScriptMirror(this.base);
    this.limits = new ChatRateLimiter({
      limits: () => ({ chatPerMin: 0, userPerMin: this.memberQuotas().execPerMin }),
      ...(opts.now ? { now: opts.now } : {}),
    });
  }

  /** The member quotas as configured now; the defaults where the settings leave them out. */
  memberQuotas(): SandboxMemberQuotas {
    const s = this.opts.settings();
    const d = DEFAULT_RUNTIME_SETTINGS;
    const diskMiB = s.sandboxCodeDiskMiB ?? d.sandboxCodeDiskMiB;
    return { diskMiB, diskBytes: diskMiB * MIB, execPerMin: s.sandboxCodeExecPerMin ?? d.sandboxCodeExecPerMin };
  }

  /** The installed tools as the runtime snapshot names them; null where the sandbox is off. */
  toolboxSummary(): ToolboxSummary | null {
    if (this.opts.settings().sandboxMode === "off") return null;
    try {
      return this.tools.summary();
    } catch {
      return null;
    }
  }

  /**
   * Where a command in `scopeKey` finds the scripts of the skills that are on there, as the command sees the path
   * (`<DATA_DIR>/sandbox/skills/<scope hash>`). It exists only while such a skill has scripts.
   */
  skillScriptsDir(scopeKey: string): string {
    const base = existsSync(this.base) ? realpathSync(this.base) : this.base;
    return path.join(base, path.relative(this.base, this.skillMirror.dirFor(scopeKey)));
  }

  /** Refreshes the conversation's read-only skill scripts for a command; null when none applies. */
  private syncSkillScripts(actor: SandboxActor | undefined): { dir: string | null; notice?: string } {
    if (!actor || !this.opts.skillScripts) return { dir: null };
    try {
      const dir = this.skillMirror.sync(actor.scope.key, this.opts.skillScripts(actor.scope.key));
      return { dir: dir ? realpathSync(dir) : null };
    } catch (err) {
      // A failed refresh never runs a command against another conversation's scripts: it runs without any.
      return { dir: null, notice: `Skill scripts are unavailable for this command (${(err as NodeJS.ErrnoException).code ?? "error"}).` };
    }
  }

  private get launcher(): string {
    return this.opts.launcher ?? "/usr/local/bin/tgseek-sandbox-exec";
  }

  /** True when the Linux Landlock launcher is installed and confirmed active (Landlock ABI >= 1). */
  private get isolated(): boolean {
    return (this.opts.platform ?? process.platform) === "linux" && existsSync(this.launcher) && this.capabilities().available;
  }

  private isProtectedCommand(command: string): boolean {
    if (!PROTECTED_COMMAND_RE.test(command)) return false;
    return this.isolated ? PROTECTED_PATH_COMMAND_RE.test(command) : true;
  }

  /** What the launcher reports about this kernel; asked once. A launcher that cannot answer means "nothing confirmed". */
  capabilities(): SandboxCapabilities {
    if (this.probed) return this.probed;
    let caps: SandboxCapabilities = { available: false, landlockAbi: 0, procVisible: false, proxyKernelEnforced: false, signalScope: false };
    if ((this.opts.platform ?? process.platform) === "linux" && existsSync(this.launcher)) {
      try {
        const probe = Bun.spawnSync([this.launcher, "--probe"], { env: {}, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 5_000 });
        const report = probe.exitCode === 0 ? JSON.parse(probe.stdout.toString()) as Partial<Record<keyof SandboxCapabilities, unknown>> : null;
        if (report && typeof report.landlockAbi === "number") {
          caps = {
            available: report.landlockAbi > 0,
            landlockAbi: report.landlockAbi,
            procVisible: report.procVisible === true,
            proxyKernelEnforced: report.proxyKernelEnforced === true,
            signalScope: report.signalScope === true,
          };
        }
      } catch {
        // an older or broken launcher: keep "nothing confirmed"
      }
    }
    this.probed = caps;
    return caps;
  }

  /** The kernel's sandbox features and the network route a command gets now. */
  environment(): SandboxEnvironment {
    return { ...this.capabilities(), network: this.opts.egress?.peek() ?? "direct" };
  }

  /** `environment()` once a proxy change that is still being applied has taken effect (for the console). */
  async currentEnvironment(): Promise<SandboxEnvironment> {
    await this.opts.egress?.settled?.();
    return this.environment();
  }

  /** The per-command limits of an owner or a member command. */
  private commandLimits(settings: SandboxSettings, member: boolean): CommandLimits {
    const d = DEFAULT_RUNTIME_SETTINGS;
    const maxProcs = member ? settings.sandboxCodeMaxProcs ?? d.sandboxCodeMaxProcs : settings.sandboxMaxProcs ?? d.sandboxMaxProcs;
    const maxCpuSec = member ? settings.sandboxCodeMaxCpuSec ?? d.sandboxCodeMaxCpuSec : settings.sandboxMaxCpuSec ?? d.sandboxMaxCpuSec;
    const maxMemBytes = (member ? settings.sandboxCodeMaxMemMiB ?? d.sandboxCodeMaxMemMiB : settings.sandboxMaxMemMiB ?? d.sandboxMaxMemMiB) * MIB;
    return {
      maxProcs,
      maxCpuSec,
      maxMemBytes,
      dataBytes: Math.max(maxMemBytes * 2, member ? MEMBER_DATA_MIN : OWNER_DATA_MIN),
      maxFileBytes: member ? this.memberQuotas().diskBytes : 0,
      nice: member ? MEMBER_NICE : OWNER_NICE,
    };
  }

  canUse(actor?: SandboxActor): boolean {
    const mode = this.opts.settings().sandboxMode;
    if (mode === "off") return false;
    if (!actor) return true;
    if (actor.scope.type !== "dm" && actor.scope.type !== "chat") return false;
    if (actor.caller.isOwner) return mode === "owner_anywhere" || (actor.isOwnerDm && !actor.job);
    return actor.caller.id !== null && actor.caller.caps.has("code");
  }

  /**
   * Why `canUse` refuses this caller, as a short code for the tool record and a job's dependency check (DU-109,
   * DU-112): the sandbox is off, the conversation is not a private chat or a group, an owner's sandbox serves only
   * their live private chat under this preset, or a member has no `code` grant. Null when it is usable.
   */
  unavailableReason(actor?: SandboxActor): string | null {
    if (this.canUse(actor)) return null;
    if (this.opts.settings().sandboxMode === "off") return "sandbox_off";
    if (!actor) return null;
    if (actor.scope.type !== "dm" && actor.scope.type !== "chat") return "sandbox_scope";
    if (actor.caller.isOwner) return actor.job ? "sandbox_owner_jobs" : "sandbox_owner_dm_only";
    return "sandbox_no_code";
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
    this.ensureToolbox();
    return root;
  }

  /** The toolbox, its standard directories (0755: members read and run what owners installed) and `tgseek-pkg`. */
  private ensureToolbox(): void {
    try {
      this.tools.ensure();
    } catch (err) {
      throw new SandboxError(err instanceof Error ? err.message : "Invalid sandbox toolbox directory.");
    }
  }

  /**
   * Concurrent read-only access while a foreground command runs is permitted only for owner workspaces on Linux,
   * where opened descriptors are verified post-open via `/proc/self/fd`. Member workspaces and non-Linux hosts
   * always keep the exclusive workspace lock (fail-closed).
   */
  private canConcurrentRead(actor?: SandboxActor): boolean {
    return (!actor || actor.caller.isOwner) && (this.opts.platform ?? process.platform) === "linux" && process.platform === "linux";
  }

  private prepare(actor?: SandboxActor, opts?: { readOnly?: boolean }): string {
    if (!this.canUse(actor)) throw new SandboxError("The sandbox is disabled for this caller or conversation.");
    const root = this.workspace(actor);
    if (root === this.root && this.snapshots.busy) throw new SandboxError("A workspace snapshot operation is running.");
    const allowConcurrentRead = opts?.readOnly === true && this.canConcurrentRead(actor);
    if (!allowConcurrentRead && this.running.has(root)) throw new SandboxError("The sandbox workspace already has a running command.");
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

  private target(root: string, relPath: string, mount?: string): { file: string; display: string; base: string } {
    const external = relPath === MOUNT_PREFIX || relPath.startsWith(`${MOUNT_PREFIX}/`);
    if (external && !mount) throw new SandboxError("The external workspace is unavailable.");
    const base = external ? mount! : root;
    const file = resolveSandboxPath(base, external ? relPath.slice(MOUNT_PREFIX.length + 1) || "." : relPath);
    const relative = path.relative(base, file).split(path.sep).join("/");
    const display = external ? (relative ? `${MOUNT_PREFIX}/${relative}` : MOUNT_PREFIX) : relative || ".";
    return { file, display, base };
  }

  private clean(text: string): string {
    const out = redact(text);
    return this.opts.scrub ? this.opts.scrub(out) : out;
  }

  async exec(command: string, opts: ExecOptions = {}, actor?: SandboxActor): Promise<ExecResult> {
    opts.signal?.throwIfAborted();
    const root = this.prepare(actor);
    if (typeof command !== "string" || !command.trim()) throw new SandboxError("Empty command.");
    if (this.isProtectedCommand(command)) throw new SandboxError("The command names a protected file (master key or database).");
    const mount = this.mount(actor);
    const { file: cwd } = this.target(root, opts.cwd ?? ".", mount);
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new SandboxError(`Working directory does not exist: ${opts.cwd ?? "."}`);
    const settings = this.opts.settings();
    const user = this.memberId(actor);
    const member = user !== null;
    const linux = (this.opts.platform ?? process.platform) === "linux";
    const isolated = linux && existsSync(this.launcher);
    if (member && !isolated) throw new SandboxError("Member sandbox execution requires the Linux Landlock launcher.");
    // Only a non-Linux development host may fall back to the unconfined local shell.
    if (linux && !isolated) throw new SandboxError("Sandbox execution on Linux requires the Landlock launcher, which is not installed.");
    const maxTime = member ? Math.min(settings.sandboxCodeTimeoutSec, SANDBOX_CODE_TIMEOUT_MAX_SEC) : SANDBOX_TIMEOUT_MAX_SEC;
    const outputLimit = member ? Math.min(settings.sandboxCodeMaxOutputBytes, SANDBOX_CODE_OUTPUT_MAX_BYTES) : SANDBOX_MAX_OUTPUT_LIMIT;
    const timeoutSec = clamp(opts.timeoutSec ?? (member ? maxTime : settings.sandboxTimeoutSec), SANDBOX_TIMEOUT_MIN_SEC, maxTime);
    const maxOutput = clamp(opts.maxOutputBytes ?? (member ? outputLimit : settings.sandboxMaxOutputBytes), 1, outputLimit);
    if (member) {
      this.assertQuota(root);
      // One member across the conversations of a channel instance: another group does not buy more commands.
      const verdict = this.limits.check(actor!.scope.key, globalSubjectId(actor!.scope.instanceId, user));
      if (!verdict.allowed) {
        const perMin = this.memberQuotas().execPerMin;
        throw new SandboxError(`Sandbox execution rate limit exceeded (${perMin} command${perMin === 1 ? "" : "s"} per minute for members); try again in ${Math.max(1, Math.ceil(verdict.retryAfterMs / 1000))} s.`);
      }
    }
    const network = !member || settings.sandboxCodeAllowNetwork;
    const limits = this.commandLimits(settings, member);

    this.running.add(root);
    let release: (() => void) | undefined;
    try {
      const plan = await this.plan({ command, root, mount, member, network, limits, settings, actor, isolated });
      const { argv, env, report, notice } = plan;
      release = plan.release;
      // Aborted while the command was being prepared: nothing is started.
      opts.signal?.throwIfAborted();
      // DU-51: the workspace is listed before and after, so the record can say what the command left behind.
      // While a long-running job writes into the same workspace the difference would not be this command's, and
      // the tree may change under the listing: then nothing is compared and the record says so.
      const generation = this.jobGeneration;
      const shared = () => root === this.root && (this.jobProcs.size > 0 || generation !== this.jobGeneration);
      const before = shared() ? null : listWorkspace(root);
      const ran = await this.run(argv, cwd, env, timeoutSec, maxOutput, isolated, opts.signal, report);
      const result: ExecResult = { ...ran, changes: workspaceChanges(before, before && !shared() ? listWorkspace(root) : null) };
      let quota: string | undefined;
      try {
        if (member && !opts.signal?.aborted) this.assertQuota(root);
      } catch (err) {
        // Even a successful command can leave the workspace over quota. The next pre-check refuses it.
        if (!(err instanceof SandboxError)) throw err;
        quota = `${err.message} Further commands and writes in this workspace are refused.`;
      } finally {
        opts.onRan?.(result, opts.signal?.aborted === true, quota !== undefined);
      }
      opts.signal?.throwIfAborted();
      // A command may have installed or used a tool: record it, and say when the toolbox passed its cap.
      let capNotice: string | undefined;
      if (member) {
        this.tools.noteUse(command);
      } else {
        await this.tools.afterOwnerCommand(command);
        const over = this.tools.overCap();
        if (over) capNotice = `The toolbox holds ${(over.total / GIB).toFixed(2)} GiB, over its cap of ${(over.cap / GIB).toFixed(2)} GiB. Nothing is removed automatically: remove tools you no longer need (see tgseek-pkg list) or ask the operator to raise the cap.`;
      }
      const notices = [result.limitExceeded ? LIMIT_TEXT[result.limitExceeded](limits) : undefined, quota, notice, capNotice].filter(Boolean);
      return notices.length ? { ...result, notice: notices.join(" ") } : result;
    } finally {
      this.running.delete(root);
      release?.();
    }
  }

  /**
   * The launcher's command line and the environment of one command: the network route, the conversation's skill
   * scripts and the limits. Shared by `exec` and `startJob`, so a long-running job is confined exactly like a command.
   */
  private async plan(p: {
    command: string; root: string; mount?: string; member: boolean; network: boolean; limits: CommandLimits;
    settings: SandboxSettings; actor?: SandboxActor; isolated: boolean;
  }): Promise<{ argv: string[]; env: Record<string, string>; report: string; notice?: string; release?: () => void }> {
    let route: SandboxRoute = { mode: "direct" };
    let notice: string | undefined;
    if (p.network && this.opts.egress) {
      route = await this.opts.egress.resolve();
      if (route.mode === "blocked") notice = "Network access is off for this command: the sandbox must use the web proxy, which is not configured or not working.";
    }
    const net = !p.network || route.mode === "blocked" ? "offline" : route.mode === "proxy" ? `proxy:${route.port}` : "direct";
    // Scripts of the skills on in this conversation: read and execute only, under this caller's own limits (SK-2).
    const skills = this.syncSkillScripts(p.actor);
    if (skills.notice) notice = notice ? `${notice} ${skills.notice}` : skills.notice;
    const report = `tgseek-limit-${randomBytes(16).toString("hex")}`;
    const realRoot = realpathSync(p.root);
    const toolbox = realpathSync(this.toolbox);
    const { limits } = p;
    // Off Linux a missing launcher allows the local owner shell. A failed launcher never retries unsandboxed.
    const shell = process.platform === "win32" ? ["cmd", "/d", "/s", "/c"] : ["/bin/sh", "-c"];
    const argv = p.isolated
      ? [this.launcher, "--workspace", realRoot, "--data", realpathSync(this.opts.dataDir), "--toolbox", toolbox,
        ...(p.member ? [] : ["--owner", "--toolbox-writable"]), ...(p.mount ? ["--mount", p.mount] : []),
        ...(skills.dir ? ["--skills-dir", skills.dir] : []),
        "--net", net, "--fsize", String(limits.maxFileBytes), "--nice", String(limits.nice),
        "--max-procs", String(limits.maxProcs), "--max-cpu", String(limits.maxCpuSec),
        "--max-mem", String(limits.maxMemBytes), "--data-limit", String(limits.dataBytes), "--", p.command]
      : [...shell, p.command];
    const env = childEnv(realRoot, toolbox, p.settings.sandboxEnv, route.mode === "proxy" ? route.port : undefined,
      p.member ? undefined : Math.max(1, this.tools.maxBytes - this.snapshots.totalBytes));
    if (p.isolated) env.TGSEEK_SANDBOX_REPORT = report;
    if (skills.dir) env[SKILLS_DIR_ENV] = skills.dir;
    const release = skills.dir && p.actor ? this.skillMirror.pin(p.actor.scope.key) : undefined;
    return { argv, env, report, release, ...(notice ? { notice } : {}) };
  }

  private async run(argv: string[], cwd: string, env: Record<string, string>, timeoutSec: number, maxOutput: number, isolated: boolean,
    signal: AbortSignal | undefined, report: string): Promise<ExecResult> {
    const started = performance.now();
    const proc = Bun.spawn(argv, {
      cwd,
      env,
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
    // Aborted while the command was being prepared (before the listener existed): end it now.
    if (signal?.aborted) terminate();

    const budget = { left: maxOutput, truncated: false };
    const readers: Array<{ cancel(): Promise<void> }> = [];
    // The real end of each stream: the limit report (the last stderr line) and the record's tail (SB-8).
    const outTail = { bytes: Buffer.alloc(0), max: RECORD_TAIL_RAW_BYTES };
    const tail = { bytes: Buffer.alloc(0), max: RECORD_TAIL_RAW_BYTES };
    const outP = collect(proc.stdout as ReadableStream<Uint8Array>, budget, readers, outTail);
    const errP = collect(proc.stderr as ReadableStream<Uint8Array>, budget, readers, tail);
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
    // The launcher's report: the last stderr line, carrying a token only this call knows.
    let limitExceeded: SandboxLimit | undefined;
    const reported = LIMIT_REPORT_RE.exec(tail.bytes.subarray(Math.max(0, tail.bytes.length - REPORT_TAIL_BYTES)).toString("latin1"));
    let errEnd = tail.bytes;
    if (isolated && reported?.[1] === report) {
      limitExceeded = reported[2] as SandboxLimit;
      // Cut the report (or the part of it the output budget let through) from what the caller reads.
      const at = stderr.lastIndexOf(report.slice(0, 13));
      if (at >= 0 && `${report} limit=${limitExceeded}\n`.startsWith(stderr.slice(at))) stderr = stderr.slice(0, at).replace(/\n$/, "");
      const end = errEnd.lastIndexOf(report);
      if (end >= 0) errEnd = errEnd.subarray(0, end);
    }
    // Decoded from the raw end: a cut multi-byte character at its start becomes U+FFFD, which the record's cut drops.
    // A full tail buffer may start inside a protected value. Trim that edge before redaction.
    const endOf = (kept: { bytes: Buffer; max: number }, bytes: Buffer, trim: RegExp | null) => {
      const text = (trim ? bytes.toString("utf8").replace(trim, "") : bytes.toString("utf8")).replace(/^\uFFFD+/, "");
      return kept.bytes.length >= kept.max ? openStart(this.clean(trimHead(text, this.opts.privacy))) : this.clean(text);
    };
    const recordTail = budget.truncated ? { stdout: endOf(outTail, outTail.bytes, null), stderr: endOf(tail, errEnd, /\n$/) } : undefined;
    stdout = this.clean(budget.truncated ? cutEnd(stdout, this.opts.privacy) : stdout);
    stderr = this.clean(budget.truncated ? cutEnd(stderr, this.opts.privacy) : stderr);
    if (budget.truncated) {
      if (stderr) stderr += TRUNCATED;
      else stdout += TRUNCATED;
    }
    return {
      exitCode: timedOut ? null : exitCode,
      stdout,
      stderr,
      timedOut,
      truncated: budget.truncated,
      durationMs: Math.round(performance.now() - started),
      ...(recordTail ? { recordTail } : {}),
      ...(limitExceeded ? { limitExceeded } : {}),
    };
  }

  /**
   * Starts a long-running owner job (SB-7, D12): the same launcher, Landlock rules, supervisor, proxy forwarder and
   * resource limits as `exec`, with a time limit of up to an hour and the output in `.jobs/<id>.log` of the owner
   * workspace instead of a pipe. It does not hold the workspace: ordinary commands keep running beside it. Who may
   * start one (an owner's live turn or the owner's background task, D16) is checked by `SandboxJobManager`; here
   * only an owner's command is accepted.
   */
  async startJob(command: string, opts: SandboxJobOptions, actor?: SandboxActor): Promise<SandboxJobProcess> {
    if (this.snapshots.busy) throw new SandboxError("A workspace snapshot operation is running.");
    if (!this.canUse(actor)) throw new SandboxError("The sandbox is disabled for this caller or conversation.");
    if (this.memberId(actor) !== null) throw new SandboxError("Long-running jobs are for owners only.");
    if (!JOB_ID_RE.test(opts.jobId)) throw new SandboxError("Invalid job id.");
    if (typeof command !== "string" || !command.trim()) throw new SandboxError("Empty command.");
    if (this.isProtectedCommand(command)) throw new SandboxError("The command names a protected file (master key or database).");
    const root = this.ensureRoot(actor);
    const mount = this.mount(actor);
    const { file: cwd } = this.target(root, opts.cwd ?? ".", mount);
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new SandboxError(`Working directory does not exist: ${opts.cwd ?? "."}`);
    const linux = (this.opts.platform ?? process.platform) === "linux";
    const isolated = linux && existsSync(this.launcher);
    if (linux && !isolated) throw new SandboxError("Sandbox execution on Linux requires the Landlock launcher, which is not installed.");
    const settings = this.opts.settings();
    const timeoutSec = clamp(opts.timeoutSec, SANDBOX_JOB_TIMEOUT_MIN_SEC, SANDBOX_JOB_TIMEOUT_MAX_SEC);
    const base = this.commandLimits(settings, false);
    // A job may run for an hour: its CPU time may reach twice its time limit (two busy cores), within the setting's own bound.
    const limits: CommandLimits = { ...base, maxCpuSec: Math.max(base.maxCpuSec, Math.min(14_400, timeoutSec * 2)) };

    const dir = path.join(root, SANDBOX_JOBS_DIR);
    const existing = lstatSync(dir, { throwIfNoEntry: false });
    if (existing && !existing.isDirectory()) throw new SandboxError("Invalid jobs directory.");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const logRel = `${SANDBOX_JOBS_DIR}/${opts.jobId}.log`;
    const logFile = resolveSandboxPath(root, logRel);
    if (!isInside(realpathSync(root), realpathSync(dir))) throw new SandboxError("Invalid jobs directory.");
    const nofollow = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
    const fd = openSync(logFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_APPEND | nofollow, 0o600);
    let logStat: { dev: number; ino: number };
    let proc: ReturnType<typeof Bun.spawn>;
    let plan: Awaited<ReturnType<SandboxRunner["plan"]>>;
    this.startingJobs++;
    try {
      const st = fstatSync(fd);
      logStat = { dev: st.dev, ino: st.ino };
      plan = await this.plan({ command, root, mount, member: false, network: true, limits, settings, actor, isolated });
      if (isolated) plan.argv.splice(1, 0, "--job-log");
      try {
        proc = Bun.spawn(plan.argv, { cwd, env: plan.env, stdin: "ignore", stdout: fd, stderr: isolated ? "pipe" : fd });
        this.jobGeneration++;
      } catch (err) {
        plan.release?.();
        throw err;
      }
    } finally {
      this.startingJobs--;
      closeSync(fd);
    }
    const diagBudget = { left: JOB_DIAG_READ_BYTES, truncated: false };
    const diagTail = { bytes: Buffer.alloc(0), max: REPORT_TAIL_BYTES };
    const diagReaders: Array<{ cancel(): Promise<void> }> = [];
    const diagnostic = isolated
      ? collect(proc.stderr as ReadableStream<Uint8Array>, diagBudget, diagReaders, diagTail)
      : null;
    const started = performance.now();
    const pid = proc.pid;
    let timedOut = false;
    let stopped = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const kill = (signal: NodeJS.Signals) => {
      if (isolated) {
        try {
          process.kill(-pid, signal);
          return;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
        }
      }
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      if (process.platform === "win32") {
        // The local development shell: end the whole tree, not only cmd.exe.
        Bun.spawnSync(["taskkill", "/T", "/F", "/PID", String(pid)], { stdout: "ignore", stderr: "ignore" });
        return;
      }
      proc.kill(signal);
    };
    const terminate = () => {
      if (killTimer !== undefined) return;
      try {
        kill("SIGTERM");
      } catch {
        // already gone
      }
      killTimer = setTimeout(() => {
        try {
          kill("SIGKILL");
        } catch {
          // already gone
        }
      }, KILL_GRACE_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutSec * 1000);
    const handle: SandboxJobProcess = {
      logPath: logRel,
      stop: () => {
        if (proc.exitCode !== null || proc.signalCode !== null) return;
        stopped = true;
        terminate();
      },
      done: proc.exited.then(async (code) => {
        clearTimeout(timer);
        clearTimeout(killTimer);
        try {
          kill("SIGKILL");
        } catch {
          // nothing left
        }
        this.jobProcs.delete(handle);
        plan.release?.();
        let logFailed = false;
        let limitExceeded: SandboxLimit | undefined;
        let diagText = "";
        if (isolated && diagnostic) {
          let graceTimer: ReturnType<typeof setTimeout> | undefined;
          const grace = new Promise<void>((resolve) => { graceTimer = setTimeout(resolve, DRAIN_GRACE_MS); });
          await Promise.race([diagnostic, grace]);
          clearTimeout(graceTimer);
          for (const reader of diagReaders) reader.cancel().catch(() => {});
          const rawHead = decode(await diagnostic);
          const rawTail = diagTail.bytes.toString("latin1");
          const reportSource = diagBudget.truncated ? `${rawHead}\n${rawTail}` : rawHead;
          const tokenPrefix = `${plan.report} `;
          logFailed = new RegExp(`(?:^|\\n)${plan.report} output-error=\\d+(?:\\r?\\n|$)`).test(reportSource);
          const reported = LIMIT_REPORT_RE.exec(rawTail);
          if (reported?.[1] === plan.report) limitExceeded = reported[2] as SandboxLimit;
          let cleaned = rawHead
            .split(/\r?\n/)
            .filter((line) => !(line.startsWith(tokenPrefix) && /^(?:output-error=\d+|limit=(?:memory|cpu|procs|fsize))$/.test(line.slice(tokenPrefix.length))))
            .join("\n")
            .trim();
          if (diagBudget.truncated) {
            const at = cleaned.lastIndexOf(plan.report.slice(0, 13));
            if (at >= 0) {
              const rem = cleaned.slice(at);
              if (!rem.includes("\n") && (tokenPrefix.startsWith(rem) || rem.startsWith(tokenPrefix))) {
                cleaned = cleaned.slice(0, at).trimEnd();
              }
            }
            cleaned = this.clean(cutEnd(cleaned, this.opts.privacy));
          } else {
            cleaned = this.clean(cleaned);
          }
          const overCap = Buffer.byteLength(cleaned, "utf8") > JOB_DIAG_MAX_BYTES;
          if (overCap) cleaned = capBytes(cleaned, JOB_DIAG_MAX_BYTES - Buffer.byteLength(TRUNCATED, "utf8"));
          diagText = cleaned ? `${cleaned}${diagBudget.truncated || overCap ? TRUNCATED : ""}`.trim() : "";
          if (diagText && !logFailed) {
            this.appendJobLog(root, dir, logFile, logStat, `${diagText}\n`);
          }
        }
        try {
          await this.tools.afterOwnerCommand(command);
        } catch {
          // the manifest is refreshed by the next scan
        }
        const notices = [
          logFailed ? "Job log write failed. Output may be incomplete." : undefined,
          limitExceeded ? LIMIT_TEXT[limitExceeded](limits) : undefined,
          diagText || undefined,
          plan.notice,
        ].filter(Boolean);
        return {
          exitCode: timedOut || stopped || logFailed ? null : code,
          ...(logFailed ? { logFailed } : {}),
          timedOut,
          stopped: stopped && !timedOut,
          durationMs: Math.round(performance.now() - started),
          ...(limitExceeded ? { limitExceeded } : {}),
          ...(notices.length ? { notice: notices.join(" ") } : {}),
        };
      }),
    };
    this.jobProcs.add(handle);
    return handle;
  }

  /** Appends launcher setup diagnostics to the original job log file without following symlinks or inode swaps. */
  private appendJobLog(root: string, dir: string, logFile: string, expected: { dev: number; ino: number }, text: string): void {
    try {
      if (!isInside(realpathSync(root), realpathSync(dir))) return;
      const nofollow = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
      const appendFd = openSync(logFile, constants.O_WRONLY | constants.O_APPEND | nofollow | constants.O_NONBLOCK);
      try {
        const st = fstatSync(appendFd);
        if (process.platform === "linux") {
          this.verifyLinuxFd(appendFd, st, canonicalRoots([root]), "file");
        }
        if (!st.isFile() || st.nlink !== 1 || st.dev !== expected.dev || st.ino !== expected.ino) return;
        const buf = Buffer.from(st.size > 0 ? `\n${text}` : text, "utf8");
        for (let off = 0; off < buf.length;) {
          const wrote = writeSync(appendFd, buf, off, buf.length - off);
          if (wrote <= 0) break;
          off += wrote;
        }
      } finally {
        closeSync(appendFd);
      }
    } catch {
      // Best effort: the diagnostic is still carried in the exit notice.
    }
  }

  /**
   * The start and the end of a job's log, redacted, without the launcher's limit report. Null when the log is
   * missing or is not a plain file of the owner workspace (a job may have replaced it: it is never followed).
   */
  jobLog(jobId: string, headBytes: number, tailBytes: number): { head: string; tail: string; size: number } | null {
    // A log that fits in what is read is redacted as a whole and only then cut, so nothing is kept twice. A longer one
    // is read as two windows that do not meet, each twice the size of its part; a window's open edge may fall inside
    // a protected value, which redaction could then not match, so check the raw edge before redaction (D14).
    const read = this.jobLogBytes(jobId, headBytes > 0 ? (headBytes + tailBytes) * 2 : 0, tailBytes * 2, true);
    if (!read) return null;
    const tidy = (text: string) => this.clean(text.replace(LIMIT_LINE_RE, "").replace(/\n{2,}$/, "\n"));
    const all = read.head.length >= read.size ? read.head : read.tail.length >= read.size ? read.tail : null;
    if (all) {
      const whole = tidy(all.toString("utf8"));
      const head = headBytes > 0 ? capBytes(whole, headBytes) : "";
      return { head, tail: capBytesEnd(whole.slice(head.length), tailBytes), size: read.size };
    }
    const rawHead = read.head.subarray(0, headBytes * 2).toString("utf8").replace(/\uFFFD+$/, "");
    const rawTail = read.tail.toString("utf8").replace(/^\uFFFD+/, "");
    const head = headBytes > 0 ? capBytes(openEnd(tidy(settled(rawHead, this.opts.privacy))), headBytes) : "";
    const tail = capBytesEnd(openStart(tidy(trimHead(rawTail, this.opts.privacy))), tailBytes);
    return { head, tail, size: read.size };
  }

  /**
   * Removes the job logs of the owner workspace that `keep` does not name and nothing wrote to for `idleMs`: the
   * record of a job is dropped after its retention, and its log would otherwise stay for good. Only plain files named
   * like a job log, directly in `.jobs`, are touched; a link is never followed. Returns how many were removed.
   */
  pruneJobLogs(keep: (jobId: string) => boolean, now = Date.now(), idleMs = 86_400_000): number {
    let dir: string;
    try {
      dir = resolveSandboxPath(this.root, SANDBOX_JOBS_DIR);
    } catch {
      return 0;
    }
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return 0;
    let removed = 0;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".log")) continue;
      const jobId = name.slice(0, -4);
      if (!JOB_ID_RE.test(jobId) || keep(jobId)) continue;
      const file = path.join(dir, name);
      try {
        const st = lstatSync(file, { throwIfNoEntry: false });
        if (!st?.isFile() || st.mtimeMs > now - idleMs) continue;
        unlinkSync(file);
        removed++;
      } catch {
        // Left for the next night.
      }
    }
    return removed;
  }

  /** The first `headBytes` and the last `tailBytes` of a job log; the tail starts after the head unless `overlap`. */
  private jobLogBytes(jobId: string, headBytes: number, tailBytes: number, overlap = false): { head: Buffer; tail: Buffer; size: number } | null {
    if (!JOB_ID_RE.test(jobId)) return null;
    let file: string;
    try {
      file = resolveSandboxPath(this.root, `${SANDBOX_JOBS_DIR}/${jobId}.log`);
    } catch {
      return null;
    }
    const before = lstatSync(file, { throwIfNoEntry: false });
    if (!before?.isFile() || before.nlink !== 1) return null;
    const nofollow = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
    let fd: number;
    try {
      fd = openSync(file, constants.O_RDONLY | nofollow | constants.O_NONBLOCK);
    } catch {
      return null;
    }
    try {
      const st = fstatSync(fd);
      if (process.platform === "linux") {
        try {
          this.verifyLinuxFd(fd, st, canonicalRoots([this.root]), "file");
        } catch {
          return null;
        }
      }
      if (!st.isFile() || st.nlink !== 1 || st.ino !== before.ino || st.dev !== before.dev) return null;
      const readAt = (start: number, length: number) => {
        const buf = Buffer.alloc(Math.max(0, length));
        let read = 0;
        while (read < buf.length) {
          const n = readSync(fd, buf, read, buf.length - read, start + read);
          if (n <= 0) break;
          read += n;
        }
        return buf.subarray(0, read);
      };
      const head = readAt(0, Math.min(st.size, headBytes));
      const tailStart = Math.max(overlap ? 0 : head.length, st.size - tailBytes);
      const tail = readAt(tailStart, st.size - tailStart);
      return { head, tail, size: st.size };
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Verifies an already-opened Linux file or directory descriptor through `/proc/self/fd/<fd>`:
   * the kernel-resolved canonical path must live inside `realRoots`, must not be unlinked/deleted,
   * and must carry no protected segment. Fails closed if `/proc/self/fd/<fd>` cannot be read.
   */
  private verifyLinuxFd(
    fd: number,
    st: Stats,
    realRoots: readonly string[],
    kind: "file" | "dir",
  ): { fdPath: string; root: string; rel: string } {
    let fdPath: string;
    try {
      fdPath = readlinkSync(`/proc/self/fd/${fd}`);
    } catch {
      throw new SandboxError(`Cannot verify open ${kind === "dir" ? "directory" : "file"} descriptor.`);
    }
    if (!fdPath.startsWith("/")) {
      throw new SandboxError(kind === "dir" ? "Not a directory." : "Not a regular file with a single link.");
    }
    const escapeMsg = kind === "dir"
      ? "Directory escapes the sandbox workspace through a link."
      : "Path escapes the sandbox workspace through a link.";
    if (!realRoots.some((root) => isInside(root, fdPath))) {
      throw new SandboxError(escapeMsg);
    }
    if (fdPath.endsWith(" (deleted)")) {
      // Distinguish a genuinely unlinked/replaced inode from a live entry literally ending in " (deleted)".
      const live = safeLstat(fdPath);
      if (!live || live.dev !== st.dev || live.ino !== st.ino) {
        throw new SandboxError(kind === "dir" ? "Directory changed before it could be listed." : "File changed before it could be read.");
      }
    }
    const confined = assertConfinedPath(fdPath, realRoots, escapeMsg);
    return { fdPath, ...confined };
  }

  /**
   * Opens a regular, singly linked file for reading without TOCTOU symlink-escape races:
   * opens with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` and verifies the opened file descriptor
   * against `allowedRoots` (via `/proc/self/fd/<fd>` on Linux) before any byte is read.
   */
  private openConfinedRead(
    file: string,
    allowedRoots: readonly string[],
    opts: { label?: string; allowSymlink?: boolean } = {},
  ): { fd: number; stat: Stats; realPath: string; rel: string; root: string } {
    const label = opts.label ?? file;
    const allowSymlink = opts.allowSymlink ?? true;
    const realRoots = canonicalRoots(allowedRoots);
    if (realRoots.length === 0) throw new SandboxError(`File not found: ${label}`);

    const nofollow = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
    const nonblock = (constants as { O_NONBLOCK?: number }).O_NONBLOCK ?? 0;
    const flags = constants.O_RDONLY | nofollow | nonblock;

    let openTarget = file;
    let before = safeLstat(file);
    if (!before) throw new SandboxError(`File not found: ${label}`);

    if (before.isSymbolicLink()) {
      if (!allowSymlink) throw new SandboxError("Not a regular file with a single link.");
      try {
        openTarget = realpathSync(file);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") throw new SandboxError("Path contains a dangling link.");
        if (code === "ELOOP") throw new SandboxError("Path escapes the sandbox workspace through a link.");
        throw err;
      }
      assertConfinedPath(openTarget, realRoots);
      before = safeLstat(openTarget);
      if (!before) throw new SandboxError(`File not found: ${label}`);
    } else if (process.platform !== "linux") {
      let preReal: string;
      try {
        preReal = realpathSync(openTarget);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") throw new SandboxError(`File not found: ${label}`);
        if (code === "ELOOP") throw new SandboxError("Path escapes the sandbox workspace through a link.");
        throw err;
      }
      assertConfinedPath(preReal, realRoots);
    }

    if (!before.isFile() || before.nlink !== 1) {
      throw new SandboxError("Not a regular file with a single link.");
    }

    let fd: number;
    try {
      fd = openSync(openTarget, flags);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") throw new SandboxError(`File not found: ${label}`);
      if (code === "ELOOP") throw new SandboxError("File changed before it could be read.");
      throw err;
    }

    try {
      const st = fstatSync(fd);
      if (process.platform === "linux") {
        const verified = this.verifyLinuxFd(fd, st, realRoots, "file");
        if (!st.isFile() || st.nlink !== 1) throw new SandboxError("Not a regular file with a single link.");
        if (st.ino !== before.ino || st.dev !== before.dev) {
          throw new SandboxError("File changed before it could be read.");
        }
        return { fd, stat: st, realPath: verified.fdPath, rel: verified.rel, root: verified.root };
      }
      if (!st.isFile() || st.nlink !== 1) throw new SandboxError("Not a regular file with a single link.");
      let postReal: string;
      try {
        postReal = realpathSync(openTarget);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ELOOP") throw new SandboxError("File changed before it could be read.");
        throw err;
      }
      const confined = assertConfinedPath(postReal, realRoots);
      const after = safeLstat(postReal);
      if (!after || st.ino !== before.ino || st.dev !== before.dev || st.ino !== after.ino || st.dev !== after.dev) {
        throw new SandboxError("File changed before it could be read.");
      }
      return { fd, stat: st, realPath: postReal, rel: confined.rel, root: confined.root };
    } catch (err) {
      closeSync(fd);
      throw err;
    }
  }

  private readFromFd(fd: number, st: Stats, limit: number, whole = false, start = 0) {
    // A caller that needs the whole file is refused before anything is read.
    if (whole && st.size > limit) throw new SandboxError(`File is too large (at most ${limit / MIB} MiB).`);
    const from = Math.min(Math.max(0, start), st.size);
    const buf = Buffer.alloc(Math.min(st.size - from, limit));
    let read = 0;
    while (read < buf.length) {
      const n = readSync(fd, buf, read, buf.length - read, from + read);
      if (n <= 0) break;
      read += n;
    }
    return { bytes: buf.subarray(0, read), size: st.size, mtimeMs: st.mtimeMs, dev: st.dev, ino: st.ino };
  }

  private readBytes(
    file: string,
    allowedRoots: readonly string[],
    limit: number,
    opts: { whole?: boolean; start?: number; label?: string; allowSymlink?: boolean } = {},
  ) {
    const opened = this.openConfinedRead(file, allowedRoots, opts);
    try {
      return this.readFromFd(opened.fd, opened.stat, limit, opts.whole ?? false, opts.start ?? 0);
    } finally {
      closeSync(opened.fd);
    }
  }

  /**
   * Lists a directory inside `allowedRoots` without TOCTOU symlink-escape races:
   * on Linux opens the directory with `O_RDONLY | O_DIRECTORY | O_NOFOLLOW`, verifies the open
   * descriptor via `/proc/self/fd/<fd>`, and enumerates and `lstat`s entries through that exact fd.
   */
  private listConfinedDir(
    dir: string,
    allowedRoots: readonly string[],
    limit: number,
    label: string,
  ): { entries: Array<{ name: string; type: SandboxEntry["type"]; size: number; mtimeMs: number }>; truncated: boolean } {
    const realRoots = canonicalRoots(allowedRoots);
    if (realRoots.length === 0) throw new SandboxError(`Directory not found: ${label}`);

    if (process.platform === "linux") {
      const nofollow = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
      const oDirectory = (constants as { O_DIRECTORY?: number }).O_DIRECTORY ?? 0;
      const dirFlags = constants.O_RDONLY | oDirectory | nofollow;

      let dirFd: number;
      try {
        dirFd = openSync(dir, dirFlags);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") throw new SandboxError(`Directory not found: ${label}`);
        if (code === "ELOOP" || code === "ENOTDIR") {
          // On Linux, `open(symlink, O_DIRECTORY | O_NOFOLLOW)` yields `ENOTDIR` (or `ELOOP`).
          const linkStat = safeLstat(dir);
          if (!linkStat) throw new SandboxError(code === "ENOTDIR" ? `Not a directory: ${label}` : `Directory not found: ${label}`);
          if (!linkStat.isSymbolicLink()) throw new SandboxError(`Not a directory: ${label}`);
          let resolved: string;
          try {
            resolved = realpathSync(dir);
          } catch (realErr) {
            const realCode = (realErr as NodeJS.ErrnoException).code;
            if (realCode === "ENOENT") throw new SandboxError("Path contains a dangling link.");
            if (realCode === "ELOOP") throw new SandboxError("Directory escapes the sandbox workspace through a link.");
            throw realErr;
          }
          assertConfinedPath(resolved, realRoots, "Directory escapes the sandbox workspace through a link.");
          try {
            dirFd = openSync(resolved, dirFlags);
          } catch (retryErr) {
            const retryCode = (retryErr as NodeJS.ErrnoException).code;
            if (retryCode === "ENOENT") throw new SandboxError(`Directory not found: ${label}`);
            if (retryCode === "ELOOP") throw new SandboxError("Directory escapes the sandbox workspace through a link.");
            if (retryCode === "ENOTDIR") throw new SandboxError(`Not a directory: ${label}`);
            throw retryErr;
          }
        } else {
          throw err;
        }
      }

      try {
        const st = fstatSync(dirFd);
        if (!st.isDirectory()) throw new SandboxError(`Not a directory: ${label}`);
        this.verifyLinuxFd(dirFd, st, realRoots, "dir");
        const fdDir = `/proc/self/fd/${dirFd}`;
        const dirents = readdirSync(fdDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        const entries: Array<{ name: string; type: SandboxEntry["type"]; size: number; mtimeMs: number }> = [];
        for (const entry of dirents.slice(0, limit)) {
          const info = lstatSync(`${fdDir}/${entry.name}`, { throwIfNoEntry: false });
          if (!info) continue;
          const type: SandboxEntry["type"] = info.isFile() ? "file" : info.isDirectory() ? "dir" : info.isSymbolicLink() ? "symlink" : "other";
          entries.push({ name: entry.name, type, size: type === "file" ? info.size : 0, mtimeMs: info.mtimeMs });
        }
        return { entries, truncated: dirents.length > limit };
      } finally {
        closeSync(dirFd);
      }
    }

    const st = statSync(dir, { throwIfNoEntry: false });
    if (!st) throw new SandboxError(`Directory not found: ${label}`);
    if (!st.isDirectory()) throw new SandboxError(`Not a directory: ${label}`);
    const realDir = realpathSync(dir);
    assertConfinedPath(realDir, realRoots, "Directory escapes the sandbox workspace through a link.");
    const names = readdirSync(realDir).sort();
    const postReal = realpathSync(dir);
    assertConfinedPath(postReal, realRoots, "Directory escapes the sandbox workspace through a link.");
    if (postReal !== realDir) throw new SandboxError("Directory changed before it could be listed.");
    const entries: Array<{ name: string; type: SandboxEntry["type"]; size: number; mtimeMs: number }> = [];
    for (const name of names.slice(0, limit)) {
      const info = lstatSync(path.join(realDir, name), { throwIfNoEntry: false });
      if (!info) continue;
      const type: SandboxEntry["type"] = info.isFile() ? "file" : info.isDirectory() ? "dir" : info.isSymbolicLink() ? "symlink" : "other";
      entries.push({ name, type, size: type === "file" ? info.size : 0, mtimeMs: info.mtimeMs });
    }
    return { entries, truncated: names.length > limit };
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
    if (member && !existingDir) this.assertQuota(root, 4096 + Math.max(bytes.byteLength, 4096));
    // A command (an owner's long-running job) may swap `.inbox` for a link meanwhile: the directory is opened without
    // following one and the file is created through that descriptor, never through the path again (W0-1 N2).
    let inbox: WriteDir;
    try {
      inbox = this.openWriteDir(root, dir, true);
    } catch (err) {
      if (err instanceof SandboxError) throw new SandboxError("Invalid inbox directory.");
      throw err;
    }
    try {
      const original = sanitizeUploadName(filename);
      const ext = path.extname(original);
      const stem = original.slice(0, original.length - ext.length);
      for (let n = 0; n < 100; n++) {
        const name = n === 0 ? original : `${stem}-${n}${ext}`;
        const rel = `${SANDBOX_INBOX_DIR}/${name}`;
        resolveSandboxPath(root, rel);
        const current = lstatSync(inbox.at(name), { throwIfNoEntry: false });
        if (current) {
          if (current.isFile() && current.nlink === 1 && current.size === bytes.byteLength
            && Buffer.compare(this.readBytes(path.join(inbox.real, name), [root], SANDBOX_INBOX_MAX_BYTES, { label: rel, allowSymlink: false }).bytes, bytes) === 0) return rel;
          continue;
        }
        if (member && existingDir) this.assertQuota(root, Math.max(bytes.byteLength, 4096));
        try {
          this.createIn(inbox, name, bytes, 0o600);
          return rel;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        }
      }
      throw new SandboxError("Too many uploads with the same name.");
    } finally {
      inbox.close();
    }
  }

  readFile(relPath: string, maxBytes = SANDBOX_MAX_READ_BYTES, actor?: SandboxActor) {
    const root = this.prepare(actor, { readOnly: true });
    const { file, display, base } = this.target(root, relPath, this.mount(actor));
    const limit = clamp(maxBytes, 1, SANDBOX_MAX_OUTPUT_LIMIT);
    const { bytes, size } = this.readBytes(file, [base], limit, { label: relPath, allowSymlink: true });
    const truncated = size > limit;
    // A file longer than the limit: the limit may have cut a protected value in two, which redaction cannot match.
    const text = bytes.toString("utf8");
    return { path: display, content: truncated ? this.clean(cutEnd(text, this.opts.privacy)) + TRUNCATED : this.clean(text), size, truncated };
  }

  /**
   * A part of a text file (`sandbox_read_file`): `length` bytes from `offset`, or the last `tail` bytes, so that a
   * file longer than one result (an append-only log, a collected list) is read whole page by page or from its end.
   * The edges are moved to whole UTF-8 characters, and an edge that would cut a registered protected value in two is
   * moved so that the value is read whole and masked; nothing of the file is skipped. `nextOffset` is where the next page starts, or null at the end of the file.
   */
  readRange(relPath: string, range: { offset?: number; length?: number; tail?: number }, actor?: SandboxActor,
    resume?: (file: string, identity: string, size: number) => { offset: number; reason?: string; save(next: number): void }) {
    const root = this.prepare(actor, { readOnly: true });
    const { file, display, base } = this.target(root, relPath, this.mount(actor));
    const opened = this.openConfinedRead(file, [base], { label: relPath, allowSymlink: true });
    try {
      const { size, dev, ino } = opened.stat;
      const cursor = resume?.(path.relative(realpathSync(root), opened.realPath), `${dev}:${ino}`, size);
      const length = clamp(range.tail ?? range.length ?? SANDBOX_READ_PAGE_BYTES, 1, SANDBOX_MAX_READ_BYTES);
      const asked = cursor?.offset ?? (range.tail !== undefined ? Math.max(0, size - length) : clamp(range.offset ?? 0, 0, size));
      // Around the page, enough of the file to see a protected value that one of its edges would cut, and to finish a
      // character the page would cut in two (four bytes at most).
      const privacy = this.opts.privacy;
      const margin = privacy?.size ? READ_SECRET_MARGIN_BYTES : Math.min(4 * longestSecret(), READ_SECRET_MARGIN_BYTES);
      const from = Math.max(0, asked - margin - 4);
      const read = this.readFromFd(opened.fd, opened.stat, asked - from + length + 4 + margin, false, from);
      const after = fstatSync(opened.fd);
      if (after.size < size || from + read.bytes.length < Math.min(size, asked + length)) {
        throw new SandboxError(cursor ? "File changed during the read. Retry to resume." : "File changed before it could be read.");
      }
      const now = size;
      const all = read.bytes;
      const isTail = (b: number | undefined) => b !== undefined && (b & 0xc0) === 0x80;
      // Positions in `all`. Whole characters only: a page never starts in the middle of one.
      let s = asked - from;
      for (let n = 0; s > 0 && n < 4 && s < all.length && isTail(all[s]); n++) s++;
      let e = Math.min(all.length, s + length);
      if (from + e < now) {
        // A broken last character is left for the next page, unless it is the only one (a page is never empty).
        let at = e;
        while (at > s && isTail(all[at])) at--;
        if (at > s) e = at;
        else {
          e = s + 1;
          while (e < all.length && isTail(all[e])) e++;
        }
        // A page that does not reach the end of the file ends after its last whole line, so that the next one starts
        // on a line and nothing between them is lost.
        const newline = all.subarray(s, e).lastIndexOf(0x0a);
        if (newline > 0) e = s + newline + 1;
      }
      // An edge that would cut a protected value in two moves to the value's start (or, when the page holds nothing
      // else, past its end): the value is always read whole, so redaction masks it, and nothing of the file is lost.
      if (margin > 0) {
        let ws = 0;
        while (ws < s && isTail(all[ws])) ws++;
        const text = all.subarray(ws).toString("utf8");
        const charAt = (b: number) => all.subarray(ws, b).toString("utf8").length;
        const byteAt = (c: number) => ws + Buffer.byteLength(text.slice(0, c));
        // (Only where characters and bytes line up: a file with invalid UTF-8 there keeps its edges.)
        const exact = (c: number) => all.subarray(ws, byteAt(c)).toString("utf8") === text.slice(0, c);
        const around = (at: number) => protectedAround(text, charAt(at), privacy);
        const cutStart = s > 0 ? around(s) : null;
        if (cutStart && exact(cutStart.from)) s = byteAt(cutStart.from);
        const cutEnd = from + e < now ? around(e) : null;
        if (cutEnd && exact(cutEnd.to)) e = byteAt(cutEnd.from) > s ? byteAt(cutEnd.from) : byteAt(cutEnd.to);
        // The lookahead can reach an unfinished value at EOF even when this page would end inside it.
        if (cursor && from + all.length === now) {
          const held = text.slice(settled(text, privacy).length);
          e = Math.max(s, Math.min(e, all.length - Buffer.byteLength(held)));
        }
      }
      const bytes = all.subarray(s, e);
      const start = from + s;
      const stop = from + e;
      const content = this.clean(bytes.toString("utf8"));
      cursor?.save(stop);
      return {
        path: display,
        content,
        ...(cursor && { cursorStart: start, cursorNext: stop, unchanged: start === stop,
          ...(cursor.reason && { cursorReset: true, reason: cursor.reason }) }),
        size: now,
        offset: start,
        bytes: bytes.length,
        nextOffset: stop < now ? stop : null,
        // The page is not the whole file.
        truncated: start > 0 || stop < now,
      };
    } finally {
      closeSync(opened.fd);
    }
  }

  /**
   * A script the owner's own work wrote and ran, for a skill draft (SK-3): a regular, singly linked UTF-8 file inside
   * the owner workspace, at most `maxBytes`. Read as it is (the caller screens it and refuses anything redaction
   * would change). Null when it is missing, too large, not text or not a plain file; protected and escaping paths throw.
   * `mtimeMs` is the modification time of the descriptor that was read, so the caller can tell whether the file
   * changed after the run it vouches for.
   */
  readOwnerScript(relPath: string, maxBytes: number): { path: string; content: string; mtimeMs: number } | null {
    const { file, display, base } = this.target(this.root, relPath);
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info?.isFile() || info.nlink !== 1 || info.size > maxBytes) return null;
    const { bytes, size, mtimeMs } = this.readBytes(file, [base], maxBytes, { label: relPath, allowSymlink: false });
    if (size > maxBytes) return null;
    try {
      const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      return content.includes("\0") ? null : { path: display, content, mtimeMs };
    } catch {
      return null;
    }
  }

  /**
   * A workspace file to deliver to the conversation (at most 10 MiB). UTF-8
   * text is redacted before it leaves; binary files (images, audio, PDF, …) are
   * returned as they are.
   */
  readArtifact(relPath: string, actor?: SandboxActor): { name: string; bytes: Uint8Array; text: boolean } {
    const root = this.prepare(actor, { readOnly: true });
    const { file, base } = this.target(root, relPath, this.mount(actor));
    return this.artifactAt(file, [base], this.memberId(actor) === null ? OWNER_ARTIFACT_BYTES : MAX_ARTIFACT_BYTES, relPath);
  }

  private artifactAt(file: string, allowedRoots: readonly string[], cap: number, label = file): { name: string; bytes: Uint8Array; text: boolean } {
    const limit = `at most ${cap / MIB} MiB`;
    const { bytes, size } = this.readBytes(file, allowedRoots, cap, { whole: true, label, allowSymlink: true });
    if (size > cap) throw new SandboxError(`File is too large (${limit}).`);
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
    if (scrubbed.byteLength > cap) throw new SandboxError(`The redacted file is too large (${limit}).`);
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
    const { file, base } = this.target(root, relPath, mount);
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new SandboxError("Editing requires a regular file.");
    const { bytes, size } = this.readBytes(file, [base], SANDBOX_MAX_WRITE_BYTES, { label: relPath, allowSymlink: false });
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
    const { file, display, base } = this.target(root, relPath, mount);
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new SandboxError(`Not a regular file: ${relPath}`);
    if (member) {
      let added = Math.max(bytes, 4096) - (existing ? Math.max(existing.size, 4096) : 0);
      for (let parent = path.dirname(file); !existsSync(parent); parent = path.dirname(parent)) added += 4096;
      this.assertQuota(root, added);
    }
    // The parent is created and opened one segment at a time without following a link, and the file is written and
    // renamed through its descriptor: a command that swaps a segment for a link meanwhile cannot lead it out (W0-1 N2).
    const parent = this.openWriteDir(base, path.dirname(file), true);
    const name = path.basename(file);
    const tmp = `.sandbox-write-${randomUUID()}`;
    try {
      const current = lstatSync(parent.at(name), { throwIfNoEntry: false });
      if (current && (!current.isFile() || current.nlink !== 1)) throw new SandboxError(`Not a regular file: ${relPath}`);
      try {
        this.createIn(parent, tmp, content, current ? current.mode & 0o777 : existing ? existing.mode & 0o777 : 0o600);
        renameSync(parent.at(tmp), parent.at(name));
      } finally {
        rmSync(parent.at(tmp), { force: true });
      }
    } finally {
      parent.close();
    }
    return { path: display, bytes };
  }

  /**
   * Opens `dir` (inside `base`) to create files in it without following a link on the way (W0-1 N2). On Linux the walk
   * starts at the real `base` and opens one segment at a time with `O_DIRECTORY | O_NOFOLLOW` through the descriptor
   * of its parent (`/proc/self/fd/<fd>/<name>`), creating a missing one when `create`; the final descriptor is checked
   * through `/proc/self/fd` and files are created through it. A segment swapped for a link fails the walk instead of
   * leading it out of the workspace. Elsewhere (no `O_NOFOLLOW`, no `/proc`) the real path is compared before and
   * after, which is the best that host offers; the sandbox runs commands only on Linux.
   */
  private openWriteDir(base: string, dir: string, create: boolean): WriteDir {
    const absBase = path.resolve(base);
    const rel = path.relative(absBase, path.resolve(dir));
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new SandboxError("Path escapes the sandbox workspace.");
    if (rel && hasProtectedSegment(rel)) throw new SandboxError(`Path is protected: ${rel}`);
    const realBase = realpathSync(absBase);
    const expected = rel ? path.join(realBase, rel) : realBase;
    const escaped = () => new SandboxError("Directory escapes the sandbox workspace through a link.");
    if (process.platform !== "linux") {
      if (create && rel) mkdirSync(dir, { recursive: true, mode: 0o700 });
      const check = (): void => {
        const info = lstatSync(dir, { throwIfNoEntry: false });
        if (!info) throw new SandboxError("Directory not found.");
        if (info.isSymbolicLink() || !info.isDirectory()) throw escaped();
        if (realpathSync(dir) !== expected) throw escaped();
      };
      check();
      return { real: expected, at: (name) => path.join(expected, name), verify: check, close() {} };
    }
    const nofollow = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
    const directory = (constants as { O_DIRECTORY?: number }).O_DIRECTORY ?? 0;
    const flags = constants.O_RDONLY | directory | nofollow;
    let fd = openSync(realBase, flags);
    try {
      for (const segment of rel ? rel.split(path.sep) : []) {
        const next = `/proc/self/fd/${fd}/${segment}`;
        if (create) {
          try {
            mkdirSync(next, { mode: 0o700 });
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
          }
        }
        let opened: number;
        try {
          opened = openSync(next, flags);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "ELOOP") throw escaped();
          // Not a link: a plain file in the way. Anything else that is not a directory is refused the same way.
          if (code === "ENOTDIR") throw lstatSync(next, { throwIfNoEntry: false })?.isSymbolicLink() ? escaped() : new SandboxError(`Not a directory: ${segment}`);
          if (code === "ENOENT") throw new SandboxError("Directory not found.");
          throw err;
        }
        closeSync(fd);
        fd = opened;
      }
      const st = fstatSync(fd);
      if (!st.isDirectory()) throw escaped();
      const verified = this.verifyLinuxFd(fd, st, [realBase], "dir");
      if (verified.fdPath !== expected) throw new SandboxError("Directory changed before it could be written.");
      const held = fd;
      return {
        real: expected,
        at: (name) => `/proc/self/fd/${held}/${name}`,
        verify: () => {
          const now = fstatSync(held);
          if (this.verifyLinuxFd(held, now, [realBase], "dir").fdPath !== expected) throw new SandboxError("Directory changed before it could be written.");
        },
        close: () => closeSync(held),
      };
    } catch (err) {
      closeSync(fd);
      throw err;
    }
  }

  /**
   * Creates `name` in a directory opened by `openWriteDir` (`O_CREAT | O_EXCL | O_NOFOLLOW`: never an existing entry,
   * never through a link) and writes `content`. On Linux the new file's descriptor is checked through `/proc/self/fd`
   * before a byte is written; a file that fails a check is removed again.
   */
  private createIn(dir: WriteDir, name: string, content: Uint8Array | string, mode: number): void {
    const nofollow = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
    const target = dir.at(name);
    const fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | nofollow, mode);
    let written = false;
    try {
      if (process.platform === "linux") {
        let fdPath: string;
        try {
          fdPath = readlinkSync(`/proc/self/fd/${fd}`);
        } catch {
          throw new SandboxError("Cannot verify open file descriptor.");
        }
        if (fdPath !== path.join(dir.real, name)) throw new SandboxError("Path escapes the sandbox workspace through a link.");
      } else {
        dir.verify();
      }
      const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
      for (let off = 0; off < buf.byteLength;) {
        const wrote = writeSync(fd, buf, off, buf.byteLength - off);
        if (wrote <= 0) throw new SandboxError("The file could not be written.");
        off += wrote;
      }
      written = true;
    } finally {
      closeSync(fd);
      if (!written) rmSync(target, { force: true });
    }
  }

  listFiles(relPath = ".", maxEntries = SANDBOX_MAX_LIST_ENTRIES, actor?: SandboxActor): { path: string; entries: SandboxEntry[]; truncated: boolean } {
    const root = this.prepare(actor, { readOnly: true });
    const { file: dir, display, base } = this.target(root, relPath, this.mount(actor));
    const limit = clamp(maxEntries, 1, 1000);
    const { entries, truncated } = this.listConfinedDir(dir, [base], limit, relPath);
    return {
      path: display,
      entries: entries.map(({ name, type, size }) => ({ name, type, size })),
      truncated,
    };
  }

  /** Where the console's file view starts: the owner workspace, or the whole sandbox tree (members' workspaces, toolbox). */
  private viewRoot(area: SandboxViewArea): string {
    return area === "owner" ? this.root : this.base;
  }

  /**
   * The console's read-only view (SB-9): a directory of the sandbox tree, newest first within directories-then-files.
   * It works while a command runs and while the sandbox is off, creates nothing, and never follows a link out of the
   * tree (`resolveSandboxPath`). A tree that does not exist yet is an empty one.
   */
  browse(area: SandboxViewArea, relPath = ".", maxEntries = SANDBOX_VIEW_MAX_ENTRIES): { path: string; entries: SandboxViewEntry[]; truncated: boolean } {
    const root = this.viewRoot(area);
    const dir = resolveSandboxPath(root, relPath);
    const display = path.relative(root, dir).split(path.sep).join("/") || ".";
    if (display === "." && !lstatSync(dir, { throwIfNoEntry: false })) {
      return { path: display, entries: [], truncated: false };
    }
    const limit = clamp(maxEntries, 1, SANDBOX_VIEW_MAX_ENTRIES);
    const listed = this.listConfinedDir(dir, [root], limit, relPath);
    const entries: SandboxViewEntry[] = [];
    for (const item of listed.entries) {
      if (PROTECTED_FILE.test(item.name)) continue;
      const shown = this.clean(item.name);
      entries.push({
        name: shown,
        ...(shown !== item.name ? { masked: true as const } : {}),
        type: item.type,
        size: item.size,
        mtimeMs: Math.round(item.mtimeMs),
      });
    }
    return { path: display, entries, truncated: listed.truncated };
  }

  /** The start of a file as redacted text for the console, or `binary` when it is not text. */
  peek(area: SandboxViewArea, relPath: string, maxBytes = SANDBOX_VIEW_MAX_BYTES): { path: string; content: string; size: number; truncated: boolean; binary: boolean; mtimeMs: number } {
    const root = this.viewRoot(area);
    const file = resolveSandboxPath(root, relPath);
    const limit = clamp(maxBytes, 1, SANDBOX_VIEW_MAX_BYTES);
    const { bytes, size, mtimeMs } = this.readBytes(file, [root], limit, { label: relPath, allowSymlink: true });
    const display = path.relative(root, file).split(path.sep).join("/");
    const binary = bytes.includes(0);
    const truncated = size > limit;
    return { path: display, content: binary ? "" : truncated ? this.clean(cutEnd(bytes.toString("utf8"), this.opts.privacy)) + TRUNCATED : this.clean(bytes.toString("utf8")), size, truncated, binary, mtimeMs: Math.round(mtimeMs) };
  }

  /** A whole file for download from the console: text is redacted as when it is sent to a chat, other bytes are as they are. */
  fetchFile(area: SandboxViewArea, relPath: string): { name: string; bytes: Uint8Array; text: boolean } {
    const root = this.viewRoot(area);
    const file = resolveSandboxPath(root, relPath);
    return this.artifactAt(file, [root], OWNER_ARTIFACT_BYTES, relPath);
  }

  /** Resets the owner workspace even when execution is disabled. */
  resetWorkspace(): void {
    if (this.running.has(this.root) || this.startingJobs || this.jobProcs.size || this.snapshots.busy) throw new SandboxError("The owner sandbox workspace has a running command or snapshot operation.");
    this.ensureLayout();
    rmSync(this.root, { recursive: true, force: true });
    this.ensureRoot();
  }

  private assertQuota(root: string, delta = 0): void {
    // shortcut: checks between operations and a per-file shell limit, use a dedicated filesystem quota for a hard live cap.
    const { diskMiB, diskBytes } = this.memberQuotas();
    const over = () => new SandboxError(`Sandbox disk quota exceeded (${diskMiB} MiB per workspace).`);
    // The runtime reads a directory as a whole, and a directory keeps its size after its entries are removed. So a
    // directory's own size counts towards the quota (which bounds what all of them together cost to read), and one
    // too large to read is refused by name without being opened.
    const tooLarge = (dir: string) => new SandboxError(
      `Sandbox disk quota exceeded: the directory "${path.relative(root, dir) || "."}" holds or has held too many entries and has to be removed by the operator.`);
    const rootSize = lstatSync(root).size;
    if (rootSize > CHANGES_DIR_MAX_BYTES) throw tooLarge(root);
    let bytes = delta + Math.max(rootSize, 4096) - 4096;
    const pending = [root];
    while (pending.length) {
      const dir = opendirSync(pending.pop()!);
      try {
        for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
          const file = path.join(dir.path, entry.name);
          const stat = lstatSync(file);
          bytes += Math.max(stat.isFile() || stat.isDirectory() ? stat.size : 0, 4096);
          if (bytes > diskBytes) throw over();
          if (stat.isDirectory()) {
            if (stat.size > CHANGES_DIR_MAX_BYTES) throw tooLarge(file);
            pending.push(file);
          }
        }
      } finally {
        dir.closeSync();
      }
    }
  }
}
