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

  let providerId = $state(initialProvider);
  let choice = $state(inCatalog || !initialModel ? initialModel : CUSTOM);
  let custom = $state(inCatalog ? "" : initialModel);
  let temperature = $state(current?.temperature ?? (slot === "stt" ? 0 : 0.7));
  let maxTokens = $state(current?.maxTokens ?? 4096);
  const defaults = { stt: 30, tts: 60, image: 120, embedding: 10 };
  const multimodal = $derived(isMultimodalSlot(slot));
  const defaultTimeout = isMultimodalSlot(slot) ? defaults[slot] : 60;
  let timeoutSec = $state(current ? Math.min(600, Math.max(1, Math.round(current.timeoutMs / 1000))) : defaultTimeout);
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
      await api("llm/slots/" + enc(slot), "PUT", {
        providerId, modelId, timeoutMs: Math.round(Number(timeoutSec) * 1000),
        ...(!multimodal || slot === "stt" ? { temperature: Number(temperature), maxTokens: Math.round(Number(maxTokens)) } : {}),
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
          <Field label={t("sdrawer.temp")} hint={t("sdrawer.tempHint")}><input class="input tnum" type="number" min="0" max="2" step="0.1" bind:value={temperature} required /></Field>
          <Field label={t("sdrawer.maxTokens")}><input class="input tnum" type="number" min="1" step="1" bind:value={maxTokens} required /></Field>
        {/if}
        <Field label={t("sdrawer.timeout")}><input class="input tnum" type="number" min="1" max="600" step="1" bind:value={timeoutSec} required /></Field>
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
