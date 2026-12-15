<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import HoldButton from "../../components/HoldButton.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { count, datetime, datetimeFull, oneLine } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Episode, EpisodeOutcome } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";

  /**
   * Work records (episodes) of one conversation; the conversation is chosen in the list beside it. `onchanged` tells
   * that list that records were written or removed, so its counts follow.
   */
  let { scope, onchanged }: { scope: string; onchanged?: () => void } = $props();

  const PAGE = 30;
  /** A text longer than this is folded to a few lines until the card is opened. */
  const LONG = 220;
  let episodes = $state<Episode[]>([]);
  let total = $state(0);
  let nextBefore = $state<number | null>(null);
  let listLoading = $state(true);
  let listError = $state("");
  let recording = $state(false);
  let recorded = $state("");
  let busy = $state(false);
  /** The cards whose long texts are shown in full. */
  let open = $state<Record<number, boolean>>({});
  let controller: AbortController | null = null;
  $effect(() => () => controller?.abort());

  /** One page of records, newest first; a newer call aborts an older one so a slow answer never lands on the wrong conversation. */
  async function loadList(scope: string, before: number | null) {
    // No conversation has a record yet: there is nothing to ask for.
    if (!scope) { listLoading = false; return; }
    controller?.abort();
    const mine = (controller = new AbortController());
    listLoading = true;
    listError = "";
    try {
      const query = "episodes?scope=" + enc(scope) + "&limit=" + PAGE + (before !== null ? "&before=" + before : "");
      const data = await api<{ total: number; episodes: Episode[]; nextBefore: number | null }>(query, "GET", undefined, mine.signal);
      episodes = before === null ? data.episodes : [...episodes, ...data.episodes];
      total = data.total;
      nextBefore = data.nextBefore;
    } catch (err) {
      if (!mine.signal.aborted) listError = errorText(err);
    } finally {
      if (controller === mine) { listLoading = false; controller = null; }
    }
  }

  void loadList(scope, null);

  /**
   * Writes the records of every conversation at rest now (up to ten model summaries), then shows the new list.
   * The outcome stays in a notice above the list rather than a toast, which on a phone would cover the controls.
   */
  async function record() {
    if (recording) return;
    recording = true;
    recorded = "";
    try {
      const result = await api<{ lanes: number; written: number; summarized: number }>("episodes/sweep", "POST");
      recorded = result.written > 0 ? t("ep.recorded", { n: result.written }) : t("ep.recordedNone");
      onchanged?.();
      await loadList(scope, null);
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      recording = false;
    }
  }

  const remove = (episode: Episode) => api("episodes/" + episode.id + "?scope=" + enc(episode.scopeKey), "DELETE");
  async function removed(episode: Episode) {
    episodes = episodes.filter((e) => e.id !== episode.id);
    total = Math.max(0, total - 1);
    onchanged?.();
    if (episodes.length === 0 && nextBefore !== null) await loadList(scope, null);
  }

  /** Clears the conversation's records, or only those of one person in it. */
  async function clear(callerId?: string) {
    if (busy) return;
    const title = callerId ? t("ep.clearCallerTitle", { id: callerId }) : t("ep.clearAllTitle");
    if (!(await confirmAction({ title, body: t("ep.clearBody"), confirmLabel: callerId ? t("ep.clearCaller") : t("ep.clearAll"), danger: true }))) return;
    busy = true;
    try {
      const { deleted } = await api<{ deleted: number }>("episodes?scope=" + enc(scope) + (callerId ? "&callerId=" + enc(callerId) : ""), "DELETE");
      toast(t("ep.cleared", { n: deleted }));
      onchanged?.();
      await loadList(scope, null);
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = false;
    }
  }

  /**
   * What was done, without the tally of tools the record starts with ("a ×2, b — …"): the same tools are the chips
   * under the text. A record that is only the tally keeps it.
   */
  function actionsText(episode: Episode): string {
    const cut = episode.tools.length ? episode.actions.indexOf(" — ") : -1;
    return cut >= 0 ? episode.actions.slice(cut + 3) : episode.tools.length ? "" : episode.actions;
  }
  const long = (episode: Episode) => [episode.request, actionsText(episode), episode.result].some((text) => text.length > LONG);
  const OUTCOME_TONE: Record<EpisodeOutcome, "ok" | "warn" | "danger"> = { done: "ok", partial: "warn", failed: "danger" };
  const outcomeLabel = (outcome: EpisodeOutcome) => (outcome === "done" ? t("ep.outcome.done") : outcome === "partial" ? t("ep.outcome.partial") : t("ep.outcome.failed"));
</script>

