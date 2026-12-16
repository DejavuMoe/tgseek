<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import ModelName from "../../components/ModelName.svelte";
  import Notice from "../../components/Notice.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import Select from "../../components/Select.svelte";
  import { api, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { Overview, Provider } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { fitsSlot, protocolLabel } from "../labels";

  type Mode = "auto" | "manual" | "off";
  type Target = { providerId: string; modelId: string };
  let { current, providers, onclose, onsaved }: {
    current: Overview["fallback"]; providers: Provider[]; onclose: () => void; onsaved: () => void;
  } = $props();

  /** The service keeps at most this many models in a manual chain (`MAX_MANUAL_FALLBACKS`). */
  const MAX_CHAIN = 5;
  const CUSTOM = "__custom__";
  const usable = providers.filter((p) => p.enabled);
  const keyOf = (target: Target) => target.providerId + "/" + target.modelId;
  /** Models already pinned are not probed again; anything else in the list is probed when saved. */
  const pinned = new Set(current?.mode === "manual" ? current.backups.map(keyOf) : []);

  let mode = $state<Mode>(current?.mode ?? "auto");
  let allowTraining = $state(current?.allowTraining ?? false);
  // The current backups (pinned or discovered) are the starting point of a manual chain.
  let chain = $state<Target[]>((current?.backups ?? []).map(({ providerId, modelId }) => ({ providerId, modelId })));
  let providerId = $state(usable[0]?.id ?? "");
  /** The chain stands in for chat: only chat models are offered (DU-98); the service refuses others. */
  const chatModels = (models: Provider["models"]) => models.filter((m) => fitsSlot(m, "chat"));
  let choice = $state(chatModels(usable[0]?.models ?? [])[0]?.modelId ?? CUSTOM);
  let custom = $state("");
  let addError = $state("");
  let busy = $state(false);
  let submitted = $state(false);
  let error = $state("");

  const MODES: Mode[] = ["auto", "manual", "off"];
  const modeLabel = (value: Mode) => t(value === "auto" ? "fb.auto" : value === "manual" ? "fb.manual" : "fb.off");
  const modeHint = $derived(t(mode === "auto" ? "fbdrawer.autoHint" : mode === "manual" ? "fbdrawer.manualHint" : "fbdrawer.offHint"));
  const catalog = $derived(chatModels(providers.find((p) => p.id === providerId)?.models ?? []));
  const modelId = $derived(choice === CUSTOM || catalog.length === 0 ? custom.trim() : choice);
  const full = $derived(chain.length >= MAX_CHAIN);
  const probesOnSave = $derived(mode === "manual" && chain.some((target) => !pinned.has(keyOf(target))));
  const chainError = $derived(submitted && mode === "manual" && chain.length === 0 ? t("fbdrawer.chainRequired") : "");

  /** Only the fields of the chosen mode are saved, so only they make the form dirty. */
  const snapshot = () => JSON.stringify(mode === "manual" ? [mode, chain.map(keyOf)] : mode === "auto" ? [mode, allowTraining] : [mode]);
  const baseline = snapshot();
  const dirty = $derived(snapshot() !== baseline);

  function changeProvider(id: string) {
    providerId = id;
    choice = chatModels(providers.find((p) => p.id === id)?.models ?? [])[0]?.modelId ?? CUSTOM;
    custom = "";
    addError = "";
  }

  function add() {
    if (!providerId || !modelId) { addError = t("fbdrawer.required"); return; }
    const target = { providerId, modelId };
    if (chain.some((item) => keyOf(item) === keyOf(target))) { addError = t("fbdrawer.duplicate"); return; }
    if (full) { addError = t("fbdrawer.full", { max: MAX_CHAIN }); return; }
    chain = [...chain, target];
    custom = "";
    addError = "";
  }

  function move(index: number, by: -1 | 1) {
    const next = [...chain];
    const [item] = next.splice(index, 1);
    if (!item) return;
    next.splice(index + by, 0, item);
    chain = next;
  }

  function remove(index: number) {
    chain = chain.filter((_, i) => i !== index);
    addError = "";
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    submitted = true;
    if (mode === "manual" && chain.length === 0) return;
    busy = true;
    error = "";
    try {
      await api("llm/fallback", "PUT", mode === "manual" ? { mode, chain } : mode === "auto" ? { mode, allowTraining } : { mode });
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
      <Field label={t("fbdrawer.chain")} hint={t("fbdrawer.chainHint", { max: MAX_CHAIN })} error={chainError} group>
        {#if chain.length}
          <ol class="model-chain chain-editor">
            {#each chain as target, index (keyOf(target))}
              {@const name = keyOf(target)}
              <li>
                <span class="chain-index">{index + 1}</span>
                <ModelName provider={target.providerId} model={target.modelId} />
                {#if !pinned.has(name)}<Badge tone="accent" title={t("fbdrawer.newModelTip")}>{t("fbdrawer.newModel")}</Badge>{/if}
                <span class="grow"></span>
                <span class="row-actions">
                  <button class="btn ghost icon sm" type="button" disabled={busy || index === 0} aria-label={t("fbdrawer.moveUp", { name })} title={t("fbdrawer.moveUp", { name })} onclick={() => move(index, -1)}><Icon name="chevron-up" size={14} /></button>
                  <button class="btn ghost icon sm" type="button" disabled={busy || index === chain.length - 1} aria-label={t("fbdrawer.moveDown", { name })} title={t("fbdrawer.moveDown", { name })} onclick={() => move(index, 1)}><Icon name="chevron-down" size={14} /></button>
                  <button class="btn ghost icon sm danger" type="button" disabled={busy} aria-label={t("fbdrawer.remove", { name })} title={t("fbdrawer.remove", { name })} onclick={() => remove(index)}><Icon name="x" size={14} /></button>
                </span>
              </li>
            {/each}
          </ol>
        {:else}
          <p class="field-hint">{t("fbdrawer.chainEmpty")}</p>
        {/if}
      </Field>
      {#if usable.length === 0}
        <Notice tone="warn">{t("fbdrawer.noProvider")}</Notice>
      {:else if full}
        <p class="field-hint">{t("fbdrawer.full", { max: MAX_CHAIN })}</p>
      {:else}
        <span class="form-section-title">{t("fbdrawer.addTitle")}</span>
        <div class="form-grid">
          <Field label={t("sdrawer.provider")}>
            <Select label={t("sdrawer.provider")} value={providerId} onchange={changeProvider} placeholder={t("sdrawer.pickProvider")}
              options={usable.map((p) => ({ value: p.id, label: p.id, hint: protocolLabel(p.protocol) }))} />
          </Field>
          {#if catalog.length}
            <Field label={t("sdrawer.model")}>
              <Select label={t("sdrawer.model")} value={choice} onchange={(value) => { choice = value; addError = ""; }} placeholder={t("sdrawer.pickModel")}
                options={[...catalog.map((m) => ({ value: m.modelId, label: m.displayName || m.modelId, hint: m.displayName ? m.modelId : undefined })), { value: CUSTOM, label: t("sdrawer.other") }]} />
            </Field>
            {#if choice === CUSTOM}
              <Field label={t("sdrawer.modelId")} span><input class="input mono" bind:value={custom} oninput={() => (addError = "")} /></Field>
            {/if}
          {:else}
            <Field label={t("sdrawer.modelId")} hint={t("sdrawer.emptyCatalog")}><input class="input mono" bind:value={custom} oninput={() => (addError = "")} /></Field>
          {/if}
        </div>
        <div class="row">
          <button class="btn sm" type="button" disabled={busy} onclick={add}><Icon name="plus" size={14} />{t("fbdrawer.add")}</button>
          {#if addError}<span class="field-error" role="alert">{addError}</span>{/if}
        </div>
      {/if}
    {/if}
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose} disabled={busy}>{t("common.cancel")}</button>
    <!-- Saving probes every model that is new to the chain, which can take a while. -->
    <button class="btn primary" type="submit" form="fallback-form" disabled={busy}>{busy ? (probesOnSave ? t("fb.probing") : t("common.saving")) : t("common.save")}</button>
  {/snippet}
</Drawer>
