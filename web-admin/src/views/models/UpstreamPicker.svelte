<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { Provider } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  let { provider, onclose }: { provider: Provider; onclose: () => void } = $props();

  let upstream = $state<Array<{ id: string; supportsVision: boolean }>>([]);
  let saved = $state(new Set(provider.models.map((m) => m.modelId)));
  let loading = $state(true);
  let error = $state("");
  let query = $state("");
  let adding = $state<string | null>(null);

  async function load() {
    loading = true;
    try {
      const data = await api<{ upstream: typeof upstream; upstreamError?: string }>("providers/" + enc(provider.id) + "/models");
      upstream = data.upstream;
      error = data.upstreamError ?? "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loading = false;
    }
  }
  void load();

  const filtered = $derived(query.trim() ? upstream.filter((m) => m.id.toLowerCase().includes(query.trim().toLowerCase())) : upstream);

  async function add(id: string) {
    adding = id;
    try {
      await api("providers/" + enc(provider.id) + "/models", "POST", { modelId: id });
      saved = new Set([...saved, id]);
      toast(t("upstream.addedToast", { id }));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      adding = null;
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
            {#if m.supportsVision}<Badge>{t("common.vision")}</Badge>{/if}
            {#if saved.has(m.id)}
              <Badge tone="ok"><Icon name="check" size={12} />{t("upstream.added")}</Badge>
            {:else}
              <button class="btn ghost sm" type="button" disabled={adding === m.id} onclick={() => add(m.id)}><Icon name="plus" size={14} />{t("common.add")}</button>
            {/if}
          </div>
        {/each}
      </div>
    {:else}
      <Empty title={query ? t("upstream.noMatch") : t("upstream.noModels")} hint={query ? t("upstream.tryOther") : ""} />
    {/if}
  </div>
  {#snippet footer()}<button class="btn primary" type="button" onclick={onclose}>{t("common.done")}</button>{/snippet}
</Drawer>
