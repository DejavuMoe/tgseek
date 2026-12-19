import { dlopen } from "bun:ffi";
import { createHash, randomUUID } from "node:crypto";
import fs, { type Stats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { log } from "../logger";
import type { ListedEntry, SandboxViewArea, WriteDir } from "./runner";

const MAX_ENTRIES = 5000;
const MAX_MOVED = 2000;
const MAX_AUDIT_BYTES = 512 * 1024;
const MAX_AUDIT_READ_BYTES = 600 * 1024;
const system = /^(?:\.inbox$|\.jobs$|\.layout-v2$|\.sandbox-meta|\.sandbox-admin-audit|\.sandbox-write-|\.tmp$|\.cache$|toolbox$|scopes$|snapshots$|skills$|@workspace$)/i;
const metadata = z.strictObject({
  version: z.literal(1), tmpManaged: z.boolean(), tmpAdoptedAt: z.number().int().nonnegative(),
  movedAt: z.record(z.string().startsWith("tmp/").max(1024), z.number().int().nonnegative()),
});
type Meta = z.infer<typeof metadata>;
type Item = { rel: string; st: Stats };
type Counts = { deletedCount: number; failedCount: number; freedBytes: number; movedCount: number };
type Failure = { path: string; reason: string };
type Mode = "expired" | "all";
type AuditDestination = "temp" | "persistent" | "";
type AuditMeta = { destination: AuditDestination; cleanMode: Mode | "" };
export type TemporaryPruneResult =
  | { status: "busy" }
  | { status: "skipped" }
  | { status: "pruned"; deletedFiles: number; freedBytes: number };

export class FileOperationError extends Error {
  constructor(readonly code: "invalid" | "busy" | "conflict" | "audit" | "io") { super(code); }
}

function check(ok: unknown, code: FileOperationError["code"] = "invalid"): asserts ok {
  if (!ok) throw new FileOperationError(code);
}

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function etag(st: Stats) {
  return hash([st.dev, st.ino, st.size, st.mtimeMs].join(":"));
}

function stat(file: string) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

function atomicWrite(file: string, text: string) {
  const tmp = file + "." + randomUUID();
  fs.writeFileSync(tmp, text, { flag: "wx", mode: 0o600, flush: true });
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.unlinkSync(tmp);
    throw err;
  }
}

// The parent descriptors are pinned by openWriteDir. RENAME_NOREPLACE also closes the leaf race.
function moveExclusive(from: string, to: string) {
  const libc = dlopen("libc.so.6", { renameat2: { args: ["i32", "ptr", "i32", "ptr", "u32"], returns: "i32" } });
  try {
    check(libc.symbols.renameat2(-100, Buffer.from(from + "\0"), -100, Buffer.from(to + "\0"), 1) === 0, "conflict");
  } finally {
    libc.close();
  }
}

export class SandboxFiles {
  private readonly base: string;
  private readonly tmp: string;
  private readonly metaPath: string;
  private readonly identityPath: string;
  busy = false;

  constructor(private readonly opts: {
    root: string;
    ensureLayout: () => void;
    ensureRoot: () => string;
    busy: () => boolean;
    days: () => number;
    now: () => number;
    clean: (name: string) => string;
    protected: (rel: string) => boolean;
    open: (dir: string, create: boolean) => WriteDir;
  }) {
    this.base = dirname(opts.root);
    this.tmp = join(opts.root, "tmp");
    this.metaPath = join(this.base, ".sandbox-meta-v1.json");
    this.identityPath = join(this.base, ".sandbox-meta-v1.identity");
  }

  private ready() {
    return stat(this.base)?.isDirectory() && stat(join(this.base, ".layout-v2"))?.isFile() && stat(this.opts.root)?.isDirectory();
  }

