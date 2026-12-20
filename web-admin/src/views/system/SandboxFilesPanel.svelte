<script lang="ts">
  import { tick } from "svelte";
  import Badge from "../../components/Badge.svelte";
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import Select from "../../components/Select.svelte";
  import { api, errorText } from "../../lib/api";
  import { count, datetime, datetimeFull, relative, sentences, size } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { latest } from "../../lib/request-guard";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import {
    AUDIT_LIMIT, LISTING_CAP, auditRows, auditSummary, auditTone, chosenEntries, deleteRequest, dotCounts, dotToggle, emptyReason, expiryOf, filesDescriptionKind, footerCounts, gonePaths, headerState,
    inTmp, isSelectable, keepFailed, keepListed, moveOptions, pathPreview, previewSurvives, selectionTotals, tmpBar, toggleOne, toggleVisible, touches, visibleEntries,
    type AuditAction, type AuditActor, type AuditEntry, type AuditOutcome, type AuditPart, type AuditRow, type FileEntry, type FilesListing,
    type MoveDestination,
  } from "./sandbox-files";

  /**
   * Sandbox → Files: the workspaces as a file manager. The whole sandbox is read-only here; the owner workspace can
   * delete files and move them between Temporary (`tmp/`, cleaned up after the retention period) and Persistent.
   * What each row is and allows comes from the service (`tier`, `deletable`, `movable`); text is shown redacted.
   */
  type Area = "owner" | "all";
  type Sort = "name" | "size" | "modified";
  interface Preview { path: string; content: string; size: number; truncated: boolean; binary: boolean; mtimeMs: number }
  interface CleanResult { dryRun: boolean; deletedFiles: number; deletedDirs: number; freedBytes: number }

  /** The service refuses a larger download (`OWNER_ARTIFACT_BYTES`). */
  const MAX_DOWNLOAD = 50 * 1024 * 1024;
  /** A folder of a hundred entries and more shows a page at a time. */
  const PAGE = 30;

  let area = $state<Area>("owner");
  let dir = $state(".");
  let listing = $state<FilesListing | null>(null);
  let preview = $state<Preview | null>(null);
  let error = $state("");
  let busy = $state(false);
  /** A write (delete, move, clean-up, adopt) is under way: every write control waits for it. */
  let acting = $state(false);
  let filter = $state("");
  /** Names that begin with a dot (`.jobs`, `.inbox`, `.cache`, a tool's own settings) stay out until asked for. */
  let showDotfiles = $state(false);
  let sort = $state<Sort>("name");
  let shown = $state(PAGE);
  /** Chosen rows by path. Replaced, never changed in place, so every reader sees the change. */
  let selected = $state.raw<Set<string>>(new Set());
  /** When the listing came: expiry labels count from it. */
  let listedAt = $state(Date.now());

  const summary = $derived(listing?.summary);
  /** A service before v0.6.28 has no summary: everything stays read-only. */
  const writable = $derived(summary?.writable === true);
  /** The owner workspace's wording while it loads, so the read-only copy never flashes first. */
  const describe = $derived(filesDescriptionKind(area, listing));
  const bar = $derived(tmpBar(summary, dir));
  const areaOptions = $derived([
    { value: "owner" as const, label: t("sfiles.area.owner") },
    { value: "all" as const, label: t("sfiles.area.all") },
  ]);
  // ---- Management log: lazy, read when opened and again after a write while it is open. ----
  const ACTOR: Record<AuditActor, string> = {
    admin: "sfiles.audit.actor.admin", scheduler: "sfiles.audit.actor.scheduler", unknown: "sfiles.audit.actor.unknown",
  };
  const ACTION: Record<AuditAction, string> = {
    delete: "sfiles.audit.action.delete", move: "sfiles.audit.action.move", moveToTemp: "sfiles.audit.action.moveToTemp",
    moveToPersistent: "sfiles.audit.action.moveToPersistent", cleanTemp: "sfiles.audit.action.cleanTemp",
    cleanExpired: "sfiles.audit.action.cleanExpired", emptyTmp: "sfiles.audit.action.emptyTmp", adoptTmp: "sfiles.audit.action.adoptTmp",
    unknown: "sfiles.audit.action.unknown",
  };
  const OUTCOME: Record<AuditOutcome, string> = {
    ok: "sfiles.audit.outcome.ok", partial: "sfiles.audit.outcome.partial", conflict: "sfiles.audit.outcome.conflict",
    error: "sfiles.audit.outcome.error", pending: "sfiles.audit.outcome.pending", unknown: "sfiles.audit.outcome.unknown",
  };
  function partText(part: AuditPart): string {
    switch (part.kind) {
      case "deleted": return t("sfiles.audit.part.deleted", { n: count(part.n) });
      case "moved": return t("sfiles.audit.part.moved", { n: count(part.n) });
      case "items": return t("sfiles.audit.part.items", { n: count(part.n) });
      case "failed": return t("sfiles.audit.part.failed", { n: count(part.n) });
      case "freed": return t("sfiles.audit.part.freed", { size: size(part.bytes) });
    }
  }
  let auditOpen = $state(false);
  let auditLoading = $state(false);
  let auditError = $state("");
  let audit = $state<AuditRow[] | null>(null);
  let auditAt = $state(Date.now());
  const audits = latest();

  async function loadAudit() {
    const mine = audits.begin();
    auditLoading = true;
    auditError = "";
    try {
      const got = await api<{ entries: AuditEntry[] }>(`sandbox/files/audit?limit=${AUDIT_LIMIT}`, "GET", undefined, mine.signal);
      if (!mine.current()) return;
      audit = auditRows(got.entries);
      auditAt = Date.now();
    } catch (err) {
      if (mine.current()) auditError = errorText(err);
    } finally {
      if (mine.current()) auditLoading = false;
    }
  }

  function toggleAudit() {
    auditOpen = !auditOpen;
    if (auditOpen) void loadAudit();
    else audits.cancel();
  }

  const sortOptions = $derived([
    { value: "name" as const, label: t("sfiles.sort.name"), title: t("sfiles.sort.nameTip") },
    { value: "size" as const, label: t("sfiles.sort.size"), title: t("sfiles.sort.sizeTip") },
    { value: "modified" as const, label: t("sfiles.sort.modified"), title: t("sfiles.sort.modifiedTip") },
  ]);
  const crumbs = $derived(dir === "." ? [] : dir.split("/"));
  const found = $derived.by(() => {
    const needle = filter.trim().toLowerCase();
    const entries = listing?.entries ?? [];
    return needle ? entries.filter((entry) => entry.name.toLowerCase().includes(needle)) : entries;
  });
  const dots = $derived(dotCounts(found).dots);
  const toggle = $derived(dotToggle(dots, showDotfiles));
  /** Folders first; then by name, the largest first or the newest first. */
  const rows = $derived.by(() => {
    const byName = (a: FileEntry, b: FileEntry) => a.name.localeCompare(b.name);
    return visibleEntries(found, showDotfiles).sort((a, b) => Number(b.type === "dir") - Number(a.type === "dir")
      || (sort === "size" ? b.size - a.size : sort === "modified" ? b.mtimeMs - a.mtimeMs : 0)
      || byName(a, b));
  });
  const page = $derived(rows.slice(0, shown));
  const empty = $derived(listing ? emptyReason(listing.entries.length, found, showDotfiles) : null);
  const foot = $derived(footerCounts({ shown: page.length, total: rows.length, dots, showDotfiles, truncated: listing?.truncated ?? false }));
  const header = $derived(headerState(page, selected));
  const pageSelectable = $derived(page.some(isSelectable));
  const chosen = $derived(chosenEntries(listing?.entries ?? [], selected));
  const totals = $derived(selectionTotals(chosen));
  const moves = $derived(moveOptions(chosen, summary?.tmpState));
  const ariaSort = (column: Sort) => sort === column ? (column === "name" ? "ascending" : "descending") : undefined;
  const join = (name: string) => (dir === "." ? name : `${dir}/${name}`);
  const query = (path: string) => new URLSearchParams({ area, path }).toString();
  const downloadHref = (path: string) => `/api/sandbox/files/download?${query(path)}`;
  const baseName = (path: string) => path.split("/").at(-1) ?? path;

  function expiryText(entry: FileEntry): string {
    const expiry = expiryOf(entry.expiresAt, listedAt);
    if (!expiry) return "";
    if (expiry.kind === "expired") return t("sfiles.expiry.expired");
    if (expiry.kind === "soon") return t("sfiles.expiry.soon");
    return t("sfiles.expiry.days", { n: expiry.n });
  }

  // Another folder, search or order starts at its first page.
  $effect(() => {
    void dir;
    void filter;
    void showDotfiles;
    void sort;
    shown = PAGE;
  });

  // A choice belongs to what was on screen: another place, folder, search or dotfile view starts with none.
  $effect(() => {
    void area;
    void dir;
    void filter;
    void showDotfiles;
    selected = new Set();
  });

  // A deep path keeps its end in view: the folder that is open.
  let trail = $state<HTMLElement>();
  $effect(() => {
    void crumbs;
    void tick().then(() => { if (trail) trail.scrollLeft = trail.scrollWidth; });
  });

  /** Only the answer to the latest request is shown: a slower, older one must not replace it. */
  const folders = latest();
  const previews = latest();

  async function open(path: string) {
    const mine = folders.begin();
    previews.cancel();
    busy = true;
    error = "";
    preview = null;
    try {
      const got = await api<FilesListing>(`sandbox/files?${query(path)}`, "GET", undefined, mine.signal);
      if (!mine.current()) return;
      listing = got;
      listedAt = Date.now();
      if (dir !== got.path) filter = "";
      dir = got.path;
      selected = keepListed(selected, got.entries);
    } catch (err) {
      if (mine.current()) error = errorText(err);
    } finally {
      if (mine.current()) busy = false;
    }
  }

  /** The refresh button: the folder again, with nothing chosen. */
  function refresh() {
    selected = new Set();
    void open(dir);
  }

  /** Reloads the folder after a write without closing a preview the write left alone. */
  async function reload(gone: string[] = []) {
    const kept = preview && !touches(preview.path, gone) ? preview : null;
    await open(dir);
    if (kept && !preview) preview = kept;
  }

  async function show(name: string) {
    // While a folder is loading, the rows on screen belong to the old one.
    if (busy) return;
    const mine = previews.begin();
    error = "";
    try {
      const got = await api<Preview>(`sandbox/files/preview?${query(join(name))}`, "GET", undefined, mine.signal);
      if (mine.current()) preview = got;
    } catch (err) {
      if (!mine.current()) return;
      preview = null;
      error = errorText(err);
    }
  }

  /** One write at a time; a refusal (busy, changed meanwhile) is a toast, and the folder is read again. */
  async function write<T>(run: () => Promise<T>): Promise<T | null> {
    if (acting) return null;
    acting = true;
    try {
      const result = await run();
      if (auditOpen) void loadAudit();
      return result;
    } catch (err) {
      toast(errorText(err), "danger");
      await reload();
      return null;
    } finally {
      acting = false;
    }
  }

  function reportFailed(failed: ReadonlyArray<{ path: string }> | undefined) {
    if (failed?.length) toast(t("sfiles.batch.failed", { n: failed.length }), "danger");
  }

  async function move(destination: MoveDestination) {
    const items = chosen;
    if (!items.length || !(destination === "temp" ? moves.toTemp : moves.toPersistent)) return;
    await write(async () => {
      const result = await api<{ moved: Array<{ from: string; to: string }>; failed: Array<{ path: string }> }>("sandbox/files/move", "POST", {
        area: "owner", paths: items.map((entry) => entry.relPath), destination,
      });
      selected = keepFailed(result.failed);
      if (result.moved.length) toast(t("sfiles.move.done", { n: result.moved.length }));
      reportFailed(result.failed);
      await reload(gonePaths(result));
    });
  }

  async function remove() {
    const items = chosen;
    if (!items.length) return;
    const { shown: names, more } = pathPreview(items.map((entry) => entry.type === "dir" ? entry.relPath + "/" : entry.relPath));
    const ok = await confirmAction({
      title: t("sfiles.delete.title", { n: items.length }), body: t("sfiles.delete.body"),
      items: more > 0 ? [...names, t("sfiles.delete.more", { n: more })] : names,
      ...(items.some((entry) => entry.type === "dir") ? { note: t("sfiles.delete.dirs") } : {}),
      confirmLabel: t("sfiles.delete"), danger: true,
    });
    if (!ok) return;
    await write(async () => {
      const result = await api<{ deleted: string[]; failed: Array<{ path: string }>; freedBytes: number }>("sandbox/files/delete", "POST", deleteRequest(items));
      selected = keepFailed(result.failed);
      if (result.deleted.length) toast(t("sfiles.delete.done", { n: result.deleted.length, size: size(result.freedBytes) }));
      reportFailed(result.failed);
      await reload(gonePaths(result));
    });
  }

  async function adopt() {
    await write(async () => {
      await api("sandbox/files/adopt-tmp", "POST", { area: "owner" });
      toast(t("sfiles.tmp.adopted"));
      await reload();
    });
  }

  /** A clean-up first asks the service what it would remove, then asks the operator. */
  async function clean(mode: "expired" | "all") {
    await write(async () => {
      const plan = await api<CleanResult>("sandbox/files/clean-temp", "POST", { area: "owner", mode, dryRun: true });
      if (plan.deletedFiles === 0 && plan.deletedDirs === 0) {
        toast(t("sfiles.tmp.nothing"), "info");
        return;
      }
      const ok = await confirmAction({
        title: t(mode === "all" ? "sfiles.tmp.emptyTitle" : "sfiles.tmp.cleanTitle"),
        body: sentences(
          t("sfiles.tmp.cleanBody", { n: plan.deletedFiles, size: size(plan.freedBytes) }),
          plan.deletedDirs > 0 ? t("sfiles.tmp.cleanDirs", { n: plan.deletedDirs }) : "",
          t("sfiles.delete.body"),
        ),
        confirmLabel: t(mode === "all" ? "sfiles.tmp.empty" : "sfiles.tmp.cleanExpired"), danger: true,
      });
      if (!ok) return;
      const done = await api<CleanResult>("sandbox/files/clean-temp", "POST", { area: "owner", mode });
      toast(t("sfiles.tmp.cleaned", { n: done.deletedFiles, size: size(done.freedBytes) }));
      // Emptying closes a preview inside tmp/ at once; after cleaning expired files only a file that is gone closes.
      await reload(preview && mode === "all" && inTmp(preview.path) ? [preview.path] : []);
      if (preview && listing && !previewSurvives(mode, preview.path, listing.entries)) preview = null;
    });
  }

  $effect(() => {
    area;
    // The rows of the other area must not stay clickable while this one loads.
    listing = null;
    dir = ".";
    void open(".");
    return () => { folders.cancel(); previews.cancel(); audits.cancel(); };
  });
