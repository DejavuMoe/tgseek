<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { SECRET_KIND_IDS, SECRET_NAME_RE, type SecretDraft } from "../lib/secrets";
  import type { Secret } from "../lib/types";
  import { secretKindLabel } from "../views/labels";
  import Badge from "./Badge.svelte";
  import Field from "./Field.svelte";
  import Select from "./Select.svelte";

  /**
   * Binds one vault secret to a settings field: pick an existing secret by name, or write a new one.
   * The value never comes back from the server; a new secret is created by the parent when the form saves.
   */
  let { label, hint = "", name = $bindable(""), draft = $bindable(null), secrets, consumer, configured = true }: {
    label: string; hint?: string;
    /** Name of the chosen vault secret; empty = none. */
    name?: string;
    /** A secret that is about to be created; set while the "new secret" form is open. */
    draft?: SecretDraft | null;
    secrets: Secret[];
    /** The consumer id the secret is released to, e.g. `channel:telegram-main`. */
    consumer: string;
    configured?: boolean;
  } = $props();

  const NEW = "\u0000new";
  const chosen = $derived(secrets.find((secret) => secret.name === name) ?? null);
  const released = $derived(chosen?.allowedConsumers.includes(consumer) ?? false);
  const nameBad = $derived(draft !== null && draft.name !== "" && !SECRET_NAME_RE.test(draft.name));
  const taken = $derived(draft !== null && secrets.some((secret) => secret.name === draft!.name));

  function pick(next: string) {
    if (next === NEW) {
      draft = { name: "", kind: "api_key", value: "" };
      name = "";
    } else {
      draft = null;
      name = next;
    }
  }
</script>

{#if !configured}
  <Field label={label} hint={t("chan.f.noVault")}><input class="input" disabled /></Field>
{:else if draft}
  <div class="secret-draft" role="group" aria-label={label}>
    <div class="row"><span class="field-label grow">{label}</span><button class="btn ghost sm" type="button" onclick={() => { draft = null; }}>{t("chan.f.backToPick")}</button></div>
    <div class="form-grid">
      <Field label={t("chan.f.secretName")} hint={nameBad ? t("secret.nameRule") : taken ? t("secret.nameTaken") : ""}>
        <input class="input mono" autocomplete="off" spellcheck="false" bind:value={draft.name} oninput={() => { name = draft?.name ?? ""; }} />
      </Field>
      <Field label={t("chan.f.secretKind")}>
        <Select value={draft.kind} onchange={(next) => { if (draft) draft.kind = next; }} label={t("chan.f.secretKind")}
          options={SECRET_KIND_IDS.map((id) => ({ value: id, label: secretKindLabel(id) }))} />
      </Field>
      <Field label={t("chan.f.secretValue")} hint={t("chan.f.secretValueHint")} span>
        <input class="input mono" type="password" autocomplete="new-password" spellcheck="false" bind:value={draft.value} />
      </Field>
    </div>
    <Badge tone="accent">{t("chan.f.willRelease")}</Badge>
  </div>
{:else}
  <Field label={label} hint={hint}>
    <Select value={name} onchange={pick} label={label} placeholder={t("chan.f.pickNone")}
      options={[
        { value: "", label: t("chan.f.pickNone") },
        ...secrets.map((secret) => ({ value: secret.name, label: secret.name, hint: secretKindLabel(secret.kind) })),
        { value: NEW, label: t("chan.f.createSecret") },
      ]} />
  </Field>
  {#if chosen}<div class="secret-state"><Badge tone={released ? "ok" : "accent"} dot>{released ? t("chan.f.released") : t("chan.f.willRelease")}</Badge></div>{/if}
{/if}
