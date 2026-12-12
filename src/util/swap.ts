import { lstatSync, renameSync } from "node:fs";

/** The renames of a swap. Tests replace `rename` to make one of them fail. */
export const swapOps = { rename: renameSync };

/** A swapped directory whose previous tree is kept until the change it belongs to is settled. */
export interface DirectorySwap {
  /** Drops the previous tree: the new one stays. */
  commit(): void;
  /** Puts the previous tree back (or nothing, when there was none) and drops the new one. */
  restore(): void;
}

/**
 * Puts `stage` in place of `target` (or only takes `target` away, when `stage` is null) while the previous tree waits
 * at `backup`, a sibling path. When the swap itself fails, the previous tree is renamed back before the error is
 * thrown; the backup is removed only by `commit`, once the new tree is completely in place. `remove` deletes a tree.
 */
export function swapDirectory(target: string, stage: string | null, backup: string, remove: (path: string) => void): DirectorySwap {
  const had = lstatSync(target, { throwIfNoEntry: false }) !== undefined;
  if (had) swapOps.rename(target, backup);
  try {
    if (stage !== null) swapOps.rename(stage, target);
  } catch (err) {
    // A rename is atomic: the target is still absent, so the previous tree goes back where it was.
    if (had) swapOps.rename(backup, target);
    throw err;
  }
  let settled = false;
  return {
    commit() {
      if (settled) return;
      settled = true;
      if (had) remove(backup);
    },
    restore() {
      if (settled) return;
      settled = true;
      if (stage !== null) remove(target);
      if (had) swapOps.rename(backup, target);
    },
  };
}
