<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Checkbox from "../../components/Checkbox.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import Switch from "../../components/Switch.svelte";
  import { ApiError, errorText, kbSourcesApi } from "../../lib/api";
  import { count, datetimeFull, minutes, relative } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Chat, KbImporterView, KbSourceLimits, KbSourceStats, KbSourceView } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { kbImporterName, kbSourceErrorLabel } from "../labels";
  import KbSourceDrawer from "./KbSourceDrawer.svelte";
  import { chatName } from "./scopes";

  /**
   * Sources a plugin's importer pulls into the knowledge base on a schedule. `scope`: the collection open on the page;
   * the list shows its sources, or every collection's. A pull runs on its own; "Sync now" starts one at once.
   */
  let { scope, chats = [] }: { scope: string; chats?: Chat[] } = $props();

  let sources = $state<KbSourceView[]>([]);
  let importers = $state<KbImporterView[]>([]);
  let limits = $state<KbSourceLimits | null>(null);
  let loaded = $state(false);
  let error = $state("");
  /** The service has no sources (an older build, or no knowledge base). */
  let unavailable = $state(false);
  let show = $state<"here" | "all">("here");
  let busy = $state<Record<number, boolean>>({});
  /** The stats of a "Sync now" in this session, by source. */
  let results = $state<Record<number, KbSourceStats>>({});
  let editing = $state<KbSourceView | "new" | null>(null);
  let deleting = $state<number | null>(null);
  let deleteDocs = $state(false);

  async function load() {
    try {
      const data = await kbSourcesApi.list();
      sources = data.sources;
      importers = data.importers;
      limits = data.limits;
      error = "";
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 503)) unavailable = true;
      else error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  void load();

  // While a pull runs (started here or by the schedule) the list follows it.
  const anyRunning = $derived(sources.some((source) => source.running));
  $effect(() => {
    if (!anyRunning) return;
    const timer = setInterval(() => void load(), 3000);
    return () => clearInterval(timer);
  });

  const shown = $derived((show === "all" ? sources : sources.filter((source) => source.scopeKey === scope))
    .slice().sort((a, b) => a.name.localeCompare(b.name)));
  const elsewhere = $derived(sources.filter((source) => source.scopeKey !== scope).length);
  const full = $derived(limits !== null && sources.length >= limits.maxSources);

  const importerName = (source: KbSourceView) => {
    const importer = importers.find((item) => item.pluginId === source.pluginId && item.id === source.importerId);
    return importer ? kbImporterName(importer) : source.pluginId + "/" + source.importerId;
  };
  function collectionName(scopeKey: string): string {
    if (scopeKey === "global") return t("kb.global");
    const chat = chats.find((item) => item.scopeKey === scopeKey);
    return chat ? chatName(chat) : scopeKey;
  }
  const statsText = (stats: KbSourceStats) => t("kbsrc.stats", { added: stats.added, updated: stats.updated, unchanged: stats.unchanged, removed: stats.removed, skipped: stats.skipped });

  function replace(next: KbSourceView | null | undefined) {
    if (next) sources = sources.map((item) => (item.id === next.id ? next : item));
  }

  async function setEnabled(source: KbSourceView, enabled: boolean) {
    busy[source.id] = true;
    try {
      replace((await kbSourcesApi.update(source.id, { enabled })).source);
      toast(t(enabled ? "kbsrc.onDone" : "kbsrc.offDone", { name: source.name }));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy[source.id] = false;
    }
  }

  async function runNow(source: KbSourceView) {
    busy[source.id] = true;
    sources = sources.map((item) => (item.id === source.id ? { ...item, running: true } : item));
    try {
      const outcome = await kbSourcesApi.run(source.id);
      results[source.id] = outcome.stats;
      replace(outcome.source);
      toast(t("kbsrc.runDone", { name: source.name }));
    } catch (err) {
      // The MCP resources source says what is missing (resources off, not connected…) in the console's words.
      const code = err instanceof ApiError && typeof err.data.code === "string" && err.data.code.startsWith("KB_MCP_") ? err.data.code : "";
      toast(code ? kbSourceErrorLabel(code) : errorText(err), "danger");
      await load();
    } finally {
      busy[source.id] = false;
    }
  }

  function askDelete(source: KbSourceView) {
    deleting = source.id;
    deleteDocs = false;
  }

  async function remove(source: KbSourceView) {
    busy[source.id] = true;
    try {
      const outcome = await kbSourcesApi.remove(source.id, deleteDocs);
      sources = sources.filter((item) => item.id !== source.id);
      deleting = null;
      toast(deleteDocs ? t("kbsrc.deletedDocs", { name: source.name, n: outcome.documents }) : t("kbsrc.deleted", { name: source.name }));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy[source.id] = false;
    }
  }

  function saved(next: KbSourceView) {
    const known = sources.some((item) => item.id === next.id);
    sources = known ? sources.map((item) => (item.id === next.id ? next : item)) : [...sources, next];
    editing = null;
  }

  function statusBadge(source: KbSourceView): { tone: "ok" | "warn" | "danger" | "neutral" | "accent"; label: string } {
    if (source.running) return { tone: "accent", label: t("kbsrc.status.running") };
    if (source.lastStatus === "error") return { tone: "danger", label: t("kbsrc.status.error") };
    if (source.lastStatus === "ok") return { tone: "ok", label: t("kbsrc.status.ok") };
    return { tone: "neutral", label: t("kbsrc.status.never") };
  }
