<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import { api, errorText } from "../../lib/api";
  import { count, list } from "../../lib/format";
  import { t, type Key } from "../../lib/i18n.svelte";
  import type { Chat, PersonaLayers, PersonaOverride, PersonaResponse } from "../../lib/types";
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
  /** The global persona arrived. Until then (or after a failed load) the editor stays locked, so empty fields never overwrite it. */
  let ready = $state(false);
  let personaLoading = $state(true);
  let personaError = $state("");
  let busy = $state(false);
  let showPreview = $state(false);
  let overrides = $state<OverrideItem[]>([]);
  let overridesLoaded = $state(false);
  let overridesError = $state("");
  let chats = $state<Chat[]>([]);
  let editing = $state<string | null | "pick">(null);

  function apply(data: { persona: PersonaLayers; rendered?: string; maxLayerChars?: number }) {
    saved = { ...data.persona };
    draft = { ...data.persona };
    if (data.rendered) rendered = data.rendered;
    if (data.maxLayerChars) maxChars = data.maxLayerChars;
  }

  async function loadPersona() {
    personaLoading = true;
    try {
      apply(await api<PersonaResponse>("agent/persona"));
      ready = true;
      personaError = "";
    } catch (err) {
      personaError = errorText(err);
    } finally {
      personaLoading = false;
    }
  }

  /** Overrides and the chat list (for the drawer's picker); a failure here never touches the global persona. */
  async function loadOverrides() {
    const [o, c] = await Promise.allSettled([
      api<{ overrides: OverrideItem[] }>("agent/persona/scopes"),
      api<{ chats: Chat[] }>("chats"),
    ]);
    if (o.status === "fulfilled") {
      overrides = o.value.overrides;
      overridesError = "";
    } else overridesError = errorText(o.reason);
    if (c.status === "fulfilled") chats = c.value.chats;
    overridesLoaded = true;
  }

  void Promise.allSettled([loadPersona(), loadOverrides()]);

  const dirty = $derived(ready && LAYERS.some(({ key }) => draft[key] !== saved[key]));
  const valid = $derived(LAYERS.every(({ key, required }) => !required || draft[key].trim() !== ""));
  const layerName = (key: string) => t(LAYERS.find((layer) => layer.key === key)?.title ?? "persona.title");

  // Switching tabs or leaving the page asks before the edits are dropped.
  $effect(() => {
    markUnsaved("persona", dirty);
    return () => markUnsaved("persona", false);
  });

  async function save() {
    if (!ready || !dirty || !valid || busy) return;
    busy = true;
    try {
      apply(await api<PersonaResponse>("agent/persona", "PUT", { ...draft }));
      toast(t("persona.saved"));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = false;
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
    if (!(await confirmAction({ title: t("persona.restoreTitle"), body: t("persona.restoreBody"), confirmLabel: t("persona.restore"), danger: true }))) return;
    busy = true;
    try {
      apply(await api<PersonaResponse>("agent/persona/reset", "POST"));
      toast(t("persona.restored"));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = false;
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
  <div class="card">
    <div class="card-body form">
      {#each LAYERS as layer (layer.key)}
        <Field label={t(layer.title)} optional={!layer.required} hint={t(layer.hint)}
          error={ready && layer.required && draft[layer.key].trim() === "" ? t("persona.required") : ""}>
          <textarea class="textarea persona" bind:value={draft[layer.key]} disabled={!ready} readonly={busy} maxlength={maxChars} spellcheck="false" onkeydown={shortcut}></textarea>
          <span class="field-hint tnum">{t("persona.chars", { n: count(draft[layer.key].length), max: count(maxChars) })}</span>
        </Field>
      {/each}
      {#if showPreview}
        {#if dirty}<p class="field-hint">{t("persona.previewSaved")}</p>{/if}
        <pre class="pre persona-preview">{rendered}</pre>
      {/if}
    </div>
    <div class="card-footer">
      {#if dirty}<Badge tone="warn" dot>{t("persona.unsaved")}</Badge>{/if}
      <button class="btn ghost sm" type="button" aria-expanded={showPreview} disabled={!ready} onclick={() => (showPreview = !showPreview)}><Icon name="eye" size={13} />{t("persona.preview")}</button>
      <span class="grow"></span>
      <button class="btn" type="button" disabled={busy || !ready} onclick={restore}>{t("persona.restore")}</button>
      <button class="btn" type="button" disabled={!dirty || busy} onclick={discard}>{t("persona.discard")}</button>
      <button class="btn primary" type="button" disabled={!dirty || busy || !valid} onclick={save}>{busy ? t("common.saving") : t("persona.save")}</button>
    </div>
  </div>
</Section>

<Section title={t("persona.overrides.title")} description={t("persona.overrides.desc")}>
  {#snippet actions()}<button class="btn sm" type="button" disabled={!overridesLoaded} onclick={() => (editing = "pick")}><Icon name="plus" size={13} />{t("persona.overrides.add")}</button>{/snippet}
  {#if overridesError}
    <Notice tone="danger">
      <div class="notice-row">
        <span class="grow">{t("common.loadFailedWith", { error: overridesError })}</span>
        <button class="btn sm" type="button" onclick={loadOverrides}>{t("common.retry")}</button>
      </div>
    </Notice>
  {/if}
  <div class="card">
    {#if !overridesLoaded}
      <p class="card-body fg-3" role="status">{t("common.loading")}</p>
    {:else if overrides.length === 0}
      {#if !overridesError}<Empty icon="bot" title={t("persona.overrides.empty")} />{/if}
    {:else}
      <div class="list">
        {#each overrides as item (item.scopeKey)}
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
