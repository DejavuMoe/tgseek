<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Checkbox from "../../components/Checkbox.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Tabs from "../../components/Tabs.svelte";
  import Switch from "../../components/Switch.svelte";
  import { api, ApiError, errorText, kbSourcesApi } from "../../lib/api";
  import { count, datetimeFull, minutes, relative } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { none, open, type Overlay } from "../../lib/overlay";
  import { createPoller } from "../../lib/poller";
  import { latest } from "../../lib/request-guard";
  import type { Chat, KbImporterView, KbSourceLimits, KbSourcesResponse, KbSourceStats, KbSourceView } from "../../lib/types";
  import { documentVisibility, toast } from "../../lib/ui.svelte";
  import { kbImporterName, kbSourceErrorLabel } from "../labels";
  import KbSourceDrawer from "./KbSourceDrawer.svelte";
  import { chatName } from "./scopes";

  /**
   * Sources a plugin's importer pulls into the knowledge base on a schedule. `scope`: the collection open on the page;
   * the list shows its sources, or every collection's. A pull runs on its own; "Sync now" starts one at once.
   */
  let { scope, chats = [] }: { scope: string; chats?: Chat[] } = $props();

  /** What is being done to one source; its controls wait meanwhile (SM-54). */
  type SourceOp = "toggling" | "running" | "deleting";
  type Overlays = { edit: { source: KbSourceView | null }; confirmDelete: { id: number; withDocuments: boolean } };

  let sources = $state<KbSourceView[]>([]);
  let importers = $state<KbImporterView[]>([]);
  let limits = $state<KbSourceLimits | null>(null);
  let loaded = $state(false);
  let error = $state("");
  /** The service has no sources (an older build, or no knowledge base). */
  let unavailable = $state(false);
  let show = $state<"here" | "all">("here");
  let ops = $state<Record<number, SourceOp>>({});
  /** The stats of a "Sync now" in this session, by source. */
  let results = $state<Record<number, KbSourceStats>>({});
  let overlay = $state<Overlay<Overlays>>(none);
  /**
   * Sources deleted here. A list answer that left the service before the delete still has them: they never come back
   * from it (P0-2), even when that answer was not superseded by a newer one.
   */
  const deleted = new Set<number>();

  /** Only the newest list request applies its answer; a delete or a toggle supersedes every load on the way. */
  const guard = latest();
  async function load() {
    const ticket = guard.begin();
    try {
      const data = await api<KbSourcesResponse>("kb-sources", "GET", undefined, ticket.signal);
      if (!ticket.current()) return;
      sources = data.sources.filter((source) => !deleted.has(source.id));
      importers = data.importers;
      limits = data.limits;
      error = "";
      loaded = true;
    } catch (err) {
      if (!ticket.current()) return;
      if (err instanceof ApiError && (err.status === 404 || err.status === 503)) unavailable = true;
      else error = errorText(err);
      loaded = true;
    }
  }
  void load();

  // While a pull runs (started here or by the schedule) the list follows it: one request at a time, paused while
  // the page is hidden.
  const anyRunning = $derived(sources.some((source) => source.running));
  const poller = createPoller({ run: () => load(), every: 3000, immediate: false, ...documentVisibility() });
  $effect(() => {
    if (!anyRunning) return;
    poller.start();
    return () => poller.stop();
  });
  $effect(() => () => { poller.stop(); guard.cancel(); });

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

  /** A source as the service answered it; a load on the way would bring the older one back, so it is superseded. */
  function replace(next: KbSourceView | null | undefined) {
    if (!next || deleted.has(next.id)) return;
    guard.cancel();
    sources = sources.map((item) => (item.id === next.id ? next : item));
  }

  /** Runs one operation on a source; another one on the same source waits for it. */
  async function act(source: KbSourceView, op: SourceOp, work: () => Promise<void>) {
    if (ops[source.id]) return;
    ops[source.id] = op;
    try {
      await work();
    } finally {
      delete ops[source.id];
    }
  }

  function setEnabled(source: KbSourceView, enabled: boolean) {
    return act(source, "toggling", async () => {
      try {
        replace((await kbSourcesApi.update(source.id, { enabled })).source);
        toast(t(enabled ? "kbsrc.onDone" : "kbsrc.offDone", { name: source.name }));
      } catch (err) {
        toast(errorText(err), "danger");
      }
    });
  }

  function runNow(source: KbSourceView) {
    return act(source, "running", async () => {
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
      }
    });
  }

  function askDelete(source: KbSourceView) {
    overlay = open<Overlays, "confirmDelete">("confirmDelete", { id: source.id, withDocuments: false });
  }

  function remove(source: KbSourceView) {
    if (overlay.kind !== "confirmDelete" || overlay.id !== source.id) return;
    const withDocuments = overlay.withDocuments;
    return act(source, "deleting", async () => {
      try {
        const outcome = await kbSourcesApi.remove(source.id, withDocuments);
        // Gone for good: no list request that left before this answer may show it again.
        deleted.add(source.id);
        guard.cancel();
        sources = sources.filter((item) => item.id !== source.id);
        delete results[source.id];
        if (overlay.kind === "confirmDelete" && overlay.id === source.id) overlay = none;
        toast(withDocuments ? t("kbsrc.deletedDocs", { name: source.name, n: outcome.documents }) : t("kbsrc.deleted", { name: source.name }));
      } catch (err) {
        toast(errorText(err), "danger");
      }
    });
  }

  function saved(next: KbSourceView) {
    guard.cancel();
    const known = sources.some((item) => item.id === next.id);
    sources = known ? sources.map((item) => (item.id === next.id ? next : item)) : [...sources, next];
    overlay = none;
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
      <Tabs pills label={t("kbsrc.show")} value={show} onchange={(next) => (show = next)}
        options={[{ value: "here", label: t("kbsrc.show.here") }, { value: "all", label: t("kbsrc.show.allTab"), count: sources.length }]} />
      <span class="grow"></span>
      <button class="btn sm primary" type="button" disabled={!loaded || !limits || full} title={full && limits ? t("kbsrc.full", { n: limits.maxSources }) : undefined}
        onclick={() => (overlay = open<Overlays, "edit">("edit", { source: null }))}><Icon name="plus" size={14} />{t("kbsrc.add")}</button>
    </div>

    <div class="card">
      {#if shown.length}
        <div class="list">
          {#each shown as source (source.id)}
            {@const status = statusBadge(source)}
            {@const result = results[source.id]}
            {@const busy = ops[source.id] !== undefined}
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
                {#if overlay.kind === "confirmDelete" && overlay.id === source.id}
                  {@const confirm = overlay}
                  <div class="kbsrc-delete" role="group" aria-label={t("kbsrc.deleteTitle", { name: source.name })}>
                    <strong>{t("kbsrc.deleteTitle", { name: source.name })}</strong>
                    <span class="field-hint">{t("kbsrc.deleteBody")}</span>
                    {#if source.documents > 0}
                      <Checkbox checked={confirm.withDocuments} onchange={(next) => (confirm.withDocuments = next)} disabled={busy}
                        label={t("kbsrc.deleteDocs", { n: source.documents })} description={t("kbsrc.deleteDocsHint")} />
                    {/if}
                    <div class="row wrap">
                      <button class="btn sm danger-solid" type="button" disabled={busy} onclick={() => remove(source)}><Icon name="trash" size={14} />{t("kbsrc.delete")}</button>
                      <button class="btn sm" type="button" disabled={busy} onclick={() => (overlay = none)}>{t("common.cancel")}</button>
                    </div>
                  </div>
                {/if}
              </div>
              <div class="row-actions kbsrc-actions">
                <Switch checked={source.enabled} disabled={busy} label={t("kbsrc.switchNamed", { name: source.name })} onchange={(next) => setEnabled(source, next)} />
                <button class="btn ghost" type="button" disabled={busy || source.running || !source.available} onclick={() => runNow(source)}
                  title={source.available ? t("kbsrc.runTip") : t("kbsrc.unavailableTip")}>
                  {#if source.running}<span class="spin"><Icon name="loader" size={14} /></span>{/if}{source.running ? t("kbsrc.running") : t("kbsrc.run")}
                </button>
                <button class="btn ghost" type="button" disabled={busy} onclick={() => (overlay = open<Overlays, "edit">("edit", { source }))}>{t("common.edit")}</button>
                <button class="btn ghost danger" type="button" disabled={busy} onclick={() => askDelete(source)}>{t("common.delete")}</button>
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
        <p class="card-body fg-2" role="status">{t("common.loading")}</p>
      {/if}
    </div>
    {#if limits}<p class="field-hint">{t("kbsrc.limits", { min: minutes(limits.minIntervalMinutes), docs: count(limits.maxDocuments), max: limits.maxSources })}</p>{/if}
  {/if}
</div>

{#if overlay.kind === "edit" && limits}
  <KbSourceDrawer source={overlay.source} {importers} {limits} {chats} {scope} onclose={() => (overlay = none)} onsaved={saved} />
{/if}

<style>
  .kbsrc { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; flex-shrink: 0; min-width: 0; }
  .kbsrc > :global(*) { margin-top: 0; }
  .kbsrc-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .kbsrc-actions { flex-wrap: wrap; }
  .kbsrc-result { display: grid; gap: 4px; padding: 8px 12px; border-radius: var(--r); background: var(--accent-soft); font-size: var(--text-sm); }
  .kbsrc-notes { display: grid; gap: 2px; margin: 0; padding-left: 18px; color: var(--fg-2); font-size: var(--text-sm); }
  .kbsrc-delete { display: grid; gap: 8px; padding: 10px 12px; border-radius: var(--r); background: var(--danger-soft); }
  @media (max-width: 700px) {
    .kbsrc-item { flex-wrap: wrap; }
    .kbsrc-actions { justify-content: flex-start; }
  }
</style>
