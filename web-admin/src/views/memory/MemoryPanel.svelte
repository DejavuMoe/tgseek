<script lang="ts">
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { CATEGORY_LABELS, datetime } from "../../lib/format";
  import type { Memory } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import MemoryDrawer from "./MemoryDrawer.svelte";

  let { scope }: { scope: string } = $props();

  let memories = $state<Memory[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let category = $state("");
  let query = $state("");
  let editing = $state<{ memory: Memory | null } | null>(null);

  async function load() {
    try {
      const params = "memories?scope=" + enc(scope) + "&limit=200" + (category ? "&category=" + category : "");
      memories = (await api<{ memories: Memory[] }>(params)).memories;
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  $effect(() => { void category; load(); });

  const visible = $derived(query.trim() ? memories.filter((m) => m.fact.toLowerCase().includes(query.trim().toLowerCase())) : memories);

  async function togglePin(memory: Memory) {
    try {
      await api("memories/" + memory.id + "?scope=" + enc(scope), "PATCH", { pinned: !memory.pinned });
      memory.pinned = !memory.pinned;
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }

  async function remove(memory: Memory) {
    if (!(await confirmAction({ title: "删除这条记忆？", body: memory.fact.slice(0, 120), confirmLabel: "删除", danger: true }))) return;
    try {
      await api("memories/" + memory.id + "?scope=" + enc(scope), "DELETE");
      memories = memories.filter((m) => m.id !== memory.id);
      toast("已删除");
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }
</script>

<div class="toolbar">
  <select class="select sm category-select" bind:value={category} aria-label="分类">
    <option value="">全部分类</option>
    {#each Object.entries(CATEGORY_LABELS) as [value, label] (value)}<option {value}>{label}</option>{/each}
  </select>
  <div class="grow"><input class="input sm" type="search" placeholder="搜索内容" bind:value={query} /></div>
  <button class="btn primary sm" type="button" onclick={() => (editing = { memory: null })}><Icon name="plus" size={14} />{scope === "global" ? "添加规则" : "添加记忆"}</button>
</div>

{#if error}<p class="form-error">{error}</p>{/if}

<div class="list memory-list">
  {#each visible as memory (memory.id)}
    {@const expired = memory.expiresAt !== null && memory.expiresAt < Date.now()}
    <div class="item">
      <button class="pin" type="button" aria-pressed={memory.pinned} title={memory.pinned ? "取消置顶" : "置顶（始终注入提示词）"} aria-label="置顶" onclick={() => togglePin(memory)}>
        <Icon name="pin" size={14} />
      </button>
      <div class="item-body">
        <div class="item-text" class:muted={expired}>{memory.fact}</div>
        <div class="item-meta">
          <span class="tag">{CATEGORY_LABELS[memory.category] ?? memory.category}</span>
          {#if memory.pinned}<span>置顶</span>{/if}
          <span>#{memory.id}</span>
          <span>{datetime(memory.updatedAt || memory.createdAt)}</span>
          {#if memory.expiresAt}<span class:warn-text={expired}>{expired ? "已过期" : "到期 " + datetime(memory.expiresAt)}</span>{/if}
        </div>
      </div>
      <div class="actions">
        <button class="link" type="button" onclick={() => (editing = { memory })}>编辑</button>
        <button class="link danger" type="button" onclick={() => remove(memory)}>删除</button>
      </div>
    </div>
  {:else}
    {#if loaded}<Empty title={query || category ? "没有匹配的记忆" : "还没有记忆"} hint={scope === "global" ? "全局规则对所有会话生效。" : "机器人在这个会话中学到的内容会出现在这里。"} />{/if}
  {/each}
</div>

{#if editing}
  <MemoryDrawer {scope} memory={editing.memory} onclose={() => (editing = null)} onsaved={() => { editing = null; load(); }} />
{/if}
