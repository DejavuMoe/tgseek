<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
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

<Drawer title="拉取上游模型" subtitle={"从 " + provider.id + " 的 /models 接口读取，最多显示 200 个"} {onclose}>
  <div class="toolbar">
    <div class="grow"><input class="input" type="search" placeholder="搜索模型 ID" bind:value={query} /></div>
    <button class="btn" type="button" onclick={load} disabled={loading}><Icon name="refresh" size={14} />重新拉取</button>
  </div>
  {#if error}<div class="notice danger"><Icon name="alert" /><span>{error}</span></div>{/if}
  {#if loading}
    <div class="loading">正在请求上游…</div>
  {:else if filtered.length}
    <div class="picker-list">
      {#each filtered as m (m.id)}
        <div class="p-item">
          <span class="mono grow truncate" title={m.id}>{m.id}</span>
          <span class="small muted nowrap">{m.supportsVision ? "看图" : "纯文本"}</span>
          {#if saved.has(m.id)}
            <span class="link" aria-disabled="true"><Icon name="check" size={13} />已添加</span>
          {:else}
            <button class="link" type="button" disabled={adding === m.id} onclick={() => add(m.id)}><Icon name="plus" size={13} />添加</button>
          {/if}
        </div>
      {/each}
    </div>
  {:else}
    <Empty title={query ? "没有匹配的模型" : "上游没有返回模型"} />
  {/if}
  {#snippet footer()}
    <button class="btn primary" type="button" onclick={onclose}>完成</button>
  {/snippet}
</Drawer>
