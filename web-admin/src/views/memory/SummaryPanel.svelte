<script lang="ts">
  import Empty from "../../components/Empty.svelte";
  import { api, errorText } from "../../lib/api";
  import { datetime } from "../../lib/format";
  import type { Summary } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";

  let { chatId }: { chatId: number } = $props();

  let summaries = $state<Summary[]>([]);
  let caps = $state({ available: true, editable: false, deletable: false });
  let loaded = $state(false);
  let error = $state("");
  let editing = $state<number | null>(null);
  let draft = $state("");
  let busy = $state(false);

  async function load() {
    try {
      const data = await api<{ available: boolean; editable: boolean; deletable: boolean; summaries: Summary[] }>("summaries?limit=200");
      caps = { available: data.available, editable: data.editable, deletable: data.deletable };
      summaries = data.summaries.filter((s) => s.chatId === chatId).sort((a, b) => a.threadId - b.threadId);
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
      await api("summaries", "PUT", { chatId, threadId: s.threadId, summary: draft, updatedAt: s.updatedAt });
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
      body: "机器人会从后续消息重新累积摘要，已清空的内容无法恢复。",
      confirmLabel: "清空摘要", danger: true,
    });
    if (!ok) return;
    try {
      await api("summaries", "DELETE", { chatId, threadId: s.threadId });
      toast("摘要已清空");
      load();
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }
</script>

{#if error}<p class="form-error">{error}</p>{/if}
{#if loaded && !caps.available}
  <Empty title="摘要服务未启用" />
{:else if loaded && summaries.length === 0}
  <Empty title="这个会话还没有滚动摘要" hint="消息累积到一定数量后，机器人会自动生成 L1 摘要。" />
{:else}
  {#each summaries as s (s.threadId)}
    <div class="summary-box">
      <div class="head">
        <span class="nowrap">
          {s.threadId ? "话题 #" + s.threadId : "主会话"}<span class="sep">·</span><span class="num">{s.msgCount}</span> 条消息<span class="sep">·</span>更新于 {datetime(s.updatedAt)}
        </span>
        <div class="actions">
          {#if editing === s.threadId}
            <button class="link" type="button" onclick={() => (editing = null)}>取消</button>
            <button class="btn primary sm" type="button" disabled={busy || !draft.trim()} onclick={() => save(s)}>保存</button>
          {:else}
            {#if caps.editable}<button class="link" type="button" onclick={() => edit(s)}>编辑</button>{/if}
            {#if caps.deletable}<button class="btn sm danger" type="button" onclick={() => clear(s)}>清空摘要</button>{/if}
          {/if}
        </div>
      </div>
      {#if editing === s.threadId}
        <textarea class="textarea" bind:value={draft} maxlength="32000" aria-label="摘要内容"></textarea>
      {:else}
        <div class="body">{s.summary}</div>
      {/if}
    </div>
  {/each}
{/if}