  // Bind the authorization to the actual directories, even across a restart or a command replacing tmp/.
  private identity() {
    const owner = fs.lstatSync(this.opts.root);
    const tmp = fs.lstatSync(this.tmp);
    check(owner.isDirectory() && tmp.isDirectory() && tmp.dev === owner.dev);
    return hash([owner.dev, owner.ino, owner.birthtimeMs, tmp.ino, tmp.birthtimeMs].join(":"));
  }

  private read(): Meta | null {
    try {
      if (!this.ready() || !stat(this.tmp)?.isDirectory()) return null;
      const id = stat(this.identityPath);
      const file = stat(this.metaPath);
      if (!id?.isFile() || id.size !== 24 || id.nlink !== 1 || !file?.isFile() || file.nlink !== 1 || file.size > 9_000_000) return null;
      if (fs.readFileSync(this.identityPath, "utf8") !== this.identity()) return null;
      const meta = metadata.parse(JSON.parse(fs.readFileSync(this.metaPath, "utf8")));
      return meta.tmpManaged && Object.keys(meta.movedAt).length <= MAX_MOVED ? meta : null;
    } catch {
      return null;
    }
  }

  managed() { return this.read() !== null; }

  /** Reads only metadata and directory stats needed to classify owner/tmp. */
  tmpState(): "managed" | "disabled" | "unmanaged_existing" | "missing" {
    const meta = this.read();
    if (meta) return this.opts.days() ? "managed" : "disabled";
    return this.ready() && stat(this.tmp)?.isDirectory() ? "unmanaged_existing" : "missing";
  }

  invalidate() {
    for (const file of [this.metaPath, this.identityPath]) if (stat(file)) fs.unlinkSync(file);
  }

  private save(meta: Meta) {
    atomicWrite(this.metaPath, JSON.stringify(meta));
  }

  private mark(now: number): Meta {
    const meta: Meta = { version: 1, tmpManaged: true, tmpAdoptedAt: now, movedAt: {} };
    const identity = this.identity();
    this.invalidate();
    atomicWrite(this.identityPath, identity);
    this.save(meta);
    return meta;
  }

  ensureManagedTmp(now = this.opts.now()) {
    if (stat(this.tmp)) return;
    fs.mkdirSync(this.tmp, { mode: 0o700 });
    this.mark(now);
  }

  private valid(rel: string) {
    return rel.length <= 1024 && rel.isWellFormed() && !/[\\\x00-\x1f\x7f-\x9f]/.test(rel) && !this.opts.protected(rel) &&
      rel.split("/").every(s => s && s !== "." && s !== ".." && !/^[a-z]:/i.test(s) && !system.test(s) && this.opts.clean(s) === s);
  }

  private expires(meta: Meta, rel: string, st: Stats) {
    const days = this.opts.days();
    return days ? Math.max(Math.round(st.mtimeMs), Math.round(st.ctimeMs), meta.movedAt[rel] ?? 0, meta.tmpAdoptedAt) + days * 86_400_000 : null;
  }

