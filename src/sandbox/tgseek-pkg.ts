/**
 * `tgseek-pkg`: Debian packages without root (roadmap TB-2, D7).
 *
 * The sandbox is an ordinary user's machine: the image has no root and a read-only root file system, so
 * `apt` cannot install anything. This helper resolves a package and its dependencies from the Debian
 * archive, verifies the archive's signatures and hashes the way `apt` does, and unpacks the files into the
 * toolbox (`<DATA_DIR>/sandbox/toolbox`), which is on `PATH`, `LD_LIBRARY_PATH`, `FONTCONFIG_PATH` and
 * `XDG_DATA_DIRS`. No maintainer script ever runs and no file keeps a setuid or setgid bit; what a package
 * needs from a real installation is named in a warning on the spot instead of failing later.
 *
 * The file is self-contained on purpose: the service embeds its text, writes it into the toolbox and the
 * sandbox runs it with `bun`. It imports nothing but Node built-ins, and nothing of tgseek. The service's
 * `ToolboxManager` (`toolbox.ts`) imports the same module for the manifest and the removal logic.
 *
 * Environment (all optional): `TGSEEK_TOOLBOX`, `TGSEEK_TOOLBOX_MAX_BYTES` (the cap), `TGSEEK_DEB_MIRROR`,
 * `TGSEEK_DEB_SUITES`, `TGSEEK_DEB_COMPONENTS`, `TGSEEK_DEB_ARCH`, `TGSEEK_DEB_KEYRING`,
 * `TGSEEK_DEB_CACHE`, `TGSEEK_DEB_STATUS`; `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` route the downloads.
 */
import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync, closeSync, constants, copyFileSync, createWriteStream, existsSync, fstatSync, lstatSync, mkdirSync, opendirSync, openSync,
  readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmdirSync, rmSync, statSync,
  symlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { dlopen } from "bun:ffi";
import path from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

// ---------------------------------------------------------------------------------------------
// Manifest (TB-3): what is installed in the toolbox, whoever installed it

export const MANIFEST_FILE = "manifest.json";
export const DEB_STATE_FILE = "deb/installed.json";
export const DEFAULT_TOOLBOX_MAX_BYTES = 10 * 1024 ** 3;
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
/** Removed tools remembered so that one can be installed again from its recorded command. */
export const MANIFEST_HISTORY_MAX = 50;

export type ToolKind = "deb" | "npm" | "uv" | "binary" | "browser" | "other";

export interface ManifestEntry {
  id: string;
  name: string;
  version: string;
  kind: ToolKind;
  /** Where it came from: an archive and suite, a registry, a URL; empty when unknown. */
  source: string;
  /** The command that installs it again; empty when unknown (found by a scan). */
  installCmd: string;
  /** Files and directories, relative to the toolbox (every file for a Debian package). */
  paths: string[];
  sizeBytes: number;
  installedAt: string;
  lastUsedAt: string | null;
  /** Commands the tool adds to `PATH` (bounded). */
  bins?: string[];
  /** A Debian package installed only because another one needs it. */
  auto?: boolean;
}

export interface RemovedEntry {
  id: string;
  name: string;
  version: string;
  kind: ToolKind;
  installCmd: string;
  removedAt: string;
}

export interface Manifest {
  version: 1;
  updatedAt: string;
  entries: ManifestEntry[];
  history: RemovedEntry[];
}

export interface DebState {
  [name: string]: { version: string; arch: string; depends: string[]; explicit: boolean; installedAt: string };
}

const KINDS: readonly ToolKind[] = ["deb", "npm", "uv", "binary", "browser", "other"];

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/** Keeps what a hand-edited or older manifest still says correctly; the rest is dropped, never trusted. */
export function normalizeManifest(raw: unknown): Manifest {
  const empty: Manifest = { version: 1, updatedAt: new Date(0).toISOString(), entries: [], history: [] };
  if (!raw || typeof raw !== "object") return empty;
  const source = raw as Record<string, unknown>;
  const entries: ManifestEntry[] = [];
  for (const item of Array.isArray(source.entries) ? source.entries : []) {
    if (!item || typeof item !== "object") continue;
    const e = item as Record<string, unknown>;
    const kind = KINDS.includes(e.kind as ToolKind) ? (e.kind as ToolKind) : null;
    const id = str(e.id);
    if (!kind || !id || !str(e.name)) continue;
    entries.push({
      id, name: str(e.name), version: str(e.version), kind, source: str(e.source), installCmd: str(e.installCmd),
      paths: Array.isArray(e.paths) ? e.paths.filter((p): p is string => typeof p === "string") : [],
      sizeBytes: typeof e.sizeBytes === "number" && Number.isFinite(e.sizeBytes) && e.sizeBytes >= 0 ? Math.floor(e.sizeBytes) : 0,
      installedAt: str(e.installedAt, empty.updatedAt),
      lastUsedAt: typeof e.lastUsedAt === "string" ? e.lastUsedAt : null,
      ...(Array.isArray(e.bins) ? { bins: e.bins.filter((b): b is string => typeof b === "string").slice(0, 40) } : {}),
      ...(e.auto === true ? { auto: true } : {}),
    });
  }
  const history: RemovedEntry[] = [];
  for (const item of Array.isArray(source.history) ? source.history : []) {
    if (!item || typeof item !== "object") continue;
    const h = item as Record<string, unknown>;
    const kind = KINDS.includes(h.kind as ToolKind) ? (h.kind as ToolKind) : null;
    if (!kind || !str(h.id) || !str(h.name)) continue;
    history.push({ id: str(h.id), name: str(h.name), version: str(h.version), kind, installCmd: str(h.installCmd), removedAt: str(h.removedAt, empty.updatedAt) });
  }
  return { version: 1, updatedAt: str(source.updatedAt, empty.updatedAt), entries, history: history.slice(-MANIFEST_HISTORY_MAX) };
}

export function readManifest(toolbox: string): Manifest {
  try {
    return normalizeManifest(JSON.parse(readFileSync(path.join(toolbox, MANIFEST_FILE), "utf8")));
  } catch {
    return normalizeManifest(null);
  }
}

