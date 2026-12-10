<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select from "../../components/Select.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { count, datetime, datetimeFull, oneLine, relative } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Chat, Episode, EpisodeOutcome, EpisodeScope } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import { chatName } from "./scopes";

  /** Work records (episodes) per conversation; `chats` only names the conversations. */
  let { chats = [] }: { chats?: Chat[] } = $props();

  const PAGE = 30;
  let scopes = $state<EpisodeScope[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let selected = $state("");
  let episodes = $state<Episode[]>([]);
  let total = $state(0);
  let nextBefore = $state<number | null>(null);
  let listLoading = $state(false);
  let listError = $state("");
  let recording = $state(false);
  let recorded = $state("");
  let busy = $state(false);
  let controller: AbortController | null = null;
  $effect(() => () => controller?.abort());

  async function loadScopes() {
    try {
      scopes = (await api<{ scopes: EpisodeScope[] }>("episodes/scopes")).scopes;
      error = "";
      if (!scopes.some((s) => s.scopeKey === selected)) {
        selected = scopes[0]?.scopeKey ?? "";
        episodes = [];
        nextBefore = null;
        total = 0;
      }
      if (selected) await loadList(selected, null);
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  void loadScopes();

  /** One page of records, newest first; a newer call aborts an older one so a slow answer never lands on the wrong conversation. */
  async function loadList(scope: string, before: number | null) {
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

  function pick(scope: string) {
    selected = scope;
    episodes = [];
    nextBefore = null;
    total = 0;
    void loadList(scope, null);
  }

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
      await loadScopes();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      recording = false;
    }
  }

  async function remove(episode: Episode) {
    if (busy || !(await confirmAction({ title: t("ep.deleteTitle"), body: oneLine(episode.title || episode.request, 120), confirmLabel: t("common.delete"), danger: true }))) return;
    busy = true;
    try {
      await api("episodes/" + episode.id + "?scope=" + enc(episode.scopeKey), "DELETE");
      episodes = episodes.filter((e) => e.id !== episode.id);
      total = Math.max(0, total - 1);
      toast(t("ep.deleted"));
      if (episodes.length === 0) await loadScopes();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = false;
    }
  }

  /** Clears the conversation's records, or only those of one person in it. */
  async function clear(callerId?: string) {
    const scope = selected;
    if (busy || !scope) return;
    const title = callerId ? t("ep.clearCallerTitle", { id: callerId }) : t("ep.clearAllTitle");
    if (!(await confirmAction({ title, body: t("ep.clearBody"), confirmLabel: callerId ? t("ep.clearCaller") : t("ep.clearAll"), danger: true }))) return;
    busy = true;
    try {
      const { deleted } = await api<{ deleted: number }>("episodes?scope=" + enc(scope) + (callerId ? "&callerId=" + enc(callerId) : ""), "DELETE");
      toast(t("ep.cleared", { n: deleted }));
      await loadScopes();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = false;
    }
  }

  const scopeName = (key: string) => {
    const chat = chats.find((c) => c.scopeKey === key);
    return chat ? chatName(chat) : key;
  };
  const options = $derived(scopes.map((s) => ({
    value: s.scopeKey,
    label: t("ep.option", { title: scopeName(s.scopeKey), n: count(s.episodes) }),
    hint: s.scopeKey + " · " + t("sess.last", { when: relative(s.lastAt) }),
  })));
  const OUTCOME_TONE: Record<EpisodeOutcome, "ok" | "warn" | "danger"> = { done: "ok", partial: "warn", failed: "danger" };
  const outcomeLabel = (outcome: EpisodeOutcome) => (outcome === "done" ? t("ep.outcome.done") : outcome === "partial" ? t("ep.outcome.partial") : t("ep.outcome.failed"));
</script>

<div class="eps">
  <div class="eps-head">
    <div class="stack">
      <h2>{t("ep.title")}</h2>
      <span class="cell-sub">{t("ep.desc")}</span>
    </div>
    <button class="btn sm" type="button" disabled={recording} aria-busy={recording} onclick={record}>
      <span class:spin={recording}><Icon name={recording ? "loader" : "history"} size={14} /></span>{recording ? t("ep.recording") : t("ep.record")}
    </button>
  </div>
  <p class="panel-note"><Icon name="info" size={14} />{t("ep.recordHint")}</p>
  {#if recorded}<div class="eps-recorded"><Notice><span>{recorded}</span></Notice></div>{/if}

  {#if error}
    <Notice tone="danger">
      <div class="notice-row">
        <span class="grow">{t("common.loadFailedWith", { error })}</span>
        <button class="btn sm" type="button" onclick={loadScopes}>{t("common.retry")}</button>
      </div>
    </Notice>
  {/if}

  {#if !loaded}
    <p class="fg-3" role="status">{t("common.loading")}</p>
  {:else if scopes.length === 0}
    {#if !error}<div class="card"><Empty icon="history" title={t("ep.empty")} hint={t("ep.emptyHint")} /></div>{/if}
  {:else}
    <Field label={t("sess.pick")}>
      <Select label={t("sess.pick")} value={selected} onchange={pick} {options} />
    </Field>
    <div class="toolbar">
      <span class="panel-note tnum grow">{t("ep.count", { n: count(total) })}</span>
      <button class="btn sm danger-fg" type="button" disabled={busy || !selected || total === 0} onclick={() => clear()}><Icon name="trash" size={14} />{t("ep.clearAll")}</button>
    </div>

    {#if listError}
      <Notice tone="danger">
        <div class="notice-row">
          <span class="grow">{t("common.loadFailedWith", { error: listError })}</span>
          <button class="btn sm" type="button" onclick={() => loadList(selected, episodes.length ? nextBefore : null)}>{t("common.retry")}</button>
        </div>
      </Notice>
    {/if}

    {#each episodes as episode (episode.id)}
      <div class="card">
        <div class="card-band">
          <span class="row wrap ep-title">
            <Badge tone={OUTCOME_TONE[episode.outcome]} dot>{outcomeLabel(episode.outcome)}</Badge>
            <span class="card-title break-anywhere">{episode.title || oneLine(episode.request, 80)}</span>
          </span>
          <div class="row-actions">
            {#if episode.callerId}
              <button class="btn ghost sm" type="button" disabled={busy} onclick={() => clear(episode.callerId ?? undefined)}>{t("ep.clearCaller")}</button>
            {/if}
            <button class="btn ghost sm danger-fg" type="button" disabled={busy} onclick={() => remove(episode)}>{t("common.delete")}</button>
          </div>
        </div>
        <div class="card-body ep-body">
          <dl class="ep-kv">
            {#if episode.request}<dt>{t("ep.request")}</dt><dd class="pre-wrap">{episode.request}</dd>{/if}
            {#if episode.actions}<dt>{t("ep.actions")}</dt><dd class="pre-wrap">{episode.actions}</dd>{/if}
            {#if episode.result}<dt>{t("ep.result")}</dt><dd class="pre-wrap">{episode.result}</dd>{/if}
          </dl>
          {#if episode.tools.length}
            <span class="chips">
              {#each episode.tools as tool (tool.name)}
                <Badge outline tone={tool.errors ? "warn" : "neutral"} title={tool.errors ? t("ep.toolErrors", { n: tool.errors }) : undefined}>
                  <Icon name="zap" size={12} /><span class="mono">{tool.name}</span> ×{tool.calls}
                </Badge>
              {/each}
            </span>
          {/if}
          <div class="list-meta">
            <span class="tnum" title={datetimeFull(episode.startedAt) + " – " + datetimeFull(episode.endedAt)}>{datetime(episode.endedAt)}</span>
            <span class="tnum">{t("ep.turns", { n: episode.turnCount })}</span>
            {#if episode.callerId}<span class="break-anywhere" title={episode.callerId}>{t("ep.caller", { id: episode.callerName || episode.callerId })}</span>{/if}
            {#if episode.useCount}<span class="tnum" title={episode.lastUsedAt ? t("mem.usedTip", { when: datetimeFull(episode.lastUsedAt) }) : undefined}>{t("mem.used", { n: episode.useCount })}</span>{/if}
            <span class="tnum">#{episode.id}</span>
          </div>
        </div>
      </div>
    {/each}
    {#if listLoading}<p class="fg-3" role="status">{t("common.loading")}</p>{/if}
    {#if nextBefore !== null && !listLoading}
      <div><button class="btn" type="button" onclick={() => loadList(selected, nextBefore)}>{t("ep.older")}</button></div>
    {/if}
  {/if}
</div>

<style>
  .eps { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; padding: 4px 2px 20px; min-width: 0; flex-shrink: 0; }
  .eps > :global(*) { margin-top: 0; }
  .eps-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 8px 16px; }
  .eps-head > .stack { flex: 1 1 280px; }
  .ep-title { flex: 1 1 240px; min-width: 0; }
  .ep-body { display: grid; gap: 10px; }
  .ep-kv { display: grid; grid-template-columns: 84px minmax(0, 1fr); gap: 6px 10px; margin: 0; }
  .ep-kv dt { font-size: 12px; color: var(--fg-3); padding-top: 2px; }
  .ep-kv dd { margin: 0; line-height: 1.6; }
  .chips { margin-top: 0; }
  @media (max-width: 860px) {
    .ep-kv { grid-template-columns: minmax(0, 1fr); gap: 2px; }
    .ep-kv dd + dt { margin-top: 6px; }
  }
</style>
