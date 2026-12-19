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
  import { count, datetime, relative, size } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { latest } from "../../lib/request-guard";

  /** Sandbox → Files (SB-9): a read-only look into the workspaces. Text is shown redacted; nothing here writes. */
  type Area = "owner" | "all";
  type Sort = "name" | "size" | "modified";
  interface Entry { name: string; masked?: boolean; type: "file" | "dir" | "symlink" | "other"; size: number; mtimeMs: number }
  interface Listing { path: string; entries: Entry[]; truncated: boolean }
  interface Preview { path: string; content: string; size: number; truncated: boolean; binary: boolean; mtimeMs: number }

  /** The service refuses a larger download (`OWNER_ARTIFACT_BYTES`). */
  const MAX_DOWNLOAD = 50 * 1024 * 1024;
  /** A folder of a hundred entries and more shows a page at a time. */
  const PAGE = 30;

  let area = $state<Area>("owner");
  let dir = $state(".");
  let listing = $state<Listing | null>(null);
  let preview = $state<Preview | null>(null);
  let error = $state("");
  let busy = $state(false);
  let filter = $state("");
  /** Names that begin with a dot (`.jobs`, `.inbox`, `.cache`, a tool's own settings) stay out until asked for. */
  let hideDot = $state(true);
  let sort = $state<Sort>("name");
  let shown = $state(PAGE);

  const areaOptions = $derived([
    { value: "owner" as const, label: t("sfiles.area.owner") },
    { value: "all" as const, label: t("sfiles.area.all") },
  ]);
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
  const hidden = $derived(hideDot ? found.filter((entry) => entry.name.startsWith(".")).length : 0);
  /** Folders first; then by name, the largest first or the newest first. */
  const rows = $derived.by(() => {
    const listed = hideDot ? found.filter((entry) => !entry.name.startsWith(".")) : [...found];
    const byName = (a: Entry, b: Entry) => a.name.localeCompare(b.name);
    return listed.sort((a, b) => Number(b.type === "dir") - Number(a.type === "dir")
      || (sort === "size" ? b.size - a.size : sort === "modified" ? b.mtimeMs - a.mtimeMs : 0)
      || byName(a, b));
  });
  const page = $derived(rows.slice(0, shown));
  const ariaSort = (column: Sort) => sort === column ? (column === "name" ? "ascending" : "descending") : undefined;
  const join = (name: string) => (dir === "." ? name : `${dir}/${name}`);
  const query = (path: string) => new URLSearchParams({ area, path }).toString();
  const downloadHref = (path: string) => `/api/sandbox/files/download?${query(path)}`;
  const baseName = (path: string) => path.split("/").at(-1) ?? path;

  // Another folder, search or order starts at its first page.
  $effect(() => {
    void dir;
    void filter;
    void hideDot;
    void sort;
    shown = PAGE;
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
      const got = await api<Listing>(`sandbox/files?${query(path)}`, "GET", undefined, mine.signal);
      if (!mine.current()) return;
      listing = got;
      if (dir !== got.path) filter = "";
      dir = got.path;
    } catch (err) {
      if (mine.current()) error = errorText(err);
    } finally {
      if (mine.current()) busy = false;
    }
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

  $effect(() => {
    area;
    // The rows of the other area must not stay clickable while this one loads.
    listing = null;
    dir = ".";
    void open(".");
    return () => { folders.cancel(); previews.cancel(); };
  });
</script>

<Section title={t("sfiles.title")} description={t("sfiles.desc")}>
  {#if error}<Notice tone="danger">{error}</Notice>{/if}
  <!-- One row: where, the path, a search over this folder, what to leave out, the order, and a refresh. -->
  <div class="toolbar sfiles-bar">
    <Select label={t("sfiles.area")} size="sm" options={areaOptions} bind:value={area} />
    <nav class="sfiles-trail mono" aria-label={t("sfiles.path")} bind:this={trail}>
      <button class="btn ghost sm" type="button" onclick={() => open(".")}>{t("sfiles.root")}</button>{#each crumbs as crumb, i (i)}<span class="muted">/</span><button class="btn ghost sm" type="button" onclick={() => open(crumbs.slice(0, i + 1).join("/"))}>{crumb}</button>{/each}
    </nav>
    <div class="search"><Icon name="search" size={14} /><input class="input sm" type="search" placeholder={t("sfiles.search")} aria-label={t("sfiles.search")} bind:value={filter} /></div>
    <Checkbox bind:checked={hideDot} label={t("sfiles.hideDot")} title={t("sfiles.hideDotTip")} />
    <Segmented label={t("sfiles.sort")} options={sortOptions} value={sort} onchange={(next) => (sort = next)} />
    <button class="btn sm" type="button" disabled={busy} onclick={() => open(dir)}><Icon name="refresh" size={14} />{t("sact.refresh")}</button>
  </div>
  <div class="card">
    {#if listing && listing.entries.length === 0}
      <Empty title={t("sfiles.empty")} hint={t("sfiles.emptyHint")} />
    {:else if listing && rows.length === 0}
      <Empty icon="search" title={t("sfiles.noMatch")} hint={hidden > 0 ? t("sfiles.noMatchHidden", { n: hidden }) : undefined} />
    {:else if listing}
      <div class="table-scroll">
        <table class="table">
          <thead>
            <tr>
              <th aria-sort={ariaSort("name")}>{t("sfiles.col.name")}</th>
              <th class="num" aria-sort={ariaSort("size")}>{t("sfiles.col.size")}</th>
              <th aria-sort={ariaSort("modified")}>{t("sfiles.col.modified")}</th>
              <th class="cell-actions"><span class="sr-only">{t("sfiles.download")}</span></th>
            </tr>
          </thead>
          <tbody>
            {#each page as entry, i (`${i}:${entry.name}`)}
              <tr>
                <td class="mono cell-primary">
                  {#if entry.masked}
                    <span class="muted">{entry.name} ({t("sfiles.masked")})</span>
                  {:else if entry.type === "dir"}
                    <button class="btn ghost sm sfiles-name" type="button" onclick={() => open(join(entry.name))}><span class="truncate">{entry.name}/</span></button>
                  {:else if entry.type === "file"}
                    <button class="btn ghost sm sfiles-name" type="button" onclick={() => show(entry.name)}><span class="truncate">{entry.name}</span></button>
                  {:else}
                    <span class="muted">{entry.name} ({t(`sfiles.type.${entry.type}`)})</span>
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
      <div class="card-footer">
        {#if rows.length > page.length}<button class="btn sm" type="button" onclick={() => (shown += PAGE)}>{t("sfiles.more")}</button>{/if}
        <span class="fg-2 tnum">{t("sfiles.showing", { shown: count(page.length), total: count(rows.length) })}</span>
        {#if hidden > 0}<Badge title={t("sfiles.hideDotTip")}>{t("sfiles.hiddenDot", { n: hidden })}</Badge>{/if}
        {#if listing.truncated}<span class="grow"></span><span>{t("sfiles.truncated")}</span>{/if}
      </div>
    {:else if !error}
      <div class="card-body"><span class="muted">{t("common.loading")}</span></div>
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
  /* The path takes the room that is left and scrolls on its own line: the folder that is open stays in view. */
  .sfiles-trail { display: flex; align-items: center; flex: 1 1 0; min-width: 96px; overflow-x: auto; scrollbar-width: none; white-space: nowrap; }
  .sfiles-trail::-webkit-scrollbar { display: none; }
  .sfiles-trail > .btn { flex-shrink: 0; }
  /* A name button starts where the column's heading starts and never grows past its cell. */
  .sfiles-name { max-width: 100%; margin-left: -8px; }
  /* The sheet scrolls, not the block inside it. */
  .sfiles-pre { max-height: none; }
  @media (max-width: 860px) {
    .sfiles-bar { flex-wrap: wrap; }
    .sfiles-trail { flex-basis: 100%; order: 1; }
  }
</style>
