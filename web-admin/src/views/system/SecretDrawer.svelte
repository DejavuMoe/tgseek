<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import GithubPatGuide from "../../components/GithubPatGuide.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select from "../../components/Select.svelte";
  import { api, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import { codeList, list } from "../../lib/format";
  import { kindRefused, SECRET_KIND_IDS, SECRET_NAME_RE } from "../../lib/secrets";
  import type { ConsumerType, Playbook, Secret, SecretConsumer, SecretConsumers } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { secretKindLabel } from "../labels";

  let { secret, playbooks, catalog, live = [], onclose, onsaved }: {
    secret: Secret | null; playbooks: Playbook[];
    /** Live consumers and guidance from `GET /api/secrets/consumers`; null when it could not be loaded. */
    catalog: SecretConsumers | null;
    /** Channel instances and MCP servers the catalog does not list. */
    live?: SecretConsumer[];
    onclose: () => void; onsaved: () => void;
  } = $props();

  const HEADER_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
  const CUSTOM_RE = /^(channel|plugin|mcp|template|tool):[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
  const TYPES: ConsumerType[] = ["channel", "template", "plugin", "tool", "mcp"];
  const typeLabel = (type: ConsumerType) => t(type === "template" ? "vault.type.template" : type === "plugin" ? "vault.type.plugin" : type === "tool" ? "vault.type.tool" : type === "mcp" ? "vault.type.mcp" : "vault.type.channel");

  const editing = secret !== null;
  const known = $derived([...(catalog?.consumers ?? []), ...live]);
  const knownIds = $derived(new Set(known.map((consumer) => consumer.id)));
  /** Older rows store a bare template id; it grants exactly what `template:<id>` grants. */
  const normalize = (id: string) => (id === "*" || /^(?:template|plugin|tool|mcp|channel):/.test(id) ? id : "template:" + id);

  const groups = $derived(TYPES
    .map((type) => ({ type, items: known.filter((consumer) => consumer.type === type).sort((a, b) => Number(a.installed === false) - Number(b.installed === false)) }))
    .filter((group) => group.items.length));

  // What each consumer expects, so picking one can fill in the kind.
  const needs = $derived.by(() => {
    const map = new Map<string, { kind: string; label: string; hint: string }>();
    for (const playbook of playbooks) {
      const consumer = knownIds.has("template:" + playbook.id) ? "template:" + playbook.id : "plugin:" + playbook.pluginId;
      const first = playbook.secrets[0];
      if (first && !map.has(consumer)) map.set(consumer, first);
    }
    return map;
  });

  const initial = [...new Set((secret?.allowedConsumers ?? []).map(normalize))];
  const isListedKind = (kind: string) => kind !== "custom" && (SECRET_KIND_IDS as readonly string[]).includes(kind);

  let name = $state(secret?.name ?? "");
  let kindChoice = $state(secret ? (isListedKind(secret.kind) ? secret.kind : "custom") : "api_key");
  let customKind = $state(secret && !isListedKind(secret.kind) && secret.kind !== "custom" ? secret.kind : "");
  let kindTouched = $state(editing);
  let value = $state("");
  let description = $state(secret?.description ?? "");
  let headerHint = $state(secret?.headerHint ?? "");
  let allowed = $state<string[]>(initial);
  /** Saved or hand-added consumers nothing live answers to right now. */
  let extras = $state<string[]>(initial.filter((id) => !(catalog?.consumers ?? []).some((consumer) => consumer.id === id)));
  let custom = $state("");
  let customError = $state("");
  let busy = $state(false);
  let error = $state("");

  /** Saved consumers the service reports gone (normalized like `allowed`). */
  const goneIds = new Set((secret?.missingConsumers ?? []).map(normalize));
  const shownExtras = $derived(extras.filter((id) => !knownIds.has(id)));
  const kind = $derived(kindChoice === "custom" ? customKind.trim() || "custom" : kindChoice);
  const need = $derived(allowed.map((id) => needs.get(id)).find(Boolean));
  /** Chosen consumers that declare their secret kinds without this one: the vault will not release the secret to them. */
  const refusing = $derived(known.filter((consumer) => allowed.includes(consumer.id) && kindRefused(consumer, kind)));
  const kindOptions = $derived(SECRET_KIND_IDS.map((id) => ({ value: id as string, label: secretKindLabel(id) })));

  /** The form as one comparable value; the drawer asks before closing when it differs from the opening state. */
  const formState = () => JSON.stringify({ name, kindChoice, customKind, value, description, headerHint, allowed: [...allowed].sort() });
  const opened = formState();
  const dirty = $derived(formState() !== opened);

  /** "Reads: API key, Bearer token", or that it reads none. */
  function kindsText(kinds: string[]) {
    if (kinds.includes("*")) return t("vd.readsAny");
    return kinds.length ? t("vd.readsKinds", { kinds: codeList(kinds.map(secretKindLabel)) }) : t("vd.readsNone");
  }

  function setKind(next: string) {
    if (isListedKind(next)) { kindChoice = next; return; }
    kindChoice = "custom";
    customKind = next === "custom" ? "" : next;
  }

  function toggle(id: string, on: boolean) {
    allowed = on ? [...new Set([...allowed, id])] : allowed.filter((item) => item !== id);
    const wanted = on ? needs.get(id) : undefined;
    if (wanted && !kindTouched) setKind(wanted.kind);
  }

  function addCustom() {
    const id = custom.trim();
    if (!CUSTOM_RE.test(id)) { customError = t("vd.customInvalid"); return; }
    customError = "";
    custom = "";
    if (!knownIds.has(id) && !extras.includes(id)) extras = [...extras, id];
    toggle(id, true);
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    error = "";
    const cleanName = name.trim();
    const header = headerHint.trim();
    if (!SECRET_NAME_RE.test(cleanName)) { error = t("vd.errName"); return; }
    if (!editing && !value) { error = t("vd.errValue"); return; }
    if (header && !HEADER_RE.test(header)) { error = t("vd.errHeader"); return; }
    busy = true;
    try {
      await api("secrets", "POST", {
        name: cleanName, kind, allowedConsumers: allowed,
        description: description.trim() || null,
        headerHint: header || null,
        // Leaving the value out keeps the stored ciphertext; only the metadata changes.
        ...(value ? { value } : {}),
      });
      const replaced = value !== "";
      value = "";
      toast(editing ? (replaced ? t("vd.replaced", { name: cleanName }) : t("vd.updated", { name: cleanName })) : t("vd.saved", { name: cleanName }));
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer
  title={editing ? t("vd.editTitle") : t("vd.createTitle")}
  subtitle={editing ? t("vd.editSub", { name: secret?.name ?? "" }) : t("vd.createSub")}
  {dirty}
  {busy}
  {onclose}
>
  <!-- data-*-ignore: keeps password managers from filling the console login into the name and value. -->
  <form id="secret-form" class="form" onsubmit={save}>
    <div class="form-grid">
      <Field label={t("vd.name")} hint={t("vd.nameHint")}>
        {#if editing}
          <input class="input mono" value={name} readonly autocomplete="off" spellcheck="false" data-1p-ignore data-lpignore="true" data-bwignore />
        {:else}
          <!-- svelte-ignore a11y_autofocus -->
          <input class="input mono" bind:value={name} placeholder="github-ro-pat" autocomplete="off" spellcheck="false" data-1p-ignore data-lpignore="true" data-bwignore required autofocus />
        {/if}
      </Field>
      <Field label={t("vd.kind")} hint={t("vd.kindHint")}>
        <Select label={t("vd.kind")} options={kindOptions} value={kindChoice} onchange={(next) => { kindChoice = next; kindTouched = true; }} />
      </Field>
      {#if kindChoice === "custom"}
        <Field label={t("vd.customKind")} span optional hint={t("vd.customKindHint")}>
          <input class="input mono" bind:value={customKind} maxlength="128" placeholder="custom" autocomplete="off" spellcheck="false" oninput={() => (kindTouched = true)} />
        </Field>
      {/if}
    </div>

    {#if kind === "github_pat"}<GithubPatGuide guidance={catalog?.guidance.github_pat ?? null} />{/if}

    <!-- new-password, not off: browsers ignore off on password fields and would offer the saved console login. -->
    <Field label={need?.label ?? t("vd.value")} optional={editing} hint={editing ? t("vd.valueHintEdit") : (need?.hint ?? t("vd.valueHintNew"))}>
      {#if editing}
        <!-- svelte-ignore a11y_autofocus -->
        <input class="input mono" type="password" bind:value={value} maxlength="32000" autocomplete="new-password" data-1p-ignore data-lpignore="true" data-bwignore
          placeholder={t("vd.valuePlaceholderEdit")} autofocus />
      {:else}
        <input class="input mono" type="password" bind:value={value} maxlength="32000" autocomplete="new-password" data-1p-ignore data-lpignore="true" data-bwignore
          placeholder={t("vd.valuePlaceholderNew")} />
      {/if}
    </Field>

    <div class="form-grid">
      <Field label={t("vd.description")} span optional hint={t("vd.descriptionHint")}>
        <textarea class="textarea" rows="2" bind:value={description} maxlength="2000" placeholder={t("vd.descriptionPlaceholder")}></textarea>
      </Field>
      <Field label={t("vd.header")} span optional hint={t("vd.headerHint")}>
        <input class="input mono" bind:value={headerHint} maxlength="128" placeholder="Authorization" autocomplete="off" spellcheck="false" />
      </Field>
    </div>

    <div class="form-section">
      <span class="form-section-title">{t("vd.who")}</span>
      <span class="field-hint">{t("vd.whoHint")}</span>
      {#each groups as group (group.type)}
        <Field label={typeLabel(group.type)} group>
          <div class="check-list">
            {#each group.items as consumer (consumer.id)}
              {@const suggested = consumer.installed === false}
              <Checkbox checked={allowed.includes(consumer.id)} onchange={(on) => toggle(consumer.id, on)} label={consumer.label}
                title={suggested ? t("vd.notInstalledTip") : undefined}
                description={needs.has(consumer.id) ? t("vd.needsKind", { kind: secretKindLabel(needs.get(consumer.id)?.kind ?? "") })
                  : consumer.kinds ? kindsText(consumer.kinds) : suggested ? t("vd.notInstalled") : ""} meta={consumer.id} metaMono>
                {consumer.label}{#if suggested}<span class="consumer-tag"><Badge outline>{t("vd.market")}</Badge></span>{/if}
              </Checkbox>
            {/each}
          </div>
        </Field>
      {/each}
      {#if shownExtras.length}
        <Field label={t("vd.others")} group hint={t("vd.othersHint")}>
          <div class="check-list">
            {#each shownExtras as id (id)}
              <Checkbox checked={allowed.includes(id)} onchange={(on) => toggle(id, on)}
                label={id === "*" ? t("vault.allTemplates") : id.slice(id.indexOf(":") + 1)}
                description={goneIds.has(id) ? t("vault.goneTip") : ""} meta={id} metaMono />
            {/each}
          </div>
        </Field>
      {/if}
      {#if !groups.length && !shownExtras.length}<Notice>{t("vd.noConsumers")}</Notice>{/if}
      <Field label={t("vd.custom")} optional hint={t("vd.customHint")} error={customError} group>
        <div class="row">
          <input class="input mono grow" bind:value={custom} aria-label={t("vd.custom")} placeholder={t("vd.customPlaceholder")} autocomplete="off" spellcheck="false"
            oninput={() => (customError = "")}
            onkeydown={(event) => { if (event.key === "Enter") { event.preventDefault(); addCustom(); } }} />
          <button class="btn" type="button" onclick={addCustom}>{t("vd.customAdd")}</button>
        </div>
      </Field>
      {#if refusing.length}
        <Notice tone="warn">
          <span><strong>{t("vd.kindRefusedTitle", { kind: secretKindLabel(kind) })}</strong>
            {t("vd.kindRefusedBody", { names: list(refusing.map((consumer) => consumer.label + " (" + kindsText(consumer.kinds ?? []) + ")")) })}</span>
        </Notice>
      {/if}
      {#if !allowed.length}<Notice><span><strong>{t("vd.unassignedTitle")}</strong> {t("vd.unassignedBody")}</span></Notice>{/if}
    </div>

    {#if secret?.bindings?.length}
      <div class="form-section">
        <span class="form-section-title">{t("vd.bindingsTitle")}</span>
        <span class="field-hint">{t("vd.bindingsHint")}</span>
        <div class="picker">
          {#each secret.bindings as binding, index (index)}
            <div class="picker-item">
              <span class="mono truncate">{binding.consumer}</span>
              <span class="mono fg-2 grow truncate">{binding.origin}</span>
              {#if binding.header}<span class="mono fg-2">{binding.header}</span>{/if}
            </div>
          {/each}
        </div>
      </div>
    {/if}

    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="secret-form" disabled={busy || (!editing && !value)}>
      {busy ? t("common.saving") : editing ? (value ? t("vd.saveReplace") : t("vd.saveEdit")) : t("vd.saveNew")}
    </button>
  {/snippet}
</Drawer>