function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(value)}\n`, { flag: "wx", mode: 0o644, flush: true });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function writeManifest(toolbox: string, manifest: Manifest): void {
  writeJsonAtomic(path.join(toolbox, MANIFEST_FILE), {
    ...manifest, version: 1, updatedAt: new Date().toISOString(), history: manifest.history.slice(-MANIFEST_HISTORY_MAX),
  });
}

export function readDebState(toolbox: string): DebState {
  try {
    const raw = JSON.parse(readFileSync(path.join(toolbox, DEB_STATE_FILE), "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const state: DebState = {};
    for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const v = value as Record<string, unknown>;
      state[name] = {
        version: str(v.version), arch: str(v.arch), depends: Array.isArray(v.depends) ? v.depends.filter((d): d is string => typeof d === "string") : [],
        explicit: v.explicit !== false, installedAt: str(v.installedAt),
      };
    }
    return state;
  } catch {
    return {};
  }
}

export function writeDebState(toolbox: string, state: DebState): void {
  writeJsonAtomic(path.join(toolbox, DEB_STATE_FILE), state);
}

// ---------------------------------------------------------------------------------------------
// Sizes and the cap (TB-4)

export function formatBytes(bytes: number): string {
  if (bytes >= GIB) return `${(bytes / GIB).toFixed(2)} GiB`;
  if (bytes >= MIB) return `${(bytes / MIB).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} B`;
}

/** Bytes of regular files under `root` (hard links counted once; symbolic links never followed). */
export function treeSize(root: string): number {
  let total = 0;
  const links = new Set<string>();
  const pending = [root];
  while (pending.length) {
    const dir = pending.pop()!;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        pending.push(file);
      } else if (entry.isFile()) {
        try {
          const st = lstatSync(file);
          if (st.nlink > 1) {
            const key = `${st.dev}:${st.ino}`;
            if (links.has(key)) continue;
            links.add(key);
          }
          total += st.size;
        } catch { /* gone meanwhile */ }
      }
    }
  }
  return total;
}

function when(entry: ManifestEntry): number {
  const time = Date.parse(entry.lastUsedAt ?? entry.installedAt);
  return Number.isFinite(time) ? time : 0;
}

/** The tools to look at first when room is needed: the biggest, and those unused the longest. */
export function rankTools(entries: readonly ManifestEntry[], limit = 5): { largest: ManifestEntry[]; leastUsed: ManifestEntry[] } {
  const largest = [...entries].sort((a, b) => b.sizeBytes - a.sizeBytes || a.name.localeCompare(b.name)).slice(0, limit);
  const leastUsed = [...entries].sort((a, b) => when(a) - when(b) || b.sizeBytes - a.sizeBytes).slice(0, limit);
  return { largest, leastUsed };
}

function toolLine(e: ManifestEntry): string {
  const used = e.lastUsedAt ? `last used ${e.lastUsedAt.slice(0, 10)}` : "never used";
  return `  - ${e.name}${e.version ? ` ${e.version}` : ""} (${e.kind}, ${formatBytes(e.sizeBytes)}, ${used})`;
}

/** Why an installation is refused, and what could be removed instead. Nothing is ever removed by itself. */
export function capRefusal(opts: { total: number; need: number; cap: number; entries: readonly ManifestEntry[] }): string {
  const { largest, leastUsed } = rankTools(opts.entries);
  const lines = [
    `The toolbox would pass its size cap: it holds ${formatBytes(opts.total)} now, this installation needs about ${formatBytes(opts.need)}, and the cap is ${formatBytes(opts.cap)}.`,
  ];
  if (largest.length) lines.push("Largest tools:", ...largest.map(toolLine));
  if (leastUsed.length) lines.push("Least recently used tools:", ...leastUsed.map(toolLine));
  lines.push(
    "Nothing was installed and nothing was removed. Remove tools you no longer need (`tgseek-pkg remove <name>` for Debian packages, `npm uninstall -g`, `uv tool uninstall`, or delete files in the toolbox), or raise the cap under System & Security → General → Assistant sandbox in the Web Admin Console.",
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------
// Debian metadata

/** dpkg's ordering of version strings (`epoch:upstream-revision`). */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    let epoch = 0;
    let rest = v;
    const colon = v.indexOf(":");
    if (colon > 0) {
      epoch = Number.parseInt(v.slice(0, colon), 10) || 0;
      rest = v.slice(colon + 1);
    }
    const dash = rest.lastIndexOf("-");
    return dash >= 0 ? { epoch, upstream: rest.slice(0, dash), revision: rest.slice(dash + 1) } : { epoch, upstream: rest, revision: "" };
  };
  const weight = (c: string | undefined): number => {
    if (c === undefined) return 0;
    if (c === "~") return -1;
    if (/[A-Za-z]/.test(c)) return c.charCodeAt(0);
    return c.charCodeAt(0) + 256;
  };
  const part = (x: string, y: string): number => {
    let i = 0;
    let j = 0;
    while (i < x.length || j < y.length) {
      let diff = 0;
      while ((i < x.length && !/\d/.test(x[i]!)) || (j < y.length && !/\d/.test(y[j]!))) {
        const wx = i < x.length && !/\d/.test(x[i]!) ? weight(x[i]) : 0;
        const wy = j < y.length && !/\d/.test(y[j]!) ? weight(y[j]) : 0;
        if (wx !== wy) return wx < wy ? -1 : 1;
        if (i < x.length && !/\d/.test(x[i]!)) i++;
        if (j < y.length && !/\d/.test(y[j]!)) j++;
      }
      let nx = "";
      let ny = "";
      while (i < x.length && /\d/.test(x[i]!)) nx += x[i++];
      while (j < y.length && /\d/.test(y[j]!)) ny += y[j++];
      diff = Number(nx || "0") - Number(ny || "0");
      if (diff !== 0) return diff < 0 ? -1 : 1;
    }
    return 0;
  };
  const va = split(a);
  const vb = split(b);
  if (va.epoch !== vb.epoch) return va.epoch < vb.epoch ? -1 : 1;
  return part(va.upstream, vb.upstream) || part(va.revision, vb.revision);
}

export interface Dep { name: string; op?: string; version?: string }

const DEP_RE = /^\s*([a-z0-9][a-z0-9+.-]*)(?::[a-z0-9-]+)?\s*(?:\(\s*(<<|<=|=|>=|>>|<|>)\s*([^)\s]+)\s*\))?\s*(?:\[([^\]]*)\])?\s*(?:<[^>]*>\s*)*$/;

/** `Depends:` as groups of alternatives; an alternative restricted to other architectures is dropped. */
export function parseDepends(field: string | undefined, arch: string): Dep[][] {
  const groups: Dep[][] = [];
  for (const rawGroup of (field ?? "").split(",")) {
    if (!rawGroup.trim()) continue;
    const alternatives: Dep[] = [];
    for (const rawAlt of rawGroup.split("|")) {
      const m = DEP_RE.exec(rawAlt);
      if (!m) continue;
      const restriction = m[4]?.trim();
      if (restriction) {
        const list = restriction.split(/\s+/);
        const negated = list.every((a) => a.startsWith("!"));
        const listed = list.some((a) => a.replace(/^!/, "") === arch || a.replace(/^!/, "") === "any" || a.replace(/^!/, "") === `linux-${arch}`);
        if (negated ? listed : !listed) continue;
      }
      alternatives.push({ name: m[1]!, ...(m[2] ? { op: m[2], version: m[3]! } : {}) });
    }
    if (alternatives.length) groups.push(alternatives);
  }
  return groups;
}

export function satisfies(version: string, op: string | undefined, wanted: string | undefined): boolean {
  if (!op || wanted === undefined) return true;
  const c = compareVersions(version, wanted);
  switch (op) {
    case "<<": case "<": return c < 0;
    case "<=": return c <= 0;
    case "=": return c === 0;
    case ">=": return c >= 0;
    case ">>": case ">": return c > 0;
    default: return false;
  }
}

/** The paragraphs of a Debian control-style file, each reduced to the fields in `keep`. */
export function parseParagraphs(text: string, keep: ReadonlySet<string>): Array<Record<string, string>> {
  const out: Array<Record<string, string>> = [];
  let pos = 0;
  while (pos < text.length) {
    let end = text.indexOf("\n\n", pos);
    if (end < 0) end = text.length;
    const block = text.slice(pos, end);
    pos = end + 2;
    if (!block.trim()) continue;
    const record: Record<string, string> = {};
    let current: string | null = null;
    for (const line of block.split("\n")) {
      if (line.startsWith(" ") || line.startsWith("\t")) {
        if (current) record[current] = `${record[current]}\n${line.trim()}`;
        continue;
      }
      const colon = line.indexOf(":");
      if (colon <= 0) {
        current = null;
        continue;
      }
      const field = line.slice(0, colon);
      current = keep.has(field) ? field : null;
      if (current) record[current] = line.slice(colon + 1).trim();
    }
    out.push(record);
  }
  return out;
}

export interface PackageInfo {
  name: string;
  version: string;
  arch: string;
  depends: string;
  provides: string;
  filename: string;
  size: number;
  sha256: string;
  installedSize: number;
  description: string;
  /** The archive and suite it came from. */
  source: string;
  /** The archive's base URL (a `Filename` is relative to it). */
  base: string;
}

const PACKAGE_FIELDS = new Set(["Package", "Version", "Architecture", "Depends", "Pre-Depends", "Provides", "Filename", "Size", "SHA256", "Installed-Size", "Description"]);

export function parsePackages(text: string, source: string, base: string): PackageInfo[] {
  const out: PackageInfo[] = [];
  for (const r of parseParagraphs(text, PACKAGE_FIELDS)) {
    if (!r.Package || !r.Version || !r.Filename || !r.SHA256) continue;
    const depends = [r["Pre-Depends"], r.Depends].filter(Boolean).join(", ");
    out.push({
      name: r.Package, version: r.Version, arch: r.Architecture ?? "all", depends, provides: r.Provides ?? "", filename: r.Filename,
      size: Number(r.Size) || 0, sha256: r.SHA256.toLowerCase(), installedSize: (Number(r["Installed-Size"]) || 0) * 1024,
      description: (r.Description ?? "").split("\n")[0] ?? "", source, base,
    });
  }
  return out;
}

export interface SystemPackage { version: string; provides: Array<{ name: string; version?: string }> }

/** The packages the image itself has installed (`/var/lib/dpkg/status`). */
export function readSystemPackages(statusFile: string): Map<string, SystemPackage> {
  const out = new Map<string, SystemPackage>();
  let text: string;
  try {
    text = readFileSync(statusFile, "utf8");
  } catch (err) {
    // Without it every system library would look missing and be unpacked into the toolbox: stop instead.
    throw new PkgError(`Cannot read the list of installed packages (${statusFile}): ${(err as Error).message}. tgseek-pkg needs it to leave out what the image already has.`);
  }
  for (const r of parseParagraphs(text, new Set(["Package", "Version", "Status", "Provides"]))) {
    if (!r.Package || !r.Version || !(r.Status ?? "").endsWith(" installed")) continue;
    const provides = (r.Provides ?? "").split(",").map((p) => p.trim()).filter(Boolean).map((p) => {
      const m = /^([a-z0-9][a-z0-9+.-]*)(?::[a-z0-9-]+)?\s*(?:\(\s*=\s*([^)\s]+)\s*\))?/.exec(p);
      return m ? { name: m[1]!, ...(m[2] ? { version: m[2] } : {}) } : null;
    }).filter((p): p is { name: string; version?: string } => p !== null);
    out.set(r.Package, { version: r.Version, provides });
  }
  return out;
}

/** Packages that exist to run maintainer scripts or system services: meaningless without root. */
const NEVER_UNPACK = new Set([
  "adduser", "debconf", "debconf-2.0", "cdebconf", "ucf", "init-system-helpers", "lsb-base", "passwd", "login", "systemd", "systemd-sysv",
  "systemd-standalone-sysusers", "sysvinit-utils", "dpkg", "apt", "base-passwd", "base-files", "debianutils", "initscripts", "insserv", "sensible-utils",
]);

// ---------------------------------------------------------------------------------------------
// The archive: sources, download, signatures

export type Env = Record<string, string | undefined>;

export interface Repo { base: string; suite: string; components: string[] }

export function defaultArch(env: Env): string {
  if (env.TGSEEK_DEB_ARCH) return env.TGSEEK_DEB_ARCH;
  return process.arch === "arm64" ? "arm64" : "amd64";
}

function readIf(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** The repositories of `/etc/apt` (deb822 `.sources` files and the one-line `sources.list`). */
export function readAptSources(aptDir = "/etc/apt"): Repo[] {
  const repos: Repo[] = [];
  const dir = path.join(aptDir, "sources.list.d");
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".sources")).sort();
  } catch { /* none */ }
  for (const name of names) {
    for (const r of parseParagraphs(readIf(path.join(dir, name)), new Set(["Types", "URIs", "Suites", "Components"]))) {
      if (!(r.Types ?? "").split(/\s+/).includes("deb")) continue;
      for (const base of (r.URIs ?? "").split(/\s+/).filter(Boolean)) {
        for (const suite of (r.Suites ?? "").split(/\s+/).filter(Boolean)) {
          repos.push({ base: base.replace(/\/+$/, ""), suite, components: (r.Components ?? "main").split(/\s+/).filter(Boolean) });
        }
      }
    }
  }
  for (const raw of readIf(path.join(aptDir, "sources.list")).split("\n")) {
    const m = /^\s*deb\s+(?:\[[^\]]*\]\s+)?(\S+)\s+(\S+)\s+(.+)$/.exec(raw.replace(/#.*/, ""));
    if (m) repos.push({ base: m[1]!.replace(/\/+$/, ""), suite: m[2]!, components: m[3]!.split(/\s+/).filter(Boolean) });
  }
  return repos;
}

export function configuredRepos(env: Env, aptDir = "/etc/apt"): Repo[] {
  const fromApt = readAptSources(aptDir);
  const mirror = env.TGSEEK_DEB_MIRROR?.replace(/\/+$/, "");
  const suites = env.TGSEEK_DEB_SUITES?.split(",").map((s) => s.trim()).filter(Boolean);
  const components = env.TGSEEK_DEB_COMPONENTS?.split(",").map((s) => s.trim()).filter(Boolean);
  if (mirror) {
    // A mirror carries the main archive; the security archive is a separate tree at its own address.
    const fallback = [...new Set(fromApt.map((r) => r.suite).filter((s) => !s.endsWith("-security")))];
    return (suites ?? (fallback.length ? fallback : [codename()])).map((suite) => ({ base: mirror, suite, components: components ?? ["main"] }));
  }
  const repos = fromApt.length ? fromApt : [{ base: "https://deb.debian.org/debian", suite: codename(), components: ["main"] }];
  return repos.filter((r) => !suites || suites.includes(r.suite)).map((r) => (components ? { ...r, components } : r));
}

function codename(): string {
  const m = /^VERSION_CODENAME=(\S+)/m.exec(readIf("/etc/os-release"));
  return m?.[1] ?? "trixie";
}

export class PkgError extends Error {
  override name = "PkgError";
}

function proxyFor(url: string, env: Env): string | undefined {
  const https = url.startsWith("https:");
  return (https ? env.HTTPS_PROXY ?? env.https_proxy : env.HTTP_PROXY ?? env.http_proxy) ?? env.ALL_PROXY ?? env.all_proxy;
}

const FETCH_TIMEOUT_MS = 120_000;

/** Downloads `url` into `file` (or memory when `file` is null) with a size cap; returns null for "not found". */
export async function download(url: string, env: Env, opts: { file?: string; maxBytes: number }): Promise<{ bytes: Buffer | null; size: number; sha256: string } | null> {
  const hash = createHash("sha256");
  if (url.startsWith("file:")) {
    let data: Buffer;
    try {
      data = readFileSync(fileURLToPath(url));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new PkgError(`Cannot read ${url}: ${(err as Error).message}`);
    }
    if (data.length > opts.maxBytes) throw new PkgError(`${url} is larger than the allowed ${formatBytes(opts.maxBytes)}.`);
    if (opts.file) writeFileSync(opts.file, data, { mode: 0o600 });
    return { bytes: opts.file ? null : data, size: data.length, sha256: hash.update(data).digest("hex") };
  }
  if (!/^https?:/.test(url)) throw new PkgError(`Unsupported address: ${url}`);
  let res: Response;
  try {
    const proxy = proxyFor(url, env);
    res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: "follow", ...(proxy ? { proxy } : {}) });
  } catch (err) {
    throw new PkgError(`Cannot reach ${url}: ${(err as Error).message}`);
  }
  if (res.status === 404) {
    void res.body?.cancel();
    return null;
  }
  if (!res.ok || !res.body) {
    void res.body?.cancel();
    throw new PkgError(`Download of ${url} failed: HTTP ${res.status}`);
  }
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > opts.maxBytes) {
    void res.body.cancel();
    throw new PkgError(`${url} is larger than the allowed ${formatBytes(opts.maxBytes)}.`);
  }
  const chunks: Buffer[] = [];
  let out: ReturnType<typeof createWriteStream> | undefined;
  let opened = false;
  let closed: Promise<void> | undefined;
  let size = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > opts.maxBytes) return done(new PkgError(`${url} is larger than the allowed ${formatBytes(opts.maxBytes)}.`));
      hash.update(chunk);
      done(null, chunk);
    },
  });
  try {
    if (opts.file) {
      const file = createWriteStream(opts.file, { mode: 0o600 });
      out = file;
      file.once("open", () => { opened = true; });
      closed = new Promise<void>((resolve) => file.once("close", resolve));
    }
    // Bun's stream declarations require extra convenience methods absent from fetch's DOM type.
    const body = Readable.fromWeb(res.body as unknown as Parameters<typeof Readable.fromWeb>[0]);
    await pipeline(body, meter, out ?? new Writable({
      write(chunk: Buffer, _encoding, done) { chunks.push(chunk); done(); },
    }));
    await closed;
  } catch (err) {
    if (!res.body.locked) void res.body.cancel().catch(() => {});
    out?.destroy();
    await closed;
    if (opts.file && opened) {
      try {
        const partial = lstatSync(opts.file);
        if (partial.isFile() || partial.isSymbolicLink()) rmSync(opts.file, { force: true });
      } catch { /* preserve the transfer error */ }
    }
    throw err instanceof PkgError ? err : new PkgError(`Download of ${url} failed: ${(err as Error).message}`);
  }
  return { bytes: out ? null : Buffer.concat(chunks), size, sha256: hash.digest("hex") };
}

export function findOnPath(name: string, env: Env): string | null {
  for (const dir of (env.PATH ?? process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const candidate of process.platform === "win32" ? [`${name}.exe`, name] : [name]) {
      const file = path.join(dir, candidate);
      try {
        if (statSync(file).isFile()) return file;
      } catch { /* next */ }
    }
  }
  return null;
}

export interface Verifier { kind: "sqv" | "gpgv"; bin: string }

/** The tool that checks OpenPGP signatures: `sqv` on Debian 13 (apt's own), `gpgv` where it is installed. */
export function findVerifier(env: Env): Verifier | null {
  const sqv = findOnPath("sqv", env);
  if (sqv) return { kind: "sqv", bin: sqv };
  const gpgv = findOnPath("gpgv", env);
  return gpgv ? { kind: "gpgv", bin: gpgv } : null;
}

/** The archive keyring: `TGSEEK_DEB_KEYRING`, else the one `apt` trusts. A missing keyring is an error, never a skip. */
export function findKeyring(env: Env, verifier: Verifier): string {
  if (env.TGSEEK_DEB_KEYRING) {
    if (!existsSync(env.TGSEEK_DEB_KEYRING)) throw new PkgError(`The keyring ${env.TGSEEK_DEB_KEYRING} does not exist.`);
    return env.TGSEEK_DEB_KEYRING;
  }
  const names = verifier.kind === "sqv" ? ["debian-archive-keyring.pgp", "debian-archive-keyring.gpg"] : ["debian-archive-keyring.gpg", "debian-archive-keyring.pgp"];
  for (const name of names) {
    const file = path.join("/usr/share/keyrings", name);
    if (existsSync(file)) return file;
  }
  throw new PkgError("The Debian archive keyring (/usr/share/keyrings/debian-archive-keyring.pgp) was not found, so signatures cannot be checked. Nothing was downloaded. Set TGSEEK_DEB_KEYRING to a keyring file.");
}

/**
 * A path as the msys tools of Git for Windows (a development host) read it: `/c/Users/…`. Elsewhere unchanged.
 * Not used inside the image.
 */
export function toolPath(bin: string, file: string): string {
  if (process.platform !== "win32" || !/[\\/]usr[\\/]bin[\\/]/i.test(bin)) return file;
  return file.replace(/^([A-Za-z]):[\\/]/, (_m, drive: string) => `/${drive.toLowerCase()}/`).replaceAll("\\", "/");
}

function runVerifier(verifier: Verifier, args: string[]): string {
  const argv = args.map((a) => (path.isAbsolute(a) ? toolPath(verifier.bin, a) : a));
  const r = spawnSync(verifier.bin, argv, { encoding: "utf8", maxBuffer: 16 * MIB, timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
  if (r.error || r.status !== 0) {
    const detail = (r.stderr || r.error?.message || "").trim().split("\n").slice(-3).join(" ");
    throw new PkgError(`The archive signature could not be verified (${verifier.kind}${detail ? `: ${detail}` : ""}). Nothing was installed.`);
  }
  return r.stdout;
}

/** A clear-signed `InRelease`: its signature is checked and the *authenticated* text is returned. */
export function verifyCleartext(verifier: Verifier, keyring: string, signed: string, work: string): string {
  // Native Windows gpgv can report success without creating its output file. Read its verified stdout instead.
  if (process.platform === "win32" && verifier.kind === "gpgv") {
    return runVerifier(verifier, ["--keyring", keyring, "--output", "-", signed]);
  }
  const out = `${work}.out`;
  rmSync(out, { force: true });
  runVerifier(verifier, verifier.kind === "sqv"
    ? ["--keyring", keyring, "--output", out, "--cleartext", signed]
    : ["--keyring", keyring, "--output", out, signed]);
  try {
    return readFileSync(out, "utf8");
  } finally {
    rmSync(out, { force: true });
  }
}

export function verifyDetached(verifier: Verifier, keyring: string, signature: string, data: string): void {
  runVerifier(verifier, verifier.kind === "sqv" ? ["--keyring", keyring, "--signature-file", signature, data] : ["--keyring", keyring, signature, data]);
}

export interface ReleaseFile { sha256: string; size: number }

export interface Release { files: Map<string, ReleaseFile>; fields: Record<string, string> }

export function parseRelease(text: string): Release {
  const fields: Record<string, string> = {};
  const files = new Map<string, ReleaseFile>();
  let section = "";
  for (const line of text.split("\n")) {
    if (line.startsWith(" ")) {
      if (section !== "SHA256") continue;
      const [sha, size, name] = line.trim().split(/\s+/);
      if (sha && size && name && /^[0-9a-f]{64}$/i.test(sha)) files.set(name, { sha256: sha.toLowerCase(), size: Number(size) });
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    section = line.slice(0, colon);
    const value = line.slice(colon + 1).trim();
    if (value) fields[section] = value;
  }
  return { files, fields };
}

function releaseExpired(release: Release, now: Date): string | null {
  const until = release.fields["Valid-Until"];
  if (!until) return null;
  const time = Date.parse(until.replace(/ UTC$/, " GMT"));
  return Number.isFinite(time) && time < now.getTime() ? until : null;
}

// ---------------------------------------------------------------------------------------------
// The session: signed indexes for the configured repositories

export interface Ctx {
  env: Env;
  toolbox: string;
  arch: string;
  maxBytes: number;
  cache: string;
  statusFile: string;
  aptDir: string;
  out(line: string): void;
  warn(line: string): void;
  now(): Date;
}

export function createCtx(env: Env, io: { out(line: string): void; warn(line: string): void }): Ctx {
  const toolbox = env.TGSEEK_TOOLBOX ? path.resolve(env.TGSEEK_TOOLBOX) : path.resolve(import.meta.dir, "..", "..");
  const cap = Number(env.TGSEEK_TOOLBOX_MAX_BYTES);
  const cacheBase = env.TGSEEK_DEB_CACHE ?? (env.XDG_CACHE_HOME ? path.join(env.XDG_CACHE_HOME, "tgseek-pkg") : path.join(toolbox, "deb", "cache"));
  return {
    env, toolbox, arch: defaultArch(env), maxBytes: Number.isFinite(cap) && cap > 0 ? cap : DEFAULT_TOOLBOX_MAX_BYTES, cache: cacheBase,
    statusFile: env.TGSEEK_DEB_STATUS ?? "/var/lib/dpkg/status", aptDir: env.TGSEEK_DEB_APT_DIR ?? "/etc/apt", out: io.out, warn: io.warn, now: () => new Date(),
  };
}

export interface Universe {
  byName: Map<string, PackageInfo[]>;
  providers: Map<string, Array<{ pkg: PackageInfo; version?: string }>>;
  repos: string[];
}

/**
 * Decompresses an xz file without an `xz` program (the image has none, and Debian often serves only `Packages.xz`):
 * `dpkg-deb --fsys-tarfile` decompresses the data member of a `.deb` and writes it out unchanged, so the file goes
 * into a minimal archive as that member. The caller has already checked the bytes against the signed hash.
 */
export function unxz(bytes: Buffer, env: Env, dir: string): Buffer {
  const dpkgDeb = findOnPath("dpkg-deb", env);
  if (!dpkgDeb) throw new PkgError("This archive only serves xz-compressed package indexes, which need dpkg-deb to read (not available here).");
  const member = (name: string, data: Buffer): Buffer => {
    const field = (value: string | number, width: number) => Buffer.from(String(value).padEnd(width, " ").slice(0, width), "latin1");
    const parts = [field(`${name}/`, 16), field(0, 12), field(0, 6), field(0, 6), field("100644", 8), field(data.length, 10), Buffer.from("`\n", "latin1"), data];
    if (data.length % 2) parts.push(Buffer.from("\n", "latin1"));
    return Buffer.concat(parts);
  };
  const file = path.join(dir, `unxz-${randomBytes(6).toString("hex")}.deb`);
  try {
    writeFileSync(file, Buffer.concat([
      Buffer.from("!<arch>\n", "latin1"), member("debian-binary", Buffer.from("2.0\n")), member("control.tar.gz", gzipSync(Buffer.alloc(1024))), member("data.tar.xz", bytes),
    ]), { mode: 0o600 });
    const r = spawnSync(dpkgDeb, ["--fsys-tarfile", file], { maxBuffer: 1024 * MIB, timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] });
    if (r.status !== 0) throw new PkgError(`dpkg-deb could not decompress an xz index: ${String(r.stderr ?? "").trim().split("\n").slice(-1).join(" ")}`);
    return r.stdout;
  } finally {
    rmSync(file, { force: true });
  }
}

