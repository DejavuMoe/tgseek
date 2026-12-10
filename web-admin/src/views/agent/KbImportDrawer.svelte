<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import FilePicker from "../../components/FilePicker.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import { kbApi } from "../../lib/api";
  import { size } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { startImport } from "./kb-imports.svelte";

  /**
   * Adds a file or a web page to a knowledge base. The import itself runs in the background (`startImport`):
   * the drawer closes as soon as it starts, so a slow PDF never blocks the page.
   * `existing`: paths already in the knowledge base, to say when "Save as" replaces one.
   */
  let { scope, scopeLabel, existing = [], onclose, onstarted }: {
    scope: string; scopeLabel: string; existing?: string[]; onclose: () => void; onstarted: () => void;
  } = $props();

  /** `KB_IMPORT_MAX_BYTES` in src/kb/import.ts. */
  const MAX_BYTES = 8 * 1024 * 1024;
  const ACCEPT = ".md,.markdown,.txt,.text,.log,.html,.htm,.xhtml,.csv,.tsv,.json,.jsonl,.ndjson,.docx,.pdf";

  let kind = $state<"file" | "url">("file");
  let file = $state<File | null>(null);
  let url = $state("");
  let path = $state("");
  let submitted = $state(false);

  const dirty = $derived(file !== null || url.trim() !== "" || path.trim() !== "");
  const isPdf = $derived(kind === "file" && file !== null && (file.name.toLowerCase().endsWith(".pdf") || file.type === "application/pdf"));
  const fileError = $derived(kind !== "file" ? "" : file && file.size > MAX_BYTES ? t("kbi.tooBig") : submitted && !file ? t("kbi.fileRequired") : file && file.size === 0 ? t("err.kbEmpty") : "");
  const urlError = $derived.by(() => {
    if (kind !== "url") return "";
    const value = url.trim();
    if (!value) return submitted ? t("kbi.urlInvalid") : "";
    try {
      const parsed = new URL(value);
      return parsed.protocol === "http:" || parsed.protocol === "https:" ? "" : t("kbi.urlInvalid");
    } catch {
      return t("kbi.urlInvalid");
    }
  });
  /** Same rule as the note editor; the service checks again. */
  const pathError = $derived.by(() => {
    const value = path.trim();
    if (!value) return "";
    if (!value.endsWith(".md")) return t("kb.pathMd");
    if (value.split("/").some((part) => part === "" || part === "." || part === "..")) return t("kb.invalidPath");
    return "";
  });
  const replaces = $derived(path.trim() !== "" && !pathError && existing.some((item) => item.toLowerCase() === path.trim().toLowerCase()));
  const invalid = $derived(Boolean(fileError || urlError || pathError));

  function submit(event: SubmitEvent) {
    event.preventDefault();
    submitted = true;
    if (invalid || (kind === "file" ? !file : !url.trim())) return;
    const target = path.trim() || undefined;
    if (kind === "file" && file) {
      const picked = file;
      startImport(scope, picked.name, isPdf, () => kbApi.importFile(scope, picked, target));
    } else {
      const address = url.trim();
      startImport(scope, address, false, () => kbApi.importUrl(scope, address, target));
    }
    onstarted();
  }
</script>

<Drawer title={t("kbi.title")} subtitle={scopeLabel} {dirty} {onclose}>
  <form id="kb-import-form" class="form" onsubmit={submit} novalidate>
    <Field label={t("kbi.kind")} group>
      <Segmented label={t("kbi.kind")} value={kind} onchange={(next) => { kind = next; submitted = false; }}
        options={[{ value: "file", label: t("kbi.file") }, { value: "url", label: t("kbi.url") }]} />
    </Field>
    {#if kind === "file"}
      <Field label={t("kbi.file")} group hint={t("kbi.fileHint")} error={fileError}>
        <FilePicker bind:file accept={ACCEPT} label={t("kbi.pick")} hint={t("kbi.pickHint", { max: size(MAX_BYTES) })} />
      </Field>
      {#if isPdf}<p class="field-hint">{t("kbi.pdfNote")}</p>{/if}
    {:else}
      <Field label={t("kbi.urlLabel")} hint={t("kbi.urlHint")} error={urlError}>
        <input class="input mono" type="url" bind:value={url} placeholder="https://example.com/guide" autocomplete="off" spellcheck="false" aria-invalid={Boolean(urlError)} />
      </Field>
    {/if}
    <Field label={t("kbi.path")} optional hint={replaces ? t("kbi.replacesHint") : t("kbi.pathHint")} error={pathError}>
      <input class="input mono" bind:value={path} placeholder="guides/refunds.md" maxlength="512" autocomplete="off" spellcheck="false" aria-invalid={Boolean(pathError)} />
    </Field>
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="kb-import-form" disabled={invalid}>{t("kbi.start")}</button>
  {/snippet}
</Drawer>
