/**
 * DU-51: which files of a workspace a sandbox command created or changed. The workspace is listed before and after
 * the command (names, sizes and modification times, never contents); the difference goes into the command's record.
 * Symbolic links are not followed and only regular files count. Directories that hold dependencies or caches are
 * left out, and a workspace with more files than the cap is not compared at all: the record then says so.
 */
import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import type { SandboxFileChange, SandboxRunChanges } from "../db/repo/sandbox-runs";
import { SANDBOX_RUN_CHANGED_FILES } from "../db/repo/sandbox-runs";

/** Files looked at per listing; a workspace with more is not compared. */
export const CHANGES_SCAN_MAX_FILES = 10_000;
const MAX_DEPTH = 24;
/** Not listed: job logs, and directories of dependencies and caches that would drown what the command was about. */
export const CHANGES_SKIPPED_DIRS: readonly string[] = [".jobs", "node_modules", ".git", ".venv", "__pycache__", ".cache"];

/** Relative path (forward slashes) → size and modification time. */
export type WorkspaceListing = Map<string, { bytes: number; mtimeMs: number }>;

/** The regular files under `root`, or null when there are more than the cap (or the root cannot be read). */
export function listWorkspace(root: string, maxFiles = CHANGES_SCAN_MAX_FILES): WorkspaceListing | null {
  const files: WorkspaceListing = new Map();
  const walk = (dir: string, rel: string, depth: number): boolean => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      // A directory the service cannot read (or one removed meanwhile) is passed over.
      return true;
    }
    for (const name of names) {
      const relPath = rel ? `${rel}/${name}` : name;
      let st;
      try {
        st = lstatSync(path.join(dir, name));
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (CHANGES_SKIPPED_DIRS.includes(name) || depth >= MAX_DEPTH) continue;
        if (!walk(path.join(dir, name), relPath, depth + 1)) return false;
      } else if (st.isFile()) {
        if (files.size >= maxFiles) return false;
        files.set(relPath, { bytes: st.size, mtimeMs: st.mtimeMs });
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
