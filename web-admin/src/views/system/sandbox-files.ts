/**
 * Sandbox → Files (v0.6.28): the pure rules behind the file manager. Nothing here reads the language or the clock on
 * its own, so `test/v28-2-sandbox-ui.test.ts` can check every rule without a browser. The service decides what each
 * row is (`tier`, `deletable`, `movable`, `expiresAt`); the console only filters, counts and words it.
 */

export type FileTier = "temp" | "persistent" | "system";
export type TmpState = "managed" | "unmanaged_existing" | "missing" | "disabled";
export type MoveDestination = "temp" | "persistent";

export interface FileEntry {
  name: string;
  masked?: boolean;
  type: "file" | "dir" | "symlink" | "other";
  size: number;
  mtimeMs: number;
  /** Path from the area's root; null for a row the console may not act on. A service before v0.6.28 sends none. */
  relPath?: string | null;
  tier?: FileTier;
  isDot?: boolean;
  isSystem?: boolean;
  deletable?: boolean;
  movable?: boolean;
  expiresAt?: number | null;
  etag?: string;
}

export interface TmpStats { fileCount: number; totalBytes: number; expiredCount: number; expiredBytes: number }

export interface FilesSummary {
  area: "owner" | "all";
  writable: boolean;
  tmpState: TmpState;
  retentionDays: number;
  tmpStats: TmpStats;
  dotCount: number;
  systemDotCount: number;
  totalListed: number;
}

export interface FilesListing { path: string; entries: FileEntry[]; truncated: boolean; summary?: FilesSummary }

/** At most this many entries of a folder are listed (`SANDBOX_VIEW_MAX_ENTRIES`). */
export const LISTING_CAP = 1000;
/** A confirmation names this many paths, then "+N more". */
export const PREVIEW_PATHS = 6;
const DAY = 86_400_000;

/** A name that begins with a dot; the service says so itself from v0.6.28. */
export function isDotfile(entry: Pick<FileEntry, "name" | "isDot">): boolean {
  return entry.isDot ?? entry.name.startsWith(".");
}

/** A row that can carry a checkbox: the service allows deleting it and gave its path. A system row never can. */
export function isSelectable(entry: FileEntry): entry is FileEntry & { relPath: string } {
  return entry.deletable === true && typeof entry.relPath === "string" && entry.relPath !== "" && entry.tier !== "system" && !entry.masked;
}

/** The paths the header checkbox acts on: the selectable rows on screen, never a hidden dotfile or a later page. */
export function selectablePaths(visible: readonly FileEntry[]): string[] {
  return visible.filter(isSelectable).map((entry) => entry.relPath);
}

/** What the header checkbox shows for the rows on screen. */
export function headerState(visible: readonly FileEntry[], selected: ReadonlySet<string>): "none" | "some" | "all" {
  const paths = selectablePaths(visible);
  const chosen = paths.filter((path) => selected.has(path)).length;
  return chosen === 0 ? "none" : chosen === paths.length ? "all" : "some";
}

/** The header checkbox pressed: every selectable row on screen is chosen, or, when all already were, none of them. */
export function toggleVisible(visible: readonly FileEntry[], selected: ReadonlySet<string>): Set<string> {
  const paths = selectablePaths(visible);
  const next = new Set(selected);
  if (headerState(visible, selected) === "all") for (const path of paths) next.delete(path);
  else for (const path of paths) next.add(path);
  return next;
}

/** One row's checkbox. */
export function toggleOne(selected: ReadonlySet<string>, path: string, on: boolean): Set<string> {
  const next = new Set(selected);
  if (on) next.add(path);
  else next.delete(path);
  return next;
}

/** After a reload only rows that are still listed, and still selectable, stay chosen. */
export function keepListed(selected: ReadonlySet<string>, entries: readonly FileEntry[]): Set<string> {
  const listed = new Set(selectablePaths(entries));
  return new Set([...selected].filter((path) => listed.has(path)));
}

/** The entries behind the chosen paths, in the folder's order. */
export function chosenEntries(entries: readonly FileEntry[], selected: ReadonlySet<string>): Array<FileEntry & { relPath: string }> {
  return entries.filter(isSelectable).filter((entry) => selected.has(entry.relPath));
}

/** What the chosen rows add up to: files by their size (a folder's size is not known here) and whether any is a folder. */
export function selectionTotals(items: readonly FileEntry[]): { count: number; files: number; dirs: number; bytes: number } {
  const dirs = items.filter((entry) => entry.type === "dir").length;
  const files = items.filter((entry) => entry.type === "file");
  return { count: items.length, files: files.length, dirs, bytes: files.reduce((sum, entry) => sum + entry.size, 0) };
}

/**
 * Which move the chosen rows allow. Every row must be movable and on the same side: Saved rows go to Temp (refused
 * while an old `tmp/` folder waits to be adopted: the service would not mix it with its own), Temp rows are kept.
 */
export function moveOptions(items: readonly FileEntry[], tmpState: TmpState | undefined): { toTemp: boolean; toPersistent: boolean } {
  const movable = items.length > 0 && items.every((entry) => entry.movable === true && isSelectable(entry));
  return {
    toTemp: movable && tmpState !== "unmanaged_existing" && items.every((entry) => entry.tier === "persistent"),
    toPersistent: movable && items.every((entry) => entry.tier === "temp"),
  };
}

/** The request body of a delete: each path with the version the operator saw, and leave to remove a folder's contents. */
export function deleteRequest(items: ReadonlyArray<FileEntry & { relPath: string }>) {
  const expectedEtags: Record<string, string> = {};
  for (const entry of items) if (entry.etag) expectedEtags[entry.relPath] = entry.etag;
  return {
    area: "owner" as const,
    paths: items.map((entry) => entry.relPath),
    ...(Object.keys(expectedEtags).length > 0 ? { expectedEtags } : {}),
    ...(items.some((entry) => entry.type === "dir") ? { allowNonEmptyDirs: true } : {}),
  };
}

