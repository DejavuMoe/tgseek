<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import { api, errorText } from "../../lib/api";
  import { dataOf, errorOf, fail, idle, isLoading, loading, settle, type AsyncState } from "../../lib/async-state";
  import { count, list } from "../../lib/format";
  import { t, type Key } from "../../lib/i18n.svelte";
  import { assemblePersona, estimateTokens } from "../../lib/persona";
  import type { Chat, PersonaLayers, PersonaOverride, PersonaResponse } from "../../lib/types";
  import { latest } from "../../lib/request-guard";
  import { confirmAction, markUnsaved, toast } from "../../lib/ui.svelte";
  import OverrideDrawer from "./OverrideDrawer.svelte";

  type OverrideItem = { scopeKey: string; title: string; override: PersonaOverride };

  const LAYERS: Array<{ key: keyof PersonaLayers; title: Key; hint: Key; required: boolean }> = [
    { key: "identity", title: "persona.identity", hint: "persona.identity.hint", required: true },
    { key: "rules", title: "persona.rules", hint: "persona.rules.hint", required: true },
    { key: "ownerPrefs", title: "persona.ownerPrefs", hint: "persona.ownerPrefs.hint", required: false },
  ];
  const empty: PersonaLayers = { identity: "", rules: "", ownerPrefs: "" };

  let saved = $state<PersonaLayers>({ ...empty });
  let draft = $state<PersonaLayers>({ ...empty });
  let rendered = $state("");
  let maxChars = $state(8000);
  /** SM-43: the global persona as loaded, and what is being sent for it. */
  let persona = $state<AsyncState<true>>(idle);
  let op = $state<"idle" | "saving" | "restoring">("idle");
  /** The global persona arrived. Until then (or after a failed first load) the editor stays locked, so empty fields never overwrite it. */
  const ready = $derived(dataOf(persona) !== null);
  const personaLoading = $derived(isLoading(persona) || persona.status === "idle");
  const personaError = $derived(errorOf(persona));
  const busy = $derived(op !== "idle");
  let showPreview = $state(false);
  let overrides = $state<AsyncState<OverrideItem[]>>(idle);
  const overrideItems = $derived(dataOf(overrides) ?? []);
  const overridesLoaded = $derived(dataOf(overrides) !== null || overrides.status === "error");
  const overridesError = $derived(errorOf(overrides));
  let chats = $state<Chat[]>([]);
  let editing = $state<string | null | "pick">(null);
  const personaGuard = latest();
  const overridesGuard = latest();
  $effect(() => () => { personaGuard.cancel(); overridesGuard.cancel(); });

  function apply(data: { persona: PersonaLayers; rendered?: string; maxLayerChars?: number }) {
    saved = { ...data.persona };
    draft = { ...data.persona };
    if (data.rendered) rendered = data.rendered;
    if (data.maxLayerChars) maxChars = data.maxLayerChars;
  }

  async function loadPersona() {
    const ticket = personaGuard.begin();
    persona = loading(persona, ticket.gen);
    try {
      const data = await api<PersonaResponse>("agent/persona", "GET", undefined, ticket.signal);
      if (!ticket.current()) return;
      apply(data);
      persona = settle(persona, ticket.gen, true, Date.now());
    } catch (err) {
      if (ticket.current()) persona = fail(persona, ticket.gen, errorText(err));
    }
  }

  /** Overrides and the chat list (for the drawer's picker); a failure here never touches the global persona. */
  async function loadOverrides() {
    const ticket = overridesGuard.begin();
    overrides = loading(overrides, ticket.gen);
    const [o, c] = await Promise.allSettled([
      api<{ overrides: OverrideItem[] }>("agent/persona/scopes", "GET", undefined, ticket.signal),
      api<{ chats: Chat[] }>("chats", "GET", undefined, ticket.signal),
    ]);
    if (!ticket.current()) return;
    if (c.status === "fulfilled") chats = c.value.chats;
    overrides = o.status === "fulfilled" ? settle(overrides, ticket.gen, o.value.overrides, Date.now()) : fail(overrides, ticket.gen, errorText(o.reason));
  }

  void Promise.allSettled([loadPersona(), loadOverrides()]);

  const dirty = $derived(ready && LAYERS.some(({ key }) => draft[key] !== saved[key]));
  const valid = $derived(LAYERS.every(({ key, required }) => !required || draft[key].trim() !== ""));
  // What the three layers make together as they stand in the editor: the preview and the counter follow every key.
  // With all three empty the service falls back to its defaults; the saved text stands in for that.
  const assembled = $derived(assemblePersona(draft) || rendered);
  const totals = $derived({ chars: assembled.length, tokens: estimateTokens(assembled) });
  const layerName = (key: string) => t(LAYERS.find((layer) => layer.key === key)?.title ?? "persona.title");

  // Switching tabs or leaving the page asks before the edits are dropped.
  $effect(() => {
    markUnsaved("persona", dirty);
    return () => markUnsaved("persona", false);
  });

  async function save() {
    if (!ready || !dirty || !valid || busy) return;
    op = "saving";
    try {
      apply(await api<PersonaResponse>("agent/persona", "PUT", { ...draft }));
      toast(t("persona.saved"));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      op = "idle";
    }
  }

  /** Ctrl+S / Cmd+S inside a layer saves. */
  function shortcut(event: KeyboardEvent) {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void save();
    }
  }

  async function discard() {
    if (await confirmAction({ title: t("persona.discardTitle"), confirmLabel: t("persona.discard"), danger: true })) draft = { ...saved };
  }

  async function restore() {
    if (busy || !ready) return;
    if (!(await confirmAction({ title: t("persona.restoreTitle"), body: t("persona.restoreBody"), confirmLabel: t("persona.restore"), danger: true }))) return;
    if (busy) return;
    op = "restoring";
    try {
      apply(await api<PersonaResponse>("agent/persona/reset", "POST"));
      toast(t("persona.restored"));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      op = "idle";
    }
  }