</script>

<div class="kbsrc">
  <p class="panel-note"><Icon name="info" size={14} />{t("kbsrc.desc")}</p>
  {#if unavailable}
    <Notice><span>{t("kbsrc.unavailable")}</span></Notice>
  {:else}
    {#if error}
      <Notice tone="danger">
        <div class="notice-row">
          <span class="grow">{t("common.loadFailedWith", { error })}</span>
          <button class="btn sm" type="button" onclick={load}>{t("common.retry")}</button>
        </div>
      </Notice>
    {/if}
    <div class="kbsrc-toolbar">
      <Segmented label={t("kbsrc.show")} value={show} onchange={(next) => (show = next)}
        options={[{ value: "here", label: t("kbsrc.show.here") }, { value: "all", label: t("kbsrc.show.all", { n: sources.length }) }]} />
      <span class="grow"></span>
      <button class="btn sm primary" type="button" disabled={!loaded || !limits || full} title={full && limits ? t("kbsrc.full", { n: limits.maxSources }) : undefined}
        onclick={() => (editing = "new")}><Icon name="plus" size={14} />{t("kbsrc.add")}</button>
    </div>

    <div class="card">
      {#if shown.length}
        <div class="list">
          {#each shown as source (source.id)}
            {@const status = statusBadge(source)}
            {@const result = results[source.id]}
            <div class="list-item kbsrc-item">
              <div class="list-body">
                <span class="cell-title">
                  <span class="break-anywhere">{source.name}</span>
                  <Badge tone={status.tone} dot>{status.label}</Badge>
                  {#if !source.available}<Badge tone="warn" title={t("kbsrc.unavailableTip")}>{t("kbsrc.importerOff")}</Badge>{/if}
                  {#if !source.enabled}<Badge>{t("kbsrc.paused")}</Badge>{/if}
                </span>
                <span class="list-meta">
                  <span>{t("kbsrc.meta.importer", { name: importerName(source) })}</span>
                  <span class="break-anywhere">{t("kbsrc.meta.collection", { name: collectionName(source.scopeKey) })}</span>
                  <span class="mono break-anywhere">sources/{source.folder}/</span>
                  <span>{t("kbsrc.every", { span: minutes(source.intervalMinutes) })}</span>
                </span>
                <span class="list-meta">
                  <span class="tnum">{t("kbsrc.meta.documents", { n: count(source.documents) })}</span>
                  <span title={datetimeFull(source.lastRunAt)}>{source.lastRunAt ? t("kbsrc.meta.lastRun", { when: relative(source.lastRunAt) }) : t("kbsrc.meta.neverRun")}</span>
                  {#if source.lastStatus === "error" && source.lastOkAt}<span title={datetimeFull(source.lastOkAt)}>{t("kbsrc.meta.lastOk", { when: relative(source.lastOkAt) })}</span>{/if}
                  {#if source.nextRunAt}<span title={datetimeFull(source.nextRunAt)}>{t("kbsrc.meta.nextRun", { when: source.nextRunAt <= Date.now() ? t("kbsrc.meta.due") : relative(source.nextRunAt) })}</span>{/if}
                </span>
                {#if source.lastStatus === "error" && source.lastError}
                  <span class="plugin-note danger"><Icon name="alert" size={14} /><span>{kbSourceErrorLabel(source.lastError)}</span></span>
                {:else if source.lastStats && !result}
                  <span class="list-meta"><span>{t("kbsrc.lastStats", { stats: statsText(source.lastStats) })}</span></span>
                {/if}
                {#if result}
                  <div class="kbsrc-result" role="status">
                    <span>{t("kbsrc.result", { stats: statsText(result) })}</span>
                    {#if result.notes.length}
                      <ul class="kbsrc-notes">{#each result.notes as note, index (index)}<li class="mono break-anywhere">{note}</li>{/each}</ul>
                    {/if}
                  </div>
                {/if}
                {#if deleting === source.id}
                  <div class="kbsrc-delete" role="group" aria-label={t("kbsrc.deleteTitle", { name: source.name })}>
                    <strong>{t("kbsrc.deleteTitle", { name: source.name })}</strong>
                    <span class="field-hint">{t("kbsrc.deleteBody")}</span>
                    {#if source.documents > 0}
                      <Checkbox bind:checked={deleteDocs} disabled={busy[source.id]} label={t("kbsrc.deleteDocs", { n: source.documents })} description={t("kbsrc.deleteDocsHint")} />
                    {/if}
                    <div class="row wrap">
                      <button class="btn sm danger-solid" type="button" disabled={busy[source.id]} onclick={() => remove(source)}><Icon name="trash" size={14} />{t("kbsrc.delete")}</button>
                      <button class="btn sm" type="button" disabled={busy[source.id]} onclick={() => (deleting = null)}>{t("common.cancel")}</button>
                    </div>
                  </div>
                {/if}
              </div>
              <div class="row-actions kbsrc-actions">
                <button class="btn sm" type="button" disabled={busy[source.id] || source.running || !source.available} onclick={() => runNow(source)}
                  title={source.available ? t("kbsrc.runTip") : t("kbsrc.unavailableTip")}>
                  <span class:spin={source.running}><Icon name={source.running ? "loader" : "refresh"} size={14} /></span>{source.running ? t("kbsrc.running") : t("kbsrc.run")}
                </button>
                <button class="btn ghost" type="button" disabled={busy[source.id]} onclick={() => (editing = source)}>{t("common.edit")}</button>
                <button class="btn ghost danger-fg" type="button" disabled={busy[source.id]} onclick={() => askDelete(source)}>{t("common.delete")}</button>
                <Switch checked={source.enabled} disabled={busy[source.id]} label={t("kbsrc.switchNamed", { name: source.name })} onchange={(next) => setEnabled(source, next)} />
              </div>
            </div>
          {/each}
        </div>
      {:else if loaded}
        {#if !error}
          <Empty icon="refresh" title={show === "here" && elsewhere ? t("kbsrc.emptyHere") : t("kbsrc.empty")}
            hint={importers.length ? t("kbsrc.emptyHint") : t("kbsrc.noImportersHint")}>
            {#snippet action()}
              {#if show === "here" && elsewhere}<button class="btn sm" type="button" onclick={() => (show = "all")}>{t("kbsrc.show.all", { n: sources.length })}</button>{/if}
            {/snippet}
          </Empty>
        {/if}
      {:else}
        <p class="card-body fg-3" role="status">{t("common.loading")}</p>
      {/if}
    </div>
    {#if limits}<p class="field-hint">{t("kbsrc.limits", { min: minutes(limits.minIntervalMinutes), docs: count(limits.maxDocuments), max: limits.maxSources })}</p>{/if}
  {/if}
</div>

{#if editing && limits}
  <KbSourceDrawer source={editing === "new" ? null : editing} {importers} {limits} {chats} {scope} onclose={() => (editing = null)} onsaved={saved} />
{/if}

<style>
  .kbsrc { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; flex-shrink: 0; min-width: 0; }
  .kbsrc > :global(*) { margin-top: 0; }
  .kbsrc-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .kbsrc-actions { flex-wrap: wrap; }
  .kbsrc-result { display: grid; gap: 4px; padding: 8px 12px; border-radius: var(--r-md, 8px); background: var(--accent-soft); font-size: 13px; }
  .kbsrc-notes { display: grid; gap: 2px; margin: 0; padding-left: 18px; color: var(--fg-2); font-size: 12px; }
  .kbsrc-delete { display: grid; gap: 8px; padding: 10px 12px; border-radius: var(--r-md, 8px); background: var(--danger-soft); }
  @media (max-width: 700px) {
    .kbsrc-item { flex-wrap: wrap; }
    .kbsrc-actions { justify-content: flex-start; }
  }
</style>
