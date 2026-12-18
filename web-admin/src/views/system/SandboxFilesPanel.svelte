<script lang="ts">
  import Empty from "../../components/Empty.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import Select from "../../components/Select.svelte";
  import { api, errorText } from "../../lib/api";
  import { datetime, relative, size } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { latest } from "../../lib/request-guard";

  /** Sandbox → Files (SB-9): a read-only look into the workspaces. Text is shown redacted; nothing here writes. */
  type Area = "owner" | "all";
  interface Entry { name: string; masked?: boolean; type: "file" | "dir" | "symlink" | "other"; size: number; mtimeMs: number }
  interface Listing { path: string; entries: Entry[]; truncated: boolean }
  interface Preview { path: string; content: string; size: number; truncated: boolean; binary: boolean; mtimeMs: number }

  /** The service refuses a larger download (`OWNER_ARTIFACT_BYTES`). */
  const MAX_DOWNLOAD = 50 * 1024 * 1024;

  let area = $state<Area>("owner");
  let dir = $state(".");
  let listing = $state<Listing | null>(null);
  let preview = $state<Preview | null>(null);
  let error = $state("");
  let busy = $state(false);

  const areaOptions = $derived([
    { value: "owner" as const, label: t("sfiles.area.owner") },
    { value: "all" as const, label: t("sfiles.area.all") },
  ]);
  const crumbs = $derived(dir === "." ? [] : dir.split("/"));
  /** Folders first, then files, each by name. */
  const rows = $derived([...(listing?.entries ?? [])].sort((a, b) => Number(b.type === "dir") - Number(a.type === "dir") || a.name.localeCompare(b.name)));
  const join = (name: string) => (dir === "." ? name : `${dir}/${name}`);
  const query = (path: string) => new URLSearchParams({ area, path }).toString();
  const downloadHref = (path: string) => `/api/sandbox/files/download?${query(path)}`;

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
  <div class="card">
    <div class="card-body">
      <div class="row wrap">
        <Select label={t("sfiles.area")} size="sm" options={areaOptions} bind:value={area} />
        <span class="mono">
          <button class="btn ghost sm" type="button" onclick={() => open(".")}>{t("sfiles.root")}</button>{#each crumbs as crumb, i (i)}<span class="muted"> / </span><button class="btn ghost sm" type="button" onclick={() => open(crumbs.slice(0, i + 1).join("/"))}>{crumb}</button>{/each}
        </span>
        <span class="grow"></span>
        <button class="btn" type="button" disabled={busy} onclick={() => open(dir)}>{t("sact.refresh")}</button>
      </div>
    </div>
    {#if listing && rows.length === 0}
      <Empty title={t("sfiles.empty")} hint={t("sfiles.emptyHint")} />
    {:else if listing}
      <div class="table-scroll">
        <table class="table">
          <thead>
            <tr>
              <th>{t("sfiles.col.name")}</th>
              <th class="num">{t("sfiles.col.size")}</th>
              <th>{t("sfiles.col.modified")}</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {#each rows as entry, i (`${i}:${entry.name}`)}
              <tr>
                <td class="mono">
                  {#if entry.masked}
                    <span class="muted">{entry.name} ({t("sfiles.masked")})</span>
                  {:else if entry.type === "dir"}
                    <button class="btn ghost sm" type="button" onclick={() => open(join(entry.name))}>{entry.name}/</button>
                  {:else if entry.type === "file"}
                    <button class="btn ghost sm" type="button" onclick={() => show(entry.name)}>{entry.name}</button>
                  {:else}
                    <span class="muted">{entry.name} ({t(`sfiles.type.${entry.type}`)})</span>
                  {/if}
                </td>
                <td class="num tnum cell-nowrap">{entry.type === "file" ? size(entry.size) : "—"}</td>
                <td class="cell-nowrap tnum" title={datetime(entry.mtimeMs)}>{relative(entry.mtimeMs)}</td>
                <td class="cell-nowrap">
                  {#if entry.type === "file" && !entry.masked && entry.size > MAX_DOWNLOAD}<span class="muted">{t("sfiles.tooLarge")}</span>{:else if entry.type === "file" && !entry.masked}<a class="btn sm" href={downloadHref(join(entry.name))} download={entry.name}>{t("sfiles.download")}</a>{/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      {#if listing.truncated}<div class="card-body"><span class="field-hint">{t("sfiles.truncated")}</span></div>{/if}
    {:else if !error}
      <div class="card-body"><span class="muted">{t("common.loading")}</span></div>
    {/if}
    {#if preview}
      <div class="card-body form">
        <span class="field-label mono">{preview.path}</span>
        <span class="fg-2 tnum">{size(preview.size)}</span>
        {#if preview.binary}
          <span class="muted">{t("sfiles.binary")}</span>
        {:else}
          <pre class="pre">{preview.content}</pre>
          {#if preview.truncated}<span class="field-hint">{t("sfiles.previewCut")}</span>{/if}
        {/if}
      </div>
    {/if}
  </div>
</Section>
