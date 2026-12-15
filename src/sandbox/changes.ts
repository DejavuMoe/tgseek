/**
 * DU-51: which files of a workspace a sandbox command created or changed. The workspace is listed before and after
 * the command (names, sizes and modification times, never contents); the difference goes into the command's record.
 * Symbolic links are not followed and only regular files count. Directories that hold dependencies or caches are
 * left out, and a workspace with more entries than the cap is not compared at all: the record then says so.
 *
 * The listing runs in the service, over a directory the command controls: every entry it looks at (a file, a
 * directory, anything else) counts against one budget, and so does the length of the paths kept. The runtime reads
 * a directory as a whole, so one whose own size says it holds far more entries than the budget is not opened at
 * all. A directory that is no longer the one that was looked at is dropped from the listing.
 */
import { lstatSync, opendirSync, type Dir } from "node:fs";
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
/** Characters of path kept per listing (a path may be as long as the system allows). */
const MAX_PATH_CHARS = 2_000_000;
/** Not listed: job logs, and directories of dependencies and caches that would drown what the command was about. */
export const CHANGES_SKIPPED_DIRS: readonly string[] = [".jobs", "node_modules", ".git", ".venv", "__pycache__", ".cache"];

/** Relative path (forward slashes) → size and modification time. */
export type WorkspaceListing = Map<string, { bytes: number; mtimeMs: number }>;

/** The regular files under `root`, or null when it holds more entries than the cap. */
export function listWorkspace(root: string, maxEntries = CHANGES_SCAN_MAX_ENTRIES, dirMaxBytes = CHANGES_DIR_MAX_BYTES): WorkspaceListing | null {
  const files: WorkspaceListing = new Map();
  let seen = 0;
  let chars = 0;
  try {
    if (lstatSync(root).size > dirMaxBytes) return null;
  } catch {
    // No such root: an empty listing below.
  }
  const walk = (dir: string, rel: string, depth: number): boolean => {
    let handle: Dir;
    try {
      handle = opendirSync(dir);
    } catch {
      // A directory the service cannot read (or one removed meanwhile) is passed over.
      return true;
    }
    try {
      for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
        if (++seen > maxEntries) return false;
        const name = entry.name;
        const full = path.join(dir, name);
        const relPath = rel ? `${rel}/${name}` : name;
        let st;
        try {
          st = lstatSync(full);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          if (CHANGES_SKIPPED_DIRS.includes(name) || depth >= MAX_DEPTH) continue;
          if (st.size > dirMaxBytes) return false;
          if (!walk(full, relPath, depth + 1)) return false;
          // Replaced while it was read (by a link, say): what was listed under it is not this workspace's.
          let again;
          try {
            again = lstatSync(full);
          } catch {
            again = null;
          }
          if (!again?.isDirectory() || again.ino !== st.ino || again.dev !== st.dev) {
            for (const key of [...files.keys()]) if (key.startsWith(`${relPath}/`)) files.delete(key);
          }
        } else if (st.isFile()) {
          if ((chars += relPath.length) > MAX_PATH_CHARS) return false;
          files.set(relPath, { bytes: st.size, mtimeMs: st.mtimeMs });
        }
      }
    } catch {
      // The directory went away while it was read: what was seen of it stays.
    } finally {
      try {
        handle.closeSync();
      } catch {
        // Already closed.
      }
    }
    return true;
  };
  return walk(root, "", 0) ? files : null;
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