/** Fetches, verifies and parses the package indexes. A bad signature or hash aborts everything. */
export async function loadUniverse(ctx: Ctx): Promise<Universe> {
  const verifier = findVerifier(ctx.env);
  if (!verifier) throw new PkgError("Neither sqv nor gpgv is available, so the archive signatures cannot be checked. Nothing was downloaded.");
  const keyring = findKeyring(ctx.env, verifier);
  mkdirSync(ctx.cache, { recursive: true, mode: 0o700 });
  const work = path.join(ctx.cache, `release-${randomBytes(6).toString("hex")}`);
  const universe: Universe = { byName: new Map(), providers: new Map(), repos: [] };
  const repos = configuredRepos(ctx.env, ctx.aptDir);
  let verified = 0;
  try {
    for (const repo of repos) {
      const dist = `${repo.base}/dists/${repo.suite}`;
      const label = `${repo.base} ${repo.suite}`;
      let releaseText: string | null = null;
      const inRelease = await download(`${dist}/InRelease`, ctx.env, { file: work, maxBytes: 16 * MIB }).catch((err: unknown) => {
        ctx.warn(`warning: ${label}: ${(err as Error).message}`);
        return undefined;
      });
      if (inRelease === undefined) continue;
      if (inRelease) {
        releaseText = verifyCleartext(verifier, keyring, work, work);
      } else {
        const plain = await download(`${dist}/Release`, ctx.env, { file: work, maxBytes: 16 * MIB }).catch(() => null);
        const sig = plain ? await download(`${dist}/Release.gpg`, ctx.env, { file: `${work}.gpg`, maxBytes: MIB }).catch(() => null) : null;
        if (!plain || !sig) {
          ctx.warn(`warning: ${label}: no signed Release found, skipped.`);
          continue;
        }
        verifyDetached(verifier, keyring, `${work}.gpg`, work);
        releaseText = readFileSync(work, "utf8");
      }
      const release = parseRelease(releaseText);
      const expired = releaseExpired(release, ctx.now());
      if (expired) throw new PkgError(`The Release file of ${label} expired on ${expired}; refusing stale metadata.`);
      verified++;
      universe.repos.push(label);
      for (const component of repo.components) {
        for (const dir of [`binary-${ctx.arch}`, "binary-all"]) {
          const base = `${component}/${dir}/Packages`;
          // The archive lists every form but serves some (often only `.xz`): the smallest one this host can read.
          const ext = release.files.has(`${base}.gz`) ? ".gz" : release.files.has(`${base}.xz`) ? ".xz" : release.files.has(base) ? "" : null;
          if (ext === null) {
            if (dir !== "binary-all") ctx.warn(`warning: ${label}: no package index for ${component}/${dir}.`);
            continue;
          }
          const listed = { name: `${base}${ext}`, ext };
          const expectedFile = release.files.get(listed.name)!;
          const cached = path.join(ctx.cache, `index-${expectedFile.sha256}${listed.ext}`);
          let bytes: Buffer | null = null;
          try {
            const have = readFileSync(cached);
            if (createHash("sha256").update(have).digest("hex") === expectedFile.sha256) bytes = have;
          } catch { /* not cached */ }
          if (!bytes) {
            const got = await download(`${dist}/${listed.name}`, ctx.env, { maxBytes: Math.max(expectedFile.size, 1) + 1024 });
            if (!got?.bytes) throw new PkgError(`${label}: ${listed.name} is listed in the signed Release but could not be downloaded.`);
            if (got.size !== expectedFile.size || got.sha256 !== expectedFile.sha256) {
              throw new PkgError(`${label}: ${listed.name} does not match the hash in the signed Release file. Nothing was installed.`);
            }
            bytes = got.bytes;
            try {
              writeFileSync(cached, bytes, { mode: 0o600 });
            } catch { /* the cache is an optimisation */ }
          }
          const plainBytes = listed.ext === ".gz" ? gunzipSync(bytes) : listed.ext === ".xz" ? unxz(bytes, ctx.env, ctx.cache) : bytes;
          // The Release also lists the plain file: what came out must be what was signed.
          const plainListed = release.files.get(base);
          if (listed.ext !== "" && plainListed && (plainBytes.length !== plainListed.size || createHash("sha256").update(plainBytes).digest("hex") !== plainListed.sha256)) {
            throw new PkgError(`${label}: ${listed.name} does not decompress to the hash in the signed Release file. Nothing was installed.`);
          }
          const text = plainBytes.toString("utf8");
          for (const pkg of parsePackages(text, `${repo.suite}/${component}`, repo.base)) {
            if (pkg.arch !== ctx.arch && pkg.arch !== "all") continue;
            let list = universe.byName.get(pkg.name);
            if (!list) universe.byName.set(pkg.name, (list = []));
            list.push(pkg);
            for (const p of pkg.provides.split(",")) {
              const m = /^\s*([a-z0-9][a-z0-9+.-]*)(?::[a-z0-9-]+)?\s*(?:\(\s*=\s*([^)\s]+)\s*\))?/.exec(p);
              if (!m) continue;
              let provided = universe.providers.get(m[1]!);
              if (!provided) universe.providers.set(m[1]!, (provided = []));
              provided.push({ pkg, ...(m[2] ? { version: m[2] } : {}) });
            }
          }
        }
      }
    }
  } finally {
    for (const f of [work, `${work}.gpg`, `${work}.out`]) rmSync(f, { force: true });
  }
  if (!verified) throw new PkgError("No package archive could be reached and verified. Nothing was installed.");
  return universe;
}

