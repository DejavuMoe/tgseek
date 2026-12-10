<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select from "../../components/Select.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { Provider, Slot, SlotName } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import { list } from "../../lib/format";
  import { isMultimodalSlot, OPTIONAL_TEXT_SLOTS, protocolLabel, SLOT_STAND_INS, slotLabel } from "../labels";

  let { slot, current, providers, onclose, onsaved }: {
    slot: SlotName; current: Slot | null; providers: Provider[]; onclose: () => void; onsaved: () => void;
  } = $props();

  const CUSTOM = "__custom__";
  // A disabled provider is offered only when the slot already uses it (calls to it fail until it is enabled).
  const initialProvider = current?.providerId ?? providers.find((p) => p.enabled)?.id ?? "";
  const initialCatalog = providers.find((p) => p.id === initialProvider)?.models ?? [];
  const initialModel = current?.modelId ?? initialCatalog[0]?.modelId ?? "";
  const inCatalog = initialCatalog.some((m) => m.modelId === initialModel);

  const slotDefaults: Record<SlotName, { temperature: number; maxTokens: number; timeoutSec: number }> = {
    chat: { temperature: 0.7, maxTokens: 16384, timeoutSec: 120 },
    guard: { temperature: 0.9, maxTokens: 4096, timeoutSec: 60 },
    digest: { temperature: 0.3, maxTokens: 16384, timeoutSec: 120 },
    planner: { temperature: 0.4, maxTokens: 16384, timeoutSec: 120 },
    fast: { temperature: 0.2, maxTokens: 8192, timeoutSec: 45 },
    agent: { temperature: 0.5, maxTokens: 16384, timeoutSec: 120 },
    stt: { temperature: 0, maxTokens: 4096, timeoutSec: 30 },
    tts: { temperature: 0, maxTokens: 4096, timeoutSec: 60 },
    image: { temperature: 0, maxTokens: 4096, timeoutSec: 120 },
    embedding: { temperature: 0, maxTokens: 4096, timeoutSec: 10 },
  };
  const rec = $derived(slotDefaults[slot]);
  const multimodal = $derived(isMultimodalSlot(slot));

  /** A number field's value: a cleared number input binds `null`, and blank means "use the default". */
  type NumberField = number | string | null | undefined;
  const numberOf = (value: NumberField, fallback: number) => (value === null || value === undefined || String(value).trim() === "" ? fallback : Number(value));

  let providerId = $state(initialProvider);
  let choice = $state(inCatalog || !initialModel ? initialModel : CUSTOM);
  let custom = $state(inCatalog ? "" : initialModel);
  let temperature = $state<NumberField>(current?.temperature ?? slotDefaults[slot].temperature);
  let maxTokens = $state<NumberField>(current?.maxTokens ?? slotDefaults[slot].maxTokens);
  let timeoutSec = $state<NumberField>(current ? Math.min(600, Math.max(1, Math.round(current.timeoutMs / 1000))) : slotDefaults[slot].timeoutSec);
  let busy = $state(false);
  let submitted = $state(false);
  let error = $state("");

  const catalog = $derived(providers.find((p) => p.id === providerId)?.models ?? []);
  const modelId = $derived(choice === CUSTOM || catalog.length === 0 ? custom.trim() : choice);
  const picked = $derived(providers.find((p) => p.id === providerId));
  /** Only chat-style slots and speech-to-text take a temperature and an output limit. */
  const generation = $derived(!multimodal || slot === "stt");

  const tempValue = $derived(numberOf(temperature, rec.temperature));
  const maxTokensValue = $derived(numberOf(maxTokens, rec.maxTokens));
  const timeoutValue = $derived(numberOf(timeoutSec, rec.timeoutSec));
  const tempError = $derived(Number.isFinite(tempValue) && tempValue >= 0 && tempValue <= 2 ? "" : t("sdrawer.tempInvalid"));
  const maxTokensError = $derived(Number.isInteger(maxTokensValue) && maxTokensValue > 0 ? "" : t("sdrawer.maxTokensInvalid"));
  const timeoutError = $derived(Number.isInteger(timeoutValue) && timeoutValue >= 1 && timeoutValue <= 600 ? "" : t("sdrawer.timeoutInvalid"));
  const invalid = $derived(Boolean(timeoutError || (generation && (tempError || maxTokensError))));
  const modelError = $derived(submitted && !modelId ? t("sdrawer.modelRequired") : "");

  const snapshot = () => JSON.stringify([providerId, modelId, tempValue, maxTokensValue, timeoutValue]);
  const baseline = snapshot();
  const dirty = $derived(snapshot() !== baseline);

  function changeProvider(id: string) {
    providerId = id;
    choice = (providers.find((p) => p.id === id)?.models ?? [])[0]?.modelId ?? CUSTOM;
    custom = "";
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    submitted = true;
    // A missing model or a bad number is shown on its field; only a missing provider needs the form message.
    if (!providerId || !modelId || invalid) { error = providerId ? "" : t("sdrawer.required"); return; }
    busy = true;
    error = "";
    try {
      await api("llm/slots/" + enc(slot), "PUT", {
        providerId, modelId, timeoutMs: timeoutValue * 1000,
        ...(generation ? { temperature: tempValue, maxTokens: maxTokensValue } : {}),
      });
      toast(t("slots.switched", { slot: slotLabel(slot), model: modelId }));
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }

  /** What happens once the slot is empty: a feature stops, a stand-in answers, or join verification uses its built-in questions. */
  function clearBody(): string {
    if (multimodal) return t("sdrawer.clearBody");
    const standIns = SLOT_STAND_INS[slot] ?? [];
    if (standIns.length) return t("sdrawer.clearBodyStandIn", { slot: slotLabel(slot), list: list(standIns.map(slotLabel), "or") });
    return t("sdrawer.clearBodyGuard");
  }

  async function clear() {
    if (busy || !current || slot === "chat") return;
    if (!(await confirmAction({ title: t("sdrawer.clearTitle", { slot: slotLabel(slot) }), body: clearBody(), confirmLabel: t("slots.clear"), danger: true }))) return;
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

<Drawer title={t("sdrawer.title", { slot: slotLabel(slot) })} subtitle={t(multimodal ? "sdrawer.multimodalSub" : OPTIONAL_TEXT_SLOTS.includes(slot) ? "sdrawer.optionalSub" : "sdrawer.sub")} {dirty} {busy} {onclose}>
  <form id="slot-form" class="form" onsubmit={save} novalidate>
    {#if !providers.some((p) => p.enabled) && !current}
      <Notice tone="warn">{t("fbdrawer.noProvider")}</Notice>
    {:else if picked && !picked.enabled}
      <Notice tone="warn">{t("sdrawer.providerOff", { id: picked.id })}</Notice>
    {/if}
    <div class="form-grid">
      <Field label={t("sdrawer.provider")}>
        <Select label={t("sdrawer.provider")} value={providerId} onchange={changeProvider} placeholder={t("sdrawer.pickProvider")}
          options={providers.map((p) => ({ value: p.id, label: p.id, hint: p.enabled ? protocolLabel(p.protocol) : t("sdrawer.disabled"), disabled: !p.enabled && p.id !== current?.providerId }))} />
      </Field>
      {#if catalog.length}
        <Field label={t("sdrawer.model")}>
          <Select label={t("sdrawer.model")} bind:value={choice} placeholder={t("sdrawer.pickModel")}
            options={[...catalog.map((m) => ({ value: m.modelId, label: m.displayName || m.modelId, hint: m.displayName ? m.modelId : undefined })), { value: CUSTOM, label: t("sdrawer.other") }]} />
        </Field>
        {#if choice === CUSTOM}
          <Field label={t("sdrawer.modelId")} span error={modelError}><input class="input mono" bind:value={custom} placeholder="anthropic/claude-sonnet-4" required aria-invalid={Boolean(modelError)} /></Field>
        {/if}
      {:else}
        <Field label={t("sdrawer.modelId")} hint={t("sdrawer.emptyCatalog")} error={modelError}><input class="input mono" bind:value={custom} placeholder="gpt-4o-mini" required aria-invalid={Boolean(modelError)} /></Field>
      {/if}
    </div>
    <div class="form-section">
      <h3 class="form-section-title">{t("sdrawer.params")}</h3>
      <div class="form-grid three">
        {#if generation}
          <Field label={t("sdrawer.temp")} hint={t("sdrawer.tempHint")} error={tempError}>
            <input class="input tnum" type="number" min="0" max="2" step="any" bind:value={temperature} placeholder={String(rec.temperature)} aria-invalid={Boolean(tempError)} />
          </Field>
          <Field label={t("sdrawer.maxTokens")} hint={t("sdrawer.blankDefault")} error={maxTokensError}>
            <input class="input tnum" type="number" min="1" step="1" bind:value={maxTokens} placeholder={String(rec.maxTokens)} aria-invalid={Boolean(maxTokensError)} />
          </Field>
        {/if}
        <Field label={t("sdrawer.timeout")} hint={t("sdrawer.blankDefault")} error={timeoutError}>
          <input class="input tnum" type="number" min="1" max="600" step="1" bind:value={timeoutSec} placeholder={String(rec.timeoutSec)} aria-invalid={Boolean(timeoutError)} />
        </Field>
      </div>
    </div>
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    {#if slot !== "chat" && current}
      <button class="btn start danger-fg" type="button" onclick={clear} disabled={busy}>{t("slots.clear")}</button>
    {/if}
    <button class="btn" type="button" onclick={onclose} disabled={busy}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="slot-form" disabled={busy || invalid}>{busy ? t("common.saving") : t("common.save")}</button>
  {/snippet}
</Drawer>
