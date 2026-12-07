<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, enc, errorText } from "../../lib/api";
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
  load();

  const filtered = $derived(query.trim() ? upstream.filter((m) => m.id.toLowerCase().includes(query.trim().toLowerCase())) : upstream);

  async function add(id: string) {
    adding = id;
    try {
      await api("providers/" + enc(provider.id) + "/models", "POST", { modelId: id });
      saved = new Set([...saved, id]);
      toast("已加入目录：" + id);
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      adding = null;
    }
  }
</script>

<Drawer title="从上游拉取模型" subtitle={"读取 " + provider.id + " 的 /models 接口，最多显示 200 个"} {onclose}>
  <div class="form">
    <div class="toolbar">
      <div class="search grow"><Icon name="search" size={14} /><input class="input" type="search" placeholder="搜索模型 ID" bind:value={query} /></div>
      <button class="btn" type="button" onclick={load} disabled={loading}><Icon name="refresh" size={14} />重新拉取</button>
    </div>
    {#if error}<Notice tone="danger">{error}</Notice>{/if}
    {#if loading}
      <div class="loading"><span class="spin"><Icon name="loader" /></span>正在请求上游…</div>
    {:else if filtered.length}
      <div class="picker">
        {#each filtered as m (m.id)}
          <div class="picker-item">
            <span class="mono grow truncate" title={m.id}>{m.id}</span>
            {#if m.supportsVision}<Badge>看图</Badge>{/if}
            {#if saved.has(m.id)}
              <Badge tone="ok"><Icon name="check" size={12} />已添加</Badge>
            {:else}
              <button class="btn ghost sm" type="button" disabled={adding === m.id} onclick={() => add(m.id)}><Icon name="plus" size={14} />添加</button>
            {/if}
          </div>
        {/each}
      </div>
    {:else}
      <Empty title={query ? "没有匹配的模型" : "上游没有返回模型"} hint={query ? "换个关键词试试。" : ""} />
    {/if}
  </div>
  {#snippet footer()}
    <button class="btn primary" type="button" onclick={onclose}>完成</button>
  {/snippet}
</Drawer>
