/**
 * The persistent toolbox (`<DATA_DIR>/sandbox/toolbox`, roadmap TB-1 … TB-4, D6 – D9): what an owner installs once
 * stays for every later command. Owners write it; a member's command reads and runs it (D8).
 *
 * `ToolboxManager` keeps three things in step:
 *   - the directory layout and the installer environment (`toolboxEnvironment`), so that an ordinary
 *     `uv tool install`, `npm install -g` or browser download lands in the toolbox without extra flags;
 *   - the `tgseek-pkg` helper, written to `bin/` at start (the image gains no program, D6);
 *   - the manifest (`manifest.json`): what `tgseek-pkg` records plus what a directory scan finds that was
 *     installed another way, with real sizes. Nothing is ever removed by itself (D9); an owner removes a tool
 *     in the Web Admin Console, and the command that installed it is remembered so it can be installed again.
 *
 * The runtime snapshot reads the cached `summary()` (a scan starts in the background when it is stale, never on the
 * turn path); after an owner command that changed an installer directory, the runner waits for a scan so the cap
 * notice is current, and the console list always carries the cap as set now.
 */
import { lstat, readdir, readFile, readlink, realpath, rm } from "node:fs/promises";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { redact } from "../logger";
// The helper's own text (the image holds no source tree): a generated copy of tgseek-pkg.ts, because the bundler
// cannot take the same file as text and as a module (scripts/gen-pkg-embed.ts).
import { HELPER_SOURCE } from "./tgseek-pkg.embedded";
import {
  withToolboxLock, hasPendingPackageTransaction, CLI_FOOTER, MANIFEST_FILE, MANIFEST_HISTORY_MAX, capRefusal, readDebState, readManifest, removeDeb, toolboxLibraries, treeSize, writeManifest,
  type Manifest, type ManifestEntry, type RemovedEntry, type ToolKind,
} from "./tgseek-pkg";

export const TOOLBOX_HELPER = "tgseek-pkg";
export const GIB = 1024 ** 3;

/** Directories an owner's installers write to; created (0755) so a member can run what is in them. */
export const TOOLBOX_DIRS = ["bin", "lib", "usr/bin", "usr/lib", "usr/share", "etc/fonts", "uv/tools", "uv/python", "npm", "browsers", "deb"];
/** Names at the top of the toolbox that are the layout itself, never a tool. */
const RESERVED_TOP = new Set(["bin", "lib", "usr", "etc", "uv", "npm", "browsers", "deb", "manifest.json", "var", "opt"]);
const HELPER_DIR = path.join("lib", "tgseek-pkg");
const SCAN_MIN_INTERVAL_MS = 10_000;
const SCAN_STALE_MS = 10 * 60_000;
const USE_FLUSH_MS = 10 * 60_000;

export class ToolboxError extends Error {
  override name = "ToolboxError";
  constructor(message: string, readonly code: "not_found" | "dependents" | "busy" | "protected", readonly dependents: string[] = []) {
    super(message);
  }
}

/**
 * Where an installer puts what it installs. Every path is inside the toolbox, so ordinary commands persist across
 * restarts: `uv tool install`, `uv python install`, `npm install -g`, `pip install --user`, Playwright and Puppeteer
 * browser downloads, `tgseek-pkg install`.
 */
export function toolboxEnvironment(toolbox: string): Record<string, string> {
  return {
    UV_TOOL_DIR: path.join(toolbox, "uv", "tools"),
    UV_TOOL_BIN_DIR: path.join(toolbox, "bin"),
    UV_PYTHON_INSTALL_DIR: path.join(toolbox, "uv", "python"),
    UV_PYTHON_BIN_DIR: path.join(toolbox, "bin"),
    // `npm install -g` puts the package in lib/node_modules and its command links in bin/.
    NPM_CONFIG_PREFIX: toolbox,
    // `pip install --user` (system packages cannot be written): packages in lib/pythonX.Y/site-packages, scripts in bin/.
    PYTHONUSERBASE: toolbox,
    PLAYWRIGHT_BROWSERS_PATH: path.join(toolbox, "browsers", "playwright"),
    PUPPETEER_CACHE_DIR: path.join(toolbox, "browsers", "puppeteer"),
    FONTCONFIG_PATH: path.join(toolbox, "etc", "fonts"),
    XDG_DATA_DIRS: `${path.join(toolbox, "usr", "share")}:/usr/share`,
    TGSEEK_TOOLBOX: toolbox,
  };
}