// ---------------------------------------------------------------------------------------------
// Resolution

export interface InstalledView {
  /** A package of the image or of the toolbox that satisfies this name and constraint. */
  satisfied(dep: Dep): { where: "system" | "toolbox"; version: string; name: string } | null;
  /** The image has the name, but too old for the constraint. */
  tooOld(dep: Dep): string | null;
}

export function installedView(system: Map<string, SystemPackage>, toolbox: DebState): InstalledView {
  const check = (dep: Dep, where: "system" | "toolbox", version: string) => (satisfies(version, dep.op, dep.version) ? { where, version, name: dep.name } : null);
  return {
    satisfied(dep) {
      const sys = system.get(dep.name);
      if (sys) {
        const ok = check(dep, "system", sys.version);
        if (ok) return ok;
      }
      const box = toolbox[dep.name];
      if (box) {
        const ok = check(dep, "toolbox", box.version);
        if (ok) return ok;
      }
      for (const [name, pkg] of system) {
        for (const p of pkg.provides) {
          if (p.name === dep.name && (!dep.op || (p.version !== undefined && satisfies(p.version, dep.op, dep.version)))) return { where: "system", version: pkg.version, name };
        }
      }
      return null;
    },
    tooOld(dep) {
      const sys = system.get(dep.name);
      return sys && !satisfies(sys.version, dep.op, dep.version) ? sys.version : null;
    },
  };
}

function best(list: readonly PackageInfo[], dep: Dep): PackageInfo | null {
  let top: PackageInfo | null = null;
  for (const p of list) {
    if (!satisfies(p.version, dep.op, dep.version)) continue;
    if (!top || compareVersions(p.version, top.version) > 0) top = p;
  }
  return top;
}

export interface Plan {
  /** In install order: dependencies first. */
  install: Array<{ pkg: PackageInfo; explicit: boolean; depends: string[]; viaDep: boolean }>;
  notes: string[];
  /** Dependencies the image has, but too old: the helper cannot replace them. */
  warnings: string[];
}

export function resolvePlan(universe: Universe, view: InstalledView, requested: readonly string[], arch: string): Plan {
  const plan: Plan = { install: [], notes: [], warnings: [] };
  const chosen = new Map<string, { pkg: PackageInfo; explicit: boolean; depends: string[]; viaDep: boolean }>();
  const visiting = new Set<string>();

  const pick = (dep: Dep): PackageInfo | null => {
    const real = universe.byName.get(dep.name);
    if (real) {
      const found = best(real, dep);
      if (found) return found;
    }
    const provided = (universe.providers.get(dep.name) ?? []).filter((p) => !dep.op || (p.version !== undefined && satisfies(p.version, dep.op, dep.version)));
    if (provided.length) {
      const sorted = [...provided].sort((a, b) => a.pkg.name.localeCompare(b.pkg.name));
      const first = sorted[0]!.pkg;
      const real2 = best(provided.filter(p => p.pkg.name === first.name).map(p => p.pkg), { name: first.name }) ?? first;
      if (sorted.length > 1) plan.notes.push(`${dep.name} is provided by several packages (${sorted.slice(0, 4).map((p) => p.pkg.name).join(", ")}${sorted.length > 4 ? ", …" : ""}); using ${real2.name}.`);
      return real2;
    }
    return null;
  };

  const visit = (pkg: PackageInfo, explicit: boolean): void => {
    const existing = chosen.get(pkg.name);
    if (existing) {
      if (explicit) existing.explicit = true;
      else existing.viaDep = true;
      return;
    }
    if (visiting.has(pkg.name)) return;
    visiting.add(pkg.name);
    const depends: string[] = [];
    for (const group of parseDepends(pkg.depends, arch)) {
      // Already there: the image, a toolbox package, one queued earlier in this batch, or one in progress (a cycle).
      // The ones that are not the image's are recorded as this package's dependencies even though nothing is
      // installed for them now, so removing the package that first needed one never lets autoremove take it from
      // another that still does.
      if (group.some((dep) => view.satisfied(dep)?.where === "system")) continue;
      const have = (() => {
        for (const dep of group) {
          const box = view.satisfied(dep);
          if (box) return box.name;
          const queued = chosen.get(dep.name);
          if (queued && satisfies(queued.pkg.version, dep.op, dep.version)) return dep.name;
          if (visiting.has(dep.name)) return dep.name;
        }
        return null;
      })();
      if (have) {
        if (!depends.includes(have)) depends.push(have);
        continue;
      }
      const skipped = group.find((dep) => NEVER_UNPACK.has(dep.name));
      if (skipped) {
        plan.notes.push(`${pkg.name} depends on ${skipped.name}, which only exists to run maintainer scripts and services; it is not unpacked.`);
        continue;
      }
      let target: PackageInfo | null = null;
      for (const dep of group) {
        target = pick(dep);
        if (target) break;
      }
      if (!target) {
        const first = group[0]!;
        const old = group.map((d) => view.tooOld(d)).find(Boolean);
        if (old) plan.warnings.push(`${pkg.name} needs ${first.name} ${first.op ?? ""} ${first.version ?? ""}, the image has ${old}; it cannot be replaced from the toolbox, so ${pkg.name} may not run.`.replace(/\s+/g, " "));
        else throw new PkgError(`Cannot resolve the dependency ${group.map((d) => `${d.name}${d.op ? ` (${d.op} ${d.version})` : ""}`).join(" | ")} of ${pkg.name}: no such package in the configured archives.`);
        continue;
      }
      if (NEVER_UNPACK.has(target.name)) continue;
      const queued = chosen.get(target.name);
      if (queued && !group.some((d) => d.name === target!.name ? satisfies(queued.pkg.version, d.op, d.version) : true)) {
        const need = group.find((d) => d.name === target!.name)!;
        plan.warnings.push(`${pkg.name} needs ${need.name} ${need.op ?? ""} ${need.version ?? ""}, but ${queued.pkg.version} was already chosen for another package; ${pkg.name} may not run.`.replace(/\s+/g, " "));
      }
      if (!depends.includes(target.name)) depends.push(target.name);
      visit(target, false);
    }
    visiting.delete(pkg.name);
    const entry = { pkg, explicit, depends, viaDep: !explicit };
    chosen.set(pkg.name, entry);
    plan.install.push(entry);
  };

  for (const name of requested) {
    const have = view.satisfied({ name });
    const real = universe.byName.get(name);
    if (have && (!real || have.where === "system")) {
      plan.notes.push(`${name} is already provided by the image (${have.version}); nothing to install.`);
      continue;
    }
    const pkg = real ? best(real, { name }) : null;
    if (!pkg) {
      const providers = universe.providers.get(name);
      throw new PkgError(providers?.length
        ? `${name} is a virtual package. Install one of: ${[...new Set(providers.map((p) => p.pkg.name))].sort().slice(0, 8).join(", ")}.`
        : `No package named ${name} in the configured archives.`);
    }
    visit(pkg, true);
  }
  return plan;
}

// ---------------------------------------------------------------------------------------------
// Unpacking

/** Where a path of the package archive lands in the toolbox: the merged `/usr` layout, no `..`. */
export function mapPath(archivePath: string): string | null {
  const parts = archivePath.replace(/^(\.\/)+/, "").split("/").filter((p) => p && p !== ".");
  if (!parts.length || parts.includes("..")) return null;
  const head = parts[0]!;
  if (head === "bin" || head === "sbin" || head === "lib" || head === "lib64" || head === "lib32" || head === "libx32") parts.unshift("usr");
  return parts.join("/");
}

const SKIPPED_DOCS = ["usr/share/doc/", "usr/share/man/", "usr/share/info/", "usr/share/lintian/", "usr/share/bug/", "usr/share/doc-base/", "usr/share/menu/", "usr/share/locale/"];
const strippedModes = new Map<string, Set<string>>();

export interface StagedFile { rel: string; type: "file" | "dir" | "symlink"; mode: number; size: number; target?: string }

function chmodQuiet(file: string, mode: number): void {
  try {
    chmodSync(file, mode);
  } catch { /* best effort: a path that cannot change keeps its mode */ }
}

/** Everything under `stage`, with set-user-id and set-group-id bits removed on the spot. */
export function collectStaged(stage: string, warn: (line: string) => void): StagedFile[] {
  const out: StagedFile[] = [];
  const archiveModes = strippedModes.get(stage);
  const walk = (dir: string, rel: string): void => {
    chmodQuiet(dir, (lstatSync(dir).mode & 0o777) | 0o700);
    for (const name of readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = lstatSync(file);
      if (st.isSymbolicLink()) {
        out.push({ rel: r, type: "symlink", mode: 0o777, size: 0, target: readlinkSync(file) });
      } else if (st.isDirectory()) {
        out.push({ rel: r, type: "dir", mode: st.mode & 0o777, size: 0 });
        walk(file, r);
      } else if (st.isFile()) {
        let mode = st.mode & 0o7777;
        if ((mode & 0o7000) || archiveModes?.has(r)) {
          warn(`${r} had a setuid/setgid bit; it was removed (nothing here can run with other privileges).`);
          mode &= 0o777;
          chmodQuiet(file, mode);
        }
        out.push({ rel: r, type: "file", mode, size: st.size });
      } else {
        warn(`${r} is a device file, socket or pipe; it was skipped.`);
      }
    }
  };
  walk(stage, "");
  return out;
}

