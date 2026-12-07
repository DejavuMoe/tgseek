<script lang="ts">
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

<div class="ws-head">
  <div>
    <h2>全局人设</h2>
    <div class="sub"><span>机器人在所有会话中的基础性格与说话方式</span></div>
  </div>
</div>
<div class="ws-body">
  {#if error}<p class="form-error">{error}</p>{/if}
  <textarea class="textarea persona" bind:value={text} disabled={!loaded} maxlength="32000" aria-label="全局人设" spellcheck="false"></textarea>
  <div class="ws-foot">
    <span class="small muted nowrap">
      {#if dirty}<span class="dot warn"></span> 有未保存的修改<span class="sep">·</span>{/if}<span class="num">{text.length.toLocaleString()} / 32,000</span> 字符
    </span>
    <div class="toolbar">
      <button class="btn" type="button" disabled={!dirty || busy} onclick={reset}>重置未保存</button>
      <button class="btn primary" type="button" disabled={!dirty || busy || !text.trim()} onclick={save}>{busy ? "保存中…" : "保存人设"}</button>
    </div>
  </div>
</div>
