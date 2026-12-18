<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select from "../../components/Select.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { chatKind, count } from "../../lib/format";
  import { t, type Key } from "../../lib/i18n.svelte";
  import type { Chat, PersonaLayers, PersonaScopeView } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import { chatName } from "./scopes";

  /** Per-chat persona override: layers left empty follow the global persona. */
  let { scopeKey: initialScope, chats, maxChars = 8000, onclose, onsaved }: {
    scopeKey: string | null; chats: Chat[]; maxChars?: number; onclose: () => void; onsaved: () => void;
  } = $props();

  const LAYERS: Array<{ key: keyof PersonaLayers; title: Key }> = [
    { key: "identity", title: "persona.identity" },
    { key: "rules", title: "persona.rules" },
    { key: "ownerPrefs", title: "persona.ownerPrefs" },
  ];
  const blank: PersonaLayers = { identity: "", rules: "", ownerPrefs: "" };

  let scopeKey = $state(initialScope ?? "");
  let fields = $state<PersonaLayers>({ ...blank });
  /** The override as loaded for `scopeKey`; the form is dirty when it differs. */
  let loadedFields = $state<PersonaLayers>({ ...blank });
  let effective = $state("");
  let hasOverride = $state(false);
  let loading = $state(false);
  let loadError = $state("");
  let busy = $state(false);
  let error = $state("");
  let controller: AbortController | null = null;

  const dirty = $derived(LAYERS.some(({ key }) => fields[key] !== loadedFields[key]));
  const chat = $derived(chats.find((item) => item.scopeKey === scopeKey));

  /** Loads one chat's override; a newer call aborts an older one, so a slow answer never lands on the wrong chat. */
  async function load(key: string) {
    controller?.abort();
    controller = null;
    fields = { ...blank };
    loadedFields = { ...blank };
    effective = "";
    hasOverride = false;
    loadError = "";
    error = "";
    if (!key) return;
    const request = new AbortController();
    controller = request;
    loading = true;
    try {
      const view = await api<PersonaScopeView>("agent/persona/scopes/" + enc(key), "GET", undefined, request.signal);
      const values = { identity: view.override?.identity ?? "", rules: view.override?.rules ?? "", ownerPrefs: view.override?.ownerPrefs ?? "" };
      fields = { ...values };
      loadedFields = { ...values };
      hasOverride = view.override !== null;
      effective = view.rendered;
    } catch (err) {
      if (!request.signal.aborted) loadError = errorText(err);
    } finally {
      if (controller === request) {
        controller = null;
        loading = false;
      }
    }
  }
  void load(scopeKey);
  $effect(() => () => controller?.abort());

  /**
   * The picker is controlled: it keeps showing the chat being edited until the switch is agreed to, and then shows
   * the new one because `scopeKey` changed (no version counter re-creating it).
   */
  async function pick(next: string) {
    if (next === scopeKey) return;
    if (dirty && !(await confirmAction({ title: t("common.discardTitle"), body: t("common.discardBody"), confirmLabel: t("common.discard"), danger: true }))) return;
    scopeKey = next;
    void load(next);
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy || loading || loadError || !scopeKey || !dirty) return;
    busy = true;
    error = "";
    try {
      await api("agent/persona/scopes/" + enc(scopeKey), "PUT", { identity: fields.identity.trim() || null, rules: fields.rules.trim() || null, ownerPrefs: fields.ownerPrefs.trim() || null });
      toast(t("persona.ov.saved"));
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }

  async function clear() {
    if (busy || !(await confirmAction({ title: t("persona.ov.clearTitle"), confirmLabel: t("persona.ov.clear"), danger: true }))) return;
    busy = true;
    error = "";
    try {
      await api("agent/persona/scopes/" + enc(scopeKey), "DELETE");
      toast(t("persona.ov.cleared"));
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={t("persona.ov.title")} subtitle={t("persona.ov.sub")} wide {dirty} {busy} {onclose}>
  <form id="override-form" class="form" onsubmit={save}>
    {#if initialScope}
      <Field label={t("persona.ov.chat")} hint={scopeKey}>
        <input class="input" value={chat ? t("agent.chatWithKind", { name: chatName(chat), kind: chatKind(chat.chatType) }) : scopeKey} readonly />
      </Field>
    {:else}
      <Field label={t("persona.ov.chat")}>
        <Select label={t("persona.ov.chat")} value={scopeKey} placeholder={t("persona.ov.pick")} disabled={busy} controlled
          onchange={(next) => { void pick(next); return false; }}
          options={chats.map((item) => ({ value: item.scopeKey, label: t("agent.chatWithKind", { name: chatName(item), kind: chatKind(item.chatType) }), hint: item.scopeKey }))} />
      </Field>
    {/if}
    {#if loadError}
      <Notice tone="danger">
        <div class="notice-row">
          <span class="grow">{t("common.loadFailedWith", { error: loadError })}</span>
          <button class="btn sm" type="button" onclick={() => load(scopeKey)}>{t("common.retry")}</button>
        </div>
      </Notice>
    {:else if scopeKey}
      {#each LAYERS as layer (layer.key)}
        <Field label={t(layer.title)} hint={t("persona.chars", { n: count(fields[layer.key].length), max: count(maxChars) })}>
          <textarea class="textarea persona" bind:value={fields[layer.key]} placeholder={loading ? t("common.loading") : t("persona.ov.inherit")}
            maxlength={maxChars} disabled={loading} readonly={busy} spellcheck="false"></textarea>
        </Field>
      {/each}
      {#if effective}
        <details class="manual"><summary>{t("persona.ov.effective")}</summary><div class="manual-body"><pre class="pre">{effective}</pre></div></details>
      {/if}
    {/if}
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    {#if hasOverride}<button class="btn ghost danger" type="button" disabled={busy} onclick={clear}>{t("persona.ov.clear")}</button>{/if}
    <span class="grow"></span>
    <button class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="override-form" disabled={busy || loading || !!loadError || !scopeKey || !dirty}>{busy ? t("common.saving") : t("common.save")}</button>
  {/snippet}
</Drawer>
