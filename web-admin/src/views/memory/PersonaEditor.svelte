<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import { api, errorText } from "../../lib/api";
  import { confirmAction, toast } from "../../lib/ui.svelte";

  let saved = $state("");
  let text = $state("");
  let loaded = $state(false);
  let busy = $state(false);
  let error = $state("");

  api<{ persona: string }>("persona")
    .then((data) => { saved = data.persona; text = data.persona; })
    .catch((err) => (error = errorText(err)))
    .finally(() => (loaded = true));

  const dirty = $derived(text !== saved);

  async function save() {
    busy = true;
    try {
      const data = await api<{ persona: string }>("persona", "PUT", { persona: text });
      saved = data.persona;
      text = data.persona;
      toast("人设已保存");
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = false;
    }
  }

  async function reset() {
    if (await confirmAction({ title: "放弃未保存的修改？", confirmLabel: "放弃修改", danger: true })) text = saved;
  }
</script>

<div class="workspace-header">
  <div class="stack">
    <h2>全局人设</h2>
    <span class="cell-sub">机器人在所有会话里的基础性格与说话方式。</span>
  </div>
</div>
<div class="workspace-body">
  {#if error}<p class="form-error">{error}</p>{/if}
  <textarea class="textarea persona" bind:value={text} disabled={!loaded} maxlength="32000" aria-label="全局人设" spellcheck="false"></textarea>
</div>
<div class="workspace-footer">
  <span class="row cell-sub">
    {#if dirty}<Badge tone="warn" dot>未保存</Badge>{/if}
    <span class="tnum">{text.length.toLocaleString()} / 32,000 字</span>
  </span>
  <div class="btn-group">
    <button class="btn" type="button" disabled={!dirty || busy} onclick={reset}>放弃修改</button>
    <button class="btn primary" type="button" disabled={!dirty || busy || !text.trim()} onclick={save}>{busy ? "保存中…" : "保存人设"}</button>
  </div>
</div>
