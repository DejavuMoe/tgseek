<script module lang="ts">
  import { PreviousNames } from "../lib/secret-binding";

  /** What each field bound before its "new secret" form opened; outlives a remount of the field. */
  const remembered = new PreviousNames();
</script>

<script lang="ts">
  import { list } from "../lib/format";
  import { t } from "../lib/i18n.svelte";
  import { back, boundName, fromFields, type SecretBinding } from "../lib/secret-binding";
  import { SECRET_KIND_IDS, SECRET_NAME_RE, type SecretDraft } from "../lib/secrets";
  import type { Secret } from "../lib/types";
  import { secretKindLabel } from "../views/labels";
  import Badge from "./Badge.svelte";
  import Field from "./Field.svelte";
  import Select from "./Select.svelte";
  import { untrack } from "svelte";

  /**
   * Binds one vault secret to a settings field: pick an existing secret by name, or write a new one.
   * The value never comes back from the server; a new secret is created by the parent when the form saves.
   * "Back to the list" returns to the secret bound before the new-secret form opened (`previous`), never to the
   * typed name of a secret that does not exist. `onbinding` reports the whole binding (SM-16) on every change.
   */
  let {
    label, hint = "", name = $bindable(""), draft = $bindable(null), previous = $bindable(""), onbinding, secrets, consumer, configured = true,
    suggestedKind = "", allowedKinds = [], required = false,
  }: {
    label: string; hint?: string;
    /** The kind this field expects; pre-fills a new secret. */
    suggestedKind?: string;
    /** Kinds the consumer may read (`*` = any); a secret of another kind is flagged. */
    allowedKinds?: string[];
    required?: boolean;
    /** Name of the chosen vault secret; empty = none. */
    name?: string;
    /** A secret that is about to be created; set while the "new secret" form is open. */
    draft?: SecretDraft | null;
    /** The name bound before the "new secret" form opened; "Back to the list" restores it. */
    previous?: string;
    onbinding?: (binding: SecretBinding) => void;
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

  const wildcard = $derived(allowedKinds.includes("*"));
  const expected = $derived([...new Set([suggestedKind, ...allowedKinds].filter((kind) => kind !== "" && kind !== "*"))]);
  const kindOptions = $derived([
    // Kinds the consumer reads come first; a known kind shows its name, its id as the hint.
    ...expected.map((id) => ({ value: id, label: secretKindLabel(id), hint: secretKindLabel(id) === id ? undefined : id })),
    ...SECRET_KIND_IDS.filter((id) => !expected.includes(id)).map((id) => ({ value: id as string, label: secretKindLabel(id) })),
  ]);
  /** Typing in the custom field, or "custom" picked and nothing typed yet. */
  let customMode = $state(false);
  const kindChoice = $derived(customMode || !kindOptions.some((option) => option.value === draft?.kind && option.value !== "custom") ? "custom" : (draft?.kind ?? ""));
  const expectedText = $derived(list(expected.map(secretKindLabel), "or"));
  const mismatch = $derived(chosen !== null && !wildcard && expected.length > 0 && !(allowedKinds.length ? allowedKinds.includes(chosen.kind) : chosen.kind === suggestedKind));

  function pickKind(next: string) {
    if (!draft) return;
    customMode = next === "custom";
    draft.kind = next === "custom" ? "" : next;
  }

  /** This field, for what it bound before the form opened (kept across a remount). */
  const fieldKey = $derived(consumer + "\u0000" + label);
  // A form the parent opened (or one still open when this field is drawn again): remember what was bound before,
  // read once as the form appears, before anything is typed into it.
  $effect.pre(() => {
    const open = draft;
    const key = fieldKey;
    untrack(() => {
      if (open) remembered.adopt(key, previous || name, open);
      else remembered.forget(key);
    });
  });
  /** The name "Back to the list" restores: the parent's `previous`, else the one remembered for this field. */
  const restorable = $derived(remembered.recall(fieldKey, previous, name, draft));
  /** The binding the two bound values stand for. */
  const binding = $derived(fromFields(name, draft, restorable));
  $effect(() => { onbinding?.(binding); });

  function pick(next: string) {
    if (next === NEW) {
      customMode = false;
      // What was bound stays remembered for "Back to the list", also when this field is drawn again.
      previous = remembered.enter(fieldKey, binding);
      draft = { name: "", kind: suggestedKind || allowedKinds.find((kind) => kind !== "*") || "api_key", value: "" };
      name = "";
    } else {
      remembered.forget(fieldKey);
      draft = null;
      name = next;
    }
  }

  function backToPick() {
    const restored = back(binding);
    remembered.forget(fieldKey);
    draft = null;
    previous = "";
    name = boundName(restored) ?? "";
  }
</script>

{#if !configured}
  <Field label={label} hint={t("chan.f.noVault")}><input class="input" disabled /></Field>
{:else if draft}
  <div class="secret-draft" role="group" aria-label={label}>
    <div class="row"><span class="field-label grow">{label}</span><button class="btn ghost sm" type="button" onclick={backToPick}>{t("chan.f.backToPick")}</button></div>
    <div class="form-grid">
      <Field label={t("chan.f.secretName")} error={nameBad ? t("secret.nameRule") : taken ? t("secret.nameTaken") : ""}>
        <input class="input mono" autocomplete="off" spellcheck="false" bind:value={draft.name} oninput={() => { name = draft?.name ?? ""; }} />
      </Field>
      <Field label={t("chan.f.secretKind")} hint={expected.length ? t("chan.f.kindHint", { kinds: expectedText }) : ""}>
        <Select value={kindChoice} onchange={pickKind} label={t("chan.f.secretKind")} options={kindOptions} />
      </Field>
      {#if kindChoice === "custom"}
        <Field label={t("chan.f.customKind")} span>
          <input class="input mono" bind:value={draft.kind} maxlength="128" placeholder="custom" autocomplete="off" spellcheck="false" />
        </Field>
      {/if}
      <Field label={t("chan.f.secretValue")} hint={t("chan.f.secretValueHint")} span>
        <input class="input mono" type="password" autocomplete="new-password" spellcheck="false" bind:value={draft.value} />
      </Field>
    </div>
    <Badge tone="accent">{t("chan.f.willRelease")}</Badge>
  </div>
{:else}
  <Field label={label} hint={hint} optional={!required}>
    <Select value={name} onchange={pick} label={label} placeholder={t("chan.f.pickNone")}
      options={[
        { value: "", label: t("chan.f.pickNone") },
        ...secrets.map((secret) => ({ value: secret.name, label: secret.name, hint: secretKindLabel(secret.kind) })),
        { value: NEW, label: t("chan.f.createSecret") },
      ]} />
  </Field>
  {#if chosen}
    <div class="secret-state">
      <Badge tone={released ? "ok" : "accent"} dot>{released ? t("chan.f.released") : t("chan.f.willRelease")}</Badge>
      {#if mismatch}<Badge tone="warn">{t("chan.f.kindMismatch", { kind: secretKindLabel(chosen.kind), kinds: expectedText })}</Badge>{/if}
    </div>
  {/if}
{/if}
