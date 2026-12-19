<script lang="ts">
  import { untrack } from "svelte";
  import Badge from "../../components/Badge.svelte";
  import Checkbox from "../../components/Checkbox.svelte";
  import Empty from "../../components/Empty.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import IdText from "../../components/IdText.svelte";
  import Notice from "../../components/Notice.svelte";
  import { errorText, kbApi } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { KbEmbeddingStatus, KbSearchHit } from "../../lib/types";
  import { kbEmbedding, kbEmbeddingNote } from "../labels";

  /**
   * The test box: what a question would find in this knowledge base, with the scores behind the order.
   * For a conversation it searches what that conversation may read (its own documents and the shared ones
   * bound to it); for `global` it searches as the owner's direct chat by default.
   */
  let { scope }: { scope: string } = $props();

  const MAX = 500;
  let query = $state("");
  let related = $state(true);
  // The panel is mounted anew for each knowledge base (`{#key}` in MemoryTab), so its scope never changes.
  let asOwner = $state(untrack(() => scope === "global"));
  let busy = $state(false);
  let error = $state("");
  let result = $state<{ query: string; embeddingModel: string | null; embeddingStatus?: KbEmbeddingStatus; hits: KbSearchHit[] } | null>(null);
  /** Why this answer matched words only, when it did: a resting model is named as such, with the way to the Models page. */
  const embedding = $derived(result ? kbEmbedding(result.embeddingStatus, result.embeddingModel) : null);
  const queryError = $derived(query.length > MAX ? t("kbs.queryLong") : "");

  async function search(event: SubmitEvent) {
    event.preventDefault();
    const text = query.trim();
    if (busy || !text || queryError) return;
    busy = true;
    error = "";
    try {
      const data = await kbApi.search({ scope, query: text, related, asOwner });
      result = { query: text, ...data };
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }

  const score = (value: number) => value.toFixed(3);
</script>

<div class="kbs">
  <form class="card card-body form" onsubmit={search}>
    <Field label={t("kbs.query")} error={queryError} group>
      <div class="kbs-row">
        <input class="input" type="search" bind:value={query} placeholder={t("kbs.placeholder")} maxlength={MAX + 1} autocomplete="off" aria-label={t("kbs.query")} aria-invalid={Boolean(queryError)} />
        <button class="btn primary" type="submit" disabled={busy || !query.trim() || Boolean(queryError)}>
          <span class:spin={busy}><Icon name={busy ? "loader" : "search"} size={14} /></span>{t("kbs.run")}
        </button>
      </div>
    </Field>
    <div class="check-list">
      <Checkbox bind:checked={related} label={t("kbs.related")} description={t("kbs.relatedHint")} />
      {#if scope !== "global"}<Checkbox bind:checked={asOwner} label={t("kbs.asOwner")} description={t("kbs.asOwnerHint")} />{/if}
    </div>
  </form>

  {#if error}<Notice tone="danger"><span>{error}</span></Notice>{/if}
  {#if result}
    {#if embedding && embedding.state !== "ready"}
      <p class="panel-note">
        <Icon name={embedding.state === "unconfigured" ? "info" : "alert"} size={14} />
        <span class="grow">{kbEmbeddingNote(embedding)}</span>
        {#if embedding.state !== "unconfigured"}<a href="#/models">{t("kbo.openModels")}</a>{/if}
      </p>
    {/if}
    <div class="card kbs-result">
      {#if result.hits.length}
        <div class="card-band"><span>{t("kbs.hits", { n: result.hits.length })}</span></div>
        <div class="list">
          {#each result.hits as hit, index (hit.chunkId)}
            <div class="list-item">
              <span class="kbs-rank tnum">{index + 1}</span>
              <div class="list-body">
                <span class="cell-title">
                  {#if hit.title}<span class="break-anywhere">{hit.title}</span>{/if}
                  {#if hit.scopeKey !== scope}<Badge tone="accent">{t("kbs.shared")}</Badge>{/if}
                </span>
                <span class="kbs-path"><IdText text={hit.path} /></span>
                {#if hit.headingPath}<span class="fg-2 break-anywhere">{hit.headingPath}</span>{/if}
                <div class="list-text clamp-3" title={hit.text}>{hit.text}</div>
                <div class="list-meta tnum">
                  <span>{t("kbs.score", { v: score(hit.score) })}</span>
                  {#if hit.lexical}<span>{t("kbs.lexical")}</span>{/if}
                  <span>{hit.similarity === null ? t("kbs.noSimilarity") : t("kbs.similarity", { v: score(hit.similarity) })}</span>
                </div>
              </div>
            </div>
          {/each}
        </div>
      {:else}
        <Empty icon="search" title={t("kbs.empty")} hint={related ? t("kbs.emptyHintRelated") : t("kbs.emptyHint")} />
      {/if}
    </div>
  {/if}
</div>

<style>
  .kbs { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; flex-shrink: 0; min-width: 0; }
  .kbs > :global(*) { margin-top: 0; }
  .kbs-row { display: flex; flex-wrap: wrap; gap: 8px; }
  .kbs-row > .input { flex: 1 1 240px; min-width: 0; }
  .kbs-row > .btn { flex-shrink: 0; }
  .kbs-rank { flex-shrink: 0; width: 24px; height: 24px; border-radius: var(--r-xs); background: var(--fill-2); display: inline-grid; place-items: center; font-size: var(--text-sm); color: var(--fg-2); }
  .kbs-path { display: flex; min-width: 0; font-size: var(--text-sm); color: var(--fg-2); }
</style>
