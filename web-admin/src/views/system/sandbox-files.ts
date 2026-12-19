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

/**
 * The panel's subtitle. Until the first listing arrives the owner workspace is assumed writable, so the read-only
 * wording never flashes while it loads; once listed, the service's `writable` decides (a service before v0.6.28
 * sends no summary and stays read-only).
 */
export function filesDescriptionKind(area: "owner" | "all", listing: Pick<FilesListing, "summary"> | null | undefined): "owner" | "readOnly" {
  const writable = listing ? listing.summary?.writable === true : area === "owner";
  return writable ? "owner" : "readOnly";
}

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

/**
 * Sandbox → Files → Management log (v0.6.32): `GET /api/sandbox/files/audit` answers the newest records first, two per
 * operation (`pending` before it runs, then its result) sharing one `opId`. The console shows one row per operation:
 * the result when there is one, else the pending record as an operation that never reported back. A record carries
 * hashes of paths only; no row ever shows one. From v0.6.33 a record may also say its phase (`start` / `end`), how many
 * items a move moved, where it moved them and which clean-up ran; a service before that sends none of these.
 */
export interface AuditEntry {
  opId: string; ts: number; phase?: "start" | "end" | "" | string; actor: string; action: string; area?: string; count: number;
  pathHashes?: string[]; outcome: string; deletedCount: number; failedCount: number; freedBytes: number;
  /** v0.6.33: what a move moved. */
  movedCount?: number;
  /** v0.6.33: where a move went. */
  destination?: "temp" | "persistent" | "" | string;
  /** v0.6.33: which clean-up of `tmp/` ran. */
  cleanMode?: "expired" | "all" | "" | string;
}
export type AuditActor = "admin" | "scheduler" | "unknown";
export type AuditAction = "delete" | "move" | "moveToTemp" | "moveToPersistent" | "cleanTemp" | "cleanExpired" | "emptyTmp" | "adoptTmp" | "unknown";
export type AuditOutcome = "ok" | "partial" | "conflict" | "error" | "pending" | "unknown";
export interface AuditRow {
  key: string; ts: number; actor: AuditActor; action: AuditAction; outcome: AuditOutcome;
  count: number; deletedCount: number; failedCount: number; freedBytes: number;
  /** Present only when the service said how many items a move moved (v0.6.33). */
  movedCount?: number;
}
/** How many records the panel asks for: up to fifteen operations. */
export const AUDIT_LIMIT = 30;

const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

export function auditActor(actor: unknown): AuditActor {
  return actor === "admin" || actor === "scheduler" ? actor : "unknown";
}

/**
 * The row's action. A v0.6.33 record says where a move went and which clean-up ran; without that, a move is a move, the
 * scheduler only ever removes expired files and an operator's clean-up may have been either kind.
 */
export function auditAction(action: unknown, actor: AuditActor, detail: { destination?: unknown; cleanMode?: unknown } = {}): AuditAction {
  switch (action) {
    case "delete": return "delete";
    case "move": return detail.destination === "temp" ? "moveToTemp" : detail.destination === "persistent" ? "moveToPersistent" : "move";
    case "adopt-tmp": return "adoptTmp";
    case "clean-temp":
      if (detail.cleanMode === "all") return "emptyTmp";
      if (detail.cleanMode === "expired") return "cleanExpired";
      return actor === "scheduler" ? "cleanExpired" : "cleanTemp";
    default: return "unknown";
  }
}

export function auditOutcome(outcome: unknown): AuditOutcome {
  switch (outcome) {
    case "success": case "ok": return "ok";
    case "partial": return "partial";
    case "conflict": return "conflict";
    case "failed": case "error": return "error";
    case "pending": return "pending";
    default: return "unknown";
  }
}

/** A record written before its operation ran: `phase: "start"`, or, from a service that writes no phase, `outcome: "pending"`. */
export function isStartRecord(raw: { phase?: unknown; outcome?: unknown }): boolean {
  if (raw.phase === "start") return true;
  if (raw.phase === "end") return false;
  return raw.outcome === "pending";
}

/** One operation's records after collapsing: the record it is shown by, and when it started. */
export interface CollapsedAudit { key: string; entry: Record<string, unknown>; final: boolean; startTs: number }