<div class="eps">
  <div class="eps-head">
    <p class="panel-note grow"><Icon name="info" size={14} /><span>{t("ep.desc")} {t("ep.recordHint")}</span></p>
    <button class="btn sm" type="button" disabled={recording} aria-busy={recording} onclick={record}>
      <span class:spin={recording}><Icon name={recording ? "loader" : "history"} size={14} /></span>{recording ? t("ep.recording") : t("ep.record")}
    </button>
  </div>
  {#if recorded}<div class="eps-recorded"><Notice><span>{recorded}</span></Notice></div>{/if}

  {#if listError}
    <Notice tone="danger">
      <div class="notice-row">
        <span class="grow">{t("common.loadFailedWith", { error: listError })}</span>
        <button class="btn sm" type="button" onclick={() => loadList(scope, episodes.length ? nextBefore : null)}>{t("common.retry")}</button>
      </div>
    </Notice>
  {/if}

  {#if total > 0}
    <div class="toolbar">
      <span class="fg-3 tnum grow">{t("ep.count", { n: count(total) })}</span>
      <button class="btn ghost sm danger-fg" type="button" disabled={busy} onclick={() => clear()}>{t("ep.clearAll")}</button>
    </div>
  {/if}

  {#each episodes as episode (episode.id)}
    {@const actions = actionsText(episode)}
    {@const folded = long(episode) && !open[episode.id]}
    <article class="card">
      <header class="card-band">
        <span class="row wrap ep-title">
          <Badge tone={OUTCOME_TONE[episode.outcome]} dot>{outcomeLabel(episode.outcome)}</Badge>
          <span class="card-title break-anywhere">{episode.title || oneLine(episode.request, 80)}</span>
        </span>
        <div class="row-actions">
          {#if episode.callerId}
            <button class="btn ghost sm" type="button" disabled={busy} onclick={() => clear(episode.callerId ?? undefined)}>{t("ep.clearCaller")}</button>
          {/if}
          <HoldButton class="btn ghost sm danger-fg" label={t("common.delete")} hint={t("ep.deleteTitle")} disabled={busy} action={() => remove(episode)} ondone={() => void removed(episode)} />
        </div>
      </header>
      <div class="card-body ep-body">
        <dl class="ep-kv" class:folded>
          {#if episode.request}<dt>{t("ep.request")}</dt><dd>{episode.request}</dd>{/if}
          {#if actions}<dt>{t("ep.actions")}</dt><dd>{actions}</dd>{/if}
          {#if episode.result}<dt>{t("ep.result")}</dt><dd>{episode.result}</dd>{/if}
        </dl>
        {#if long(episode)}
          <button class="btn ghost sm ep-more" type="button" aria-expanded={!folded} onclick={() => (open[episode.id] = folded)}>{folded ? t("ep.showAll") : t("ep.showLess")}</button>
        {/if}
        {#if episode.tools.length}
          <span class="chips">
            {#each episode.tools as tool (tool.name)}
              <Badge outline tone={tool.errors ? "warn" : "neutral"} title={tool.errors ? t("ep.toolErrors", { n: tool.errors }) : undefined}>
                <span class="mono">{tool.name}</span>{#if tool.calls > 1}<span class="tnum fg-3">×{tool.calls}</span>{/if}
              </Badge>
            {/each}
          </span>
        {/if}
      </div>
      <footer class="card-footer list-meta">
        <span class="tnum" title={datetimeFull(episode.startedAt) + " – " + datetimeFull(episode.endedAt)}>{datetime(episode.endedAt)}</span>
        <span class="tnum">{t("ep.turns", { n: episode.turnCount })}</span>
        {#if episode.callerId}<span class="break-anywhere" title={episode.callerId}>{t("ep.caller", { id: episode.callerName || episode.callerId })}</span>{/if}
        {#if episode.useCount}<span class="tnum" title={episode.lastUsedAt ? t("mem.usedTip", { when: datetimeFull(episode.lastUsedAt) }) : undefined}>{t("mem.used", { n: episode.useCount })}</span>{/if}
        <span class="tnum ep-id">#{episode.id}</span>
      </footer>
    </article>
  {/each}

  {#if listLoading}
    <div class="card card-body" role="status" aria-label={t("common.loading")}><div class="skeleton"><span></span><span></span><span></span></div></div>
  {:else if episodes.length === 0 && !listError}
    <div class="card"><Empty icon="history" title={t("ep.empty")} hint={t("ep.emptyHint")} /></div>
  {/if}
  {#if nextBefore !== null && !listLoading}
    <div class="more"><button class="btn" type="button" onclick={() => loadList(scope, nextBefore)}>{t("ep.older")}</button></div>
  {/if}
</div>

<style>
  /* A column of cards that keeps its own height: the workspace scrolls, the cards never shrink. */
  .eps { display: flex; flex-direction: column; gap: 12px; min-width: 0; flex-shrink: 0; }
  .eps > :global(*) { flex-shrink: 0; margin-top: 0; }
  .eps-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 8px 16px; }
  .eps-head > .panel-note { flex: 1 1 320px; }
  .ep-title { flex: 1 1 240px; min-width: 0; }
  .ep-body { display: grid; gap: 12px; }
  /* Label and value share a baseline; a value is a column of readable width, not the whole card. */
  .ep-kv { display: grid; grid-template-columns: 72px minmax(0, 1fr); gap: 10px 12px; align-items: baseline; margin: 0; }
  .ep-kv dt { font-size: 12.5px; line-height: 22px; color: var(--fg-3); }
  .ep-kv dd { margin: 0; max-width: 72ch; line-height: 22px; white-space: pre-wrap; overflow-wrap: anywhere; }
  .ep-kv.folded dd { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; line-clamp: 3; overflow: hidden; }
  .ep-more { justify-self: start; margin: -4px 0 0 76px; }
  .ep-id { margin-left: auto; }
  .more { display: flex; justify-content: center; }
  @media (max-width: 860px) {
    .ep-kv { grid-template-columns: minmax(0, 1fr); gap: 2px; }
    .ep-kv dd + dt { margin-top: 8px; }
    .ep-more { margin-left: -8px; }
  }
</style>
