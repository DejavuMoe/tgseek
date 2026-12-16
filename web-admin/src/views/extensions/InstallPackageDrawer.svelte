<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import FilePicker from "../../components/FilePicker.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import { api, errorText, upload } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { PluginPreview, PluginView } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { pluginName } from "../labels";
  import { installedToast } from "./meta";
  import PermissionReview from "./PermissionReview.svelte";

  type Mode = "file" | "url";

  /** Installs a plugin the operator brings along: two uploaded files, or two HTTPS URLs. Always reviewed first. */
  let { onclose, oninstalled }: { onclose: () => void; oninstalled: (plugin: PluginView) => void } = $props();

  const MAX_MANIFEST_BYTES = 256 * 1024;
  const MAX_BUNDLE_BYTES = 8 * 1024 * 1024;

  let mode = $state<Mode>("file");
  let manifestFile = $state<File | null>(null);
  let bundleFile = $state<File | null>(null);
  let manifestUrl = $state("");
  let bundleUrl = $state("");
  let preview = $state<PluginPreview | null>(null);
  let approved = $state(false);
  let busy = $state(false);
  let error = $state("");

  const ready = $derived(Boolean(preview && preview.compatible && preview.action !== "current" && (!preview.requiresApproval || approved)));
  /** Picked files or typed links would be lost on close. */
  const dirty = $derived(mode === "file" ? Boolean(manifestFile || bundleFile) : Boolean(manifestUrl.trim() || bundleUrl.trim()));

  /** Any change to the inputs makes the last review stale. */
  function reset() { preview = null; approved = false; error = ""; }

  function validUrl(value: string): boolean {
    try {
      const target = new URL(value);
      return target.protocol === "https:" && !target.username && !target.password && !target.hash;
    } catch {
      return false;
    }
  }

  function form(): FormData | null {
    if (!manifestFile || !bundleFile) { error = t("pkg.needBoth"); return null; }
    if (manifestFile.size > MAX_MANIFEST_BYTES) { error = t("pkg.manifestBig"); return null; }
    if (bundleFile.size > MAX_BUNDLE_BYTES) { error = t("pkg.bundleBig"); return null; }
    const data = new FormData();
    data.set("manifest", manifestFile, "manifest.json");
    data.set("bundle", bundleFile, "plugin.mjs");
    return data;
  }

  function urls(): { manifestUrl: string; bundleUrl: string } | null {
    const pair = { manifestUrl: manifestUrl.trim(), bundleUrl: bundleUrl.trim() };
    if (!validUrl(pair.manifestUrl) || !validUrl(pair.bundleUrl)) { error = t("pkg.needUrls"); return null; }
    return pair;
  }

  async function review() {
    reset();
    busy = true;
    try {
      if (mode === "file") {
        const data = form();
        if (data) preview = (await upload<{ preview: PluginPreview }>("plugins/upload?preview=1", data)).preview;
      } else {
        const pair = urls();
        if (pair) preview = (await api<{ preview: PluginPreview }>("plugins/preview", "POST", pair)).preview;
      }
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }

  async function install() {
    if (!preview) return;
    error = "";
    busy = true;
    // The reviewed digest travels with the request: other bytes than the reviewed ones are refused.
    const approval = preview.requiresApproval ? { approved: true, permissionsHash: preview.permissionsHash } : {};
    try {
      let plugin: PluginView;
      if (mode === "file") {
        const data = form();
        if (!data) return;
        if (preview.sha256) data.set("bundleSha256", preview.sha256);
        if (preview.requiresApproval) {
          data.set("approved", "true");
          data.set("permissionsHash", preview.permissionsHash);
        }
        plugin = (await upload<{ plugin: PluginView }>("plugins/upload", data)).plugin;
      } else {
        const pair = urls();
        if (!pair) return;
        plugin = (await api<{ plugin: PluginView }>("plugins/install", "POST", { ...pair, bundleSha256: preview.sha256, ...approval })).plugin;
      }
      toast(installedToast(preview.action, pluginName(plugin), plugin.version ?? preview.version));
      oninstalled(plugin);
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={t("pkg.title")} subtitle={t("pkg.sub")} {dirty} {busy} {onclose}>
  <div class="form">
    <Field label={t("pkg.source")} group>
      <Segmented label={t("pkg.source")} value={mode} onchange={(next) => { mode = next; reset(); }}
        options={[{ value: "file", label: t("pkg.modeFile") }, { value: "url", label: t("pkg.modeUrl") }]} />
    </Field>

    {#if mode === "file"}
      <Field label={t("pkg.manifest")} group hint={t("pkg.manifestHint")}>
        <FilePicker bind:file={manifestFile} accept=".json,application/json" label={t("pkg.manifestPick")} hint={t("pkg.manifestSize")} onpick={reset} onclear={reset} />
      </Field>
      <Field label={t("pkg.bundle")} group hint={t("pkg.bundleHint")}>
        <FilePicker bind:file={bundleFile} accept=".mjs,.js,text/javascript" label={t("pkg.bundlePick")} hint={t("pkg.bundleSize")} onpick={reset} onclear={reset} />
      </Field>
    {:else}
      <Field label={t("pkg.manifestUrl")} hint={t("pkg.manifestUrlHint")}>
        <input class="input mono" type="url" bind:value={manifestUrl} oninput={reset} placeholder="https://…/plugin.json" autocomplete="off" spellcheck="false" />
      </Field>
      <Field label={t("pkg.bundleUrl")} hint={t("pkg.bundleUrlHint")}>
        <input class="input mono" type="url" bind:value={bundleUrl} oninput={reset} placeholder="https://…/plugin.mjs" autocomplete="off" spellcheck="false" />
      </Field>
    {/if}

    {#if preview}
      <PermissionReview {preview} />
      {#if preview.requiresApproval && preview.compatible}
        <Checkbox bind:checked={approved} label={t("review.approve")} description={t("review.approveBoth")} />
      {/if}
    {/if}
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </div>
  {#snippet footer()}
    <button class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    {#if preview}
      <button class="btn primary" type="button" disabled={busy || !ready} onclick={install}>{busy ? t("install.installing") : t("install.confirm")}</button>
    {:else}
      <button class="btn primary" type="button" disabled={busy} onclick={review}>{busy ? t("pkg.reading") : t("pkg.review")}</button>
    {/if}
  {/snippet}
</Drawer>