</script>

<Section title={t("persona.title")} description={t("persona.desc")}>
  {#if personaError}
    <Notice tone="danger">
      <div class="notice-row">
        <span class="grow">{t("common.loadFailedWith", { error: personaError })}</span>
        <button class="btn sm" type="button" disabled={personaLoading} onclick={loadPersona}>{t("common.retry")}</button>
      </div>
    </Notice>
  {/if}
  <div class="card persona-card" class:changed={dirty}>
    <div class="card-body form">
      {#each LAYERS as layer (layer.key)}
        <Field label={t(layer.title)} optional={!layer.required} hint={t(layer.hint)}
          error={ready && layer.required && draft[layer.key].trim() === "" ? t("persona.required") : ""}>
          <textarea class="textarea persona" bind:value={draft[layer.key]} disabled={!ready} readonly={busy} maxlength={maxChars} spellcheck="false" onkeydown={shortcut}></textarea>
          <span class="field-hint tnum">{t("persona.count", { n: count(draft[layer.key].length), max: count(maxChars), tokens: count(estimateTokens(draft[layer.key])) })}</span>
        </Field>
      {/each}
      {#if showPreview}
        <div class="persona-live" id="persona-preview">
          <p class="field-hint">{dirty ? t("persona.previewLive") : t("persona.previewNote")}</p>
          <pre class="pre persona-preview" aria-label={t("persona.preview")}>{assembled}</pre>
        </div>
      {/if}
    </div>
    <!-- While something is unsaved the bar stays at the bottom of the window, however long the layers are. -->
    <div class="card-footer">
      {#if dirty}<Badge tone="warn" dot>{t("persona.unsaved")}</Badge>{/if}
      <button class="btn ghost sm" type="button" aria-expanded={showPreview} aria-controls="persona-preview" disabled={!ready} onclick={() => (showPreview = !showPreview)}><Icon name="eye" size={14} />{t("persona.preview")}</button>
      {#if ready}<span class="fg-2 tnum persona-total">{t("persona.total", { chars: count(totals.chars), tokens: count(totals.tokens) })}</span>{/if}
      <span class="grow"></span>
      <button class="btn" type="button" disabled={busy || !ready} onclick={restore}>{t("persona.restore")}</button>
      <button class="btn" type="button" disabled={!dirty || busy} onclick={discard}>{t("persona.discard")}</button>
      <button class="btn primary" type="button" disabled={!dirty || busy || !valid} onclick={save}>{op === "saving" ? t("common.saving") : t("persona.save")}</button>
    </div>
  </div>
</Section>

<Section title={t("persona.overrides.title")} description={t("persona.overrides.desc")}>
  {#snippet actions()}<button class="btn sm" type="button" disabled={!overridesLoaded} onclick={() => (editing = "pick")}><Icon name="plus" size={14} />{t("persona.overrides.add")}</button>{/snippet}
  {#if overridesError}
    <Notice tone="danger">
      <div class="notice-row">
        <span class="grow">{t("common.loadFailedWith", { error: overridesError })}</span>
        <button class="btn sm" type="button" disabled={isLoading(overrides)} onclick={loadOverrides}>{t("common.retry")}</button>
      </div>
    </Notice>
  {/if}
  <div class="card">
    {#if !overridesLoaded}
      <p class="card-body fg-2" role="status">{t("common.loading")}</p>
    {:else if overrideItems.length === 0}
      {#if !overridesError}<Empty icon="bot" title={t("persona.overrides.empty")} />{/if}
    {:else}
      <div class="list">
        {#each overrideItems as item (item.scopeKey)}
          <div class="list-item">
            <div class="list-body">
              <span class="cell-title"><span class="break-anywhere">{item.title || item.scopeKey}</span></span>
              <span class="list-meta"><span class="mono">{item.scopeKey}</span><span>{t("persona.overrides.layers", { layers: list(Object.keys(item.override).map(layerName)) })}</span></span>
            </div>
            <div class="row-actions"><button class="btn ghost" type="button" aria-label={t("common.editNamed", { name: item.title || item.scopeKey })} onclick={() => (editing = item.scopeKey)}>{t("common.edit")}</button></div>
          </div>
        {/each}
      </div>
    {/if}
  </div>
</Section>

{#if editing !== null}
  <!-- Only the override list reloads afterwards: unsaved edits of the global persona above stay as they are. -->
  <OverrideDrawer scopeKey={editing === "pick" ? null : editing} {chats} {maxChars} onclose={() => (editing = null)} onsaved={() => { editing = null; void loadOverrides(); }} />
{/if}

<style>
  /* The save bar follows the window while edits wait: the card may not clip it, so it clips without a scroll box. */
  .persona-card.changed { overflow: clip; }
  .persona-card.changed .card-footer { position: sticky; bottom: 0; z-index: 1; background: var(--bg); }
  .persona-live { display: grid; gap: 6px; min-width: 0; }
  .persona-total { font-size: var(--text-sm); white-space: nowrap; }
</style>