// --- the archive format, for hosts without dpkg-deb

/** The members of an `ar` archive (what a `.deb` is). */
export function parseAr(buf: Buffer): Map<string, Buffer> {
  if (buf.subarray(0, 8).toString("latin1") !== "!<arch>\n") throw new PkgError("Not a Debian package (no ar header).");
  const members = new Map<string, Buffer>();
  let pos = 8;
  while (pos + 60 <= buf.length) {
    const header = buf.subarray(pos, pos + 60).toString("latin1");
    const name = header.slice(0, 16).trim().replace(/\/$/, "");
    const size = Number.parseInt(header.slice(48, 58).trim(), 10);
    if (!Number.isFinite(size) || size < 0 || pos + 60 + size > buf.length) throw new PkgError("The package archive is truncated or damaged.");
    members.set(name, buf.subarray(pos + 60, pos + 60 + size));
    pos += 60 + size + (size % 2);
  }
  return members;
}

export interface TarEntry { name: string; type: string; mode: number; linkname: string; data: Buffer }

function octal(buf: Buffer): number {
  const text = buf.toString("latin1").replace(/\0.*$/s, "").trim();
  return text ? Number.parseInt(text, 8) : 0;
}

/** A tar stream (ustar, GNU long names and pax path records). */
export function* readTar(buf: Buffer): Generator<TarEntry> {
  let pos = 0;
  let longName: string | null = null;
  let longLink: string | null = null;
  while (pos + 512 <= buf.length) {
    const h = buf.subarray(pos, pos + 512);
    if (h.every((b) => b === 0)) return;
    const size = octal(h.subarray(124, 136));
    const type = String.fromCharCode(h[156] || 48);
    let name = h.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
    const prefix = h.subarray(345, 500).toString("utf8").replace(/\0.*$/s, "");
    if (prefix && h.subarray(257, 262).toString("latin1") === "ustar") name = `${prefix}/${name}`;
    const data = buf.subarray(pos + 512, pos + 512 + size);
    pos += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = data.toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    if (type === "K") {
      longLink = data.toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    if (type === "x" || type === "g") {
      for (const m of data.toString("utf8").matchAll(/(\d+) (path|linkpath)=([^\n]*)\n/g)) {
        if (type === "g") continue;
        if (m[2] === "path") longName = m[3]!;
        else longLink = m[3]!;
      }
      continue;
    }
    yield { name: longName ?? name, type, mode: octal(h.subarray(100, 108)), linkname: longLink ?? h.subarray(157, 257).toString("utf8").replace(/\0.*$/s, ""), data };
    longName = null;
    longLink = null;
  }
}

function safeJoin(root: string, rel: string): string | null {
  const parts = rel.replace(/^(\.\/)+/, "").split("/").filter((p) => p && p !== ".");
  if (!parts.length || parts.includes("..")) return null;
  return path.join(root, ...parts);
}

/** Whether a directory of `target` below `root` is a symbolic link (a package may not write through one). */
function throughLink(root: string, target: string): boolean {
  for (let dir = path.dirname(target); dir !== root && dir.startsWith(root + path.sep); dir = path.dirname(dir)) {
    if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) return true;
  }
  return false;
}

function untar(tar: Buffer, dest: string): void {
  mkdirSync(dest, { recursive: true });
  const seen = new Set<string>();
  const archiveModes = new Set<string>();
  const entries = [...readTar(tar)];
  for (const [index, e] of entries.entries()) {
    const target = safeJoin(dest, e.name);
    if (!target) continue;
    const existing = lstatSync(target, { throwIfNoEntry: false });
    if (e.type !== "5") {
      if (seen.has(target) || existing) throw new PkgError(`Archive repeats or overwrites ${e.name}.`);
      seen.add(target);
    } else if (existing && !existing.isDirectory()) {
      // Package builders may emit an implied directory before a descendant of a symlink. Ignore that
      // redundant entry when a later descendant will be skipped through the same link, but reject a
      // standalone directory collision.
      const hasDescendant = entries.slice(index + 1).some((later) => {
        const laterTarget = safeJoin(dest, later.name);
        return later.type !== "5" && laterTarget?.startsWith(`${target}${path.sep}`);
      });
      if (!hasDescendant) throw new PkgError(`Archive directory ${e.name} conflicts with an existing entry.`);
      continue;
    }
    // A link in a parent is ignored, preserving dpkg-style best effort for unsafe package paths.
    if (throughLink(dest, target)) continue;
    if (e.type === "5") mkdirSync(target, { recursive: true, mode: 0o755 });
    else if (e.type === "0" || e.type === "\0" || e.type === "7") {
      mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
      const fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, e.mode & 0o777);
      try {
        writeSync(fd, e.data, 0, e.data.length, 0);
      } finally {
        closeSync(fd);
      }
      // open(2) ignores set-user-id and set-group-id bits: set the mode again so the stage looks as dpkg-deb leaves it
      // and `collectStaged` can name (and remove) them.
      if (e.mode & 0o7000) archiveModes.add(path.relative(dest, target));
      chmodQuiet(target, e.mode & 0o777);
    } else if (e.type === "2") {
      mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
      symlinkSync(e.linkname, target);
    } else if (e.type === "1") {
      const from = safeJoin(dest, e.linkname);
      const source = from && !throughLink(dest, from) ? lstatSync(from, { throwIfNoEntry: false }) : undefined;
      if (!from || !source?.isFile() || source.isSymbolicLink()) throw new PkgError(`Hardlink ${e.name} does not point to a regular staged file.`);
      mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
      const sourceFd = openSync(from, constants.O_RDONLY | constants.O_NOFOLLOW);
      let data: Buffer;
      try {
        const size = fstatSync(sourceFd).size;
        data = Buffer.alloc(size);
        let offset = 0;
        while (offset < size) offset += readSync(sourceFd, data, offset, size - offset, offset);
      } finally {
        closeSync(sourceFd);
      }
      const targetFd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, source.mode & 0o777);
      try {
        writeSync(targetFd, data, 0, data.length, 0);
      } finally {
        closeSync(targetFd);
      }
      if ((e.mode | source.mode) & 0o7000) archiveModes.add(path.relative(dest, target));
      chmodQuiet(target, source.mode & 0o777);
    }
  }
  strippedModes.set(dest, archiveModes);
}

function member(members: Map<string, Buffer>, base: string): Buffer | null {
  for (const [name, data] of members) {
    if (name === base || name === `${base}.gz`) return name.endsWith(".gz") ? gunzipSync(data) : data;
    if (name.startsWith(`${base}.`)) throw new PkgError(`This package uses ${name.slice(base.length + 1)} compression, which needs dpkg-deb (not available here).`);
  }
  return null;
}

export interface Unpacked { scripts: Record<string, string> }

const SCRIPT_NAMES = ["preinst", "postinst", "prerm", "postrm", "triggers", "conffiles"];

/** Unpacks a `.deb` into `stage`; the control files that matter are returned. Prefers `dpkg-deb`, else gzip-only pure code. */
export function unpackDeb(debFile: string, stage: string, env: Env): Unpacked {
  const dpkgDeb = env.TGSEEK_DEB_EXTRACTOR === "js" ? null : findOnPath("dpkg-deb", env);
  const scripts: Record<string, string> = {};
  if (dpkgDeb) {
    const control = `${stage}.control`;
    try {
      let r = spawnSync(dpkgDeb, ["-x", debFile, stage], { encoding: "utf8", timeout: 600_000, stdio: ["ignore", "pipe", "pipe"] });
      if (r.status !== 0) throw new PkgError(`dpkg-deb could not unpack the package: ${(r.stderr || r.error?.message || "").trim().split("\n").slice(-2).join(" ")}`);
      r = spawnSync(dpkgDeb, ["-e", debFile, control], { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
      if (r.status === 0) {
        for (const name of SCRIPT_NAMES) {
          try {
            scripts[name] = readFileSync(path.join(control, name), "utf8");
          } catch { /* absent */ }
        }
      }
    } finally {
      rmSync(control, { recursive: true, force: true });
    }
    return { scripts };
  }
  const members = parseAr(readFileSync(debFile));
  const controlTar = member(members, "control.tar");
  const dataTar = member(members, "data.tar");
  if (!dataTar) throw new PkgError("The package has no data archive.");
  untar(dataTar, stage);
  if (controlTar) {
    for (const e of readTar(controlTar)) {
      const name = e.name.replace(/^(\.\/)+/, "");
      if (SCRIPT_NAMES.includes(name)) scripts[name] = e.data.toString("utf8");
    }
  }
  return { scripts };
}

// --- what may not work without root

const SCRIPT_EFFECTS: Array<[RegExp, string]> = [
  [/\bldconfig\b/, "refreshes the library cache (ldconfig); skipped. Libraries in the toolbox are found through LD_LIBRARY_PATH instead."],
  [/\bupdate-alternatives\b/, "registers command alternatives (update-alternatives); skipped. Generic names such as /usr/bin/editor are not set up; run the program by its own name."],
  [/\bfc-cache\b/, "builds the font cache (fc-cache); skipped. Fontconfig builds one at first use, which is slower."],
  [/\bupdate-ca-certificates\b|\bc_rehash\b/, "rebuilds the certificate bundle; skipped. The image's own certificates in /etc/ssl/certs stay in use."],
  [/\bglib-compile-schemas\b|\bgtk-update-icon-cache\b|\bgdk-pixbuf-query-loaders\b|\bgio-querymodules\b|\bupdate-mime-database\b|\bupdate-desktop-database\b|\bupdate-icon-caches\b/, "refreshes desktop and GTK caches; skipped. A graphical program may miss schemas, icons or image loaders."],
  [/\badduser\b|\baddgroup\b|\buseradd\b|\bgroupadd\b|\busermod\b/, "creates a system user or group; skipped. That needs root and cannot be done here."],
  [/\bsystemctl\b|\bdeb-systemd-helper\b|\bdeb-systemd-invoke\b|\binvoke-rc\.d\b|\bupdate-rc\.d\b|\bservice\s+\S+\s+(?:start|restart)/, "enables or starts a service; skipped. There is no service manager here: start the program yourself."],
  [/\bdb_get\b|\bdb_input\b|\bdb_set\b|\bdebconf\b/, "asks configuration questions through debconf; skipped, so its defaults were not applied."],
  [/\bdpkg-divert\b|\bdpkg-maintscript-helper\b/, "diverts or moves files of other packages; skipped."],
  [/\bucf\b|\bucfr\b/, "manages configuration files under /etc; skipped."],
  [/\binstall-info\b|\bmktexlsr\b|\btexhash\b|\bupdate-initramfs\b|\bupdate-grub\b/, "updates system-wide indexes; skipped."],
];

export function describeScripts(name: string, scripts: Record<string, string>): string[] {
  const out: string[] = [];
  for (const script of ["preinst", "postinst", "prerm", "postrm"]) {
    const text = scripts[script];
    if (!text) continue;
    const body = text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    const effects = SCRIPT_EFFECTS.filter(([re]) => re.test(body.join("\n"))).map(([, msg]) => msg);
    // The scripts that run when a package is installed matter even without a known effect; prerm and postrm only when they have one.
    if (script !== "postinst" && script !== "preinst" && !effects.length) continue;
    if (effects.length) {
      for (const msg of effects) out.push(`${name}: its ${script} script ${msg}`);
    } else if (body.some((l) => !/^(set\b|exit\b|case\b|esac\b|if\b|fi\b|then\b|;;|configure\)|\*\))/.test(l))) {
      out.push(`${name}: it has a ${script} script (not run). If the program fails to start, setup that script does may be needed; look at it with: dpkg-deb -e <file.deb>.`);
    }
  }
  if (scripts.triggers) out.push(`${name}: it declares dpkg triggers (cache refreshes dpkg runs after other packages change); not run.`);
  return out;
}