/** After a batch: only what failed stays chosen, so it can be tried again or left. */
export function keepFailed(failed: ReadonlyArray<{ path: string }> | undefined): Set<string> {
  return new Set((failed ?? []).map((item) => item.path));
}

/** The first paths of a confirmation and how many more there are. */
export function pathPreview(paths: readonly string[], cap = PREVIEW_PATHS): { shown: string[]; more: number } {
  return { shown: paths.slice(0, cap), more: Math.max(0, paths.length - cap) };
}

/** When a Temp file will be removed, as the label says it: removed at the next clean-up, within a day, or in N days. */
export type Expiry = { kind: "expired" } | { kind: "soon" } | { kind: "days"; n: number };

export function expiryOf(expiresAt: number | null | undefined, now: number): Expiry | null {
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return null;
  const left = expiresAt - now;
  if (left <= 0) return { kind: "expired" };
  if (left < DAY) return { kind: "soon" };
  return { kind: "days", n: Math.floor(left / DAY) };
}

/** Dotfiles among the rows that match the search, and how many of them the service keeps for itself. */
export function dotCounts(found: readonly FileEntry[]): { dots: number; systemDots: number } {
  const dots = found.filter(isDotfile);
  return { dots: dots.length, systemDots: dots.filter((entry) => entry.tier === "system" || entry.isSystem === true).length };
}

/** The rows a table shows: dotfiles left out unless asked for. */
export function visibleEntries(found: readonly FileEntry[], showDotfiles: boolean): FileEntry[] {
  return showDotfiles ? [...found] : found.filter((entry) => !isDotfile(entry));
}

/** The dotfile toggle's wording: nothing when there are none, else how many are hidden or shown and what a press does. */
export function dotToggle(dots: number, showDotfiles: boolean): { kind: "none" } | { kind: "hidden" | "shown"; n: number } {
  if (dots <= 0) return { kind: "none" };
  return { kind: showDotfiles ? "shown" : "hidden", n: dots };
}

/** Why a table is empty: nothing in the folder, nothing that matches, or only dotfiles that are hidden. */
export function emptyReason(entries: number, found: readonly FileEntry[], showDotfiles: boolean): "empty" | "noMatch" | "onlyDots" | null {
  if (entries === 0) return "empty";
  if (found.length === 0) return "noMatch";
  return visibleEntries(found, showDotfiles).length === 0 ? "onlyDots" : null;
}

/** The footer: rows from..to of a total, with dotfiles hidden or counted in, and the listing cap when it was hit. */
export function footerCounts(opts: { shown: number; total: number; dots: number; showDotfiles: boolean; truncated: boolean }): {
  from: number; to: number; total: number; dots: "hidden" | "included" | null; dotCount: number; capped: boolean;
} {
  const to = Math.min(opts.shown, opts.total);
  return {
    from: to > 0 ? 1 : 0, to, total: opts.total,
    dots: opts.dots > 0 ? (opts.showDotfiles ? "included" : "hidden") : null, dotCount: opts.dots,
    capped: opts.truncated,
  };
}

/** What the `tmp/` bar offers for the owner workspace. */
export interface TmpBar {
  kind: "managed" | "paused" | "adopt" | "enable";
  /** "Open tmp/": a link into it while not already there. */
  open: boolean;
  cleanExpired: boolean;
  empty: boolean;
}

export function tmpBar(summary: FilesSummary | undefined, dir: string): TmpBar | null {
  if (!summary?.writable) return null;
  const inside = dir === "tmp" || dir.startsWith("tmp/");
  const stats = summary.tmpStats;
  switch (summary.tmpState) {
    case "managed":
      return {
        kind: summary.retentionDays > 0 ? "managed" : "paused", open: !inside,
        cleanExpired: summary.retentionDays > 0 && stats.expiredCount > 0, empty: stats.fileCount > 0,
      };
    case "disabled":
      // The service can only empty a managed folder while retention is on (`clean-temp` answers a conflict otherwise).
      return { kind: "paused", open: !inside, cleanExpired: false, empty: false };
    case "unmanaged_existing":
      return { kind: "adopt", open: false, cleanExpired: false, empty: false };
    case "missing":
      return { kind: "enable", open: false, cleanExpired: false, empty: false };
    default:
      return null;
  }
}

/** A path in the managed `tmp/` folder (or the folder itself). */
export function inTmp(path: string): boolean {
  return path === "tmp" || path.startsWith("tmp/");
}

/**
 * Whether a file preview stays open after a `tmp/` clean-up, judged from the folder as reloaded. Emptying removes
 * everything in `tmp/`; cleaning expired files leaves fresh ones, so a preview closes only when its file is gone.
 */
export function previewSurvives(mode: "expired" | "all", path: string, entries: readonly FileEntry[]): boolean {
  if (!inTmp(path)) return true;
  if (mode === "all") return false;
  return entries.some((entry) => entry.relPath === path);
}

/** Every listed path that the batch removed or moved away: a preview of one of them closes. */
export function gonePaths(result: { deleted?: string[]; moved?: Array<{ from: string }> }): string[] {
  return [...(result.deleted ?? []), ...(result.moved ?? []).map((item) => item.from)];
}

/** A path, or a folder that held it, was removed or moved. */
export function touches(path: string, gone: readonly string[]): boolean {
  return gone.some((item) => path === item || path.startsWith(item + "/"));
}
