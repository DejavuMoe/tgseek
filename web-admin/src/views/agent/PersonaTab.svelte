<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Section from "../../components/Section.svelte";
  import { api, errorText } from "../../lib/api";
  import { t, type Key } from "../../lib/i18n.svelte";
  import type { Chat, PersonaLayers, PersonaOverride, PersonaResponse } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import OverrideDrawer from "./OverrideDrawer.svelte";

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
  let loaded = $state(false);
  let busy = $state(false);
  let error = $state("");
  let showPreview = $state(false);
  let overrides = $state<Array<{ scopeKey: string; title: string; override: PersonaOverride }>>([]);
  let chats = $state<Chat[]>([]);
  let editing = $state<string | null | "pick">(null);

  function apply(data: { persona: PersonaLayers; rendered?: string; maxLayerChars?: number }) {
    saved = { ...data.persona };
    draft = { ...data.persona };
    if (data.rendered) rendered = data.rendered;
    if (data.maxLayerChars) maxChars = data.maxLayerChars;
  }

  async function load() {
    try {
      const [p, o, c] = await Promise.all([
        api<PersonaResponse>("agent/persona"),
        api<{ overrides: Array<{ scopeKey: string; title: string; override: PersonaOverride }> }>("agent/persona/scopes"),
        api<{ chats: Chat[] }>("chats"),
      ]);
      apply(p);
      overrides = o.overrides;
      chats = c.chats;
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  void load();

  const dirty = $derived(LAYERS.some(({ key }) => draft[key] !== saved[key]));
  const valid = $derived(LAYERS.every(({ key, required }) => !required || draft[key].trim() !== ""));
  const layerName = (key: string) => t(LAYERS.find((layer) => layer.key === key)!.title);

  async function save() {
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

{#if error}<p class="form-error">{error}</p>{/if}

<Section title={t("persona.title")} description={t("persona.desc")}>
  <div class="card">
    <div class="card-body form">
      {#each LAYERS as layer (layer.key)}
        <label class="field">
          <span class="field-label">{t(layer.title)}{#if !layer.required}<span class="field-optional">{t("common.optional")}</span>{/if}</span>
          <span class="field-hint">{t(layer.hint)}</span>
          <textarea class="textarea persona" bind:value={draft[layer.key]} disabled={!loaded} maxlength={maxChars} aria-label={t(layer.title)} spellcheck="false"></textarea>
          <span class="field-hint tnum">{t("persona.chars", { n: draft[layer.key].length.toLocaleString(), max: maxChars.toLocaleString() })}</span>
        </label>
      {/each}
      {#if showPreview}<pre class="term-json persona-preview">{rendered}</pre>{/if}
    </div>
    <div class="card-footer">
      {#if dirty}<Badge tone="warn" dot>{t("persona.unsaved")}</Badge>{/if}
      <button class="btn ghost sm" type="button" onclick={() => (showPreview = !showPreview)}><Icon name="eye" size={13} />{t("persona.preview")}</button>
      <span class="grow"></span>
      <button class="btn" type="button" disabled={busy || !loaded} onclick={restore}>{t("persona.restore")}</button>
      <button class="btn" type="button" disabled={!dirty || busy} onclick={discard}>{t("persona.discard")}</button>
      <button class="btn primary" type="button" disabled={!dirty || busy || !valid} onclick={save}>{busy ? t("common.saving") : t("persona.save")}</button>
    </div>
  </div>
</Section>

<Section title={t("persona.overrides.title")} description={t("persona.overrides.desc")}>
  {#snippet actions()}<button class="btn sm" type="button" onclick={() => (editing = "pick")}><Icon name="plus" size={13} />{t("persona.overrides.add")}</button>{/snippet}
  <div class="card">
    {#if overrides.length === 0}
      <Empty icon="bot" title={t("persona.overrides.empty")} />
    {:else}
      <div class="list">
        {#each overrides as item (item.scopeKey)}
          <div class="list-item">
            <div class="list-body">
              <span class="cell-title"><span class="break-anywhere">{item.title || item.scopeKey}</span></span>
              <span class="list-meta"><span class="mono">{item.scopeKey}</span><span>{t("persona.overrides.layers", { layers: Object.keys(item.override).map(layerName).join(" / ") })}</span></span>
            </div>
            <div class="row-actions"><button class="btn ghost" type="button" onclick={() => (editing = item.scopeKey)}>{t("common.edit")}</button></div>
          </div>
        {/each}
      </div>
    {/if}
  </div>
</Section>

{#if editing !== null}
  <OverrideDrawer scopeKey={editing === "pick" ? null : editing} {chats} onclose={() => (editing = null)} onsaved={() => { editing = null; void load(); }} />
{/if}