const STANDARD_DATA = new Set(["doc", "man", "info", "locale", "lintian", "bug", "menu", "doc-base", "common-licenses", "bash-completion", "zsh", "pixmaps", "applications", "icons", "mime", "appdata", "metainfo", "glib-2.0", "fonts", "polkit-1", "bug", "debhelper", "perl5", "python3"]);

/** Warnings about what a package expects from a real system, from its files and (for absolute paths) its binaries. */
export function describeFiles(name: string, toolbox: string, files: readonly StagedFile[], stage: string, conffiles: string | undefined): string[] {
  const out: string[] = [];
  const mapped = files.map((f) => ({ ...f, rel: f.rel.replace(/^(\.\/)+/, "") }));
  const units = mapped.filter((f) => f.type !== "dir" && /^(usr\/)?lib\/systemd\/|^etc\/systemd\//.test(f.rel));
  if (units.length) out.push(`${name}: it ships systemd units (${units.slice(0, 2).map((u) => u.rel).join(", ")}). There is no systemd here, so the service will not start by itself.`);
  if (mapped.some((f) => f.type !== "dir" && /^etc\/(init\.d|cron\.[a-z]+|logrotate\.d|sudoers\.d|pam\.d|default)\//.test(f.rel))) {
    out.push(`${name}: it ships init, cron, logrotate, sudo or PAM files under /etc; they are unpacked but nothing reads them here.`);
  }
  const etc = mapped.filter((f) => f.type === "file" && f.rel.startsWith("etc/") && !f.rel.startsWith("etc/fonts/") && !/^etc\/(init\.d|cron|logrotate|sudoers|pam\.d|default|systemd)/.test(f.rel));
  const confs = (conffiles ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  if (etc.length || confs.length) {
    out.push(`${name}: it has configuration files under /etc (${(confs[0] ?? etc[0]?.rel ?? "etc").replace(/^\//, "")}${etc.length + confs.length > 1 ? ", …" : ""}). They are unpacked to ${path.join(toolbox, "etc")}, but programs read /etc, not that copy: point the program at the file with its own option or environment variable.`);
  }
  const execs = mapped.filter((f) => f.type === "file" && (f.mode & 0o111) && /^(usr\/)?s?bin\//.test(f.rel)).slice(0, 40);
  const dataDirs = new Set<string>();
  for (const f of mapped) {
    const m = /^(usr\/share|usr\/lib|usr\/libexec|var\/lib|opt)\/([^/]+)\//.exec(f.rel);
    if (!m || (m[1] === "usr/share" && STANDARD_DATA.has(m[2]!)) || /-linux-gnu$|^python|^gcc|^perl|^pkgconfig$|^cmake$|^x86_64|^aarch64/.test(m[2]!)) continue;
    dataDirs.add(`/${m[1]}/${m[2]}`);
  }
  if (execs.length && dataDirs.size) {
    const wanted = [...dataDirs].slice(0, 30).map((d) => ({ d, needle: Buffer.from(`${d}/`) }));
    const found = new Map<string, string>();
    for (const e of execs) {
      let buf: Buffer;
      try {
        const file = path.join(stage, e.rel);
        const fd = openSync(file, constants.O_RDONLY);
        try {
          const size = Math.min(e.size, 16 * MIB);
          buf = Buffer.alloc(size);
          readSync(fd, buf, 0, size, 0);
        } finally {
          closeSync(fd);
        }
      } catch {
        continue;
      }
      for (const w of wanted) if (!found.has(w.d) && buf.includes(w.needle)) found.set(w.d, e.rel);
    }
    for (const [dir, bin] of [...found].slice(0, 4)) {
      out.push(`${name}: ${bin} refers to ${dir} by its absolute path. The files are in ${path.join(toolbox, dir.slice(1))}, which that program does not look at; it may need an option or environment variable that names it.`);
    }
  }
  return out;
}

// --- placing the files

function ensureDirInside(realToolbox: string, rel: string): string {
  const parts = rel.split("/");
  let current = realToolbox;
  for (const part of parts) {
    const next = path.join(current, part);
    const st = lstatSync(next, { throwIfNoEntry: false });
    if (!st) {
      mkdirSync(next, { mode: 0o755 });
    } else if (st.isSymbolicLink()) {
      const real = realpathSync(next);
      if (real !== realToolbox && !real.startsWith(realToolbox + path.sep)) throw new PkgError(`Refusing to write through a link that leaves the toolbox: ${rel}`);
      current = real;
      continue;
    } else if (!st.isDirectory()) {
      throw new PkgError(`Cannot create ${rel}: a file is in the way.`);
    }
    current = next;
  }
  return current;
}

export interface Placed { files: string[]; symlinks: string[]; dirs: string[]; skipped: string[]; bytes: number; bins: string[] }

/** Moves the staged files into the toolbox. A file that belongs to something else is skipped, never overwritten. */
export function placeFiles(opts: { toolbox: string; stage: string; files: readonly StagedFile[]; owners: ReadonlyMap<string, string>; self: string; withDocs: boolean }): Placed {
  const realToolbox = realpathSync(opts.toolbox);
  const placed: Placed = { files: [], symlinks: [], dirs: [], skipped: [], bytes: 0, bins: [] };
  try {
    for (const f of opts.files) {
      const rel = mapPath(f.rel);
      if (!rel) continue;
      if (!opts.withDocs && SKIPPED_DOCS.some((d) => `${rel}/`.startsWith(d))) continue;
      if (f.type === "dir") {
        ensureDirInside(realToolbox, rel);
        continue;
      }
      const parent = ensureDirInside(realToolbox, path.posix.dirname(rel) === "." ? "" : path.posix.dirname(rel));
      const dest = path.join(parent, path.posix.basename(rel));
      const owner = opts.owners.get(rel);
      const existing = lstatSync(dest, { throwIfNoEntry: false });
      if (existing && owner !== opts.self) {
        // Another package's file, or one nobody recorded: keep it.
        if (!(existing.isSymbolicLink() && f.type === "symlink" && readlinkSync(dest) === f.target)) placed.skipped.push(rel);
        continue;
      }
      if (existing) rmSync(dest, { force: true, recursive: false });
      if (f.type === "symlink") {
        symlinkSync(f.target ?? "", dest);
        placed.symlinks.push(rel);
        continue;
      }
      const from = path.join(opts.stage, f.rel);
      try {
        renameSync(from, dest);
      } catch {
        copyFileSync(from, dest);
      }
      const mode = (f.mode & 0o111 ? f.mode | 0o555 : f.mode | 0o444) & 0o1777;
      chmodQuiet(dest, mode);
      placed.files.push(rel);
      placed.bytes += f.size;
      if (f.mode & 0o111 && /^usr\/s?bin\/[^/]+$/.test(rel)) placed.bins.push(path.posix.basename(rel));
    }
  } catch (err) {
    removePaths(opts.toolbox, [...placed.files, ...placed.symlinks]);
    throw err;
  }
  return placed;
}

/** An absolute link into a system path points into the toolbox instead when the toolbox has the target. */
export function relinkAbsolute(toolbox: string, rels: readonly string[]): void {
  for (const rel of rels) {
    const link = path.join(toolbox, rel);
    let target: string;
    try {
      target = readlinkSync(link);
    } catch {
      continue;
    }
    if (!path.isAbsolute(target)) continue;
    const mapped = mapPath((process.platform === "win32" ? target.replaceAll("\\", "/") : target).replace(/^\/+/, ""));
    if (!mapped || !lstatSync(path.join(toolbox, mapped), { throwIfNoEntry: false })) continue;
    const relative = path.relative(path.dirname(link), path.join(toolbox, mapped));
    rmSync(link, { force: true });
    symlinkSync(relative, link);
  }
}

/** Deletes files and links of a package, then the directories they leave empty (never the toolbox itself). */
export function removePaths(toolbox: string, rels: readonly string[]): void {
  for (const rel of rels) {
    const file = safeJoin(toolbox, rel);
    if (file) rmSync(file, { force: true });
  }
  pruneEmptyDirs(toolbox, rels);
}

function pruneEmptyDirs(toolbox: string, rels: readonly string[]) {
  const dirs = new Set<string>();
  for (const rel of rels) {
    const file = safeJoin(toolbox, rel);
    if (!file) continue;
    for (let dir = path.dirname(file); dir !== toolbox && dir.startsWith(toolbox + path.sep); dir = path.dirname(dir)) dirs.add(dir);
  }
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    try {
      rmdirSync(dir);
    } catch { /* not empty, or gone */ }
  }
}

// ---------------------------------------------------------------------------------------------
// Commands

export interface InstallOptions { reinstall?: boolean; dryRun?: boolean; withDocs?: boolean }

function owners(manifest: Manifest): Map<string, string> {
  const map = new Map<string, string>();
  for (const e of manifest.entries) for (const p of e.paths) map.set(p, e.name);
  return map;
}

function upsertEntry(manifest: Manifest, entry: ManifestEntry): void {
  manifest.entries = [...manifest.entries.filter((e) => e.id !== entry.id), entry];
}

function installedDebs(toolbox: string): DebState {
  return readDebState(toolbox);
}

export function removeDeb(toolbox: string, name: string, opts: { force?: boolean } = {}): { entry: ManifestEntry; dependents: string[] } {
  const manifest = readManifest(toolbox);
  const state = installedDebs(toolbox);
  const entry = manifest.entries.find((e) => e.kind === "deb" && e.name === name);
  if (!entry) throw new PkgError(`${name} is not installed in the toolbox by tgseek-pkg.`);
  const dependents = Object.entries(state).filter(([other, v]) => other !== name && v.depends.includes(name)).map(([other]) => other).sort();
  if (dependents.length && !opts.force) {
    throw new PkgError(`${dependents.join(", ")} ${dependents.length === 1 ? "depends" : "depend"} on ${name}. Remove ${dependents.length === 1 ? "that package" : "those packages"} first, or use --force.`);
  }
  manifest.entries = manifest.entries.filter((e) => e.id !== entry.id);
  manifest.history = [...manifest.history.filter((h) => h.id !== entry.id), {
    id: entry.id, name: entry.name, version: entry.version, kind: entry.kind, installCmd: entry.installCmd, removedAt: new Date().toISOString(),
  }].slice(-MANIFEST_HISTORY_MAX);
  delete state[name];
  commitPackage(toolbox, manifest, state, entry.paths, [], () => {});
  return { entry, dependents };
}

// Linux flock belongs to the open file description. Even SIGKILL releases it without a stale PID race.
const libc = process.platform === "linux"
  ? dlopen("libc.so.6", { flock: { args: ["i32", "i32"], returns: "i32" } }) : null;

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Removes a non-Linux `.lock-exclusive` file when its recorded PID is dead (or a half-written empty/corrupt lock has
 * aged past 2 s). Never follows symlinks.
 */
export function reapStaleLock(lock: string, now = Date.now()): boolean {
  let raw: string;
  let st: ReturnType<typeof fstatSync>;
  try {
    const nofollow = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
    const rfd = openSync(lock, constants.O_RDONLY | nofollow);
    try {
      st = fstatSync(rfd);
      if (!st.isFile() || st.size > 4096) return false;
      const buf = Buffer.alloc(st.size);
      let got = 0;
      while (got < buf.length) {
        const n = readSync(rfd, buf, got, buf.length - got, got);
        if (n <= 0) break;
        got += n;
      }
      raw = buf.subarray(0, got).toString("utf8").trim();
    } finally {
      closeSync(rfd);
    }
  } catch {
    return false;
  }
  let stale = false;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { pid?: unknown };
      if (typeof parsed?.pid === "number") stale = !isPidAlive(parsed.pid);
      else stale = now - st.mtimeMs > 2_000;
    } catch {
      const pid = Number.parseInt(raw, 10);
      if (String(pid) === raw) stale = !isPidAlive(pid);
      else stale = now - st.mtimeMs > 2_000;
    }
  } else {
    stale = now - st.mtimeMs > 2_000;
  }
  if (!stale) return false;
  // Re-verify the lock inode/metadata before unlinking so a freshly created lock from another contender is not removed.
  const again = lstatSync(lock, { throwIfNoEntry: false });
  if (!again || !again.isFile() || again.ino !== st.ino || again.mtimeMs !== st.mtimeMs || again.size !== st.size) return false;
  try {
    rmSync(lock, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** True when a package transaction directory (or non-directory replacement) exists; never follows symlinks or mutates. */
export function hasPendingPackageTransaction(root: string): boolean {
  const rootSt = lstatSync(root, { throwIfNoEntry: false });
  if (!rootSt) return false;
  if (!rootSt.isDirectory()) return true;
  const deb = path.join(root, "deb");
  const debSt = lstatSync(deb, { throwIfNoEntry: false });
  if (!debSt) return false;
  if (!debSt.isDirectory()) return true;
  return lstatSync(path.join(deb, ".transaction"), { throwIfNoEntry: false }) !== undefined;
}

export async function withToolboxLock<T>(
  root: string,
  change: () => T | Promise<T>,
  opts: { recover?: boolean } = {},
): Promise<T> {
  const deb = path.join(root, "deb");
  const existing = lstatSync(root, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory()) throw new PkgError("Invalid toolbox directory.");
  const debExisting = lstatSync(deb, { throwIfNoEntry: false });
  if (debExisting && !debExisting.isDirectory()) throw new PkgError("Invalid toolbox metadata directory.");
  if (!debExisting) mkdirSync(deb, { recursive: true });
  const lock = path.join(deb, libc ? ".lock" : ".lock-exclusive");
  const deadline = Date.now() + 30000;
  for (let delay = 5; ; delay = Math.min(200, delay * 2)) {
    let fd: number | undefined;
    try {
      fd = openSync(lock, constants.O_CREAT | constants.O_RDWR | (libc ? constants.O_NOFOLLOW : constants.O_EXCL), 0o600);
    } catch (err) {
      if (libc || (err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (reapStaleLock(lock) && Date.now() < deadline) continue;
    }
    if (fd !== undefined) {
      try {
        if (!libc) {
          writeSync(fd, `${JSON.stringify({ pid: process.pid, createdAt: Date.now() })}\n`);
        }
        if (!libc || libc.symbols.flock(fd, 2 | 4) === 0) { // LOCK_EX | LOCK_NB
          if (opts.recover !== false) recoverPackage(root);
          return await change();
        }
      } finally {
        closeSync(fd);
        if (!libc) rmSync(lock, { force: true });
      }
    }
    if (Date.now() >= deadline) throw new PkgError("Toolbox busy. Try again later.");
    await Bun.sleep(delay);
  }
}

const metadata = [MANIFEST_FILE, DEB_STATE_FILE];

function transactionFile(root: string, rel: string): string {
  const file = typeof rel === "string" && safeJoin(root, rel);
  if (!file || !file.startsWith(root + path.sep) || throughLink(root, file)
    || (file.startsWith(path.join(root, "deb") + path.sep) && rel !== DEB_STATE_FILE)) {
    throw new PkgError("Unsafe package transaction path.");
  }
  return file;
}

// A flat backup index makes replay idempotent: a missing backup was never moved or is already restored.
function recoverPackage(root: string) {
  const dir = path.join(root, "deb/.transaction");
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isDirectory()) throw new PkgError("Invalid package transaction.");
  const marker = path.join(dir, "pending");
  const pending = lstatSync(marker, { throwIfNoEntry: false });
  if (pending) {
    if (!pending.isFile() || pending.nlink !== 1) throw new PkgError("Invalid package journal.");
    const { saved, added } = JSON.parse(readFileSync(marker, "utf8")) as { saved: string[]; added: string[] };
    if (!Array.isArray(saved) || !Array.isArray(added)) throw new PkgError("Invalid package journal.");
    for (const rel of added) rmSync(transactionFile(root, rel), { force: true });
    saved.forEach((rel, i) => {
      const backup = path.join(dir, String(i));
      if (lstatSync(backup, { throwIfNoEntry: false })) {
        const file = transactionFile(root, rel);
        mkdirSync(path.dirname(file), { recursive: true });
        renameSync(backup, file);
      }
    });
    rmSync(marker);
  }
  rmSync(dir, { recursive: true, force: true });
}

function commitPackage(root: string, manifest: Manifest, state: DebState, previous: string[], incoming: string[], place: () => void) {
  const dir = path.join(root, "deb/.transaction");
  if ([...previous, ...incoming].some(rel => metadata.includes(rel))) throw new PkgError("Reserved package metadata path.");
  mkdirSync(dir, { mode: 0o700 });
  const marker = path.join(dir, "pending");
  try {
    const saved: string[] = [];
    const added: string[] = [];
    const owned = new Set(previous);
    for (const rel of new Set([...metadata, ...previous, ...incoming])) {
      const file = transactionFile(root, rel);
      let st;
      try {
        st = lstatSync(file, { throwIfNoEntry: false });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOTDIR") throw new PkgError(`Cannot create ${rel}: a file is in the way.`);
        throw err;
      }
      if (!st) added.push(rel);
      else if (metadata.includes(rel)) {
        if (!st.isFile() || st.nlink !== 1) throw new PkgError("Invalid package metadata.");
        copyFileSync(file, path.join(dir, String(saved.length)));
        saved.push(rel);
      } else if (owned.has(rel)) saved.push(rel);
    }
    writeJsonAtomic(marker, { saved, added });
    saved.forEach((rel, i) => {
      if (!metadata.includes(rel)) renameSync(transactionFile(root, rel), path.join(dir, String(i)));
    });
    place();
    writeManifest(dir, manifest);
    writeDebState(dir, state);
    for (const rel of metadata) renameSync(path.join(dir, rel), path.join(root, rel));
    rmSync(marker);
  } finally {
    recoverPackage(root);
  }
  pruneEmptyDirs(root, previous);
}

/** Bound work on the command path. Ignore oversized listings instead of picking a filesystem-dependent subset. */
function libraryEntries(dir: string, directories: boolean): string[] {
  const names: string[] = [];
  try {
    const handle = opendirSync(dir);
    try {
      for (let n = 0; ; n++) {
        const entry = handle.readSync();
        if (!entry) break;
        if (n >= 4096) return [];
        if (directories) {
          // Exclude loader separators and token expansion as well as hidden directories and links.
          if (entry.isDirectory() && /^[a-zA-Z0-9_+][a-zA-Z0-9_.+-]*$/.test(entry.name)) names.push(entry.name);
        } else if (entry.isFile() && /\.so(?:\..+)?$/.test(entry.name)) names.push(entry.name);
      }
    } finally {
      handle.closeSync();
    }
  } catch { return []; } // Optional directories can disappear during removal.
  return names;
}

/** Shared by the standalone installer and the runner. mapPath merges /lib into usr/lib. */
export function toolboxLibraries(toolbox: string) {
  const primary = [path.join(toolbox, "lib"), path.join(toolbox, "usr", "lib")];
  const candidates: string[] = [];
  for (const base of ["usr/lib", "lib", "sys/usr/lib", "sys/lib"]) {
    archLoop: for (const arch of ["x86_64-linux-gnu", "aarch64-linux-gnu"]) {
      const dir = path.join(toolbox, base, arch);
      try {
        // Do not traverse a link in any parent, including sys itself.
        let current = toolbox;
        for (const part of [...base.split("/"), arch]) {
          current = path.join(current, part);
          const st = lstatSync(current, { throwIfNoEntry: false });
          if (!st) {
            if (base === "usr/lib") primary.push(dir);
            continue archLoop;
          }
          if (!st.isDirectory()) continue archLoop;
        }
        primary.push(dir);
        for (const name of libraryEntries(dir, true)) candidates.push(path.join(dir, name));
      } catch { /* unreadable optional directory */ }
    }
  }
  const privateDirs: string[] = [];
  for (const dir of candidates.sort()) {
    if (libraryEntries(dir, false).length) privateDirs.push(dir);
    if (privateDirs.length === 64) break;
  }
  return { primary, privateDirs };
}

/** Dependencies nothing needs any more (installed only for another package). */
export function orphans(toolbox: string): string[] {
  const state = readDebState(toolbox);
  const needed = new Set<string>();
  for (const [name, v] of Object.entries(state)) if (v.explicit) { needed.add(name); }
  const queue = [...needed];
  while (queue.length) {
    const cur = queue.pop()!;
    for (const dep of state[cur]?.depends ?? []) if (!needed.has(dep) && state[dep]) { needed.add(dep); queue.push(dep); }
  }
  return Object.keys(state).filter((n) => !needed.has(n)).sort();
}

export async function install(ctx: Ctx, names: readonly string[], opts: InstallOptions = {}): Promise<void> {
  if (!names.length) throw new PkgError("Usage: tgseek-pkg install <package> [<package> …]");
  for (const n of names) if (!/^[a-z0-9][a-z0-9+.-]*$/.test(n)) throw new PkgError(`Not a package name: ${n}`);
  mkdirSync(ctx.toolbox, { recursive: true, mode: 0o755 });
  try {
    const probe = path.join(ctx.toolbox, `.write-${randomBytes(4).toString("hex")}`);
    writeFileSync(probe, "");
    rmSync(probe);
  } catch {
    throw new PkgError("The toolbox is read-only for you: only an owner installs into it. You can use what is installed (tgseek-pkg list).");
  }
  const system = readSystemPackages(ctx.statusFile);
  const universe = await loadUniverse(ctx);
  const downloads = new Map<PackageInfo, string>();
  try {
    // Never hold the lock over network I/O. Every pass resolves against the latest committed graph.
    for (;;) {
      const missing = await withToolboxLock(ctx.toolbox, () => applyPlan(ctx, names, opts, system, universe, downloads));
      if (!missing) return;
      for (const pkg of missing) {
        const label = `${pkg.name} ${pkg.version}`;
        const debFile = path.join(ctx.cache, `${pkg.sha256}-${randomBytes(6).toString("hex")}.deb`);
        downloads.set(pkg, debFile);
        if (/(^|\/)\.\.(\/|$)|^\//.test(pkg.filename) || !pkg.filename.endsWith(".deb")) throw new PkgError(`${label}: the archive names an unsafe file (${pkg.filename}).`);
        ctx.out(`Downloading ${label} (${formatBytes(pkg.size)}) from ${pkg.source}…`);
        const got = await download(`${pkg.base}/${pkg.filename}`, ctx.env, { file: debFile, maxBytes: Math.max(pkg.size, 1) + 1024 });
        if (!got) throw new PkgError(`${label} is listed in the signed index but was not found at the archive.`);
        if (got.size !== pkg.size || got.sha256 !== pkg.sha256) {
          throw new PkgError(`${label} does not match the size and SHA-256 in the signed index. Nothing was installed.`);
        }
      }
    }
  } finally {
    for (const file of downloads.values()) rmSync(file, { force: true });
  }
}

function applyPlan(ctx: Ctx, names: readonly string[], opts: InstallOptions, system: Map<string, SystemPackage>,
  universe: Universe, downloads: Map<PackageInfo, string>): PackageInfo[] | undefined {
  const manifest = readManifest(ctx.toolbox);
  const state = installedDebs(ctx.toolbox);
  const view = installedView(system, opts.reinstall ? Object.fromEntries(Object.entries(state).filter(([n]) => !names.includes(n))) : state);
  const plan = resolvePlan(universe, view, names, ctx.arch);
  const messages: string[] = [];
  const todo = plan.install.filter((p) => {
    const have = state[p.pkg.name];
    if (!have) return true;
    if (opts.reinstall && p.explicit) return true;
    // Pulled in as a dependency, though the toolbox has the name: its version does not meet a constraint, so it is replaced.
    if (p.viaDep && compareVersions(have.version, p.pkg.version) !== 0) return true;
    if (p.explicit) messages.push(`${p.pkg.name} ${have.version} is already installed in the toolbox${compareVersions(p.pkg.version, have.version) > 0 ? ` (${p.pkg.version} is available: tgseek-pkg install --reinstall ${p.pkg.name})` : ""}.`);
    return false;
  });
  const need = todo.reduce((sum, p) => sum + Math.max(p.pkg.installedSize, p.pkg.size), 0);
  const total = treeSize(ctx.toolbox);
  if (todo.length && total + need > ctx.maxBytes) throw new PkgError(capRefusal({ total, need, cap: ctx.maxBytes, entries: manifest.entries }));
  if (!opts.dryRun) {
    const missing = todo.map(p => p.pkg).filter(pkg => !downloads.has(pkg));
    if (missing.length) return missing;
    const installing = new Set(todo.map(p => p.pkg.name));
    let promoted = false;
    for (const { pkg, explicit } of plan.install) {
      const have = state[pkg.name];
      if (!explicit || !have || have.explicit || installing.has(pkg.name)) continue;
      have.explicit = true;
      const entry = manifest.entries.find(e => e.id === "deb:" + pkg.name);
      if (entry) delete entry.auto;
      promoted = true;
    }
    if (promoted) commitPackage(ctx.toolbox, manifest, state, [], [], () => {});
  }
  for (const n of plan.notes) ctx.out(`note: ${n}`);
  for (const w of plan.warnings) ctx.warn(`warning: ${w}`);
  for (const message of messages) ctx.out(message);
  if (!todo.length) return;
  const listed = todo.map((p) => `${p.pkg.name} ${p.pkg.version}`);
  ctx.out(`Installing ${listed.length > 12 ? `${listed.slice(0, 12).join(", ")} and ${listed.length - 12} more packages` : listed.join(", ")} (about ${formatBytes(need)} unpacked; the toolbox holds ${formatBytes(total)} of ${formatBytes(ctx.maxBytes)}).`);
  if (opts.dryRun) {
    ctx.out("Dry run: nothing was downloaded or unpacked.");
    return;
  }
  const staging = path.join(ctx.toolbox, "deb", "staging");
  mkdirSync(staging, { recursive: true, mode: 0o755 });
  mkdirSync(ctx.cache, { recursive: true, mode: 0o700 });
  const symlinks: string[] = [];
  let running = total;
  for (const { pkg, explicit, depends } of todo) {
    const label = `${pkg.name} ${pkg.version}`;
    const debFile = downloads.get(pkg)!;
    const stage = path.join(staging, `${pkg.name}-${randomBytes(4).toString("hex")}`);
    try {
      mkdirSync(stage, { recursive: true, mode: 0o755 });
      const { scripts } = unpackDeb(debFile, stage, ctx.env);
      const staged = collectStaged(stage, (line) => ctx.warn(`warning: ${pkg.name}: ${line}`));
      const stagedBytes = staged.reduce((sum, f) => sum + f.size, 0);
      if (running + stagedBytes > ctx.maxBytes) throw new PkgError(capRefusal({ total: running, need: stagedBytes, cap: ctx.maxBytes, entries: manifest.entries }));
      for (const w of [...describeScripts(pkg.name, scripts), ...describeFiles(pkg.name, ctx.toolbox, staged, stage, scripts.conffiles)]) ctx.warn(`warning: ${w}`);
      const previous = manifest.entries.find((e) => e.kind === "deb" && e.name === pkg.name);
      const incoming = staged.filter(f => f.type !== "dir").map(f => mapPath(f.rel)).filter((rel): rel is string => !!rel);
      let placed!: Placed;
      commitPackage(ctx.toolbox, manifest, state, previous?.paths ?? [], incoming, () => {
        placed = placeFiles({ toolbox: ctx.toolbox, stage, files: staged, owners: owners(manifest), self: pkg.name, withDocs: opts.withDocs ?? false });
        for (const rel of placed.skipped.slice(0, 3)) ctx.warn(`warning: ${pkg.name}: ${rel} already exists and belongs to something else; kept as it was.`);
        if (placed.skipped.length > 3) ctx.warn(`warning: ${pkg.name}: ${placed.skipped.length - 3} more files were kept as they were.`);
        symlinks.push(...placed.symlinks);
        running += placed.bytes;
        const now = ctx.now().toISOString();
        const prevEntry = previous;
        upsertEntry(manifest, {
          id: `deb:${pkg.name}`, name: pkg.name, version: pkg.version, kind: "deb", source: `${pkg.base} ${pkg.source}`,
          installCmd: `tgseek-pkg install ${pkg.name}`, paths: [...placed.files, ...placed.symlinks].sort(), sizeBytes: placed.bytes,
          installedAt: prevEntry?.installedAt ?? now, lastUsedAt: now, bins: placed.bins.slice(0, 40), ...(explicit || state[pkg.name]?.explicit ? {} : { auto: true }),
        });
        state[pkg.name] = { version: pkg.version, arch: pkg.arch, depends, explicit: explicit || state[pkg.name]?.explicit === true, installedAt: now };
      });
      ctx.out(`Installed ${label}: ${placed.files.length} files, ${formatBytes(placed.bytes)}${placed.bins.length ? `; commands: ${placed.bins.slice(0, 8).join(", ")}${placed.bins.length > 8 ? ", …" : ""}` : ""}.`);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }
  relinkAbsolute(ctx.toolbox, symlinks);
  const { privateDirs } = toolboxLibraries(ctx.toolbox);
  if (privateDirs.length) ctx.out(`Next sandbox commands automatically include these directories on LD_LIBRARY_PATH: ${privateDirs.join(", ")}.`);
  try {
    rmdirSync(staging);
  } catch { /* in use or not empty */ }
  ctx.out(`Done. The toolbox holds ${formatBytes(treeSize(ctx.toolbox))} of ${formatBytes(ctx.maxBytes)}. Installed commands are on PATH.`);
}

export function list(ctx: Ctx): void {
  const manifest = readManifest(ctx.toolbox);
  const entries = [...manifest.entries].sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
  const total = treeSize(ctx.toolbox);
  ctx.out(`Toolbox ${ctx.toolbox}: ${formatBytes(total)} of ${formatBytes(ctx.maxBytes)}, ${entries.length} tools.`);
  for (const e of entries) ctx.out(`${e.kind.padEnd(8)} ${e.name}${e.version ? ` ${e.version}` : ""}  ${formatBytes(e.sizeBytes)}${e.installCmd ? `  (${e.installCmd})` : ""}`);
  if (manifest.history.length) ctx.out(`Removed before: ${manifest.history.slice(-8).map((h) => `${h.name}${h.installCmd ? ` (reinstall: ${h.installCmd})` : ""}`).join("; ")}`);
}

export async function info(ctx: Ctx, name: string): Promise<void> {
  if (!/^[a-z0-9][a-z0-9+.-]*$/.test(name)) throw new PkgError(`Not a package name: ${name}`);
  const universe = await loadUniverse(ctx);
  const candidates = universe.byName.get(name);
  const pkg = candidates ? best(candidates, { name }) : null;
  if (!pkg) throw new PkgError(universe.providers.has(name) ? `${name} is a virtual package provided by: ${[...new Set(universe.providers.get(name)!.map((p) => p.pkg.name))].sort().join(", ")}` : `No package named ${name} in the configured archives.`);
  const state = readDebState(ctx.toolbox);
  const system = readSystemPackages(ctx.statusFile);
  ctx.out(`Package: ${pkg.name}`);
  ctx.out(`Version: ${pkg.version}  (${pkg.source})`);
  ctx.out(`Description: ${pkg.description}`);
  ctx.out(`Download: ${formatBytes(pkg.size)}  Unpacked: ${formatBytes(pkg.installedSize)}`);
  ctx.out(`Depends: ${pkg.depends || "(none)"}`);
  ctx.out(`Status: ${state[name] ? `installed in the toolbox (${state[name]!.version})` : system.has(name) ? `provided by the image (${system.get(name)!.version})` : "not installed"}`);
}

export const USAGE = `tgseek-pkg: Debian packages without root, unpacked into the toolbox.

  tgseek-pkg install [--reinstall] [--dry-run] [--with-docs] <package> [<package> …]
  tgseek-pkg remove [--force] <package> [<package> …]
  tgseek-pkg autoremove          remove dependencies nothing needs any more
  tgseek-pkg list                what is installed in the toolbox (every kind of tool)
  tgseek-pkg info <package>      version, size and dependencies from the signed archive

Packages and their dependencies come from the archives in /etc/apt (or TGSEEK_DEB_MIRROR); signatures and
SHA-256 hashes are checked as apt does and a failure installs nothing. Maintainer scripts never run and no
file keeps a setuid bit. Warnings name what may not work without root. Only an owner can install or remove.
`;

/** Runs one command line. Returns the exit status. */
export async function runCli(argv: readonly string[], env: Env, io: { out(line: string): void; err(line: string): void }): Promise<number> {
  const ctx = createCtx(env, { out: io.out, warn: io.err });
  const flags = new Set(argv.filter((a) => a.startsWith("--")));
  const args = argv.filter((a) => !a.startsWith("--"));
  const command = args.shift();
  try {
    if ((command === "list" || command === "info") && hasPendingPackageTransaction(ctx.toolbox)) {
      await withToolboxLock(ctx.toolbox, () => {});
    }
    switch (command) {
      case "install": {
        await install(ctx, args, { reinstall: flags.has("--reinstall"), dryRun: flags.has("--dry-run"), withDocs: flags.has("--with-docs") });
        return 0;
      }
      case "remove": return await withToolboxLock(ctx.toolbox, () => {
        if (!args.length) throw new PkgError("Usage: tgseek-pkg remove [--force] <package> …");
        for (const name of args) {
          const { entry } = removeDeb(ctx.toolbox, name, { force: flags.has("--force") });
          io.out(`Removed ${entry.name} ${entry.version}. To install it again: ${entry.installCmd}`);
        }
        const left = orphans(ctx.toolbox);
        if (left.length) io.out(`No longer needed: ${left.join(", ")} (tgseek-pkg autoremove).`);
        return 0;
      });
      case "autoremove": return await withToolboxLock(ctx.toolbox, () => {
        for (const name of orphans(ctx.toolbox)) {
          const { entry } = removeDeb(ctx.toolbox, name, { force: true });
          io.out(`Removed ${entry.name} ${entry.version}.`);
        }
        return 0;
      });
      case "list":
        list(ctx);
        return 0;
      case "info":
        if (args.length !== 1) throw new PkgError("Usage: tgseek-pkg info <package>");
        await info(ctx, args[0]!);
        return 0;
      case undefined:
      case "help":
        io.out(USAGE);
        return command ? 0 : 2;
      default:
        io.err(`tgseek-pkg: unknown command ${command}\n${USAGE}`);
        return 2;
    }
  } catch (err) {
    io.err(err instanceof PkgError ? err.message : `tgseek-pkg: ${(err as Error).stack ?? err}`);
    return 1;
  }
}

/** The lines the service appends to this module's text to make the executable script. */
export const CLI_FOOTER = `
process.exitCode = await runCli(process.argv.slice(2), process.env, { out: (l) => console.log(l), err: (l) => console.error(l) });
`;
