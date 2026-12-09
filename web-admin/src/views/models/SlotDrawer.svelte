<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Select from "../../components/Select.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { Provider, Slot, SlotName } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { isMultimodalSlot, slotLabel } from "../labels";

  let { slot, current, providers, onclose, onsaved }: {
    slot: SlotName; current: Slot | null; providers: Provider[]; onclose: () => void; onsaved: () => void;
  } = $props();

  const CUSTOM = "__custom__";
  const initialProvider = current?.providerId ?? providers.find((p) => p.enabled)?.id ?? providers[0]?.id ?? "";
  const initialCatalog = providers.find((p) => p.id === initialProvider)?.models ?? [];
  const initialModel = current?.modelId ?? initialCatalog[0]?.modelId ?? "";
  const inCatalog = initialCatalog.some((m) => m.modelId === initialModel);

  const slotDefaults: Record<SlotName, { temperature: number; maxTokens: number; timeoutSec: number }> = {
    chat: { temperature: 0.7, maxTokens: 16384, timeoutSec: 120 },
    guard: { temperature: 0.9, maxTokens: 4096, timeoutSec: 60 },
    digest: { temperature: 0.3, maxTokens: 16384, timeoutSec: 120 },
    planner: { temperature: 0.4, maxTokens: 16384, timeoutSec: 120 },
    stt: { temperature: 0, maxTokens: 4096, timeoutSec: 30 },
    tts: { temperature: 0, maxTokens: 4096, timeoutSec: 60 },
    image: { temperature: 0, maxTokens: 4096, timeoutSec: 120 },
    embedding: { temperature: 0, maxTokens: 4096, timeoutSec: 10 },
  };
  const rec = $derived(slotDefaults[slot]);
  const multimodal = $derived(isMultimodalSlot(slot));

  let providerId = $state(initialProvider);
  let choice = $state(inCatalog || !initialModel ? initialModel : CUSTOM);
  let custom = $state(inCatalog ? "" : initialModel);
  let temperature = $state(String(current?.temperature ?? slotDefaults[slot].temperature));
  let maxTokens = $state(String(current?.maxTokens ?? slotDefaults[slot].maxTokens));
  let timeoutSec = $state(String(current ? Math.min(600, Math.max(1, Math.round(current.timeoutMs / 1000))) : slotDefaults[slot].timeoutSec));
  let busy = $state(false);
  let error = $state("");

  const catalog = $derived(providers.find((p) => p.id === providerId)?.models ?? []);
  const modelId = $derived(choice === CUSTOM || catalog.length === 0 ? custom.trim() : choice);

  function changeProvider(id: string) {
    providerId = id;
    choice = (providers.find((p) => p.id === id)?.models ?? [])[0]?.modelId ?? CUSTOM;
    custom = "";
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    if (!providerId || !modelId) { error = t("sdrawer.required"); return; }
    busy = true;
    error = "";
    try {
      const parsedTimeout = String(timeoutSec).trim() === "" ? rec.timeoutSec : Number(timeoutSec);
      const parsedTemp = String(temperature).trim() === "" ? rec.temperature : Number(temperature);
      const parsedMaxTokens = String(maxTokens).trim() === "" ? rec.maxTokens : Number(maxTokens);
      await api("llm/slots/" + enc(slot), "PUT", {
        providerId, modelId, timeoutMs: Math.round(parsedTimeout * 1000),
        ...(!multimodal || slot === "stt" ? { temperature: parsedTemp, maxTokens: Math.round(parsedMaxTokens) } : {}),
      });
      toast(t("slots.switched", { slot: slotLabel(slot), model: modelId }));
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }

  async function clear() {
    if (busy || !current) return;
    busy = true;
    error = "";
    try {
      await api("llm/slots/" + enc(slot), "DELETE");
      toast(t("slots.cleared", { slot: slotLabel(slot) }));
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={t("sdrawer.title", { slot: slotLabel(slot) })} subtitle={t(multimodal ? "sdrawer.multimodalSub" : "sdrawer.sub")} {onclose}>
  <form id="slot-form" class="form" onsubmit={save}>
    <div class="form-grid">
      <Field label={t("sdrawer.provider")}>
        <Select label={t("sdrawer.provider")} value={providerId} onchange={changeProvider} placeholder={t("sdrawer.pickProvider")}
          options={providers.map((p) => ({ value: p.id, label: p.id, hint: p.enabled ? p.protocol : t("sdrawer.disabled") }))} />
      </Field>
      {#if catalog.length}
        <Field label={t("sdrawer.model")}>
          <Select label={t("sdrawer.model")} bind:value={choice} placeholder={t("sdrawer.pickModel")}
            options={[...catalog.map((m) => ({ value: m.modelId, label: m.displayName || m.modelId, hint: m.displayName ? m.modelId : undefined })), { value: CUSTOM, label: t("sdrawer.other") }]} />
        </Field>
        {#if choice === CUSTOM}
          <Field label={t("sdrawer.modelId")} span><input class="input mono" bind:value={custom} placeholder="anthropic/claude-sonnet-4" required /></Field>
        {/if}
      {:else}
        <Field label={t("sdrawer.modelId")} hint={t("sdrawer.emptyCatalog")}><input class="input mono" bind:value={custom} placeholder="gpt-4o-mini" required /></Field>
      {/if}
    </div>
    <div class="form-section">
      <span class="form-section-title">{t("sdrawer.params")}</span>
      <div class="form-grid three">
        {#if !multimodal || slot === "stt"}
          <Field label={t("sdrawer.temp")} hint={t("sdrawer.tempHint")}><input class="input tnum" type="number" min="0" max="2" step="0.1" bind:value={temperature} placeholder={String(rec.temperature)} /></Field>
          <Field label={t("sdrawer.maxTokens")}><input class="input tnum" type="number" min="1" step="1" bind:value={maxTokens} placeholder={String(rec.maxTokens)} /></Field>
        {/if}
        <Field label={t("sdrawer.timeout")}><input class="input tnum" type="number" min="1" max="600" step="1" bind:value={timeoutSec} placeholder={String(rec.timeoutSec)} /></Field>
      </div>
    </div>
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    {#if multimodal && current}
      <button class="btn" type="button" onclick={clear} disabled={busy}>{t("slots.clear")}</button>
    {/if}
    <button class="btn" type="button" onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="slot-form" disabled={busy}>{busy ? t("common.saving") : t("common.save")}</button>
  {/snippet}
</Drawer>
