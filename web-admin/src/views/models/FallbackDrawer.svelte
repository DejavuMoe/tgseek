<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import Select from "../../components/Select.svelte";
  import { api, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { Overview, Provider } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { protocolLabel } from "../labels";

  type Mode = "auto" | "manual" | "off";
  let { current, providers, onclose, onsaved }: {
    current: Overview["fallback"]; providers: Provider[]; onclose: () => void; onsaved: () => void;
  } = $props();

  const CUSTOM = "__custom__";
  const usable = providers.filter((p) => p.enabled);
  const initialProvider = current?.providerId && usable.some((p) => p.id === current.providerId) ? current.providerId : (usable[0]?.id ?? "");
  const initialCatalog = providers.find((p) => p.id === initialProvider)?.models ?? [];
  // The saved backup model belongs to the saved provider: when that one is gone or disabled, start from the new catalog.
  const initialModel = (current?.providerId === initialProvider ? current?.modelId : null) ?? initialCatalog[0]?.modelId ?? "";
  const inCatalog = initialCatalog.some((m) => m.modelId === initialModel);

  let mode = $state<Mode>(current?.mode ?? "auto");
  let allowTraining = $state(current?.allowTraining ?? false);
  let providerId = $state(initialProvider);
  let choice = $state(inCatalog || !initialModel ? initialModel : CUSTOM);
  let custom = $state(inCatalog ? "" : initialModel);
  let busy = $state(false);
  let submitted = $state(false);
  let error = $state("");

  const MODES: Mode[] = ["auto", "manual", "off"];
  const modeLabel = (value: Mode) => t(value === "auto" ? "fb.auto" : value === "manual" ? "fb.manual" : "fb.off");
  const modeHint = $derived(t(mode === "auto" ? "fbdrawer.autoHint" : mode === "manual" ? "fbdrawer.manualHint" : "fbdrawer.offHint"));
  const catalog = $derived(providers.find((p) => p.id === providerId)?.models ?? []);
  const modelId = $derived(choice === CUSTOM || catalog.length === 0 ? custom.trim() : choice);
  const modelError = $derived(submitted && mode === "manual" && !modelId ? t("sdrawer.modelRequired") : "");

  /** Only the fields of the chosen mode are saved, so only they make the form dirty. */
  const snapshot = () => JSON.stringify(mode === "manual" ? [mode, providerId, modelId] : mode === "auto" ? [mode, allowTraining] : [mode]);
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
    if (mode === "manual" && (!providerId || !modelId)) { error = providerId ? "" : t("fbdrawer.required"); return; }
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

<Drawer title={t("fbdrawer.title")} subtitle={t("fbdrawer.sub")} {dirty} {busy} {onclose}>
  <form id="fallback-form" class="form" onsubmit={save} novalidate>
    <Field label={t("fb.mode")} hint={modeHint} group>
      <Segmented label={t("fb.mode")} value={mode} onchange={(next) => (mode = next)} options={MODES.map((value) => ({ value, label: modeLabel(value) }))} />
    </Field>
    {#if mode === "auto"}
      <Checkbox bind:checked={allowTraining} label={t("fbdrawer.allowTraining")} />
    {:else if mode === "manual"}
      {#if usable.length === 0}
        <Notice tone="warn">{t("fbdrawer.noProvider")}</Notice>
      {:else}
        <div class="form-grid">
          <Field label={t("sdrawer.provider")}>
            <Select label={t("sdrawer.provider")} value={providerId} onchange={changeProvider} placeholder={t("sdrawer.pickProvider")}
              options={usable.map((p) => ({ value: p.id, label: p.id, hint: protocolLabel(p.protocol) }))} />
          </Field>
          {#if catalog.length}
            <Field label={t("sdrawer.model")}>
              <Select label={t("sdrawer.model")} bind:value={choice} placeholder={t("sdrawer.pickModel")}
                options={[...catalog.map((m) => ({ value: m.modelId, label: m.displayName || m.modelId, hint: m.displayName ? m.modelId : undefined })), { value: CUSTOM, label: t("sdrawer.other") }]} />
            </Field>
            {#if choice === CUSTOM}
              <Field label={t("sdrawer.modelId")} span error={modelError}><input class="input mono" bind:value={custom} required aria-invalid={Boolean(modelError)} /></Field>
            {/if}
          {:else}
            <Field label={t("sdrawer.modelId")} hint={t("sdrawer.emptyCatalog")} error={modelError}><input class="input mono" bind:value={custom} required aria-invalid={Boolean(modelError)} /></Field>
          {/if}
        </div>
      {/if}
    {/if}
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose} disabled={busy}>{t("common.cancel")}</button>
    <!-- Pinning a backup probes it first, which can take a while. -->
    <button class="btn primary" type="submit" form="fallback-form" disabled={busy || (mode === "manual" && usable.length === 0)}>{busy ? (mode === "manual" ? t("fb.probing") : t("common.saving")) : t("common.save")}</button>
  {/snippet}
</Drawer>
