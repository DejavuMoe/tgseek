<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import ModelName from "../../components/ModelName.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select from "../../components/Select.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { dataOf, errorOf, fail, idle as voiceIdle, loading as voiceLoading, settle, type AsyncState } from "../../lib/async-state";
  import { t } from "../../lib/i18n.svelte";
  import { latest } from "../../lib/request-guard";
  import { doneOf, editing as idle, isSaving, runSteps, type SaveState, type SaveStep } from "../../lib/save-pipeline";
  import type { ModelRef, Provider, ReasoningEffort, Slot, SlotName } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import { list } from "../../lib/format";
  import { speechNotWired } from "./capabilities";
  import {
    firstFitting, fitsSlot, isEndpointSlot, isGenerationSlot, isMultimodalSlot, kindUncertain, modelKindLabel, OPTIONAL_TEXT_SLOTS, protocolLabel, servesDecisions,
    servesGeneration, SLOT_FORM_DEFAULTS, SLOT_STAND_INS, slotLabel, slotModelKind,
  } from "../labels";

  let { slot, current, providers, onclose, onsaved, onchanged }: {
    slot: SlotName; current: Slot | null; providers: Provider[]; onclose: () => void; onsaved: () => void;
    /** Part of the save went through (the slot) while a later step failed: the list behind the drawer refreshes. */
    onchanged?: () => void;
  } = $props();

  const CUSTOM = "__custom__";
  /** DU-98: a slot offers only models of its kind (the model's stated kind, else its name), and those whose kind nobody knows; the service refuses the others. */
  const wanted = slotModelKind(slot);
  /** A slot with a kind of its own opens on a provider that has a saved model of that kind, when there is one. */
  const hasOwnKind = (p: Provider) => wanted !== "chat" && p.enabled && p.models.some((m) => m.enabled && m.effective.kindKnown && m.effective.kind === wanted);
  // A disabled provider is offered only when the slot already uses it (calls to it fail until it is enabled).
  const initialProvider = current?.providerId ?? (providers.find(hasOwnKind) ?? providers.find((p) => p.enabled))?.id ?? "";
  const initialCatalog = providers.find((p) => p.id === initialProvider)?.models ?? [];
  const initialModel = current?.modelId ?? firstFitting(initialCatalog, slot)?.modelId ?? "";
  const inCatalog = initialCatalog.some((m) => m.modelId === initialModel);

  const rec = $derived(SLOT_FORM_DEFAULTS[slot]);
  const multimodal = $derived(isMultimodalSlot(slot));
  /** Music or video (v0.6.26): the Gemini protocol only, no live test, and owners only until a group lets its members. */
  const generates = $derived(isGenerationSlot(slot));
  /** The decision slot: one model on the Decisions endpoint. It has no backups of its own: a failed request falls to a text slot. */
  const decision = $derived(slot === "decision");
  /** A speech, image, embedding or decision model answers on an endpoint of its own. */
  const ownEndpoint = $derived(isEndpointSlot(slot));

  /** A number field's value: a cleared number input binds `null`, and blank means "use the default". */
  type NumberField = number | string | null | undefined;
  const numberOf = (value: NumberField, fallback: number) => (value === null || value === undefined || String(value).trim() === "" ? fallback : Number(value));

  let providerId = $state(initialProvider);
  let choice = $state(inCatalog || !initialModel ? initialModel : CUSTOM);
  let custom = $state(inCatalog ? "" : initialModel);
  let temperature = $state<NumberField>(current?.temperature ?? SLOT_FORM_DEFAULTS[slot].temperature);
  let maxTokens = $state<NumberField>(current?.maxTokens ?? SLOT_FORM_DEFAULTS[slot].maxTokens);
  let timeoutSec = $state<NumberField>(current ? Math.min(600, Math.max(1, Math.round(current.timeoutMs / 1000))) : SLOT_FORM_DEFAULTS[slot].timeoutSec);
  /** How hard a reasoning model thinks on this slot; empty leaves it to the model. */
  let reasoning = $state<ReasoningEffort | "">(current?.reasoningEffort ?? "");
  /** The slot's own backup models, tried in this order before the shared backup chain (at most `MAX_SLOT_FALLBACKS`). */
  const MAX_BACKUPS = 5;
  let backups = $state<ModelRef[]>((current?.fallbacks ?? []).map(({ providerId, modelId }) => ({ providerId, modelId })));
  const usable = providers.filter((p) => p.enabled).map((p) => ({ ...p, models: p.models.filter((m) => m.enabled && fitsSlot(m, slot)) }));
  let backupProvider = $state(usable[0]?.id ?? "");
  let backupChoice = $state((usable[0]?.models ?? [])[0]?.modelId ?? CUSTOM);
  let backupCustom = $state("");
  let backupError = $state("");
  const backupCatalog = $derived(usable.find((p) => p.id === backupProvider)?.models ?? []);
  const backupModel = $derived(backupChoice === CUSTOM || backupCatalog.length === 0 ? backupCustom.trim() : backupChoice);
  const refKey = (ref: ModelRef) => ref.providerId + "/" + ref.modelId;
  const efforts = $derived<Array<{ value: ReasoningEffort | ""; label: string; hint?: string }>>([
    { value: "", label: t("sdrawer.effort.default"), hint: t("sdrawer.effort.defaultHint") },
    { value: "off", label: t("sdrawer.effort.off"), hint: t("sdrawer.effort.offHint") },
    { value: "low", label: t("sdrawer.effort.low") },
    { value: "medium", label: t("sdrawer.effort.medium") },
    { value: "high", label: t("sdrawer.effort.high") },
  ]);

  function changeBackupProvider(id: string) {
    backupProvider = id;
    backupChoice = (usable.find((p) => p.id === id)?.models ?? [])[0]?.modelId ?? CUSTOM;
    backupCustom = "";
    backupError = "";
  }
  function addBackup() {
    const ref = { providerId: backupProvider, modelId: backupModel };
    if (!ref.providerId || !ref.modelId) { backupError = t("sdrawer.backupRequired"); return; }
    if (backups.length >= MAX_BACKUPS) { backupError = t("sdrawer.backupFull", { max: MAX_BACKUPS }); return; }
    if (backups.some((item) => refKey(item) === refKey(ref)) || (ref.providerId === providerId && ref.modelId === modelId)) { backupError = t("sdrawer.backupDuplicate"); return; }
    backups = [...backups, ref];
    backupCustom = "";
    backupError = "";
  }
  function moveBackup(index: number, by: -1 | 1) {
    const next = [...backups];
    const [item] = next.splice(index, 1);
    if (!item) return;
    next.splice(index + by, 0, item);
    backups = next;
  }

  /** SM-25: the save is two steps, the slot and then the voice of the speech slot; a failure says how far it got. */
  type Step = "slot" | "voice";
  let saveState = $state<SaveState<Step>>(idle);
  let clearing = $state(false);
  const busy = $derived(isSaving(saveState) || clearing);
  let submitted = $state(false);
  let error = $state("");

  // The model the slot holds now stays listed even when it is of another kind, so the drawer can say so.
  const catalog = $derived((providers.find((p) => p.id === providerId)?.models ?? [])
    .filter((m) => fitsSlot(m, slot) || (providerId === current?.providerId && m.modelId === current?.modelId)));
  const pickedModel = $derived(providers.find((p) => p.id === providerId)?.models.find((m) => m.modelId === modelId));
  const wrongKind = $derived(pickedModel && !fitsSlot(pickedModel, slot) ? pickedModel.effective.kind : null);
  /** OPS-02: the service takes a model of unknown kind on a speech, image or embedding slot; the drawer says it is unverified. */
  const kindUnknown = $derived(Boolean(pickedModel && kindUncertain(pickedModel, slot)));
  const modelId = $derived(choice === CUSTOM || catalog.length === 0 ? custom.trim() : choice);
  const picked = $derived(providers.find((p) => p.id === providerId));
  /** The protocol the picked model is asked over: its own when the catalog states one, else its provider's. */
  const pickedProtocol = $derived(pickedModel?.effectiveProtocol ?? picked?.protocol ?? "");
  /** Only chat-style slots and speech-to-text take a temperature and an output limit. */
  const generation = $derived(!ownEndpoint || slot === "stt");

  const tempValue = $derived(numberOf(temperature, rec.temperature));
  const maxTokensValue = $derived(numberOf(maxTokens, rec.maxTokens));
  const timeoutValue = $derived(numberOf(timeoutSec, rec.timeoutSec));
  const tempError = $derived(Number.isFinite(tempValue) && tempValue >= 0 && tempValue <= 2 ? "" : t("sdrawer.tempInvalid"));
  const maxTokensError = $derived(Number.isInteger(maxTokensValue) && maxTokensValue > 0 ? "" : t("sdrawer.maxTokensInvalid"));
  const timeoutError = $derived(Number.isInteger(timeoutValue) && timeoutValue >= 1 && timeoutValue <= 600 ? "" : t("sdrawer.timeoutInvalid"));
  const invalid = $derived(Boolean(timeoutError || (generation && (tempError || maxTokensError))));
  const modelError = $derived(submitted && !modelId ? t("sdrawer.modelRequired") : "");

  const effortModel = $derived(catalog.find((m) => m.modelId === modelId));
  /** A model that is known not to reason ignores the setting; say so instead of letting it look effective. */
  const effortNote = $derived(reasoning && effortModel && !effortModel.effective.reasoning ? t("sdrawer.effort.ignored") : t("sdrawer.effortHint"));

  // The voice of the speech slot is a runtime setting (`ttsVoice`): it is loaded and saved with the slot.
  let voice = $state("");
  /** The operator typed in the field: a slow answer to the first read never overwrites it. */
  let voiceEdited = $state(false);
  let voiceState = $state<AsyncState<string>>(voiceIdle);
  const voiceLoaded = $derived(dataOf(voiceState) ?? "");
  const voiceLoadError = $derived(errorOf(voiceState));
  const voiceGuard = latest();
  const voiceError = $derived(/^[\x21-\x7e]{0,80}$/.test(voice.trim()) ? "" : t("sdrawer.voiceInvalid"));
  async function loadVoice() {
    const ticket = voiceGuard.begin();
    voiceState = voiceLoading(voiceState, ticket.gen);
    try {
      const data = await api<{ settings: { ttsVoice?: string } }>("settings", "GET", undefined, ticket.signal);
      if (!ticket.current()) return;
      const stored = data.settings.ttsVoice ?? "";
      voiceState = settle(voiceState, ticket.gen, stored, Date.now());
      if (!voiceEdited) voice = stored;
    } catch (err) {
      if (ticket.current()) voiceState = fail(voiceState, ticket.gen, errorText(err));
    }
  }
  if (slot === "tts") void loadVoice();
  $effect(() => () => voiceGuard.cancel());

  const snapshot = () => JSON.stringify([providerId, modelId, tempValue, maxTokensValue, timeoutValue, reasoning, backups.map(refKey)]);
  /** Moves forward once the slot itself is stored, so only what is still unsaved keeps the drawer dirty. */
  let baseline = $state(snapshot());
  const dirty = $derived(snapshot() !== baseline || (voiceEdited && voice.trim() !== voiceLoaded));
  const shownError = $derived(error || (saveState.s === "partial"
    ? (saveState.failedAt === "voice" ? t("sdrawer.voicePartly", { error: saveState.message }) : saveState.message) : ""));

  function changeProvider(id: string) {
    providerId = id;
    choice = firstFitting(providers.find((p) => p.id === id)?.models ?? [], slot)?.modelId ?? CUSTOM;
    custom = "";
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    submitted = true;
    // A missing model or a bad number is shown on its field; only a missing provider needs the form message.
    if (!providerId || !modelId || invalid || voiceError) { error = providerId ? "" : t("sdrawer.required"); return; }
    error = "";
    const body = {
      providerId, modelId, timeoutMs: timeoutValue * 1000,
      ...(generation ? { temperature: tempValue, maxTokens: maxTokensValue } : {}),
      ...(ownEndpoint ? {} : { reasoningEffort: reasoning || null }),
      fallbacks: decision ? [] : backups,
    };
    // The voice is written only when the operator changed it (or the stored one could not be read and they typed one).
    const writeVoice = slot === "tts" && voiceEdited && voice.trim() !== voiceLoaded;
    const steps: Array<SaveStep<Step>> = [
      { id: "slot", key: JSON.stringify(body), run: () => api("llm/slots/" + enc(slot), "PUT", body).then(() => undefined) },
      ...(writeVoice ? [{ id: "voice" as const, key: voice.trim(), run: () => api("settings", "PUT", { ttsVoice: voice.trim() }).then(() => undefined) }] : []),
    ];
    const result = await runSteps(steps, saveState, (state) => {
      saveState = state;
      if (state.s === "partial" && doneOf(state).includes("slot")) { baseline = snapshot(); onchanged?.(); }
    }, errorText);
    if (result.s !== "saved") return;
    toast(t("slots.switched", { slot: slotLabel(slot), model: modelId }));
    onsaved();
  }

  /** What happens once the slot is empty: a feature stops, a stand-in answers, or join verification uses its built-in questions. */
  function clearBody(): string {
    if (decision) return t("sdrawer.clearBodyDecision");
    if (multimodal) return t("sdrawer.clearBody");
    const standIns = SLOT_STAND_INS[slot] ?? [];
    if (standIns.length) return t("sdrawer.clearBodyStandIn", { slot: slotLabel(slot), list: list(standIns.map(slotLabel), "or") });
    return t("sdrawer.clearBodyGuard");
  }

  async function clear() {
    if (busy || !current || slot === "chat") return;
    if (!(await confirmAction({ title: t("sdrawer.clearTitle", { slot: slotLabel(slot) }), body: clearBody(), confirmLabel: t("slots.clear"), danger: true }))) return;
    clearing = true;
    error = "";
    try {
      await api("llm/slots/" + enc(slot), "DELETE");
      toast(t("slots.cleared", { slot: slotLabel(slot) }));
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      clearing = false;
    }
  }
