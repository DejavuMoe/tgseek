<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Select from "../../components/Select.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { SLOT_LABELS } from "../../lib/format";
  import type { Provider, Slot } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  let { slot, current, providers, onclose, onsaved }: {
    slot: string; current: Slot | null; providers: Provider[]; onclose: () => void; onsaved: () => void;
  } = $props();

  const CUSTOM = "__custom__";
  const initialProvider = current?.providerId ?? providers.find((p) => p.enabled)?.id ?? providers[0]?.id ?? "";
  const initialCatalog = providers.find((p) => p.id === initialProvider)?.models ?? [];
  const initialModel = current?.modelId ?? initialCatalog[0]?.modelId ?? "";
  const inCatalog = initialCatalog.some((m) => m.modelId === initialModel);

  let providerId = $state(initialProvider);
  let choice = $state(inCatalog || !initialModel ? initialModel : CUSTOM);
  let custom = $state(inCatalog ? "" : initialModel);
  let temperature = $state(current?.temperature ?? 0.7);
  let maxTokens = $state(current?.maxTokens ?? 4096);
  // Whole seconds (min 1) so stored sub-second values still pass the input's step validation.
  let timeoutSec = $state(Math.min(600, Math.max(1, Math.round((current?.timeoutMs ?? 60_000) / 1000))));
  let busy = $state(false);
  let error = $state("");

  const catalog = $derived(providers.find((p) => p.id === providerId)?.models ?? []);
  const modelId = $derived(choice === CUSTOM || catalog.length === 0 ? custom.trim() : choice);
  const providerChoices = $derived(providers.map((p) => ({ value: p.id, label: p.id, hint: p.enabled ? p.protocol : "已停用" })));
  const modelChoices = $derived([
    ...catalog.map((m) => ({ value: m.modelId, label: m.displayName || m.modelId, hint: m.displayName ? m.modelId : undefined })),
    { value: CUSTOM, label: "填写其他模型 ID…" },
  ]);

  function changeProvider(id: string) {
    providerId = id;
    const list = providers.find((p) => p.id === id)?.models ?? [];
    choice = list[0]?.modelId ?? CUSTOM;
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!providerId || !modelId) { error = "请选择供应商并填写模型。"; return; }
    busy = true;
    error = "";
    try {
      await api("slots/" + enc(slot), "PUT", {
        providerId, modelId,
        temperature: Number(temperature), maxTokens: Math.round(Number(maxTokens)), timeoutMs: Math.round(Number(timeoutSec) * 1000),
      });
      toast((SLOT_LABELS[slot] ?? slot) + "已切换到 " + modelId);
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={"分配模型：" + (SLOT_LABELS[slot] ?? slot)} subtitle="选择这项用途使用的模型和生成参数" {onclose}>
  <form id="slot-form" class="form" onsubmit={save}>
    <div class="form-grid">
      <Field label="供应商">
        <Select options={providerChoices} value={providerId} onchange={changeProvider} placeholder="选择供应商" />
      </Field>
      {#if catalog.length}
        <Field label="模型">
          <Select options={modelChoices} bind:value={choice} placeholder="选择模型" />
        </Field>
        {#if choice === CUSTOM}
          <Field label="模型 ID" span>
            <input class="input mono" bind:value={custom} placeholder="anthropic/claude-sonnet-4" required />
          </Field>
        {/if}
      {:else}
        <Field label="模型 ID" hint="这个供应商的目录是空的，直接填写模型 ID。">
          <input class="input mono" bind:value={custom} placeholder="gpt-4o-mini" required />
        </Field>
      {/if}
    </div>
    <div class="form-section">
      <span class="form-section-title">生成参数</span>
      <div class="form-grid three">
        <Field label="温度" hint="0 到 2，越低越稳定">
          <input class="input tnum" type="number" min="0" max="2" step="0.1" bind:value={temperature} required />
        </Field>
        <Field label="最大输出 Token">
          <input class="input tnum" type="number" min="1" step="1" bind:value={maxTokens} required />
        </Field>
        <Field label="超时（秒）">
          <input class="input tnum" type="number" min="1" max="600" step="1" bind:value={timeoutSec} required />
        </Field>
      </div>
    </div>
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>取消</button>
    <button class="btn primary" type="submit" form="slot-form" disabled={busy}>{busy ? "保存中…" : "保存"}</button>
  {/snippet}
</Drawer>