/** `PATH` and the library search path of a command: the toolbox first, then the image. */
export function toolboxSearchPaths(toolbox: string): { PATH: string; LD_LIBRARY_PATH: string } {
  const { primary, privateDirs } = toolboxLibraries(toolbox);
  return {
    PATH: [path.join(toolbox, "bin"), path.join(toolbox, "usr", "bin"), path.join(toolbox, "usr", "sbin"), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
    LD_LIBRARY_PATH: [...primary, ...privateDirs].join(":"),
  };
}

// ---------------------------------------------------------------------------------------------

export interface ToolView {
  id: string;
  name: string;
  version: string;
  kind: ToolKind;
  source: string;
  installCmd: string;
  sizeBytes: number;
  installedAt: string;
  lastUsedAt: string | null;
  fileCount: number;
  bins: string[];
  /** Debian packages installed for this one. */
  dependents: string[];
  auto: boolean;
}

export interface ToolboxSnapshot {
  snapshotsBytes: number;
  totalBytes: number;
  maxBytes: number;
  over: boolean;
  /** Bytes of files no listed tool owns (a download by hand, the manifest and the helper, caches). */
  otherBytes: number;
  tools: ToolView[];
  history: RemovedEntry[];
  scannedAt: string | null;
}

/** What the runtime snapshot says about the toolbox. */
export interface ToolboxSummary {
  totalBytes: number;
  maxBytes: number;
  tools: Array<{ name: string; version: string; kind: ToolKind }>;
  /** How many tools there are in all (the list is bounded). */
  count: number;
  scanned: boolean;
}

export interface ToolboxManagerOptions {
  toolbox: string;
  extraBytes?: () => number;
  /** The cap in bytes, read on every use so a console change applies at once. */
  maxBytes: () => number;
  /** True while an owner command runs: a tool is not removed under it. */
  busy?: () => boolean;
  log?: { warn(message: string, fields?: Record<string, unknown>): void };
}

function slug(name: string): string {
  return name.replace(/\//g, "+");
}

/** Strips what is not a plain name before a tool name reaches a prompt. */
export function safeToolName(name: string): string {
  return redact(name.replace(/[^\w.+@-]/g, "").slice(0, 60));
}

type ToolboxScan = Omit<ToolboxSnapshot, "snapshotsBytes" | "maxBytes" | "over">;

export class ToolboxManager {
  readonly toolbox: string;
  private cache: ToolboxScan | null = null;
  private scanning: Promise<ToolboxSnapshot> | null = null;
  private lastScanAt = 0;
  private signature = "";
  private readonly used = new Map<string, number>();
  private index = new Map<string, string[]>();

  constructor(private readonly opts: ToolboxManagerOptions) {
    this.toolbox = opts.toolbox;
  }

  get maxBytes(): number {
    return this.opts.maxBytes();
  }

  currentBytes(): number {
    return treeSize(this.toolbox) + (this.opts.extraBytes?.() ?? 0);
  }

  private withUsage(snapshot: ToolboxScan): ToolboxSnapshot {
    const snapshotsBytes = this.opts.extraBytes?.() ?? 0;
    const totalBytes = snapshot.totalBytes + snapshotsBytes;
    const maxBytes = this.maxBytes;
    return { ...snapshot, snapshotsBytes, totalBytes, maxBytes, over: totalBytes > maxBytes };
  }

  /** The layout and the helper. Idempotent; called before every owner or member command. */
  ensure(): void {
    for (const dir of [this.toolbox, ...TOOLBOX_DIRS.map((d) => path.join(this.toolbox, d))]) {
      const existing = lstatSync(dir, { throwIfNoEntry: false });
      if (existing && !existing.isDirectory()) throw new ToolboxError("Invalid sandbox toolbox directory.", "protected");
      if (!existing) mkdirSync(dir, { recursive: true, mode: 0o755 });
    }
    this.ensureHelper();
  }

  private ensureHelper(): void {
    const source = path.join(this.toolbox, HELPER_DIR, "tgseek-pkg.ts");
    const launcher = path.join(this.toolbox, "bin", TOOLBOX_HELPER);
    const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
    const files: Array<[string, string, number]> = [
      [source, `${HELPER_SOURCE}${CLI_FOOTER}`, 0o644],
      [launcher, `#!/bin/sh\n# Written by tgseek at start; changes are lost. Debian packages without root (tgseek-pkg --help).\n: "\${TGSEEK_TOOLBOX:=${quote(this.toolbox)}}"\nexport TGSEEK_TOOLBOX\nexec bun ${quote(source)} "$@"\n`, 0o755],
    ];
    for (const [file, content, mode] of files) {
      try {
        if (readFileSync(file, "utf8") === content && (process.platform === "win32" || (statSync(file).mode & 0o777) === (mode & 0o777))) continue;
      } catch { /* missing: write it */ }
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
      const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
      try {
        writeFileSync(tmp, content, { flag: "wx", mode });
        renameSync(tmp, file);
      } finally {
        rmSync(tmp, { force: true });
      }
    }
  }

  // --- reading

  private view(m: Manifest): ToolView[] {
    const state = readDebState(this.toolbox);
    return m.entries.map((e) => ({
      id: e.id, name: e.name, version: e.version, kind: e.kind, source: e.source, installCmd: e.installCmd, sizeBytes: e.sizeBytes,
      installedAt: e.installedAt, lastUsedAt: e.lastUsedAt, fileCount: e.paths.length, bins: e.bins ?? [],
      dependents: e.kind === "deb" ? Object.entries(state).filter(([n, v]) => n !== e.name && v.depends.includes(e.name)).map(([n]) => n).sort() : [],
      auto: e.auto === true,
    }));
  }

  /** The cached picture; the first call also reads the manifest and starts a scan. Cheap enough for every turn. */
  summary(): ToolboxSummary {
    if (!this.cache || Date.now() - this.lastScanAt > SCAN_STALE_MS || this.directorySignature() !== this.signature) this.refreshSoon();
    const snapshot = this.cache;
    const entries = snapshot ? snapshot.tools : this.view(readManifest(this.toolbox));
    const total = (snapshot?.totalBytes ?? entries.reduce((sum, t) => sum + t.sizeBytes, 0)) + (this.opts.extraBytes?.() ?? 0);
    const recent = (t: ToolView) => Date.parse(t.lastUsedAt ?? t.installedAt) || 0;
    // A dependency installed for another tool is not named: the tool that needed it is.
    const listed = [...entries].filter((t) => !t.auto).sort((a, b) => recent(b) - recent(a) || a.name.localeCompare(b.name));
    return {
      totalBytes: total, maxBytes: this.maxBytes, count: listed.length, scanned: snapshot !== null,
      tools: listed.slice(0, 15).map((t) => ({ name: safeToolName(t.name), version: safeToolName(t.version), kind: t.kind })),
    };
  }

  /**
   * Scans and returns the whole picture (the console). The cap is always the one set now, and a rescan runs when an
   * installer changed a directory since the last one, so neither figure is stale.
   */
  async list(opts: { fresh?: boolean } = {}): Promise<ToolboxSnapshot> {
    if (opts.fresh || !this.cache || this.directorySignature() !== this.signature) return this.scan();
    return this.withUsage(this.cache);
  }

  /** Is the toolbox over its cap, by the last scan? Used for a notice after a command. */
  overCap(): { total: number; cap: number } | null {
    if (!this.cache) return null;
    const { totalBytes, maxBytes, over } = this.withUsage(this.cache);
    return over ? { total: totalBytes, cap: maxBytes } : null;
  }

  /** Throws the refusal text of `tgseek-pkg` when `extraBytes` more would pass the cap. */
  assertRoom(extraBytes: number): void {
    const total = this.currentBytes();
    if (total + extraBytes > this.maxBytes) {
      throw new ToolboxError(capRefusal({ total, need: extraBytes, cap: this.maxBytes, entries: readManifest(this.toolbox).entries }), "protected");
    }
  }

  // --- scanning

  /** Starts a scan unless one ran very recently or is running. */
  refreshSoon(): void {
    if (this.scanning || Date.now() - this.lastScanAt < SCAN_MIN_INTERVAL_MS) return;
    void this.scan().catch((err) => this.opts.log?.warn("toolbox scan failed", { error: (err as Error).message }));
  }

  /**
   * After an owner command: when a directory an installer writes to changed (or nothing was scanned yet), scan and
   * wait for it, so the cap check that follows sees what the command installed.
   */
  async afterOwnerCommand(command: string): Promise<void> {
    this.noteUse(command);
    if (this.cache && this.directorySignature() === this.signature) return;
    try {
      await this.scan();
    } catch (err) {
      this.opts.log?.warn("toolbox scan failed", { error: (err as Error).message });
    }
  }

  /** After any command: a tool the command names was used. Flushed to the manifest at most every ten minutes per tool. */
  noteUse(command: string): void {
    if (!this.index.size) return;
    const now = Date.now();
    let touched = false;
    for (const token of command.split(/[^A-Za-z0-9._+@/-]+/)) {
      const name = token.includes("/") ? token.slice(token.lastIndexOf("/") + 1) : token;
      for (const id of this.index.get(name) ?? []) {
        if (now - (this.used.get(id) ?? 0) > USE_FLUSH_MS) touched = true;
        this.used.set(id, now);
      }
    }
    if (touched) void withToolboxLock(this.toolbox, () => this.flushUse(), { recover: false }).catch(err =>
      this.opts.log?.warn("toolbox usage lock failed", { error: (err as Error).message }));
  }

  private flushUse(): void {
    if (hasPendingPackageTransaction(this.toolbox)) {
      this.opts.log?.warn("toolbox usage flush skipped: pending package transaction; run tgseek-pkg inside the sandbox to recover");
      return;
    }
    try {
      const manifest = readManifest(this.toolbox);
      let changed = false;
      for (const entry of manifest.entries) {
        const at = this.used.get(entry.id);
        if (at !== undefined && at > (Date.parse(entry.lastUsedAt ?? "") || 0) + 1000) {
          entry.lastUsedAt = new Date(at).toISOString();
          changed = true;
        }
      }
      if (changed) writeManifest(this.toolbox, manifest);
    } catch (err) {
      this.opts.log?.warn("toolbox usage record failed", { error: (err as Error).message });
    }
  }

  private directorySignature(): string {
    const dirs = ["bin", "usr/bin", "lib", "lib/node_modules", "uv/tools", "uv/python", "browsers", "browsers/playwright", "browsers/puppeteer", "deb/installed.json"];
    return dirs.map((d) => {
      try {
        return `${d}:${statSync(path.join(this.toolbox, d)).mtimeMs}`;
      } catch {
        return `${d}:-`;
      }
    }).join("|");
  }

  scan(): Promise<ToolboxSnapshot> {
    this.scanning ??= withToolboxLock(this.toolbox, () => this.doScan(), { recover: false }).finally(() => {
      this.scanning = null;
    });
    return this.scanning;
  }

  private async doScan(): Promise<ToolboxSnapshot> {
    const root = this.toolbox;
    // Never replay or overwrite manifest over a pending package transaction from the unconfined service;
    // recovery belongs to Landlock-confined `tgseek-pkg` inside the sandbox.
    if (hasPendingPackageTransaction(root)) {
      this.opts.log?.warn("toolbox scan skipped: pending package transaction; run tgseek-pkg inside the sandbox to recover");
      this.lastScanAt = Date.now();
      if (this.cache) return this.withUsage(this.cache);
      const manifest = readManifest(root);
      const tools = this.view(manifest);
      const totalBytes = treeSize(root);
      const listed = tools.reduce((sum, t) => sum + t.sizeBytes, 0);
      return this.withUsage({
        totalBytes,
        otherBytes: Math.max(0, totalBytes - listed),
        tools,
        history: manifest.history,
        scannedAt: null,
      });
    }
    this.ensure();
    const realRoot = await realpath(root).catch(() => root);
    const signature = this.directorySignature();
    const previous = readManifest(root);
    const old = new Map(previous.entries.map((e) => [e.id, e]));
    const found: ManifestEntry[] = [];
    const roots = new Map<string, ManifestEntry>();
    const claimed = new Set<string>();
    const now = new Date().toISOString();
    const lastUsed = (id: string): string | null => {
      const at = this.used.get(id);
      const stored = old.get(id)?.lastUsedAt ?? null;
      return at !== undefined && at > (Date.parse(stored ?? "") || 0) ? new Date(at).toISOString() : stored;
    };
    const add = (e: Omit<ManifestEntry, "installedAt" | "lastUsedAt" | "sizeBytes" | "paths"> & { paths?: string[] }, prefix: string | null): ManifestEntry => {
      const entry: ManifestEntry = {
        ...e, paths: e.paths ?? (prefix ? [prefix] : []), sizeBytes: 0, installedAt: old.get(e.id)?.installedAt ?? now, lastUsedAt: lastUsed(e.id),
        // A command recorded by an earlier scan or by hand is kept; a scan never invents one it does not know.
        installCmd: e.installCmd || old.get(e.id)?.installCmd || "",
      };
      found.push(entry);
      if (prefix) roots.set(prefix, entry);
      return entry;
    };

    // Debian packages: written by tgseek-pkg; dropped when their files are gone.
    const present = (e: ManifestEntry) => e.paths.length === 0 || e.paths.slice(0, 4).some((p) => existsSync(path.join(root, p)));
    const debs = previous.entries.filter((e) => e.kind === "deb" && present(e));
    for (const e of debs) {
      found.push({ ...e, lastUsedAt: lastUsed(e.id) });
      for (const p of e.paths) claimed.add(p);
    }

    // npm: lib/node_modules/<name> and lib/node_modules/@scope/<name>
    const nm = path.join(root, "lib", "node_modules");
    const npmDirs: string[] = [];
    for (const name of await listDir(nm)) {
      if (name.startsWith(".")) continue;
      if (name.startsWith("@")) for (const sub of await listDir(path.join(nm, name))) npmDirs.push(`${name}/${sub}`);
      else npmDirs.push(name);
    }
    for (const name of npmDirs) {
      const pkg = await readJson(path.join(nm, name, "package.json"));
      const bin = pkg?.bin;
      const bins = typeof bin === "string" ? [path.posix.basename(String(pkg?.name ?? name))] : bin && typeof bin === "object" ? Object.keys(bin) : [];
      for (const b of bins) claimed.add(`bin/${b}`);
      add({ id: `npm:${slug(name)}`, name, version: typeof pkg?.version === "string" ? pkg.version : "", kind: "npm", source: "npm",
        installCmd: `npm install -g ${name}${typeof pkg?.version === "string" ? `@${pkg.version}` : ""}`, bins: bins.slice(0, 40) }, `lib/node_modules/${name}`);
    }

    // uv tools and the Pythons uv installed
    for (const name of await listDir(path.join(root, "uv", "tools"))) {
      if (name.startsWith(".")) continue;
      const bins = await binsInto(root, `uv/tools/${name}/`);
      for (const b of bins) claimed.add(`bin/${b}`);
      add({ id: `uv:${slug(name)}`, name, version: await uvToolVersion(path.join(root, "uv", "tools", name), name), kind: "uv", source: "uv",
        installCmd: `uv tool install ${name}`, bins }, `uv/tools/${name}`);
    }
    for (const name of await listDir(path.join(root, "uv", "python"))) {
      const full = path.join(root, "uv", "python", name);
      const st = await lstat(full).catch(() => null);
      const m = /^(cpython|pypy)-(\d+\.\d+\.\d+[^-]*)/.exec(name);
      if (!st?.isDirectory() || !m) continue;
      add({ id: `uv:python-${slug(name)}`, name: `${m[1]}`, version: m[2]!, kind: "uv", source: "uv python",
        installCmd: `uv python install ${m[2]}`, bins: [] }, `uv/python/${name}`);
    }

    // Browsers: browsers/<tool>/<browser>, or browsers/<browser> put there by hand
    for (const tool of await listDir(path.join(root, "browsers"))) {
      const dir = path.join(root, "browsers", tool);
      if (tool === "playwright" || tool === "puppeteer") {
        for (const browser of await listDir(dir)) {
          if (browser.startsWith(".")) continue;
          const st = await lstat(path.join(dir, browser)).catch(() => null);
          if (!st?.isDirectory()) continue;
          add({ id: `browser:${tool}-${browser}`, name: browser, version: /-(\d+)$/.exec(browser)?.[1] ?? "", kind: "browser", source: tool,
            installCmd: "", bins: [] }, `browsers/${tool}/${browser}`);
        }
      } else if (!tool.startsWith(".")) {
        add({ id: `browser:${tool}`, name: tool, version: "", kind: "browser", source: "browsers", installCmd: "", bins: [] }, `browsers/${tool}`);
      }
    }

    // Programs dropped into bin/ or usr/bin/ that nothing above claims
    for (const dir of ["bin", "usr/bin"]) {
      for (const name of await listDir(path.join(root, dir))) {
        const rel = `${dir}/${name}`;
        if (name === TOOLBOX_HELPER || name.startsWith(".") || claimed.has(rel)) continue;
        const full = path.join(root, rel);
        const st = await lstat(full).catch(() => null);
        if (!st) continue;
        if (st.isSymbolicLink()) {
          // Where the link really ends (uv links `bin/python3.12` through a minor-version directory link).
          const target = await readlink(full).catch(() => "");
          const abs = (await realpath(full).catch(() => null)) ?? path.resolve(path.dirname(full), target);
          const inside = path.relative(realRoot, abs).split(path.sep).join("/");
          if (!inside.startsWith("..") && [...roots.keys()].some((p) => inside === p || inside.startsWith(`${p}/`))) continue;
        } else if (!st.isFile()) continue;
        add({ id: `binary:${slug(name)}`, name, version: "", kind: "binary", source: "", installCmd: "", bins: [name] }, rel);
      }
    }

    // Anything else at the top of the toolbox
    for (const name of await listDir(root)) {
      if (RESERVED_TOP.has(name) || name.startsWith(".")) continue;
      add({ id: `other:${slug(name)}`, name, version: "", kind: "other", source: "", installCmd: "", bins: [] }, name);
    }

    // One walk: the total, and the size of what each root holds.
    const sizes = new Map<string, number>();
    let total = 0;
    let manifestBytes = 0;
    const inodes = new Set<string>();
    const walk = async (dir: string, rel: string): Promise<void> => {
      let names: import("node:fs").Dirent[];
      try {
        names = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of names) {
        const relPath = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          await walk(path.join(dir, entry.name), relPath);
        } else if (entry.isFile()) {
          const st = await lstat(path.join(dir, entry.name)).catch(() => null);
          if (!st) continue;
          if (st.nlink > 1) {
            const key = `${st.dev}:${st.ino}`;
            if (inodes.has(key)) continue;
            inodes.add(key);
          }
          total += st.size;
          if (relPath === MANIFEST_FILE) manifestBytes = st.size;
          const segments = relPath.split("/");
          for (let k = Math.min(segments.length, 4); k >= 1; k--) {
            const prefix = segments.slice(0, k).join("/");
            if (roots.has(prefix)) {
              sizes.set(prefix, (sizes.get(prefix) ?? 0) + st.size);
              break;
            }
          }
        }
      }
    };
    await walk(root, "");
    for (const [prefix, entry] of roots) entry.sizeBytes = sizes.get(prefix) ?? 0;
    for (const entry of found) {
      if (entry.kind === "binary" || entry.kind === "other") {
        const st = await lstat(path.join(root, entry.paths[0] ?? "")).catch(() => null);
        if (st?.isFile() && entry.sizeBytes === 0) entry.sizeBytes = st.size;
      }
    }

    const entries = found
      .filter((e, i, all) => all.findIndex((o) => o.id === e.id) === i)
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
    const manifest: Manifest = { ...previous, entries };
    try {
      writeManifest(root, manifest);
      total += lstatSync(path.join(root, MANIFEST_FILE)).size - manifestBytes;
    } catch (err) {
      this.opts.log?.warn("toolbox manifest not written", { error: (err as Error).message });
    }
    const listed = entries.reduce((sum, e) => sum + e.sizeBytes, 0);
    const snapshot: ToolboxScan = {
      totalBytes: total, otherBytes: Math.max(0, total - listed),
      tools: this.view(manifest), history: manifest.history, scannedAt: new Date().toISOString(),
    };
    this.cache = snapshot;
    this.lastScanAt = Date.now();
    this.signature = signature;
    this.index = new Map();
    for (const e of entries) {
      for (const key of [e.name, ...(e.bins ?? [])]) {
        const list = this.index.get(key) ?? [];
        list.push(e.id);
        this.index.set(key, list);
      }
    }
    return this.withUsage(snapshot);
  }

  // --- removing (D9: only on request)

  /** Removes one tool. Returns what to run to install it again. */
  async remove(id: string, opts: { force?: boolean } = {}): Promise<{ id: string; name: string; version: string; installCmd: string; dependents: string[] }> {
    if (this.opts.busy?.()) throw new ToolboxError("The owner sandbox is running a command; try again when it has finished.", "busy");
    const result = await withToolboxLock(this.toolbox, () => this.removeLocked(id, opts), { recover: false });
    this.lastScanAt = 0;
    await this.scan();
    return result;
  }

  private async removeLocked(id: string, opts: { force?: boolean }) {
    if (hasPendingPackageTransaction(this.toolbox)) {
      throw new ToolboxError("A pending Debian package transaction exists; run tgseek-pkg inside the sandbox to recover it first.", "busy");
    }
    const manifest = readManifest(this.toolbox);
    const entry = manifest.entries.find((e) => e.id === id);
    if (!entry) throw new ToolboxError("No such tool in the toolbox.", "not_found");
    let dependents: string[] = [];
    if (entry.kind === "deb") {
      try {
        dependents = removeDeb(this.toolbox, entry.name, { force: opts.force }).dependents;
      } catch (err) {
        const needing = Object.entries(readDebState(this.toolbox)).filter(([n, v]) => n !== entry.name && v.depends.includes(entry.name)).map(([n]) => n).sort();
        throw new ToolboxError((err as Error).message, "dependents", needing);
      }
    } else {
      const realRoot = await realpath(this.toolbox);
      const targets = [...entry.paths];
      for (const bin of entry.bins ?? []) {
        if (entry.kind === "uv") targets.push(`bin/${bin}`);
        if (entry.kind !== "npm" || path.basename(bin) !== bin) continue;
        const link = path.join(realRoot, "bin", bin);
        const prefix = path.join(realRoot, entry.paths[0] ?? "");
        if (!(await lstat(link).catch(() => null))?.isSymbolicLink()) continue;
        const target = await realpath(link).catch(() => null);
        if (target?.startsWith(prefix + path.sep)) targets.unshift(`bin/${bin}`);
      }
      if (entry.kind === "uv" && entry.id.startsWith("uv:python-")) {
        // The minor-version links uv keeps next to an interpreter go with it.
        const dir = path.basename(entry.paths[0] ?? "");
        for (const name of await listDir(path.join(this.toolbox, "uv", "python"))) {
          const link = await readlink(path.join(this.toolbox, "uv", "python", name)).catch(() => null);
          if (link && path.basename(link.replace(/\/+$/, "")) === dir) targets.push(`uv/python/${name}`);
        }
        // `bin/python3.12` and the like: links that end inside this interpreter.
        const real = await realpath(path.join(this.toolbox, entry.paths[0] ?? "")).catch(() => null);
        if (real) {
          for (const name of await listDir(path.join(this.toolbox, "bin"))) {
            const end = await realpath(path.join(this.toolbox, "bin", name)).catch(() => null);
            if (end && end.startsWith(real + path.sep)) targets.push(`bin/${name}`);
          }
        }
      }
      for (const rel of targets) {
        const abs = path.resolve(this.toolbox, rel);
        const inside = path.relative(this.toolbox, abs);
        const top = inside.split(path.sep)[0] ?? "";
        if (!inside || inside.startsWith("..") || path.isAbsolute(inside) || (inside === top && RESERVED_TOP.has(top)) || !rel.trim()) {
          throw new ToolboxError(`Refusing to remove ${rel}.`, "protected");
        }
        const parent = await realpath(path.dirname(abs)).catch(() => null);
        if (parent === null) continue;
        if (parent !== realRoot && !parent.startsWith(realRoot + path.sep)) throw new ToolboxError(`Refusing to remove ${rel}: it is reached through a link.`, "protected");
        await rm(abs, { recursive: true, force: true });
      }
      const fresh = readManifest(this.toolbox);
      fresh.entries = fresh.entries.filter((e) => e.id !== id);
      fresh.history = [...fresh.history.filter((h) => h.id !== id), {
        id, name: entry.name, version: entry.version, kind: entry.kind, installCmd: entry.installCmd, removedAt: new Date().toISOString(),
      }].slice(-MANIFEST_HISTORY_MAX);
      writeManifest(this.toolbox, fresh);
    }
    return { id, name: entry.name, version: entry.version, installCmd: entry.installCmd, dependents };
  }
}

// --- helpers

async function listDir(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).sort();
  } catch {
    return [];
  }
}