</script>

<Drawer title={t("sdrawer.title", { slot: slotLabel(slot) })} subtitle={t(decision ? "sdrawer.decisionSub" : generates ? "sdrawer.generationSub" : multimodal ? "sdrawer.multimodalSub" : OPTIONAL_TEXT_SLOTS.includes(slot) ? "sdrawer.optionalSub" : "sdrawer.sub")} {dirty} {busy} {onclose}>
  <form id="slot-form" class="form" onsubmit={save} novalidate>
    {#if !providers.some((p) => p.enabled) && !current}
      <Notice tone="warn">{t("fbdrawer.noProvider")}</Notice>
    {:else if picked && !picked.enabled}
      <Notice tone="warn">{t("sdrawer.providerOff", { id: picked.id })}</Notice>
    {/if}
    <!-- Every protocol check reads the protocol the picked model is asked over (its own, else its provider's). -->
    {#if decision && picked && !servesDecisions(pickedProtocol)}
      <Notice tone="warn">{t("sdrawer.decisionProtocol", { id: picked.id })}</Notice>
    {/if}
    {#if generates}
      <!-- Who may use it: owners, until a group's own switch lets its members. The switch is named as the group's settings name it. -->
      <Notice>{t("sdrawer.ownersOnly", { switch: t(slot === "music" ? "conv.memberMusic" : "conv.memberVideo") })}</Notice>
      {#if picked && !servesGeneration(pickedProtocol)}
        <Notice tone="warn">{t("sdrawer.generationProtocol", { id: picked.id })}</Notice>
      {/if}
    {/if}
    {#if slot === "tts" && pickedModel && speechNotWired(pickedModel)}
      <Notice tone="warn">{t("sdrawer.ttsGemini", { model: modelId })}</Notice>
    {/if}
    {#if wrongKind}
      <Notice tone="warn">{t("sdrawer.wrongKind", { model: modelId, kind: modelKindLabel(wrongKind), wanted: modelKindLabel(wanted) })}</Notice>
    {:else if kindUnknown}
      <Notice tone="warn">{t("sdrawer.kindUnknown", { model: modelId, wanted: modelKindLabel(wanted) })}</Notice>
    {/if}
    <div class="form-grid">
      <Field label={t("sdrawer.provider")}>
        <Select label={t("sdrawer.provider")} value={providerId} onchange={changeProvider} placeholder={t("sdrawer.pickProvider")}
          options={providers.map((p) => ({ value: p.id, label: p.id, hint: p.enabled ? protocolLabel(p.protocol, ownEndpoint) : t("sdrawer.disabled"), disabled: !p.enabled && p.id !== current?.providerId }))} />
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
    {#if slot === "tts"}
      <Field label={t("sdrawer.voice")} hint={t("sdrawer.voiceHint")} error={voiceError}>
        <input class="input mono" bind:value={voice} oninput={() => (voiceEdited = true)} placeholder="alloy" maxlength="80" autocomplete="off" spellcheck="false" aria-invalid={Boolean(voiceError)} />
      </Field>
      {#if voiceLoadError}
        <div class="row">
          <span class="field-error" role="alert">{t("sdrawer.voiceLoadFailed", { error: voiceLoadError })}</span>
          <button class="btn sm" type="button" onclick={loadVoice} disabled={voiceState.status === "loading"}>{t("common.retry")}</button>
        </div>
      {/if}
    {/if}
    {#if !ownEndpoint}
      <Field label={t("sdrawer.effort")} hint={effortNote}>
        <Select label={t("sdrawer.effort")} bind:value={reasoning} options={efforts} />
      </Field>
    {/if}
    {#if !decision}
      <div class="form-section">
        <h3 class="form-section-title">{t("sdrawer.backups")}</h3>
        <p class="field-hint">{t("sdrawer.backupsHint", { max: MAX_BACKUPS })}</p>
        {#if backups.length}
          <ol class="model-chain chain-editor">
            {#each backups as ref, index (refKey(ref))}
              {@const name = refKey(ref)}
              <li>
                <span class="chain-index">{index + 1}</span>
                <ModelName provider={ref.providerId} model={ref.modelId} />
                <span class="grow"></span>
                <span class="row-actions">
                  <button class="btn ghost icon sm" type="button" disabled={busy || index === 0} aria-label={t("fbdrawer.moveUp", { name })} title={t("fbdrawer.moveUp", { name })} onclick={() => moveBackup(index, -1)}><Icon name="chevron-up" size={14} /></button>
                  <button class="btn ghost icon sm" type="button" disabled={busy || index === backups.length - 1} aria-label={t("fbdrawer.moveDown", { name })} title={t("fbdrawer.moveDown", { name })} onclick={() => moveBackup(index, 1)}><Icon name="chevron-down" size={14} /></button>
                  <button class="btn ghost icon sm danger" type="button" disabled={busy} aria-label={t("fbdrawer.remove", { name })} title={t("fbdrawer.remove", { name })} onclick={() => (backups = backups.filter((_, i) => i !== index))}><Icon name="x" size={14} /></button>
                </span>
              </li>
            {/each}
          </ol>
        {:else}
          <p class="field-hint">{t("sdrawer.backupsEmpty")}</p>
        {/if}
        {#if usable.length && backups.length < MAX_BACKUPS}
          <div class="form-grid">
            <Field label={t("sdrawer.backupProvider")}>
              <Select label={t("sdrawer.backupProvider")} value={backupProvider} onchange={changeBackupProvider} placeholder={t("sdrawer.pickProvider")}
                options={usable.map((p) => ({ value: p.id, label: p.id, hint: protocolLabel(p.protocol, ownEndpoint) }))} />
            </Field>
            {#if backupCatalog.length}
              <Field label={t("sdrawer.backupModel")}>
                <Select label={t("sdrawer.backupModel")} value={backupChoice} onchange={(value) => { backupChoice = value; backupError = ""; }} placeholder={t("sdrawer.pickModel")}
                  options={[...backupCatalog.map((m) => ({ value: m.modelId, label: m.displayName || m.modelId, hint: m.displayName ? m.modelId : undefined })), { value: CUSTOM, label: t("sdrawer.other") }]} />
              </Field>
              {#if backupChoice === CUSTOM}
                <Field label={t("sdrawer.modelId")} span><input class="input mono" bind:value={backupCustom} oninput={() => (backupError = "")} /></Field>
              {/if}
            {:else}
              <Field label={t("sdrawer.backupModel")} hint={t("sdrawer.emptyCatalog")}><input class="input mono" bind:value={backupCustom} oninput={() => (backupError = "")} /></Field>
            {/if}
          </div>
          <div class="row">
            <button class="btn sm" type="button" disabled={busy} onclick={addBackup}><Icon name="plus" size={14} />{t("sdrawer.backupAdd")}</button>
            {#if backupError}<span class="field-error" role="alert">{backupError}</span>{/if}
          </div>
        {/if}
      </div>
    {/if}
    {#if shownError}<p class="form-error" role="alert">{shownError}</p>{/if}
  </form>
  {#snippet footer()}
    {#if slot !== "chat" && current}
      <button class="btn start danger" type="button" onclick={clear} disabled={busy}>{t("slots.clear")}</button>
    {/if}
    <button class="btn" type="button" onclick={onclose} disabled={busy}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="slot-form" disabled={busy || invalid}>{busy ? t("common.saving") : t("common.save")}</button>
  {/snippet}
</Drawer>
