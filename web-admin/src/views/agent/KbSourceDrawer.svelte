<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import ConfigEditor from "../../components/ConfigEditor.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Empty from "../../components/Empty.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select from "../../components/Select.svelte";
  import { errorText, kbSourcesApi } from "../../lib/api";
  import { minutes } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Chat, KbImporterView, KbSourceLimits, KbSourceView } from "../../lib/types";
  import { navigateSafely, toast } from "../../lib/ui.svelte";
  import { kbImporterDescription, kbImporterName } from "../labels";
  import { chatName } from "./scopes";

  /**
   * Adds a knowledge-base source, or edits one (`source`). Where it lands (collection and folder) and which importer
   * fills it are fixed once it exists; its name, settings and schedule can change.
   * `scope`: the collection open on the page, the default for a new source.
   */
  let { source = null, importers, limits, chats, scope, onclose, onsaved }: {
    source?: KbSourceView | null; importers: KbImporterView[]; limits: KbSourceLimits; chats: Chat[]; scope: string;
    onclose: () => void; onsaved: (source: KbSourceView) => void;
  } = $props();

  /** `KB_SOURCE_FOLDER_RE` in src/kb/sync.ts. */
  const FOLDER_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
  const PRESETS = [15, 30, 60, 180, 360, 720, 1440, 10080];
  const NAME_MAX = 80;

  const editing = source !== null;
  const keyOf = (importer: Pick<KbImporterView, "pluginId" | "id">) => importer.pluginId + "/" + importer.id;
  let importerKey = $state(source ? source.pluginId + "/" + source.importerId : importers.length === 1 ? keyOf(importers[0]!) : "");
  let name = $state(source?.name ?? "");
  let collection = $state(source?.scopeKey ?? (scope === "global" || chats.some((chat) => chat.scopeKey === scope) ? scope : "global"));
  let folder = $state(source?.folder ?? "");
  /** The folder follows the name until the operator types one. */
  let folderTouched = $state(editing);
  let interval = $state(source?.intervalMinutes ?? limits.defaultIntervalMinutes);
  let enabled = $state(source?.enabled ?? true);
  let config = $state<Record<string, unknown>>({ ...(source?.config ?? {}) });
  let configValid = $state(true);
  let submitted = $state(false);
  let busy = $state(false);
  let error = $state("");
  const initial = JSON.stringify({ name, interval, enabled, config });

  const importer = $derived(importers.find((item) => keyOf(item) === importerKey) ?? null);
  const importerOptions = $derived(importers.map((item) => ({ value: keyOf(item), label: kbImporterName(item), hint: kbImporterDescription(item) || keyOf(item) })));
  const collectionOptions = $derived([
    { value: "global", label: t("kb.global"), hint: t("kbsrc.f.globalHint") },
    ...chats.filter((chat) => chat.isMember || chat.scopeKey === collection).map((chat) => ({ value: chat.scopeKey, label: chatName(chat), hint: chat.scopeKey })),
  ]);
  const intervalOptions = $derived(
    [...new Set([...PRESETS, interval])]
      .filter((n) => n >= limits.minIntervalMinutes && n <= limits.maxIntervalMinutes)
      .sort((a, b) => a - b)
      .map((n) => ({ value: n, label: t("kbsrc.every", { span: minutes(n) }) })),
  );

  /** A folder name from the source name: lower-case letters, digits and dashes. */
  const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "");
  $effect(() => {
    if (!folderTouched) folder = slug(name) || (importer ? slug(importer.id) : "");
  });

  const dirty = $derived(editing
    ? JSON.stringify({ name, interval, enabled, config }) !== initial
    : Boolean(importerKey || name.trim() || folder || Object.keys(config).length));
  const importerError = $derived(submitted && !importer && !editing ? t("kbsrc.f.importerRequired") : "");
  const nameError = $derived(submitted && !name.trim() ? t("kbsrc.f.nameRequired") : "");
  const folderError = $derived(editing ? "" : folder && !FOLDER_RE.test(folder) ? t("kbsrc.f.folderInvalid") : submitted && !folder ? t("kbsrc.f.folderRequired") : "");
  const invalid = $derived(Boolean(importerError || nameError || folderError || !configValid));

  async function save(event: SubmitEvent) {
    event.preventDefault();
    submitted = true;
    if (busy || invalid || !name.trim() || (!editing && (!importer || !folder))) return;
    busy = true;
    error = "";
    try {
      const saved = editing && source
        // The settings are checked by the importer: while its plugin is not running they are left as they are.
        ? (await kbSourcesApi.update(source.id, { name: name.trim(), intervalMinutes: interval, enabled, ...(importer ? { config } : {}) })).source
        : (await kbSourcesApi.create({
          pluginId: importer!.pluginId, importerId: importer!.id, name: name.trim(), scopeKey: collection, folder, config, intervalMinutes: interval, enabled,
        })).source;
      toast(t(editing ? "kbsrc.saved" : "kbsrc.created", { name: saved.name }));
      onsaved(saved);
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }

  const collectionName = $derived(collection === "global" ? t("kb.global") : (() => {
    const chat = chats.find((item) => item.scopeKey === collection);
    return chat ? chatName(chat) : collection;
  })());
</script>

<Drawer title={editing ? t("kbsrc.editTitle", { name: source?.name ?? "" }) : t("kbsrc.addTitle")} subtitle={t("kbsrc.drawerSub")} wide {dirty} {busy} {onclose}>
  {#if !editing && importers.length === 0}
    <div class="card">
      <Empty icon="plug" title={t("kbsrc.noImporters")} hint={t("kbsrc.noImportersHint")}>
        {#snippet action()}<button class="btn" type="button" onclick={() => void navigateSafely("extensions", "market")}><Icon name="store" size={14} />{t("kbsrc.browse")}</button>{/snippet}
      </Empty>
    </div>
  {:else}
    <form id="kb-source-form" class="form" onsubmit={save} novalidate>
      {#if editing && source && !source.available}<Notice tone="warn"><span>{t("kbsrc.unavailableEdit")}</span></Notice>{/if}
      <div class="form-grid">
        <Field label={t("kbsrc.f.importer")} error={importerError} hint={importer ? kbImporterDescription(importer) : ""}>
          {#if editing && source}
            <input class="input" value={importer ? kbImporterName(importer) : source.pluginId + "/" + source.importerId} readonly />
          {:else}
            <Select label={t("kbsrc.f.importer")} options={importerOptions} bind:value={importerKey} placeholder={t("kbsrc.f.importerPick")} disabled={busy}
              onchange={() => (config = {})} />
          {/if}
        </Field>
        <Field label={t("kbsrc.f.name")} error={nameError}>
          <input class="input" bind:value={name} maxlength={NAME_MAX} placeholder={t("kbsrc.f.namePh")} readonly={busy} autocomplete="off" aria-invalid={Boolean(nameError)} />
        </Field>
        <Field label={t("kbsrc.f.collection")} hint={editing ? t("kbsrc.f.fixed") : t("kbsrc.f.collectionHint")}>
          {#if editing}
            <input class="input" value={collectionName} readonly />
          {:else}
            <Select label={t("kbsrc.f.collection")} options={collectionOptions} bind:value={collection} disabled={busy} />
          {/if}
        </Field>
        <Field label={t("kbsrc.f.folder")} hint={editing ? t("kbsrc.f.fixed") : t("kbsrc.f.folderHint", { path: "sources/" + (folder || "…") + "/" })} error={folderError}>
          <input class="input mono" bind:value={folder} maxlength="48" placeholder="handbook" readonly={editing || busy} autocomplete="off" spellcheck="false"
            aria-invalid={Boolean(folderError)} oninput={() => (folderTouched = true)} />
        </Field>
        <Field label={t("kbsrc.f.interval")} hint={t("kbsrc.f.intervalHint")}>
          <Select label={t("kbsrc.f.interval")} options={intervalOptions} bind:value={interval} disabled={busy} />
        </Field>
      </div>
      <Checkbox bind:checked={enabled} disabled={busy} label={t("kbsrc.f.enabled")} description={t("kbsrc.f.enabledHint")} />
      {#if importer}
        <div class="form-section">
          <h3 class="form-section-title">{t("kbsrc.f.settings", { name: kbImporterName(importer) })}</h3>
          {#key importerKey}
            <ConfigEditor schema={importer.schema} bind:value={config} bind:valid={configValid} label={t("kbsrc.f.settings", { name: kbImporterName(importer) })} />
          {/key}
        </div>
      {/if}
      {#if error}<p class="form-error" role="alert">{error}</p>{/if}
    </form>
  {/if}
  {#snippet footer()}
    <button class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    {#if editing || importers.length}
      <button class="btn primary" type="submit" form="kb-source-form" disabled={busy || !configValid}>{busy ? t("common.saving") : editing ? t("common.save") : t("kbsrc.create")}</button>
    {/if}
  {/snippet}
</Drawer>
