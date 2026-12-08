<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import { api, errorText } from "../../lib/api";
  import { datetime } from "../../lib/format";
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
  load();

  function edit(s: Summary) { editing = s.threadId; draft = s.summary; }

  async function save(s: Summary) {
    busy = true;
    try {
      await api("summaries", "PUT", { scopeKey, threadId: s.threadId, summary: draft, updatedAt: s.updatedAt });
      editing = null;
      toast("摘要已保存");
      load();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = false;
    }
  }

  async function clear(s: Summary) {
    const ok = await confirmAction({
      title: "清空这份摘要？",
      body: "机器人会从之后的消息重新累积摘要，清空的内容无法恢复。",
      confirmLabel: "清空摘要", danger: true,
    });
    if (!ok) return;
    try {
      await api("summaries", "DELETE", { scopeKey, threadId: s.threadId });
      toast("摘要已清空");
      load();
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }
</script>

{#if error}<p class="form-error">{error}</p>{/if}
{#if loaded && !caps.available}
  <div class="card"><Empty title="摘要服务没有启用" /></div>
{:else if loaded && summaries.length === 0}
  <div class="card"><Empty icon="inbox" title="还没有滚动摘要" hint="消息累积到一定数量后，机器人会自动整理出摘要。" /></div>
{:else}
  {#each summaries as s (s.threadId)}
    <div class="card summary">
      <div class="card-band">
        <span class="row">
          <span class="card-title">{s.threadId ? "话题 #" + s.threadId : "主会话"}</span>
          <Badge><span class="tnum">{s.msgCount}</span> 条消息</Badge>
          <span class="tnum">更新于 {datetime(s.updatedAt)}</span>
        </span>
        <div class="row-actions">
          {#if editing === s.threadId}
            <button class="btn ghost" type="button" onclick={() => (editing = null)}>取消</button>
            <button class="btn primary sm" type="button" disabled={busy || !draft.trim()} onclick={() => save(s)}>保存</button>
          {:else}
            {#if caps.editable}<button class="btn ghost" type="button" onclick={() => edit(s)}>编辑</button>{/if}
            {#if caps.deletable}<button class="btn ghost danger" type="button" onclick={() => clear(s)}>清空</button>{/if}
          {/if}
        </div>
      </div>
      {#if editing === s.threadId}
        <textarea class="textarea" bind:value={draft} maxlength="32000" aria-label="摘要内容"></textarea>
      {:else}
        <div class="summary-text">{s.summary}</div>
      {/if}
    </div>
  {/each}
{/if}
