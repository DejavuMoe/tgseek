import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { copyFile, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { log, redact } from "../logger";
import { treeSize } from "./tgseek-pkg";
import type { ToolboxManager } from "./toolbox";

export const MAX_SNAPSHOTS = 10;
export const MAX_SNAPSHOT_NOTE = 200;
const transient = new Set([".jobs", ".inbox", ".cache"]);
const meta = z.object({
  name: z.string(),
  createdAt: z.string().datetime(),
  sizeBytes: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative(),
  note: z.string().max(MAX_SNAPSHOT_NOTE),
});
export type WorkspaceSnapshot = z.infer<typeof meta>;
export class SnapshotError extends Error {
  override name = "SnapshotError";
  constructor(message: string, readonly code: "not_found" | "busy" | "exists" | "limit" | "cap" | "changed" | "invalid_name" | "links" | "incomplete" | "invalid") {
    super(message);
  }
}

function checkName(name: string) {
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9._-]{0,47}$/.test(name) || name.includes("..")) {
    throw new SnapshotError("Invalid snapshot name. Use 1-48 lowercase letters, digits, dots, underscores or hyphens, starting with a letter or digit, without '..'.", "invalid_name");
  }
}

function directory(dir: string) {
  if (!fs.lstatSync(dir).isDirectory()) throw new SnapshotError("Invalid snapshot directory.", "invalid");
}

function readEntry(folder: string, name: string): WorkspaceSnapshot {
  checkName(name);
  directory(folder);
  const file = join(folder, ".meta.json");
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.nlink !== 1 || st.size > 4096) throw new SnapshotError("Invalid snapshot manifest.", "invalid");
  const entry = meta.parse(JSON.parse(fs.readFileSync(file, "utf8")));
  if (entry.name !== name) throw new SnapshotError("Snapshot manifest name mismatch.", "invalid");
  directory(join(folder, "payload"));
  return { ...entry, note: redact(entry.note).slice(0, MAX_SNAPSHOT_NOTE) };
}

// With no destination this is the preflight measurement. Never traverse links or open special files.
async function walk(root: string, dest?: string) {
  let sizeBytes = 0;
  let fileCount = 0;
  async function visit(dir: string, target?: string): Promise<void> {
    if (target) await mkdir(target, { mode: 0o700 });
    for (const name of await readdir(dir)) {
      if (dir === root && transient.has(name)) continue;
      const from = join(dir, name);
      const to = target && join(target, name);
      const st = await lstat(from);
      if (st.isDirectory()) await visit(from, to);
      else if (st.isFile() && st.nlink === 1) {
        sizeBytes += st.size;
        fileCount++;
        if (to) await copyFile(from, to, fs.constants.COPYFILE_EXCL);
      } else throw new SnapshotError("Snapshots cannot contain links or special files.", "links");
    }
  }
  directory(root);
  await visit(root, dest);
  return { sizeBytes, fileCount };
}

export class WorkspaceSnapshotManager {
  private active = false;
  private staging?: string;
  private warnedCount = 0;
  get busy(): boolean { return this.active; }
  get workspaceBusy(): boolean { return this.active || this.opts.busy(); }

  constructor(private readonly opts: {
    dir: string;
    ready: () => boolean;
    owner: () => string;
    toolbox: ToolboxManager;
    busy: () => boolean;
  }) {}

  private scan() {
    const { dir } = this.opts;
    const entries: WorkspaceSnapshot[] = [];
    let totalBytes = 0;
    if (!this.opts.ready() || !fs.lstatSync(dir, { throwIfNoEntry: false })) return { entries, totalBytes };
    directory(dir);
    let skipped = 0;
    for (const name of fs.readdirSync(dir)) {
      const folder = join(dir, name);
      if (folder === this.staging) continue;
      try {
        if (!this.active && name.startsWith(".tmp-")) {
          fs.rmSync(folder, { recursive: true, force: true });
          continue;
        }
        if (!this.active && name.startsWith(".replace-")) {
          // Recover a restart between overwrite renames. Only discard a backup for a valid replacement.
          const original = name.slice(".replace-".length);
          checkName(original);
          const target = join(dir, original);
          if (fs.lstatSync(target, { throwIfNoEntry: false })) {
            readEntry(target, original);
            fs.rmSync(folder, { recursive: true });
            continue;
          }
          const entry = readEntry(folder, original);
          fs.renameSync(folder, target);
          entries.push(entry);
          totalBytes += entry.sizeBytes;
          continue;
        }
        const entry = readEntry(folder, name);
        entries.push(entry);
        totalBytes += entry.sizeBytes;
      } catch {
        // A .restore-old-* directory may hold the only remaining copy of the owner's files.
        skipped++;
        try {
          const st = fs.lstatSync(folder, { throwIfNoEntry: false });
          if (st?.isDirectory()) totalBytes += treeSize(folder);
          else if (st?.isFile()) totalBytes += st.size;
        } catch {
          totalBytes += this.opts.toolbox.maxBytes;
        }
      }
    }
    if (skipped && skipped !== this.warnedCount) log.warn("Skipped invalid or recovery entries in sandbox snapshots", { skipped });
    this.warnedCount = skipped;
    return { entries, totalBytes };
  }

