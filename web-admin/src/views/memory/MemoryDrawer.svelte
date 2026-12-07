<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { CATEGORY_LABELS } from "../../lib/format";
  import type { Memory } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  let { scope, memory, onclose, onsaved }: { scope: string; memory: Memory | null; onclose: () => void; onsaved: () => void } = $props();

  const pad = (n: number) => String(n).padStart(2, "0");
  const toLocal = (ts: number) => {
    const d = new Date(ts);
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + "T" + pad(d.getHours()) + ":" + pad(d.getMinutes());
  };

  let fact = $state(memory?.fact ?? "");
  let category = $state<string>(memory?.category ?? (scope === "global" ? "rule" : "fact"));
  let pinned = $state(memory?.pinned ?? scope === "global");
  let expires = $state(memory?.expiresAt ? toLocal(memory.expiresAt) : "");
  let busy = $state(false);
  let error = $state("");

  async function save(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    error = "";
    const expiresAt = expires ? new Date(expires).getTime() : null;
    try {
      if (memory) {
        await api("memories/" + memory.id + "?scope=" + enc(scope), "PATCH", { fact: fact.trim(), category, pinned, expiresAt });
      } else {
        await api("memories?scope=" + enc(scope), "POST", { scopeKey: scope, fact: fact.trim(), category, pinned, expiresAt });
      }
      toast(memory ? "已更新" : "已添加");
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={memory ? "编辑记忆 #" + memory.id : scope === "global" ? "添加全局规则" : "添加记忆"} subtitle={"作用范围 " + scope} {onclose}>
  <form id="memory-form" class="form" onsubmit={save}>
    <label class="field">
      <span class="label">内容</span>
      <textarea class="textarea" rows="6" bind:value={fact} maxlength="16000" required></textarea>
    </label>
    <div class="form-grid">
      <label class="field">
        <span class="label">分类</span>
        <select class="select" bind:value={category}>
          {#each Object.entries(CATEGORY_LABELS) as [value, label] (value)}<option {value}>{label}</option>{/each}
        </select>
      </label>
      <label class="field">
        <span class="label">到期时间 <span class="muted">（可选）</span></span>
        <input class="input mono" type="datetime-local" bind:value={expires} />
        <span class="hint">到期后不再被召回</span>
      </label>
    </div>
    <label class="check"><input type="checkbox" bind:checked={pinned} />置顶：始终注入此范围的提示词</label>
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>取消</button>
    <button class="btn primary" type="submit" form="memory-form" disabled={busy || !fact.trim()}>{busy ? "保存中…" : "保存"}</button>
  {/snippet}
</Drawer>