</script>

{#snippet dotButton()}
  {#if toggle.kind !== "none"}
    <button class="btn sm sfiles-dots" type="button" aria-pressed={showDotfiles} title={t("sfiles.hideDotTip")} onclick={() => (showDotfiles = !showDotfiles)}>
      <span>{toggle.kind === "hidden" ? t("sfiles.dots.hidden", { n: toggle.n }) : t("sfiles.dots.shown", { n: toggle.n })}</span>
      <span class="sfiles-dots-action">{toggle.kind === "hidden" ? t("sfiles.dots.show") : t("sfiles.dots.hide")}</span>
    </button>
  {/if}
{/snippet}

<Section title={t("sfiles.title")} description={describe === "owner" ? t("sfiles.descOwner") : t("sfiles.desc")}>
  {#if error}<Notice tone="danger">{error}</Notice>{/if}
  <!-- One row: where, the path, a search over this folder, the dotfiles, the order, and a refresh. -->
  <div class="toolbar sfiles-bar">
    <Select label={t("sfiles.area")} size="sm" options={areaOptions} bind:value={area} />
    <nav class="sfiles-trail mono" aria-label={t("sfiles.path")} bind:this={trail}>
      <button class="btn ghost sm" type="button" onclick={() => open(".")}>{t("sfiles.root")}</button>{#each crumbs as crumb, i (i)}<span class="muted">/</span><button class="btn ghost sm" type="button" onclick={() => open(crumbs.slice(0, i + 1).join("/"))}>{crumb}</button>{/each}
    </nav>
    <div class="search"><Icon name="search" size={14} /><input class="input sm" type="search" placeholder={t("sfiles.search")} aria-label={t("sfiles.search")} bind:value={filter} /></div>
    {@render dotButton()}
    <Segmented label={t("sfiles.sort")} options={sortOptions} value={sort} onchange={(next) => (sort = next)} />
    <button class="btn sm" type="button" disabled={busy} onclick={refresh}><Icon name="refresh" size={14} />{t("sact.refresh")}</button>
  </div>

  {#if bar && summary}
    {@const stats = summary.tmpStats}
    {#if bar.kind === "adopt"}
      <Notice tone="warn">
        <span class="sfiles-notice">
          <span><strong>{t("sfiles.tmp.adoptTitle")}</strong> {t("sfiles.tmp.adoptBody")}</span>
          <button class="btn sm" type="button" disabled={acting} onclick={adopt}>{t("sfiles.tmp.adopt")}</button>
        </span>
      </Notice>
    {:else if bar.kind === "enable"}
      <div class="sfiles-tmp">
        <span class="muted">{t("sfiles.tmp.enableHint")}</span>
        <button class="btn sm" type="button" disabled={acting} onclick={adopt}>{t("sfiles.tmp.enable")}</button>
      </div>
    {:else}
      <div class="sfiles-tmp" role="group" aria-label={bar.kind === "managed" ? t("sfiles.tmp.managed", { n: summary.retentionDays }) : t("sfiles.tmp.paused")}>
        <Badge tone={bar.kind === "managed" ? "accent" : "neutral"} dot>
          {bar.kind === "managed" ? t("sfiles.tmp.managed", { n: summary.retentionDays }) : t("sfiles.tmp.paused")}
        </Badge>
        <span class="fg-2 tnum">{t("sfiles.tmp.stats", { n: stats.fileCount, size: size(stats.totalBytes) })}</span>
        {#if stats.expiredCount > 0}<span class="warn-fg tnum">{t("sfiles.tmp.expired", { n: stats.expiredCount, size: size(stats.expiredBytes) })}</span>{/if}
        <span class="grow"></span>
        {#if bar.open}<button class="btn sm" type="button" disabled={busy} onclick={() => open("tmp")}><Icon name="arrow-right" size={14} />{t("sfiles.tmp.open")}</button>{/if}
        {#if bar.cleanExpired}<button class="btn sm" type="button" disabled={acting} onclick={() => clean("expired")}>{t("sfiles.tmp.cleanExpired")}</button>{/if}
        {#if bar.empty}<button class="btn sm danger" type="button" disabled={acting} onclick={() => clean("all")}><Icon name="trash" size={14} />{t("sfiles.tmp.empty")}</button>{/if}
      </div>
    {/if}
  {/if}

  {#if writable && selected.size > 0}
    <div class="sfiles-selection" role="group" aria-label={t("sfiles.select.bar")}>
      <strong class="tnum">{t("sfiles.select.count", { n: count(totals.count) })}</strong>
      {#if totals.files > 0}<span class="fg-2 tnum">{t("sfiles.select.bytes", { size: size(totals.bytes) })}</span>{/if}
      <button class="btn ghost sm" type="button" onclick={() => (selected = new Set())}>{t("sfiles.select.clear")}</button>
      <span class="grow"></span>
      <button class="btn sm" type="button" title={t("sfiles.move.toTempTip")} disabled={acting || !moves.toTemp} onclick={() => move("temp")}>{t("sfiles.move.toTemp")}</button>
      <button class="btn sm" type="button" title={t("sfiles.move.toPersistentTip")} disabled={acting || !moves.toPersistent} onclick={() => move("persistent")}>{t("sfiles.move.toPersistent")}</button>
      <button class="btn sm danger" type="button" disabled={acting} onclick={remove}><Icon name="trash" size={14} />{t("sfiles.delete")}</button>
    </div>
  {/if}

  <div class="card">
    {#if listing && empty === "empty"}
      <Empty title={t("sfiles.empty")} hint={t("sfiles.emptyHint")} />
    {:else if listing && empty === "noMatch"}
      <Empty icon="search" title={t("sfiles.noMatch")} />
    {:else if listing && empty === "onlyDots"}
      <Empty icon="eye" title={t("sfiles.dots.onlyTitle")} hint={t("sfiles.hideDotTip")}>
        {#snippet action()}
          <button class="btn sm" type="button" aria-pressed={showDotfiles} onclick={() => (showDotfiles = true)}>{t("sfiles.dots.showAll", { n: dots })}</button>
        {/snippet}
      </Empty>
    {:else if listing}
      <div class="table-scroll">
        <table class="table sfiles-table">
          <thead>
            <tr>
              {#if writable}
                <th class="cell-check">
                  <Checkbox hideLabel label={t("sfiles.select.all")} checked={header === "all"} disabled={!pageSelectable || acting}
                    onchange={() => (selected = toggleVisible(page, selected))} />
                </th>
              {/if}
              <th aria-sort={ariaSort("name")}>{t("sfiles.col.name")}</th>
              <th>{t("sfiles.col.tier")}</th>
              <th class="num" aria-sort={ariaSort("size")}>{t("sfiles.col.size")}</th>
              <th aria-sort={ariaSort("modified")}>{t("sfiles.col.modified")}</th>
              <th class="cell-actions"><span class="sr-only">{t("sfiles.download")}</span></th>
            </tr>
          </thead>
          <tbody>
            {#each page as entry, i (`${i}:${entry.relPath ?? entry.name}`)}
              <tr class:selected={isSelectable(entry) && selected.has(entry.relPath)}>
                {#if writable}
                  <td class="cell-check">
                    {#if isSelectable(entry)}
                      {@const path = entry.relPath}
                      <Checkbox hideLabel label={t("sfiles.select.one", { name: entry.name })} checked={selected.has(path)} disabled={acting}
                        onchange={(on) => (selected = toggleOne(selected, path, on))} />
                    {:else if entry.tier === "system"}
                      <span class="sfiles-lock muted" title={t("sfiles.tier.systemTip")}><Icon name="lock" size={14} /></span>
                    {/if}
                  </td>
                {/if}
                <td class="mono cell-primary">
                  {#if entry.masked}
                    <span class="muted">{entry.name} ({t("sfiles.masked")})</span>
                  {:else if entry.type === "dir"}
                    <button class="btn ghost sm sfiles-name" type="button" title={entry.name + "/"} onclick={() => open(join(entry.name))}><span class="truncate">{entry.name}/</span></button>
                  {:else if entry.type === "file"}
                    <button class="btn ghost sm sfiles-name" type="button" title={entry.name} onclick={() => show(entry.name)}><span class="truncate">{entry.name}</span></button>
                  {:else}
                    <span class="muted">{entry.name} ({t(`sfiles.type.${entry.type}`)})</span>
                  {/if}
                </td>
                <td class="cell-nowrap">
                  {#if entry.tier === "system"}
                    <Badge title={t("sfiles.tier.systemTip")}><Icon name="lock" size={12} />{t("sfiles.tier.system")}</Badge>
                  {:else if entry.tier === "temp"}
                    <span class="sfiles-tier">
                      <Badge tone="warn" title={t("sfiles.tier.tempTip")}>{t("sfiles.tier.temp")}</Badge>
                      {#if expiryText(entry)}
                        <span class="sfiles-expiry tnum" class:warn={expiryOf(entry.expiresAt, listedAt)?.kind !== "days"}
                          title={t("sfiles.expiry.tip", { time: datetime(entry.expiresAt ?? 0) })}>{expiryText(entry)}</span>
                      {/if}
                    </span>
                  {:else if entry.tier === "persistent" && writable}
                    <Badge outline title={t("sfiles.tier.persistentTip")}>{t("sfiles.tier.persistent")}</Badge>
                  {/if}
                </td>
                <td class="num tnum cell-nowrap">{entry.type === "file" ? size(entry.size) : "—"}</td>
                <td class="cell-nowrap tnum" title={datetime(entry.mtimeMs)}>{relative(entry.mtimeMs)}</td>
                <td class="cell-actions">
                  {#if entry.type === "file" && !entry.masked && entry.size > MAX_DOWNLOAD}<span class="muted">{t("sfiles.tooLarge")}</span>{:else if entry.type === "file" && !entry.masked}<a class="btn sm" href={downloadHref(join(entry.name))} download={entry.name}>{t("sfiles.download")}</a>{/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      <div class="card-footer sfiles-foot">
        {#if rows.length > page.length}<button class="btn sm" type="button" onclick={() => (shown += PAGE)}>{t("sfiles.more")}</button>{/if}
        <span class="fg-2 tnum">
          {t("sfiles.showing", { from: count(foot.from), to: count(foot.to), total: count(foot.total) })}{#if foot.dots === "included"}{" "}{t("sfiles.dots.included", { n: foot.dotCount })}{/if}
        </span>
        {#if foot.capped}<Badge tone="warn">{t("sfiles.truncated", { max: count(LISTING_CAP) })}</Badge>{/if}
        {#if foot.dots === "hidden"}
          <button class="btn ghost sm sfiles-foot-dots" type="button" aria-pressed={showDotfiles} title={t("sfiles.hideDotTip")} onclick={() => (showDotfiles = true)}>{t("sfiles.hiddenDot", { n: foot.dotCount })}</button>
        {/if}
      </div>
    {:else if !error}
      <div class="card-body"><span class="muted">{t("common.loading")}</span></div>
    {/if}
  </div>
  <div class="sfiles-audit">
    <div class="sfiles-audit-head">
      <button class="btn ghost sm sfiles-audit-toggle" type="button" aria-expanded={auditOpen} aria-controls="sfiles-audit-body" title={t("sfiles.audit.tip")}
        onclick={toggleAudit}>
        <Icon name="history" size={14} /><span>{t("sfiles.audit.title")}</span>
        <span class="sfiles-audit-chevron" class:open={auditOpen}><Icon name="chevron-down" size={14} motion="none" /></span>
      </button>
      {#if auditOpen}
        <button class="btn ghost sm" type="button" disabled={auditLoading} onclick={loadAudit}><Icon name="refresh" size={14} />{t("sact.refresh")}</button>
      {/if}
    </div>
    {#if auditOpen}
      <div id="sfiles-audit-body" class="sfiles-audit-body">
        {#if auditError}
          <Notice tone="danger">{auditError}</Notice>
        {:else if audit && audit.length === 0}
          <div class="card"><Empty icon="history" title={t("sfiles.audit.empty")} hint={t("sfiles.audit.emptyHint")} /></div>
        {:else if audit}
          <ul class="card sfiles-audit-list" aria-label={t("sfiles.audit.list")}>
            {#each audit as row (row.key)}
              <li class="sfiles-audit-row">
                <span class="sfiles-audit-when tnum fg-2" title={datetimeFull(row.ts)}>{relative(row.ts, auditAt)}</span>
                <Badge tone={row.actor === "scheduler" ? "accent" : "neutral"} outline={row.actor !== "scheduler"}>{t(ACTOR[row.actor])}</Badge>
                <strong class="sfiles-audit-action">{t(ACTION[row.action])}</strong>
                <span class="sfiles-audit-summary tnum fg-2">
                  {#each auditSummary(row) as part (part.kind)}<span class:danger-fg={part.kind === "failed"}>{partText(part)}</span>{/each}
                </span>
                <span class="sfiles-audit-outcome">
                  <Badge tone={auditTone(row.outcome)} dot title={row.outcome === "pending" ? t("sfiles.audit.pendingTip") : undefined}>{t(OUTCOME[row.outcome])}</Badge>
                </span>
              </li>
            {/each}
          </ul>
        {:else}
          <span class="muted">{t("common.loading")}</span>
        {/if}
      </div>
    {/if}
  </div>
</Section>

{#if preview}
  {@const file = preview}
  <Drawer wide title={baseName(file.path)} subtitle={t("sfiles.previewSub", { path: file.path, size: size(file.size), time: datetime(file.mtimeMs) })} onclose={() => (preview = null)}>
    {#if file.binary}
      <Empty icon="file" title={t("sfiles.binary")} />
    {:else}
      <div class="form">
        {#if file.truncated}<Notice tone="info">{t("sfiles.previewCut")}</Notice>{/if}
        <pre class="pre sfiles-pre">{file.content}</pre>
      </div>
    {/if}
    {#snippet footer()}
      {#if file.size > MAX_DOWNLOAD}
        <span class="muted start">{t("sfiles.tooLarge")}</span>
      {:else}
        <a class="btn" href={downloadHref(file.path)} download={baseName(file.path)}><Icon name="download" size={14} />{t("sfiles.download")}</a>
      {/if}
    {/snippet}
  </Drawer>
{/if}

<style>
  .sfiles-bar { flex-wrap: nowrap; }
  .sfiles-bar > .search { flex: 0 1 200px; min-width: 120px; }
  .sfiles-dots { flex-shrink: 0; }
  .sfiles-dots-action { color: var(--accent-fg); font-weight: 600; }
  /* The path takes the room that is left and scrolls on its own line: the folder that is open stays in view. */
  .sfiles-trail { display: flex; align-items: center; flex: 1 1 0; min-width: 96px; overflow-x: auto; scrollbar-width: none; white-space: nowrap; }
  .sfiles-trail::-webkit-scrollbar { display: none; }
  .sfiles-trail > .btn { flex-shrink: 0; }
  /* The tmp/ bar and the selection bar: one wrapping row each, between the toolbar and the table. */
  .sfiles-tmp, .sfiles-selection { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; min-width: 0; }
  .sfiles-tmp > *, .sfiles-selection > * { min-width: 0; }
  /* The toolbar, the tmp/ bar or banner, the selection bar and the table keep one rhythm between them. */
  .sfiles-bar + .sfiles-tmp, .sfiles-bar + .sfiles-selection, .sfiles-tmp + .sfiles-selection, :global(.notice) + .sfiles-selection { margin-top: 12px; }
  .sfiles-bar + :global(.notice) { margin: 12px 0 0; }
  .sfiles-tmp + .card, .sfiles-selection + .card, :global(.notice) + .card { margin-top: 12px; }
  .sfiles-selection { padding: 8px 12px; border: var(--hairline) solid var(--accent-line); border-radius: var(--r); background: var(--accent-soft); }
  .sfiles-notice { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
  .sfiles-notice > span { flex: 1 1 240px; min-width: 0; }
  .sfiles-tier { display: inline-flex; align-items: center; gap: 6px; }
  .sfiles-expiry { font-size: var(--text-sm); color: var(--fg-2); }
  .sfiles-expiry.warn { color: var(--warn-fg); }
  .sfiles-lock { display: inline-flex; align-items: center; justify-content: center; width: 20px; }
  .sfiles-table .cell-check { width: 1%; padding-right: 0; }
  .sfiles-table tr.selected { background: var(--fill-1); }
  /* A name button starts where the column's heading starts and never grows past its cell. */
  .sfiles-name { max-width: 100%; margin-left: -8px; }
  /* The sheet scrolls, not the block inside it. */
  .sfiles-pre { max-height: none; }
  /* Management log: a toggle below the table, then one wrapping line per operation. */
  .sfiles-audit { margin-top: 16px; }
  .sfiles-audit-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .sfiles-audit-toggle { margin-left: -8px; font-weight: 600; }
  .sfiles-audit-chevron { display: inline-flex; }
  .sfiles-audit-chevron.open { transform: rotate(180deg); }
  .sfiles-audit-body { margin-top: 8px; }
  .sfiles-audit-list { list-style: none; margin: 0; padding: 0; }
  .sfiles-audit-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; padding: 10px 16px; min-width: 0; }
  .sfiles-audit-row + .sfiles-audit-row { border-top: var(--hairline) solid var(--border); }
  .sfiles-audit-row > * { min-width: 0; }
  .sfiles-audit-when { flex: 0 0 auto; min-width: 72px; font-size: var(--text-sm); }
  .sfiles-audit-summary { display: inline-flex; flex-wrap: wrap; gap: 2px 10px; flex: 1 1 160px; font-size: var(--text-sm); }
  .sfiles-audit-outcome { margin-left: auto; }
  /*
   * v0.6.37: one row only where the main column has room for it. Beside the 240px sidebar that is above about
   * 1180px; below, the path takes its own line instead of squeezing the controls.
   */
  @media (max-width: 1180px) {
    .sfiles-bar { flex-wrap: wrap; }
    .sfiles-trail { flex-basis: 100%; order: 1; }
  }
</style>
