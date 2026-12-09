<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import { api, errorText } from "../../lib/api";
  import { datetime } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Summary } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";

  let { scopeKey }: { scopeKey: string } = $props();

  let summaries = $state<Summary[]>([]);
  let caps = $state({ available: true, editable: false, deletable: false });
  let loaded = $state(false);
  let error = $state("");
  let editing = $state<string | null>(null);
  let draft = $state("");
  let busy = $state(false);

  async function load() {
    try {
      const data = await api<{ available: boolean; editable: boolean; deletable: boolean; summaries: Summary[] }>("summaries?limit=200");
      caps = { available: data.available, editable: data.editable, deletable: data.deletable };
      summaries = data.summaries.filter((s) => s.scopeKey === scopeKey).sort((a, b) => a.threadId.localeCompare(b.threadId, undefined, { numeric: true }));
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  void load();

  async function save(s: Summary) {
    busy = true;
    try {
      await api("summaries", "PUT", { scopeKey, threadId: s.threadId, summary: draft, updatedAt: s.updatedAt });
      editing = null;
      toast(t("sum.saved"));
      void load();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = false;
    }
  }

  async function clear(s: Summary) {
    if (!(await confirmAction({ title: t("sum.clearTitle"), body: t("sum.clearBody"), confirmLabel: t("sum.clear"), danger: true }))) return;
    try {
      await api("summaries", "DELETE", { scopeKey, threadId: s.threadId });
      toast(t("sum.cleared"));
      void load();
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }
</script>

{#if error}<p class="form-error">{error}</p>{/if}
{#if loaded && !caps.available}
  <div class="card"><Empty title={t("sum.off")} /></div>
{:else if loaded && summaries.length === 0}
  <div class="card"><Empty icon="inbox" title={t("sum.empty")} hint={t("sum.emptyHint")} /></div>
{:else}
  {#each summaries as s (s.threadId)}
    <div class="card summary">
      <div class="card-band">
        <span class="row wrap">
          <span class="card-title">{s.threadId ? t("sum.thread", { id: s.threadId }) : t("sum.main")}</span>
          <Badge>{t("sum.msgs", { n: s.msgCount })}</Badge>
          <span class="tnum">{t("sum.updated", { when: datetime(s.updatedAt) })}</span>
        </span>
        <div class="row-actions">
          {#if editing === s.threadId}
            <button class="btn ghost" type="button" onclick={() => (editing = null)}>{t("common.cancel")}</button>
            <button class="btn primary sm" type="button" disabled={busy || !draft.trim()} onclick={() => save(s)}>{t("common.save")}</button>
          {:else}
            {#if caps.editable}<button class="btn ghost" type="button" onclick={() => { editing = s.threadId; draft = s.summary; }}>{t("common.edit")}</button>{/if}
            {#if caps.deletable}<button class="btn ghost danger-fg" type="button" onclick={() => clear(s)}>{t("sum.clear")}</button>{/if}
          {/if}
        </div>
      </div>
      {#if editing === s.threadId}
        <textarea class="textarea" bind:value={draft} maxlength="32000" aria-label={t("sum.content")}></textarea>
      {:else}
        <div class="summary-text">{s.summary}</div>
      {/if}
    </div>
  {/each}
{/if}