  listing(area: SandboxViewArea, path: string, listed: { entries: ListedEntry[]; truncated: boolean }) {
    const meta = this.read();
    const retentionDays = this.opts.days();
    const writable = area === "owner";
    const tmpState = meta ? (retentionDays ? "managed" : "disabled") : this.ready() && stat(this.tmp) ? "unmanaged_existing" : "missing";
    const entries = listed.entries.filter(item => !this.opts.protected(item.name)).map(({ name, type, size, info }) => {
      const rel = path === "." ? name : path + "/" + name;
      const local = writable ? rel : rel.startsWith("owner/") ? rel.slice(6) : "";
      const shown = this.opts.clean(name);
      const isSystem = !this.valid(rel) || !(info.isDirectory() || (info.isFile() && info.nlink === 1));
      const temp = !isSystem && meta !== null && (local === "tmp" || local.startsWith("tmp/"));
      const editable = writable && !isSystem && local !== "tmp";
      return {
        name: shown, ...(shown !== name ? { masked: true as const } : {}), type, size, mtimeMs: Math.round(info.mtimeMs),
        relPath: isSystem ? null : rel, tier: isSystem ? "system" : temp ? "temp" : "persistent",
        isDot: name.startsWith("."), isSystem, deletable: editable, movable: editable,
        expiresAt: temp && info.isFile() ? this.expires(meta, local, info) : null, etag: etag(info),
      };
    });
    const tmpStats = { fileCount: 0, totalBytes: 0, expiredCount: 0, expiredBytes: 0 };
    if (meta) {
      const now = this.opts.now();
      try {
        for (const { rel, st } of this.scan(["tmp"], "stats")[0]!) {
          if (!st.isFile()) continue;
          tmpStats.fileCount++;
          tmpStats.totalBytes += st.size;
          if ((this.expires(meta, rel, st) ?? Infinity) <= now) {
            tmpStats.expiredCount++;
            tmpStats.expiredBytes += st.size;
          }
        }
      } catch { /* A concurrent writer may have removed the directory. */ }
    }
    const summary = {
      area, writable, tmpState, retentionDays, tmpStats, dotCount: entries.filter(e => e.isDot).length,
      systemDotCount: entries.filter(e => e.isDot && e.isSystem).length, totalListed: entries.length,
    };
    return { path: this.opts.clean(path), entries, truncated: listed.truncated, summary };
  }

  private withDir<T>(rel: string, create: boolean, fn: (dir: WriteDir) => T) {
    const dir = this.opts.open(join(this.opts.root, rel), create);
    try {
      dir.verify();
      return fn(dir);
    } finally {
      dir.close();
    }
  }

  // Walk every existing prefix, including when a move destination needs new parents.
  private lookup(rel: string) {
    check(this.ready() && this.valid(rel));
    const root = fs.lstatSync(this.opts.root);
    const realRoot = fs.realpathSync(this.opts.root);
    let current = this.opts.root;
    const parts = rel.split("/");
    for (const [i, part] of parts.entries()) {
      current = join(current, part);
      const st = stat(current);
      if (!st) return;
      check(st.dev === root.dev && !st.isSymbolicLink());
      if (i === parts.length - 1) {
        check(fs.realpathSync(current) === join(realRoot, rel));
        return st;
      }
      check(st.isDirectory());
    }
  }

  // One shared budget for the complete batch. A post-order plan never includes an unvisited subtree.
  private scan(paths: string[], purpose: "delete" | "move" | "clean" | "all" | "stats", recursive = true) {
    const temp = purpose === "stats" || purpose === "clean" || purpose === "all";
    let remaining = temp ? MAX_ENTRIES : MAX_ENTRIES - paths.length;
    check(new Set(paths).size === paths.length);
    return paths.map(rel => {
      check(!paths.some(p => rel.startsWith(p + "/")) && (temp || rel !== "tmp"));
      const root = this.lookup(rel);
      check(root && (!temp || root.isDirectory()));
      const result: Item[] = [];
      const visit = (name: string, st: Stats, depth: number): boolean => {
        const valid = st.dev === root.dev && this.valid(name) &&
          (st.isDirectory() || (st.isFile() && st.nlink === 1) || (depth && (purpose === "delete" || purpose === "all") && st.isSymbolicLink()));
        if (!valid && temp) return false;
        check(valid);
        if (st.isDirectory()) {
          let complete = true;
          this.withDir(name, false, dir => {
            const stream = fs.opendirSync(dir.at("."));
            try {
              for (let child = stream.readSync(); child; child = stream.readSync()) {
                check(recursive, "conflict");
                if (purpose === "stats" && (remaining <= 0 || depth >= 32)) { complete = false; break; }
                if (purpose === "clean" || purpose === "all") {
                  if (remaining <= 0 || depth >= 32) { complete = false; break; }
                  remaining--;
                } else check(--remaining >= 0 && depth < 32);
                const info = fs.lstatSync(dir.at(child.name));
                if (!visit(name + "/" + child.name, info, depth + 1)) complete = false;
              }
            } finally {
              stream.closeSync();
            }
          });
          if (!complete) return false;
        }
        result.push({ rel: name, st });
        return true;
      };
      visit(rel, root, 0);
      return result;
    });
  }

