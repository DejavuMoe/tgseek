<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { RecallResult } from "../../lib/types";
  import { categoryLabel } from "../labels";

  /**
   * The recall test of structured memory: which memories a question brings back for this conversation, best
   * first, with the score behind the order. It reads the conversation's own memories and the global rules,
   * matches by words (the service makes no embedding call for a test) and counts as no use.
   */
  let { scope }: { scope: string } = $props();

  const MAX = 200;
  let query = $state("");
  let busy = $state(false);
  let error = $state("");
  let result = $state<RecallResult | null>(null);
  const queryError = $derived(query.trim().length > MAX ? t("recall.queryLong", { max: MAX }) : "");

  async function run(event: SubmitEvent) {
    event.preventDefault();
    const text = query.trim();
    if (busy || !text || queryError) return;
    busy = true;
    error = "";
    try {
      result = await api<RecallResult>("chats/" + enc(scope) + "/recall?q=" + enc(text));
    } catch (err) {
      error = errorText(err);
      result = null;
    } finally {
      busy = false;
    }
  }

  const score = (value: number) => value.toFixed(4);
</script>

<div class="recall">
  <form class="card card-body form" onsubmit={run}>
    <Field label={t("recall.query")} hint={t("recall.hint")} error={queryError} group>
      <div class="recall-row">
        <input class="input" type="search" bind:value={query} placeholder={t("recall.placeholder")} maxlength={MAX + 1} autocomplete="off" aria-label={t("recall.query")} aria-invalid={Boolean(queryError)} />
        <button class="btn primary" type="submit" disabled={busy || !query.trim() || Boolean(queryError)}>
          <span class:spin={busy}><Icon name={busy ? "loader" : "search"} size={14} /></span>{t("recall.run")}
        </button>
      </div>
    </Field>
  </form>

  {#if error}<Notice tone="danger"><span>{error}</span></Notice>{/if}
  {#if result}
    <div class="card recall-result">
      {#if result.hits.length}
        <div class="card-band"><span>{t("recall.hits", { n: result.hits.length })}</span></div>
        <div class="list">
          {#each result.hits as hit, index (hit.scopeKey + "#" + hit.id)}
            <div class="list-item">
              <span class="recall-rank tnum">{index + 1}</span>
              <div class="list-body">
                <div class="list-text break-anywhere">{hit.fact}</div>
                <div class="list-meta tnum">
                  <Badge>{categoryLabel(hit.category)}</Badge>
                  {#if hit.scopeKey === "global" && scope !== "global"}<Badge tone="accent">{t("recall.global")}</Badge>{/if}
                  {#if hit.pinned}<Badge tone="ok">{t("recall.pinned")}</Badge>{/if}
                  <span>{t("recall.score", { v: score(hit.score) })}</span>
                  <span>{t("recall.confidence", { v: hit.confidence.toFixed(2) })}</span>
                  <span>{t("recall.uses", { n: hit.useCount })}</span>
                  <span class="mono">#{hit.id}</span>
                </div>
              </div>
            </div>
          {/each}
        </div>
      {:else}
        <Empty icon="search" title={t("recall.empty")} hint={t("recall.emptyHint")} />
      {/if}
    </div>
  {/if}
</div>

<style>
  .recall { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; flex-shrink: 0; min-width: 0; }
  .recall > :global(*) { margin-top: 0; }
  .recall-row { display: flex; flex-wrap: wrap; gap: 8px; }
  .recall-row > .input { flex: 1 1 240px; min-width: 0; }
  .recall-row > .btn { flex-shrink: 0; }
  .recall-rank { flex-shrink: 0; width: 24px; height: 24px; border-radius: var(--r-xs); background: var(--fill-2); display: inline-grid; place-items: center; font-size: var(--text-sm); color: var(--fg-2); }
</style>