async function readJson(file: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = JSON.parse(await readFile(file, "utf8")) as unknown;
    return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The commands in `bin/` that are links into `prefix` (a directory of the toolbox, with a trailing slash). */
async function binsInto(toolbox: string, prefix: string): Promise<string[]> {
  const out: string[] = [];
  for (const name of await listDir(path.join(toolbox, "bin"))) {
    const full = path.join(toolbox, "bin", name);
    const link = await readlink(full).catch(() => null);
    if (link === null) continue;
    const target = path.relative(toolbox, path.resolve(path.dirname(full), link)).split(path.sep).join("/");
    if (`${target}/`.startsWith(prefix) || target.startsWith(prefix)) out.push(name);
    if (out.length >= 40) break;
  }
  return out;
}

async function uvToolVersion(dir: string, name: string): Promise<string> {
  const normalized = name.toLowerCase().replace(/[-_.]+/g, "_");
  for (const py of await listDir(path.join(dir, "lib"))) {
    for (const entry of await listDir(path.join(dir, "lib", py, "site-packages"))) {
      const m = /^(.+?)-(\d[^-]*)\.dist-info$/.exec(entry);
      if (m && m[1]!.toLowerCase().replace(/[-_.]+/g, "_") === normalized) return m[2]!;
    }
  }
  return "";
}
