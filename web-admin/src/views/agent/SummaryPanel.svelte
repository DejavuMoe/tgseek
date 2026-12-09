<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, ApiError, enc, errorText } from "../../lib/api";
  import { count, datetime, datetimeFull } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Summary } from "../../lib/types";
  import { confirmAction, confirmDiscard, markUnsaved, toast } from "../../lib/ui.svelte";

  let { scopeKey }: { scopeKey: string } = $props();

  let summaries = $state<Summary[]>([]);
  let caps = $state({ available: true, editable: false, deletable: false });
  let loaded = $state(false);
  let error = $state("");
  /** Thread being edited inline, its draft and the text it started from. */
  let editing = $state<string | null>(null);
  let draft = $state("");
  let original = $state("");
  let busy = $state(false);

  const dirty = $derived(editing !== null && draft !== original);
  const mark = "summary:" + scopeKey;
  // Switching chats, tabs or pages asks before an unsaved summary edit is dropped.
  $effect(() => {
    markUnsaved(mark, dirty);
    return () => markUnsaved(mark, false);
  });

  async function load() {
    try {
      // The service filters by scope; the main thread ("") comes first, then topics in number order.
      const data = await api<{ available: boolean; editable: boolean; deletable: boolean; summaries: Summary[] }>("summaries?limit=200&scope=" + enc(scopeKey));
      caps = { available: data.available, editable: data.editable, deletable: data.deletable };
      summaries = data.summaries.sort((a, b) => a.threadId.localeCompare(b.threadId, undefined, { numeric: true }));
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  void load();

  async function edit(s: Summary) {
    if (editing === s.threadId || (dirty && !(await confirmDiscard()))) return;
    editing = s.threadId;
    draft = original = s.summary;
  }

  async function save(s: Summary) {
    if (busy || !draft.trim()) return;
    busy = true;
    try {
      await api("summaries", "PUT", { scopeKey, threadId: s.threadId, summary: draft, updatedAt: s.updatedAt });
      editing = null;
      toast(t("sum.saved"));
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        // The bot rewrote it meanwhile: keep the draft, load the new version stamp, so saving again overwrites.
        toast(t("sum.conflict"), "danger");
        await load();
      } else toast(errorText(err), "danger");
    } finally {
      busy = false;
    }
  }

  /** Ctrl+S / Cmd+S in the editor saves. */
  function shortcut(event: KeyboardEvent, s: Summary) {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void save(s);
    }
  }

  async function clear(s: Summary) {
    if (busy || !(await confirmAction({ title: t("sum.clearTitle"), body: t("sum.clearBody"), confirmLabel: t("sum.clear"), danger: true }))) return;
    busy = true;
    try {
      await api("summaries", "DELETE", { scopeKey, threadId: s.threadId });
      toast(t("sum.cleared"));
      await load();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = false;
    }
  }
</script>

{#if error}
  <Notice tone="danger">
    <div class="notice-row">
      <span class="grow">{t("common.loadFailedWith", { error })}</span>
      <button class="btn sm" type="button" onclick={load}>{t("common.retry")}</button>
    </div>
  </Notice>
{/if}
{#if !loaded}
  <p class="fg-3" role="status">{t("common.loading")}</p>
{:else if !caps.available}
  <div class="card"><Empty title={t("sum.off")} /></div>
{:else if summaries.length === 0}
  {#if !error}<div class="card"><Empty icon="inbox" title={t("sum.empty")} hint={t("sum.emptyHint")} /></div>{/if}
{:else}
  {#each summaries as s (s.threadId)}
    <div class="card summary">
      <div class="card-band">
        <span class="row wrap">
          <span class="card-title">{s.threadId ? t("sum.thread", { id: s.threadId }) : t("sum.main")}</span>
          <Badge>{t("sum.msgs", { n: count(s.msgCount) })}</Badge>
          <span class="tnum" title={datetimeFull(s.updatedAt)}>{t("sum.updated", { when: datetime(s.updatedAt) })}</span>
        </span>
        <div class="row-actions">
          {#if editing === s.threadId}
            <button class="btn sm" type="button" disabled={busy} onclick={() => (editing = null)}>{t("common.cancel")}</button>
            <button class="btn primary sm" type="button" disabled={busy || !draft.trim() || !dirty} onclick={() => save(s)}>{busy ? t("common.saving") : t("common.save")}</button>
          {:else}
            {#if caps.editable}<button class="btn ghost" type="button" disabled={busy} onclick={() => edit(s)}>{t("common.edit")}</button>{/if}
            {#if caps.deletable}<button class="btn ghost danger-fg" type="button" disabled={busy} onclick={() => clear(s)}>{t("sum.clear")}</button>{/if}
          {/if}
        </div>
      </div>
      {#if editing === s.threadId}
        <textarea class="textarea" bind:value={draft} maxlength="32000" readonly={busy} aria-label={t("sum.content")} onkeydown={(event) => shortcut(event, s)}></textarea>
      {:else}
        <div class="summary-text">{s.summary}</div>
      {/if}
    </div>
  {/each}
{/if}

<style>
  :global(.notice) + .card, :global(.notice) + .summary { margin-top: 12px; }
</style>
