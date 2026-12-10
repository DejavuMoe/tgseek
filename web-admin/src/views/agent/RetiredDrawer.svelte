<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { count, datetime, datetimeFull } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Memory } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { categoryLabel, RETIRE_REASONS, retireReasonHint, retireReasonLabel } from "../labels";

  /**
   * Memories of one scope (a conversation, `global` or one person's profile) that left recall: replaced, merged,
   * pushed out or unused. They are restorable until the nightly pass removes them 30 days after retirement.
   */
  let { scope, scopeLabel, onclose, onrestored }: {
    scope: string; scopeLabel: string; onclose: () => void; onrestored?: () => void;
  } = $props();

  const PAGE = 50;
  /** `RETIRED_RETENTION_MS` in src/memory/consolidator.ts. */
  const RETENTION_MS = 30 * 86_400_000;
  let memories = $state<Memory[]>([]);
  let total = $state(0);
  let loaded = $state(false);
  let loading = $state(false);
  let error = $state("");
  let restoring = $state<number | null>(null);

  async function load(more = false) {
    if (loading) return;
    loading = true;
    try {
      const offset = more ? memories.length : 0;
      const data = await api<{ total: number; memories: Memory[] }>("memories/retired?scope=" + enc(scope) + "&limit=" + PAGE + "&offset=" + offset);
      total = data.total;
      if (more) {
        const known = new Set(memories.map((m) => m.id));
        memories = [...memories, ...data.memories.filter((m) => !known.has(m.id))];
      } else memories = data.memories;
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loading = false;
      loaded = true;
    }
  }
  void load();

  async function restore(memory: Memory) {
    if (restoring !== null) return;
    restoring = memory.id;
    try {
      await api("memories/restore", "POST", { scopeKey: scope, id: memory.id });
      memories = memories.filter((m) => m.id !== memory.id);
      total = Math.max(0, total - 1);
      toast(t("ret.restored"));
      onrestored?.();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      restoring = null;
    }
  }
</script>

<Drawer title={t("ret.title")} subtitle={scopeLabel} wide busy={restoring !== null} {onclose}>
  <div class="retired">
    <Notice><span>{t("ret.intro")}</span></Notice>
    <details class="manual">
      <summary>{t("ret.reasons")}</summary>
      <div class="manual-body">
        <dl class="reasons">
          {#each RETIRE_REASONS as reason (reason)}<dt>{retireReasonLabel(reason)}</dt><dd>{retireReasonHint(reason)}</dd>{/each}
        </dl>
      </div>
    </details>
    {#if error}
      <Notice tone="danger">
        <div class="notice-row">
          <span class="grow">{t("common.loadFailedWith", { error })}</span>
          <button class="btn sm" type="button" disabled={loading} onclick={() => load()}>{t("common.retry")}</button>
        </div>
      </Notice>
    {/if}
    {#if !loaded}
      <p class="fg-3" role="status">{t("common.loading")}</p>
    {:else if memories.length === 0}
      {#if !error}<div class="card"><Empty icon="history" title={t("ret.empty")} hint={t("ret.emptyHint")} /></div>{/if}
    {:else}
      <p class="panel-note tnum">{t("ret.count", { n: count(total) })}</p>
      <div class="card">
        <div class="list">
          {#each memories as memory (memory.id)}
            {@const at = memory.supersededAt ?? memory.updatedAt ?? memory.createdAt}
            <div class="list-item">
              <div class="list-body">
                <div class="list-text">{memory.fact}</div>
                <div class="list-meta">
                  <Badge tone="warn" title={retireReasonHint(memory.supersededReason)}>{retireReasonLabel(memory.supersededReason)}</Badge>
                  <Badge>{categoryLabel(memory.category)}</Badge>
                  <span class="tnum">#{memory.id}</span>
                  {#if memory.supersededBy}<span class="tnum">{t("ret.replacedBy", { id: memory.supersededBy })}</span>{/if}
                  <span class="tnum" title={datetimeFull(at)}>{t("ret.retiredAt", { when: datetime(at) })}</span>
                  <span class="tnum warn-fg" title={datetimeFull(at + RETENTION_MS)}>{t("ret.purgeAt", { when: datetime(at + RETENTION_MS) })}</span>
                </div>
              </div>
              <div class="row-actions">
                <button class="btn sm" type="button" disabled={restoring !== null} aria-label={t("ret.restoreNamed", { id: memory.id })} onclick={() => restore(memory)}>
                  <span class:spin={restoring === memory.id}><Icon name={restoring === memory.id ? "loader" : "history"} size={14} /></span>{t("ret.restore")}
                </button>
              </div>
            </div>
          {/each}
        </div>
      </div>
      {#if memories.length < total}
        <div class="more">
          <button class="btn sm" type="button" disabled={loading} onclick={() => load(true)}>{loading ? t("common.loading") : t("mem.loadMore")}</button>
        </div>
      {/if}
    {/if}
  </div>
  {#snippet footer()}<button class="btn" type="button" onclick={onclose} disabled={restoring !== null}>{t("common.close")}</button>{/snippet}
</Drawer>

<style>
  .retired { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
  .reasons { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 8px 16px; margin: 0; font-size: 13px; line-height: 20px; }
  .reasons dt { font-weight: 500; }
  .reasons dd { margin: 0; color: var(--fg-2); overflow-wrap: anywhere; }
  .more { display: flex; justify-content: center; }
  @media (max-width: 640px) {
    .reasons { grid-template-columns: minmax(0, 1fr); gap: 2px; }
    .reasons dd + dt { margin-top: 8px; }
  }
</style>
