<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Select from "../../components/Select.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { Chat, PersonaScopeView } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";

  /** Per-chat persona override: layers left empty follow the global persona. */
  let { scopeKey: initialScope, chats, onclose, onsaved }: {
    scopeKey: string | null; chats: Chat[]; onclose: () => void; onsaved: () => void;
  } = $props();

  let scopeKey = $state(initialScope ?? "");
  let identity = $state("");
  let rules = $state("");
  let ownerPrefs = $state("");
  let effective = $state("");
  let hasOverride = $state(false);
  let busy = $state(false);
  let error = $state("");

  async function load(key: string) {
    if (!key) return;
    try {
      const view = await api<PersonaScopeView>("agent/persona/scopes/" + enc(key));
      identity = view.override?.identity ?? "";
      rules = view.override?.rules ?? "";
      ownerPrefs = view.override?.ownerPrefs ?? "";
      hasOverride = view.override !== null;
      effective = view.rendered;
      error = "";
    } catch (err) {
      error = errorText(err);
    }
  }
  $effect(() => { void load(scopeKey); });

  async function save(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    try {
      await api("agent/persona/scopes/" + enc(scopeKey), "PUT", { identity: identity.trim() || null, rules: rules.trim() || null, ownerPrefs: ownerPrefs.trim() || null });
      toast(t("persona.ov.saved"));
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }

  async function clear() {
    if (!(await confirmAction({ title: t("persona.ov.clearTitle"), confirmLabel: t("persona.ov.clear"), danger: true }))) return;
    try {
      await api("agent/persona/scopes/" + enc(scopeKey), "DELETE");
      toast(t("persona.ov.cleared"));
      onsaved();
    } catch (err) {
      error = errorText(err);
    }
  }
</script>

<Drawer title={t("persona.ov.title")} subtitle={t("persona.ov.sub")} wide {onclose}>
  <form id="override-form" class="form" onsubmit={save}>
    <Field label={t("persona.ov.chat")}>
      {#if initialScope}
        <input class="input mono" value={scopeKey} readonly />
      {:else}
        <Select label={t("persona.ov.chat")} bind:value={scopeKey} placeholder={t("persona.ov.pick")}
          options={chats.map((chat) => ({ value: chat.scopeKey, label: chat.title || chat.chatId, hint: chat.scopeKey }))} />
      {/if}
    </Field>
    {#if scopeKey}
      <Field label={t("persona.identity")}><textarea class="textarea persona" bind:value={identity} placeholder={t("persona.ov.inherit")}></textarea></Field>
      <Field label={t("persona.rules")}><textarea class="textarea persona" bind:value={rules} placeholder={t("persona.ov.inherit")}></textarea></Field>
      <Field label={t("persona.ownerPrefs")}><textarea class="textarea persona" bind:value={ownerPrefs} placeholder={t("persona.ov.inherit")}></textarea></Field>
      {#if effective}
        <details class="manual"><summary>{t("persona.ov.effective")}</summary><pre class="term-json">{effective}</pre></details>
      {/if}
    {/if}
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    {#if hasOverride}<button class="btn danger-fg" type="button" onclick={clear}>{t("persona.ov.clear")}</button>{/if}
    <span class="grow"></span>
    <button class="btn" type="button" onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="override-form" disabled={busy || !scopeKey}>{busy ? t("common.saving") : t("common.save")}</button>
  {/snippet}
</Drawer>