/**
 * The records of one operation become one: its result when there is one, else the start record (an operation that a
 * crash or a restart cut short, or whose result fell off the tail), so it stays visible. Records without an `opId`
 * are never merged. Newest first, ties kept in the service's order; malformed records are skipped.
 */
export function collapseAuditEntries(entries: readonly unknown[] | null | undefined): CollapsedAudit[] {
  const groups = new Map<string, { start?: Record<string, unknown>; result?: Record<string, unknown>; order: number }>();
  (entries ?? []).forEach((value, i) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const raw = value as Record<string, unknown>;
    const key = typeof raw.opId === "string" && raw.opId ? raw.opId : "#" + i;
    const group = groups.get(key) ?? { order: i };
    if (isStartRecord(raw)) group.start ??= raw;
    else group.result ??= raw;
    groups.set(key, group);
  });
  const out: Array<CollapsedAudit & { order: number; ts: number }> = [];
  for (const [key, { start, result, order }] of groups) {
    const entry = (result ?? start)!;
    const startTs = num(start?.ts);
    out.push({ key, entry, final: result !== undefined, startTs, order, ts: num(entry.ts) || startTs });
  }
  return out.sort((a, b) => b.ts - a.ts || a.order - b.order).map(({ order: _order, ts: _ts, ...item }) => item);
}

/** One row per operation, newest first; a malformed record is skipped, never shown raw. */
export function auditRows(entries: readonly unknown[] | null | undefined): AuditRow[] {
  return collapseAuditEntries(entries).map(({ key, entry: raw, final, startTs }) => {
    const actor = auditActor(raw.actor);
    const row: AuditRow = {
      key, ts: num(raw.ts) || startTs, actor, action: auditAction(raw.action, actor, { destination: raw.destination, cleanMode: raw.cleanMode }),
      outcome: final ? auditOutcome(raw.outcome) : "pending",
      count: num(raw.count), deletedCount: num(raw.deletedCount), failedCount: num(raw.failedCount), freedBytes: num(raw.freedBytes),
    };
    if (final && typeof raw.movedCount === "number" && Number.isFinite(raw.movedCount)) row.movedCount = num(raw.movedCount);
    return row;
  });
}

const MOVES: ReadonlySet<AuditAction> = new Set(["move", "moveToTemp", "moveToPersistent"]);
const CLEANS: ReadonlySet<AuditAction> = new Set(["delete", "cleanTemp", "cleanExpired", "emptyTmp"]);

/** A move of any destination. */
export function isMoveAction(action: AuditAction): boolean {
  return MOVES.has(action);
}

/** The facts a row's summary words: what was removed or moved, what failed, what was freed. Zero parts are left out. */
export type AuditPart = { kind: "deleted" | "moved" | "items" | "failed"; n: number } | { kind: "freed"; bytes: number };

export function auditSummary(row: AuditRow): AuditPart[] {
  const parts: AuditPart[] = [];
  const move = isMoveAction(row.action);
  if (CLEANS.has(row.action)) {
    if (row.outcome !== "pending") parts.push({ kind: "deleted", n: row.deletedCount });
    else if (row.count > 0) parts.push({ kind: "items", n: row.count });
  } else if (move) {
    if (row.outcome === "pending") {
      if (row.count > 0) parts.push({ kind: "items", n: row.count });
    } else if (row.movedCount !== undefined) {
      // The service counted what it moved (v0.6.33): say exactly that, even when nothing moved.
      parts.push({ kind: "moved", n: row.movedCount });
    } else if (row.count > 0) {
      parts.push({ kind: "moved", n: Math.max(0, row.count - row.failedCount) });
    }
  } else if (row.action === "unknown" && row.count > 0) {
    parts.push({ kind: "items", n: row.count });
  }
  if (row.failedCount > 0 && row.outcome !== "pending") parts.push({ kind: "failed", n: row.failedCount });
  // A move frees nothing: never word one as space freed.
  if (row.freedBytes > 0 && !move) parts.push({ kind: "freed", bytes: row.freedBytes });
  return parts;
}

/** The badge tone of an outcome. */
export function auditTone(outcome: AuditOutcome): "ok" | "warn" | "danger" | "neutral" {
  return outcome === "ok" ? "ok" : outcome === "partial" || outcome === "conflict" ? "warn" : outcome === "error" ? "danger" : "neutral";
}
