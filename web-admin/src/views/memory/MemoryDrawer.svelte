<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Select from "../../components/Select.svelte";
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
  const noun = scope === "global" ? "规则" : "记忆";
  const CATEGORY_OPTIONS = Object.entries(CATEGORY_LABELS).map(([value, label]) => ({ value, label }));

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
      toast(memory ? "已保存" : "已添加" + noun);
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={memory ? "编辑" + noun : "添加" + noun} subtitle={memory ? "#" + memory.id + "，作用范围 " + scope : "作用范围 " + scope} {onclose}>
  <form id="memory-form" class="form" onsubmit={save}>
    <Field label="内容">
      <textarea class="textarea" rows="6" bind:value={fact} maxlength="16000" required></textarea>
    </Field>
    <div class="form-grid">
      <Field label="分类">
        <Select options={CATEGORY_OPTIONS} bind:value={category} />
      </Field>
      <Field label="到期时间" optional hint="到期后不再被想起">
        <input class="input tnum" type="datetime-local" bind:value={expires} />
      </Field>
    </div>
    <Checkbox bind:checked={pinned} label="置顶" description="每次对话都放进提示词" />
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>取消</button>
    <button class="btn primary" type="submit" form="memory-form" disabled={busy || !fact.trim()}>{busy ? "保存中…" : memory ? "保存" : "添加" + noun}</button>
  {/snippet}
</Drawer>