  list(): WorkspaceSnapshot[] {
    return this.scan().entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get totalBytes(): number {
    return this.scan().totalBytes;
  }

  private async change<T>(name: string, fn: (owner: string, folder: string, entries: WorkspaceSnapshot[], current?: WorkspaceSnapshot) => Promise<T>) {
    checkName(name);
    if (this.active || this.opts.busy()) throw new SnapshotError("The owner workspace is busy.", "busy");
    const owner = this.opts.owner();
    const entries = this.list();
    const folder = join(this.opts.dir, name);
    const current = entries.find(e => e.name === name);
    if (!current && fs.lstatSync(folder, { throwIfNoEntry: false })) throw new SnapshotError("Invalid snapshot.", "invalid");
    this.active = true;
    try {
      return await fn(owner, folder, entries, current);
    } finally {
      this.staging = undefined;
      this.active = false;
    }
  }

  create(name: string, options: { note?: string; overwrite?: boolean } = {}) {
    return this.change(name, async (owner, folder, entries, current) => {
      if (current && !options.overwrite) throw new SnapshotError("Snapshot already exists. Set overwrite to replace it.", "exists");
      if (!current && entries.length >= MAX_SNAPSHOTS) throw new SnapshotError(`At most ${MAX_SNAPSHOTS} snapshots are allowed.`, "limit");
      const note = options.note ?? "";
      if (note.length > MAX_SNAPSHOT_NOTE) throw new SnapshotError(`Snapshot note exceeds ${MAX_SNAPSHOT_NOTE} characters.`, "invalid");
      const measured = await walk(owner);
      const checkRoom = () => {
        const tools = this.opts.toolbox;
        const usage = tools.currentBytes();
        if (usage - (current?.sizeBytes ?? 0) + measured.sizeBytes > tools.maxBytes) {
          throw new SnapshotError(`Toolbox cap ${tools.maxBytes} bytes, current usage ${usage} bytes. Snapshot needs ${measured.sizeBytes} bytes.`, "cap");
        }
      };
      checkRoom();
      const { dir } = this.opts;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stage = fs.mkdtempSync(join(dir, ".tmp-"));
      this.staging = stage;
      const old = join(dir, ".replace-" + name);
      try {
        const copied = await walk(owner, join(stage, "payload"));
        if (copied.sizeBytes !== measured.sizeBytes || copied.fileCount !== measured.fileCount) throw new SnapshotError("Workspace changed during snapshot.", "changed");
        const entry = { name, createdAt: new Date().toISOString(), ...copied, note: redact(note).slice(0, MAX_SNAPSHOT_NOTE) };
        fs.writeFileSync(join(stage, ".meta.json"), JSON.stringify(entry), { mode: 0o600, flag: "wx" });
        checkRoom();
        if (current) fs.renameSync(folder, old);
        try {
          fs.renameSync(stage, folder);
        } catch (err) {
          if (current) fs.renameSync(old, folder);
          throw err;
        }
        if (current) {
          this.staging = old;
          await rm(old, { recursive: true });
        }
        return entry;
      } finally {
        await rm(stage, { recursive: true, force: true });
      }
    });
  }

  restore(name: string) {
    return this.change(name, async (owner, folder, _entries, current) => {
      if (!current) throw new SnapshotError("Snapshot not found.", "not_found");
      const stage = fs.mkdtempSync(join(this.opts.dir, ".tmp-"));
      this.staging = stage;
      try {
        const next = join(stage, "next");
        const copied = await walk(join(folder, "payload"), next);
        if (copied.sizeBytes !== current.sizeBytes || copied.fileCount !== current.fileCount) throw new SnapshotError("Incomplete snapshot.", "incomplete");
        // No awaits during the swap. Keep the rollback directory outside staging if recovery itself fails.
        const old = fs.mkdtempSync(join(this.opts.dir, ".restore-old-"));
        const installed: string[] = [];
        try {
          for (const file of fs.readdirSync(owner)) {
            if (!transient.has(file)) fs.renameSync(join(owner, file), join(old, file));
          }
          for (const file of fs.readdirSync(next)) {
            fs.renameSync(join(next, file), join(owner, file));
            installed.push(file);
          }
        } catch (err) {
          for (const file of installed) fs.renameSync(join(owner, file), join(next, file));
          for (const file of fs.readdirSync(old)) fs.renameSync(join(old, file), join(owner, file));
          fs.rmdirSync(old);
          throw err;
        }
        await rm(old, { recursive: true });
        return current;
      } finally {
        await rm(stage, { recursive: true, force: true });
      }
    });
  }

  delete(name: string) {
    return this.change(name, async (_owner, folder, _entries, current) => {
      if (!current) throw new SnapshotError("Snapshot not found.", "not_found");
      const trash = join(this.opts.dir, ".tmp-" + randomUUID());
      fs.renameSync(folder, trash);
      this.staging = trash;
      await rm(trash, { recursive: true });
      return { deleted: name };
    });
  }
}
