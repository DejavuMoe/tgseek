<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { tokensShort } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Provider } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  let { provider, onclose }: { provider: Provider; onclose: () => void } = $props();

  let upstream = $state<Array<{ id: string; supportsVision: boolean; contextWindow?: number | null; maxOutputTokens?: number | null }>>([]);
  let saved = $state(new Set(provider.models.map((m) => m.modelId)));
  let loading = $state(true);
  let error = $state("");
  let query = $state("");
  /** Models being added; several can be added at once. */
  let adding = $state(new Set<string>());
  /** The running fetch: fetching again or closing the drawer cancels it. */
  let controller: AbortController | null = null;

  async function load() {
    controller?.abort();
    const mine = (controller = new AbortController());
    loading = true;
    try {
      const data = await api<{ upstream: typeof upstream; upstreamError?: string }>("providers/" + enc(provider.id) + "/models", "GET", undefined, mine.signal);
      upstream = data.upstream;
      error = data.upstreamError ?? "";
    } catch (err) {
      if (mine.signal.aborted) return;
      upstream = [];
      error = errorText(err);
    } finally {
      if (controller === mine) { loading = false; controller = null; }
    }
  }
  void load();
  $effect(() => () => controller?.abort());

  const filtered = $derived(query.trim() ? upstream.filter((m) => m.id.toLowerCase().includes(query.trim().toLowerCase())) : upstream);

  async function add(id: string) {
    if (adding.has(id)) return;
    // Prefill the limits the provider lists for this model.
    const listed = upstream.find((m) => m.id === id);
    adding = new Set([...adding, id]);
    try {
      await api("providers/" + enc(provider.id) + "/models", "POST", {
        modelId: id,
        ...(listed?.contextWindow ? { contextWindow: listed.contextWindow } : {}),
        ...(listed?.maxOutputTokens ? { maxOutputTokens: listed.maxOutputTokens } : {}),
      });
      saved = new Set([...saved, id]);
      toast(t("upstream.addedToast", { id }));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      const next = new Set(adding);
      next.delete(id);
      adding = next;
    }
  }
</script>

<Drawer title={t("upstream.title")} subtitle={t("upstream.sub", { id: provider.id })} {onclose}>
  <div class="form">
    <div class="toolbar">
      <div class="search grow"><Icon name="search" size={14} /><input class="input" type="search" placeholder={t("upstream.search")} aria-label={t("upstream.search")} bind:value={query} /></div>
      <button class="btn" type="button" onclick={load} disabled={loading}><Icon name="refresh" size={14} />{t("upstream.refetch")}</button>
    </div>
    {#if error}<Notice tone="danger">{error}</Notice>{/if}
    {#if loading}
      <div class="loading"><span class="spin"><Icon name="loader" /></span>{t("upstream.loading")}</div>
    {:else if filtered.length}
      <div class="picker">
        {#each filtered as m (m.id)}
          <div class="picker-item">
            <span class="mono grow truncate" title={m.id}>{m.id}</span>
            {#if m.contextWindow}<Badge>{tokensShort(m.contextWindow)}</Badge>{/if}
            {#if m.supportsVision}<Badge>{t("slots.vision")}</Badge>{/if}
            {#if saved.has(m.id)}
              <Badge tone="ok"><Icon name="check" size={12} />{t("upstream.added")}</Badge>
            {:else}
              <button class="btn ghost sm" type="button" disabled={adding.has(m.id)} aria-label={t("upstream.addNamed", { id: m.id })} onclick={() => add(m.id)}><Icon name="plus" size={14} />{t("common.add")}</button>
            {/if}
          </div>
        {/each}
      </div>
    {:else if !error}
      <!-- A failed fetch already says why the list is empty. -->
      <Empty title={query ? t("upstream.noMatch") : t("upstream.noModels")} hint={query ? t("upstream.tryOther") : ""} />
    {/if}
  </div>
  {#snippet footer()}<button class="btn primary" type="button" onclick={onclose}>{t("common.done")}</button>{/snippet}
</Drawer>
