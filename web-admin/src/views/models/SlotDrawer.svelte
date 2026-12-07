<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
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
  let timeoutSec = $state((current?.timeoutMs ?? 60_000) / 1000);
  let busy = $state(false);
  let error = $state("");

  const catalog = $derived(providers.find((p) => p.id === providerId)?.models ?? []);
  const modelId = $derived(choice === CUSTOM || catalog.length === 0 ? custom.trim() : choice);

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
      toast(SLOT_LABELS[slot] + " 已切换到 " + modelId);
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={"模型分工 · " + (SLOT_LABELS[slot] ?? slot)} subtitle={"用途 " + slot + " 使用的模型与生成参数"} {onclose}>
  <form id="slot-form" class="form" onsubmit={save}>
    <div class="form-grid">
      <label class="field">
        <span class="label">供应商</span>
        <select class="select" value={providerId} onchange={(e) => changeProvider(e.currentTarget.value)}>
          {#each providers as p (p.id)}<option value={p.id}>{p.id}{p.enabled ? "" : "（已停用）"}</option>{/each}
        </select>
      </label>
      <label class="field">
        <span class="label">模型</span>
        {#if catalog.length}
          <select class="select" bind:value={choice}>
            {#each catalog as m (m.modelId)}<option value={m.modelId}>{m.displayName ? m.displayName + " · " + m.modelId : m.modelId}</option>{/each}
            <option value={CUSTOM}>自定义模型 ID…</option>
          </select>
        {:else}
          <input class="input mono" bind:value={custom} placeholder="例如 gpt-4o-mini" required />
          <span class="hint">该供应商目录为空，直接填写模型 ID。</span>
        {/if}
      </label>
      {#if catalog.length && choice === CUSTOM}
        <label class="field span">
          <span class="label">自定义模型 ID</span>
          <input class="input mono" bind:value={custom} placeholder="例如 anthropic/claude-sonnet-4" required />
        </label>
      {/if}
    </div>
    <div class="form-grid three">
      <label class="field">
        <span class="label">温度</span>
        <input class="input mono" type="number" min="0" max="2" step="0.1" bind:value={temperature} required />
        <span class="hint">0–2，越低越稳定</span>
      </label>
      <label class="field">
        <span class="label">最大输出 Token</span>
        <input class="input mono" type="number" min="1" step="1" bind:value={maxTokens} required />
      </label>
      <label class="field">
        <span class="label">超时（秒）</span>
        <input class="input mono" type="number" min="0.1" max="600" step="1" bind:value={timeoutSec} required />
      </label>
    </div>
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>取消</button>
    <button class="btn primary" type="submit" form="slot-form" disabled={busy}>{busy ? "保存中…" : "保存"}</button>
  {/snippet}
</Drawer>