  private checked<T>({ rel, st }: Item, fn: (at: string) => T) {
    return this.withDir(dirname(rel), false, parent => {
      const at = parent.at(basename(rel));
      const current = fs.lstatSync(at);
      check(st.dev === current.dev && st.ino === current.ino && st.mode === current.mode, "conflict");
      if (st.isFile()) check(current.nlink === 1 && etag(st) === etag(current), "conflict");
      return fn(at);
    });
  }

  private audit(entry: object) {
    const path = join(this.base, ".sandbox-admin-audit.jsonl");
    const line = JSON.stringify(entry) + "\n";
    try {
      const current = stat(path);
      check(!current || (current.isFile() && current.nlink === 1), "audit");
      if (current && current.size + Buffer.byteLength(line) > MAX_AUDIT_BYTES) fs.renameSync(path, path + ".1");
      const fd = fs.openSync(path, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
      try {
        const st = fs.fstatSync(fd);
        check(st.isFile() && st.nlink === 1, "audit");
        fs.fchmodSync(fd, 0o600);
        fs.writeFileSync(fd, line);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      throw new FileOperationError("audit");
    }
  }

  /** Returns only the safe, projected tail of the administrator file-operation audit. */
  readSandboxAdminAudit(limit = 50) {
    const wanted = Math.min(200, Math.max(1, Math.floor(limit)));
    let remainingBytes = MAX_AUDIT_READ_BYTES;
    const readTail = (file: string): string[] => {
      let fd: number | undefined;
      try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1 || remainingBytes <= 0) return [];
        const bytes = Math.min(st.size, remainingBytes);
        const buffer = Buffer.alloc(bytes);
        if (bytes && fs.readSync(fd, buffer, 0, bytes, Math.max(0, st.size - bytes)) !== bytes) return [];
        remainingBytes -= bytes;
        return buffer.toString("utf8").split(/\r?\n/).filter(Boolean).reverse();
      } catch {
        return [];
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    };
    const entries: Array<Record<string, unknown>> = [];
    for (const file of [join(this.base, ".sandbox-admin-audit.jsonl"), join(this.base, ".sandbox-admin-audit.jsonl.1")]) {
      for (const line of readTail(file)) {
        try {
          const raw = JSON.parse(line) as Record<string, unknown>;
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
          const stringField = (name: string) => typeof raw[name] === "string" ? raw[name] : "";
          const enumField = <T extends string>(name: string, allowed: readonly T[], fallback: T) =>
            typeof raw[name] === "string" && allowed.includes(raw[name] as T) ? raw[name] as T : fallback;
          const numberField = (name: string, max = Number.MAX_SAFE_INTEGER) =>
            typeof raw[name] === "number" && Number.isFinite(raw[name]) ? Math.min(max, Math.max(0, Math.floor(raw[name] as number))) : 0;
          const pathHashes = Array.isArray(raw.pathHashes)
            ? raw.pathHashes.filter((value): value is string => typeof value === "string" && /^[0-9a-f]{24}$/i.test(value)).slice(0, MAX_MOVED)
            : [];
          const action = stringField("action");
          entries.push({
            opId: stringField("opId"), ts: numberField("ts"), phase: enumField("phase", ["start", "end", ""], ""), actor: stringField("actor"),
            action, area: stringField("area"), count: numberField("count"), pathHashes,
            outcome: stringField("outcome"), deletedCount: numberField("deletedCount"), failedCount: numberField("failedCount"),
            freedBytes: numberField("freedBytes"), movedCount: numberField("movedCount", MAX_MOVED),
            destination: action === "move" ? enumField("destination", ["temp", "persistent", ""], "") : "",
            cleanMode: action === "clean-temp" ? enumField("cleanMode", ["expired", "all", ""], "") : "",
          });
          if (entries.length >= wanted) return entries;
        } catch { /* Corrupt or partially-written lines are ignored. */ }
      }
    }
    return entries;
  }

  private record<T>(action: string, paths: string[], fn: (counts: Counts) => T, actor: "admin" | "scheduler" = "admin", meta: AuditMeta = { destination: "", cleanMode: "" }) {
    const common = { opId: randomUUID(), actor, action, area: "owner", count: paths.length, pathHashes: paths.map(hash) };
    const counts = { deletedCount: 0, failedCount: 0, freedBytes: 0, movedCount: 0 };
    this.audit({ ...common, ts: this.opts.now(), phase: "start", outcome: "pending", ...counts, ...meta });
    let outcome = "failed";
    try {
      const result = fn(counts);
      outcome = counts.failedCount ? "partial" : "success";
      return result;
    } finally {
      if (outcome === "failed") counts.failedCount ||= 1;
      try {
        this.audit({ ...common, ts: this.opts.now(), phase: "end", outcome, ...counts, ...meta });
      } catch (err) {
        log.warn("Sandbox audit result could not be recorded", { opId: common.opId });
        throw err;
      }
    }
  }

  // No await inside the critical section. The runner includes this flag in the owner workspace lock.
  private change<T>(fn: () => T) {
    check(!this.busy && !this.opts.busy(), "busy");
    this.busy = true;
    try {
      return fn();
    } catch (err) {
      if (err instanceof FileOperationError) throw err;
      throw new FileOperationError("io");
    } finally {
      this.busy = false;
    }
  }

  adopt() {
    return this.change(() => {
      this.opts.ensureLayout();
      return this.record("adopt-tmp", ["tmp"], () => {
        const existing = this.ready() && stat(this.tmp);
        if (existing) this.identity();
        this.opts.ensureRoot();
        const meta = existing ? this.mark(this.opts.now()) : this.read();
        check(meta, "io");
        const { tmpAdoptedAt } = meta;
        return { ok: true, tmpState: "managed", tmpAdoptedAt };
      });
    });
  }

  private forgetMissing(meta: Meta) {
    for (const rel of Object.keys(meta.movedAt)) {
      try {
        if (!this.lookup(rel)) delete meta.movedAt[rel];
      } catch { /* Keep the full TTL if the path cannot be checked. */ }
    }
  }

  private remove(item: Item, counts: Counts, meta: Meta | null) {
    const { rel, st } = item;
    this.checked(item, at => st.isDirectory() ? fs.rmdirSync(at) : fs.unlinkSync(at));
    if (meta) delete meta.movedAt[rel];
    counts.deletedCount++;
    if (st.isFile()) counts.freedBytes += st.size;
  }

  delete({ paths, expectedEtags, allowNonEmptyDirs }: {
    paths: string[]; expectedEtags?: Record<string, string>; allowNonEmptyDirs?: boolean;
  }) {
    return this.change(() => {
      const plans = this.scan(paths, "delete", allowNonEmptyDirs === true);
      for (const plan of plans) {
        const { rel, st } = plan.at(-1)!;
        if (expectedEtags) check(expectedEtags[rel] === etag(st), "conflict");
      }
      const meta = this.read();
      return this.record("delete", paths, counts => {
        const deleted: string[] = [];
        const failed: Failure[] = [];
        for (const plan of plans) {
          const { rel } = plan.at(-1)!;
          try {
            for (const item of plan) this.remove(item, counts, meta);
            deleted.push(rel);
          } catch {
            failed.push({ path: rel, reason: "changed_or_unavailable" });
            counts.failedCount++;
          }
        }
        if (meta) {
          this.forgetMissing(meta);
          this.save(meta);
        }
        return { ok: true, deleted, failed, freedBytes: counts.freedBytes };
      });
    });
  }

  move({ paths, destination }: { paths: string[]; destination: "temp" | "persistent" }) {
    return this.change(() => {
      check(process.platform === "linux", "io");
      const into = destination === "temp";
      let meta = this.read();
      const now = this.opts.now();
      const plans = this.scan(paths, "move").map(plan => {
        const source = plan.at(-1)!;
        const from = source.rel;
        check(from.startsWith("tmp/") !== into);
        const to = into ? "tmp/" + from : from.slice(4);
        check(into || !(to === "tmp" || to.startsWith("tmp/")));
        check(!this.lookup(to), "conflict");
        return { source, from, to, plan };
      });
      if (into) {
        check(meta || !stat(this.tmp), "conflict");
        meta ??= { version: 1, tmpManaged: true, tmpAdoptedAt: now, movedAt: {} };
        this.forgetMissing(meta);
        for (const { plan, to } of plans) {
          meta.movedAt[to] = now;
          for (const { rel, st } of plan) {
            check(rel.length + 4 <= 1024);
            if (st.isFile()) meta.movedAt["tmp/" + rel] = now;
          }
        }
        check(Object.keys(meta.movedAt).length <= MAX_MOVED, "conflict");
      }
      return this.record("move", paths, counts => {
        const moved: Array<{ from: string; to: string }> = [];
        const failed: Failure[] = [];
        if (into && meta) {
          this.ensureManagedTmp(now);
          // Persist the fresh TTL before the rename, so a crash cannot expose old files to pruning.
          this.save(meta);
        }
        for (const { source, from, to } of plans) {
          try {
            this.checked(source, at => this.withDir(dirname(to), true, dir => moveExclusive(at, dir.at(basename(to)))));
            moved.push({ from, to });
            counts.movedCount++;
          } catch {
            failed.push({ path: from, reason: "changed_or_unavailable" });
            counts.failedCount++;
          }
        }
        if (meta) {
          this.forgetMissing(meta);
          this.save(meta);
        }
        return { ok: true, moved, failed };
      }, "admin", { destination, cleanMode: "" });
    });
  }

  private cleanup(meta: Meta, mode: Mode, dryRun: boolean, now: number, actor: "admin" | "scheduler") {
    const kept = new Set<string>();
    const plan: Item[] = [];
    let deletedFiles = 0;
    let freedBytes = 0;
    for (const item of this.scan(["tmp"], mode === "all" ? "all" : "clean")[0]!) {
      const { rel, st } = item;
      if (rel === "tmp") continue;
      if (st.isDirectory() ? kept.has(rel) : mode === "expired" && (this.expires(meta, rel, st) ?? Infinity) > now) {
        kept.add(dirname(rel));
        continue;
      }
      plan.push(item);
      if (!st.isDirectory()) {
        deletedFiles++;
        if (st.isFile()) freedBytes += st.size;
      }
    }
    const result = { ok: true, dryRun, mode, deletedFiles, deletedDirs: plan.length - deletedFiles, freedBytes };
    if (dryRun) return result;
    return this.record("clean-temp", plan.map(item => item.rel), counts => {
      for (const item of plan) this.remove(item, counts, meta);
      this.forgetMissing(meta);
      this.save(meta);
      return result;
    }, actor, { destination: "", cleanMode: mode });
  }

  clean({ mode, dryRun = false }: { mode: Mode; dryRun?: boolean }) {
    const run = () => {
      const meta = this.read();
      check(meta && this.opts.days() > 0, "conflict");
      return this.cleanup(meta, mode, dryRun, this.opts.now(), "admin");
    };
    return dryRun ? run() : this.change(run);
  }

  async pruneTemporary(now: number) {
    if (this.busy || this.opts.busy()) return { status: "busy" } as const;
    if (!this.opts.days()) return { status: "skipped" } as const;
    const meta = this.read();
    if (!meta) return { status: "skipped" } as const;
    const result = await this.change(() => this.cleanup(meta, "expired", false, now, "scheduler"));
    return { status: "pruned", deletedFiles: result.deletedFiles, freedBytes: result.freedBytes } as const;
  }
}
