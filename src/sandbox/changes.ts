/**
 * DU-51: which files of a workspace a sandbox command created or changed. The workspace is listed before and after
 * the command (names, sizes and modification times, never contents); the difference goes into the command's record.
 * Symbolic links are not followed and only regular files count. Directories that hold dependencies or caches are
 * left out, and a workspace with more entries than the cap is not compared at all: the record then says so.
 *
 * The listing runs in the service, over a directory the command controls: every entry it looks at (a file, a
 * directory, anything else) counts against one budget, and so does the length of the paths kept. The runtime reads
 * a directory as a whole, so one whose own size says it holds far more entries than the budget is not opened at
 * all, and one directory is read at a time. A directory that is no longer the one that was looked at is not listed.
 */
import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import type { SandboxFileChange, SandboxRunChanges } from "../db/repo/sandbox-runs";
import { SANDBOX_RUN_CHANGED_FILES } from "../db/repo/sandbox-runs";

/** Entries (files, directories, anything else) looked at per listing; a workspace with more is not compared. */
export const CHANGES_SCAN_MAX_ENTRIES = 10_000;
const MAX_DEPTH = 24;
/**
 * A directory's own size grows with its entries on the Linux filesystems (ext4, xfs, btrfs, tmpfs). One this large
 * holds more than the budget whatever the names are: it is not read.
 */
export const CHANGES_DIR_MAX_BYTES = 1024 * 1024;
/**
 * Directory bytes read per listing. A directory keeps its size after its entries are removed, so many emptied ones
 * would cost a read each while counting as one entry each: their sizes have a budget of their own.
 */
export const CHANGES_DIRS_MAX_BYTES = 32 * 1024 * 1024;
/** Characters of path kept per listing (a path may be as long as the system allows). */
const MAX_PATH_CHARS = 2_000_000;
/** Not listed: job logs, and directories of dependencies, toolchains, browsers and caches that would drown what the command was about. */
export const CHANGES_SKIPPED_DIRS: readonly string[] = [
  ".jobs",
  "node_modules",
  ".git",
  ".venv",
  "__pycache__",
  ".cache",
  ".local",
  ".pw",
  ".tmp",
  ".config",
  ".npm",
  ".bun",
  ".cargo",
  ".rustup",
];
const SKIPPED_DIR_SET = new Set<string>(CHANGES_SKIPPED_DIRS);

/** Relative path (forward slashes) → size and modification time. */
export type WorkspaceListing = Map<string, { bytes: number; mtimeMs: number }>;

/**
 * The regular files under `root`, or null when it holds more entries than the cap or a directory too large to read.
 * One directory is read at a time and let go before the next: however the tree is shaped, what is held at once is
 * one directory of at most `dirMaxBytes` and the list of directories still to visit.
 */
export function listWorkspace(root: string, maxEntries = CHANGES_SCAN_MAX_ENTRIES, dirMaxBytes = CHANGES_DIR_MAX_BYTES): WorkspaceListing | null {
  const files: WorkspaceListing = new Map();
  let seen = 0;
  let chars = 0;
  let dirBytes = 0;
  const pending: Array<{ dir: string; rel: string; depth: number; ino: number; dev: number } | { dir: string; rel: string; depth: number; ino?: undefined; dev?: undefined }> = [];
  try {
    dirBytes = lstatSync(root).size;
    if (dirBytes > dirMaxBytes) return null;
  } catch {
    // No such root: an empty listing below.
  }
  pending.push({ dir: root, rel: "", depth: 0 });
  for (let next = pending.pop(); next; next = pending.pop()) {
    const { dir, rel, depth } = next;
    let names: string[];
    try {
      names = readdirSync(dir);
      // Replaced since it was looked at (by a link, say): what it holds now is not this workspace's.
      if (next.ino !== undefined) {
        const again = lstatSync(dir);
        if (!again.isDirectory() || again.ino !== next.ino || again.dev !== next.dev) continue;
      }
    } catch {
      // A directory the service cannot read, or one removed meanwhile, is passed over.
      continue;
    }
    for (const name of names) {
      if (++seen > maxEntries) return null;
      const full = path.join(dir, name);
      const relPath = rel ? `${rel}/${name}` : name;
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (SKIPPED_DIR_SET.has(name) || depth >= MAX_DEPTH) continue;
        if (st.size > dirMaxBytes || (dirBytes += st.size) > CHANGES_DIRS_MAX_BYTES || (chars += relPath.length) > MAX_PATH_CHARS) return null;
        pending.push({ dir: full, rel: relPath, depth: depth + 1, ino: st.ino, dev: st.dev });
      } else if (st.isFile()) {
        if ((chars += relPath.length) > MAX_PATH_CHARS) return null;
        files.set(relPath, { bytes: st.size, mtimeMs: st.mtimeMs });
      }
    }
  }
  return files;
}

/** What `after` holds that `before` did not, or holds with another size or time. Bounded; the rest is counted. */
export function workspaceChanges(before: WorkspaceListing | null, after: WorkspaceListing | null, max = SANDBOX_RUN_CHANGED_FILES): SandboxRunChanges {
  if (!before || !after) return { files: [], more: 0, unknown: true };
  const changed: SandboxFileChange[] = [];
  for (const [file, now] of after) {
    const was = before.get(file);
    if (!was) changed.push({ path: file, bytes: now.bytes, change: "created" });
    else if (was.bytes !== now.bytes || was.mtimeMs !== now.mtimeMs) changed.push({ path: file, bytes: now.bytes, change: "changed" });
  }
  changed.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files: changed.slice(0, max), more: Math.max(0, changed.length - max) };
}
