<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import { api, errorText } from "../../lib/api";
  import { confirmAction, toast } from "../../lib/ui.svelte";

  type Layers = { identity: string; rules: string; ownerPrefs: string };
  type PersonaResponse = { persona: Layers; defaults?: Layers; maxLayerChars?: number };

  const LAYERS: { key: keyof Layers; title: string; hint: string; required: boolean }[] = [
    { key: "identity", title: "身份与风格", hint: "机器人是谁、怎么说话。", required: true },
    { key: "rules", title: "行为规则", hint: "回答问题、使用工具时必须遵守的规则。", required: true },
    { key: "ownerPrefs", title: "主人偏好", hint: "你的个人偏好，可以留空；主人在私聊里说「记住我喜欢…」也会追加到这里。", required: false },
  ];

  const empty: Layers = { identity: "", rules: "", ownerPrefs: "" };
  let saved = $state<Layers>({ ...empty });
  let draft = $state<Layers>({ ...empty });
  let maxChars = $state(8000);
  let loaded = $state(false);
  let busy = $state(false);
  let error = $state("");

  function apply(data: PersonaResponse) {
    saved = { ...data.persona };
    draft = { ...data.persona };
    if (data.maxLayerChars) maxChars = data.maxLayerChars;
  }

  api<PersonaResponse>("agent/persona")
    .then(apply)
    .catch((err) => (error = errorText(err)))
    .finally(() => (loaded = true));

  const dirty = $derived(LAYERS.some(({ key }) => draft[key] !== saved[key]));
  const valid = $derived(LAYERS.every(({ key, required }) => !required || draft[key].trim() !== ""));

  async function save() {
    busy = true;
    try {
      apply(await api<PersonaResponse>("agent/persona", "PUT", { ...draft }));
      toast("人设已保存");
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = false;
    }
  }

  async function discard() {
    if (await confirmAction({ title: "放弃未保存的修改？", confirmLabel: "放弃修改", danger: true })) draft = { ...saved };
  }

  async function restoreDefaults() {
    if (!(await confirmAction({ title: "恢复默认人设？", body: "三层人设都会换回默认内容，主人偏好会被清空。", confirmLabel: "恢复默认", danger: true }))) return;
    busy = true;
    try {
      apply(await api<PersonaResponse>("agent/persona/reset", "POST"));
      toast("已恢复默认人设");
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = false;
    }
  }
</script>

<div class="workspace-header">
  <div class="stack">
    <h2>全局人设</h2>
    <span class="cell-sub">机器人在所有会话里的基础设定，分三层；单个会话可以单独覆盖其中几层。</span>
  </div>
</div>
<div class="workspace-body stack">
  {#if error}<p class="form-error">{error}</p>{/if}
  {#each LAYERS as layer (layer.key)}
    <label class="field">
      <span class="field-label">{layer.title}{#if !layer.required}<span class="field-optional">可选</span>{/if}</span>
      <span class="field-hint">{layer.hint}</span>
      <textarea class="textarea persona" bind:value={draft[layer.key]} disabled={!loaded} maxlength={maxChars} aria-label={layer.title} spellcheck="false"></textarea>
      <span class="field-hint tnum">{draft[layer.key].length.toLocaleString()} / {maxChars.toLocaleString()} 字</span>
    </label>
  {/each}
</div>
<div class="workspace-footer">
  <span class="row cell-sub">
    {#if dirty}<Badge tone="warn" dot>未保存</Badge>{/if}
  </span>
  <div class="btn-group">
    <button class="btn" type="button" disabled={busy || !loaded} onclick={restoreDefaults}>恢复默认</button>
    <button class="btn" type="button" disabled={!dirty || busy} onclick={discard}>放弃修改</button>
    <button class="btn primary" type="button" disabled={!dirty || busy || !valid} onclick={save}>{busy ? "保存中…" : "保存人设"}</button>
  </div>
</div>
