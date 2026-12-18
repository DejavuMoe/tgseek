<script lang="ts">
  import { untrack } from "svelte";
  import Badge from "../../components/Badge.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { dataOf, errorOf, fail, idle, isLoading, loading, settle, type AsyncState } from "../../lib/async-state";
  import { tokensShort } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { latest } from "../../lib/request-guard";
  import type { Provider } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  let { provider, onclose }: { provider: Provider; onclose: () => void } = $props();

  type Upstream = { id: string; supportsVision: boolean; contextWindow?: number | null; maxOutputTokens?: number | null };
  /** The provider's model list as one state: a refetch that fails keeps the list it had and says why. */
  let listState = $state<AsyncState<{ upstream: Upstream[]; upstreamError: string }>>(idle);
  const upstream = $derived(dataOf(listState)?.upstream ?? []);
  const fetching = $derived(listState.status === "idle" || isLoading(listState));
  /** The request's own failure, or what the provider reported next to a partial list. */
  const error = $derived(errorOf(listState) || (dataOf(listState)?.upstreamError ?? ""));
  // What the provider had when the picker opened; a model added here joins the set.
  let saved = $state(new Set(untrack(() => provider.models).map((m) => m.modelId)));
  let query = $state("");
  /** Models being added; several can be added at once. */
  let adding = $state(new Set<string>());
  /** The running fetch: fetching again or closing the drawer cancels it. */
  const guard = latest();

  async function load() {
    const ticket = guard.begin();
    listState = loading(listState, ticket.gen);
    try {
      const data = await api<{ upstream: Upstream[]; upstreamError?: string }>("providers/" + enc(provider.id) + "/models", "GET", undefined, ticket.signal);
      if (ticket.current()) listState = settle(listState, ticket.gen, { upstream: data.upstream, upstreamError: data.upstreamError ?? "" }, Date.now());
    } catch (err) {
      if (ticket.current()) listState = fail(listState, ticket.gen, errorText(err));
    }
  }
  void load();
  $effect(() => () => guard.cancel());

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
      <button class="btn" type="button" onclick={load} disabled={fetching}><Icon name="refresh" size={14} />{t("upstream.refetch")}</button>
    </div>
    {#if error}<Notice tone="danger">{error}</Notice>{/if}
    {#if fetching}
      <div class="loading"><span class="spin"><Icon name="loader" /></span>{t("upstream.loading")}</div>
    {:else if filtered.length}
      <div class="picker">
        {#each filtered as m (m.id)}
          <div class="picker-item">
            <span class="mono grow truncate" title={m.id}>{m.id}</span>
            {#if m.contextWindow}<span class="tnum"><Badge>{tokensShort(m.contextWindow)}</Badge></span>{/if}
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
