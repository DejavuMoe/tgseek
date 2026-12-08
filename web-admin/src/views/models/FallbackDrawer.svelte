<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Select from "../../components/Select.svelte";
  import { api, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { Overview, Provider } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  type Mode = "auto" | "manual" | "off";
  let { current, providers, onclose, onsaved }: {
    current: Overview["fallback"]; providers: Provider[]; onclose: () => void; onsaved: () => void;
  } = $props();

  const CUSTOM = "__custom__";
  const usable = providers.filter((p) => p.enabled);
  const initialProvider = current?.providerId && usable.some((p) => p.id === current.providerId) ? current.providerId : (usable[0]?.id ?? "");
  const initialCatalog = providers.find((p) => p.id === initialProvider)?.models ?? [];
  const initialModel = current?.modelId ?? initialCatalog[0]?.modelId ?? "";
  const inCatalog = initialCatalog.some((m) => m.modelId === initialModel);

  let mode = $state<Mode>(current?.mode ?? "auto");
  let allowTraining = $state(current?.allowTraining ?? true);
  let providerId = $state(initialProvider);
  let choice = $state(inCatalog || !initialModel ? initialModel : CUSTOM);
  let custom = $state(inCatalog ? "" : initialModel);
  let busy = $state(false);
  let error = $state("");

  const catalog = $derived(providers.find((p) => p.id === providerId)?.models ?? []);
  const modelId = $derived(choice === CUSTOM || catalog.length === 0 ? custom.trim() : choice);

  function changeProvider(id: string) {
    providerId = id;
    choice = (providers.find((p) => p.id === id)?.models ?? [])[0]?.modelId ?? CUSTOM;
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (mode === "manual" && (!providerId || !modelId)) { error = t("fbdrawer.required"); return; }
    busy = true;
    error = "";
    try {
      await api("llm/fallback", "PUT", mode === "manual" ? { mode, providerId, modelId } : mode === "auto" ? { mode, allowTraining } : { mode });
      toast(t(mode === "manual" ? "fbdrawer.savedManual" : mode === "auto" ? "fbdrawer.savedAuto" : "fbdrawer.savedOff"));
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={t("fbdrawer.title")} subtitle={t("fbdrawer.sub")} {onclose}>
  <form id="fallback-form" class="form" onsubmit={save}>
    <Field label={t("fbdrawer.mode")}>
      <div class="segmented" role="group" aria-label={t("fbdrawer.mode")}>
        <button type="button" aria-pressed={mode === "auto"} onclick={() => (mode = "auto")}>{t("fbdrawer.auto")}</button>
        <button type="button" aria-pressed={mode === "manual"} onclick={() => (mode = "manual")}>{t("fbdrawer.manual")}</button>
        <button type="button" aria-pressed={mode === "off"} onclick={() => (mode = "off")}>{t("fbdrawer.off")}</button>
      </div>
    </Field>
    {#if mode === "auto"}
      <p class="fg-3">{t("fbdrawer.autoHint")}</p>
      <Checkbox bind:checked={allowTraining} label={t("fbdrawer.allowTraining")} />
    {:else if mode === "manual"}
      {#if usable.length === 0}
        <p class="fg-3">{t("fbdrawer.noProvider")}</p>
      {:else}
        <div class="form-grid">
          <Field label={t("sdrawer.provider")}>
            <Select label={t("sdrawer.provider")} value={providerId} onchange={changeProvider} placeholder={t("sdrawer.pickProvider")}
              options={usable.map((p) => ({ value: p.id, label: p.id, hint: p.protocol }))} />
          </Field>
          {#if catalog.length}
            <Field label={t("sdrawer.model")}>
              <Select label={t("sdrawer.model")} bind:value={choice} placeholder={t("sdrawer.pickModel")}
                options={[...catalog.map((m) => ({ value: m.modelId, label: m.displayName || m.modelId, hint: m.displayName ? m.modelId : undefined })), { value: CUSTOM, label: t("sdrawer.other") }]} />
            </Field>
            {#if choice === CUSTOM}
              <Field label={t("sdrawer.modelId")} span><input class="input mono" bind:value={custom} required /></Field>
            {/if}
          {:else}
            <Field label={t("sdrawer.modelId")} hint={t("sdrawer.emptyCatalog")}><input class="input mono" bind:value={custom} required /></Field>
          {/if}
        </div>
        <p class="fg-3">{t("fbdrawer.manualHint")}</p>
      {/if}
    {:else}
      <p class="fg-3">{t("fbdrawer.offHint")}</p>
    {/if}
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="fallback-form" disabled={busy || (mode === "manual" && usable.length === 0)}>{busy ? t("common.saving") : t("common.save")}</button>
  {/snippet}
</Drawer>
