<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import FilePicker from "../../components/FilePicker.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import { api, errorText, upload } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import { mayInstallPackage, packageBusy, packageInput, packageReducer, type PackageEvent, type PackageFlow } from "../../lib/install-flow";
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
  /** The input is incomplete or too large: said before anything is sent. */
  let formError = $state("");
  // SM-36: the review, its approval and the install are one flow bound to the inputs that were reviewed.
  let flow = $state<PackageFlow>(packageInput);
  const send = (event: PackageEvent) => { flow = packageReducer(flow, event); };

  /** The inputs as a key: an install is allowed only while it equals the key the review ran with. */
  const inputsKey = $derived(mode === "file"
    ? ["file", manifestFile?.name, manifestFile?.size, manifestFile?.lastModified, bundleFile?.name, bundleFile?.size, bundleFile?.lastModified].join("\u0000")
    : ["url", manifestUrl.trim(), bundleUrl.trim()].join("\u0000"));

  const busy = $derived(packageBusy(flow));
  const preview = $derived<PluginPreview | null>(flow.s === "reviewed" || flow.s === "installing" || flow.s === "failed" ? flow.preview : null);
  const approved = $derived(flow.s === "reviewed" ? flow.approved : flow.s === "installing");
  const error = $derived(formError || (flow.s === "failed" ? flow.message : ""));
  const ready = $derived(mayInstallPackage(flow, inputsKey));
  /** Picked files or typed links would be lost on close. */
  const dirty = $derived(mode === "file" ? Boolean(manifestFile || bundleFile) : Boolean(manifestUrl.trim() || bundleUrl.trim()));

  /** Any change to the inputs makes the last review stale (ignored while a request is on the way). */
  function reset() {
    formError = "";
    send({ type: "inputsChanged" });
  }

  function validUrl(value: string): boolean {
    try {
      const target = new URL(value);
      return target.protocol === "https:" && !target.username && !target.password && !target.hash;
    } catch {
      return false;
    }
  }

  function form(): FormData | null {
    if (!manifestFile || !bundleFile) { formError = t("pkg.needBoth"); return null; }
    if (manifestFile.size > MAX_MANIFEST_BYTES) { formError = t("pkg.manifestBig"); return null; }
    if (bundleFile.size > MAX_BUNDLE_BYTES) { formError = t("pkg.bundleBig"); return null; }
    const data = new FormData();
    data.set("manifest", manifestFile, "manifest.json");
    data.set("bundle", bundleFile, "plugin.mjs");
    return data;
  }

  function urls(): { manifestUrl: string; bundleUrl: string } | null {
    const pair = { manifestUrl: manifestUrl.trim(), bundleUrl: bundleUrl.trim() };
    if (!validUrl(pair.manifestUrl) || !validUrl(pair.bundleUrl)) { formError = t("pkg.needUrls"); return null; }
    return pair;
  }

  async function review() {
    if (busy) return;
    formError = "";
    const key = inputsKey;
    const data = mode === "file" ? form() : null;
    const pair = mode === "url" ? urls() : null;
    if (!data && !pair) return;
    send({ type: "review", inputsKey: key });
    try {
      const next = data
        ? (await upload<{ preview: PluginPreview }>("plugins/upload?preview=1", data)).preview
        : (await api<{ preview: PluginPreview }>("plugins/preview", "POST", pair)).preview;
      send({ type: "reviewed", inputsKey: key, preview: next });
    } catch (err) {
      send({ type: "reviewFailed", inputsKey: key, message: errorText(err) });
    }
    // The inputs moved while the review ran: what was reviewed is not what is picked now.
    if (key !== inputsKey) send({ type: "inputsChanged" });
  }

  async function install() {
    if (flow.s !== "reviewed" || !mayInstallPackage(flow, inputsKey)) return;
    const reviewed = flow.preview;
    formError = "";
    send({ type: "install", inputsKey });
    // The reviewed digest travels with the request: other bytes than the reviewed ones are refused.
    const approval = reviewed.requiresApproval ? { approved: true, permissionsHash: reviewed.permissionsHash } : {};
    try {
      let plugin: PluginView;
      if (mode === "file") {
        const data = form();
        if (!data) { send({ type: "installFailed", message: formError }); return; }
        if (reviewed.sha256) data.set("bundleSha256", reviewed.sha256);
        if (reviewed.requiresApproval) {
          data.set("approved", "true");
          data.set("permissionsHash", reviewed.permissionsHash);
        }
        plugin = (await upload<{ plugin: PluginView }>("plugins/upload", data)).plugin;
      } else {
        const pair = urls();
        if (!pair) { send({ type: "installFailed", message: formError }); return; }
        plugin = (await api<{ plugin: PluginView }>("plugins/install", "POST", { ...pair, bundleSha256: reviewed.sha256, ...approval })).plugin;
      }
      toast(installedToast(reviewed.action, pluginName(plugin), plugin.version ?? reviewed.version));
      oninstalled(plugin);
    } catch (err) {
      send({ type: "installFailed", message: errorText(err) });
    }
  }
</script>

<Drawer title={t("pkg.title")} subtitle={t("pkg.sub")} {dirty} {busy} {onclose}>
  <div class="form">
    <Field label={t("pkg.source")} group>
      <Segmented label={t("pkg.source")} value={mode} onchange={(next) => { if (busy || next === mode) return; mode = next; reset(); }}
        options={[{ value: "file", label: t("pkg.modeFile") }, { value: "url", label: t("pkg.modeUrl") }]} />
    </Field>

    {#if mode === "file"}
      <Field label={t("pkg.manifest")} group hint={t("pkg.manifestHint")}>
        <FilePicker bind:file={manifestFile} accept=".json,application/json" label={t("pkg.manifestPick")} hint={t("pkg.manifestSize")} onpick={reset} onclear={reset} disabled={busy} />
      </Field>
      <Field label={t("pkg.bundle")} group hint={t("pkg.bundleHint")}>
        <FilePicker bind:file={bundleFile} accept=".mjs,.js,text/javascript" label={t("pkg.bundlePick")} hint={t("pkg.bundleSize")} onpick={reset} onclear={reset} disabled={busy} />
      </Field>
    {:else}
      <Field label={t("pkg.manifestUrl")} hint={t("pkg.manifestUrlHint")}>
        <input class="input mono" type="url" bind:value={manifestUrl} oninput={reset} readonly={busy} placeholder="https://…/plugin.json" autocomplete="off" spellcheck="false" />
      </Field>
      <Field label={t("pkg.bundleUrl")} hint={t("pkg.bundleUrlHint")}>
        <input class="input mono" type="url" bind:value={bundleUrl} oninput={reset} readonly={busy} placeholder="https://…/plugin.mjs" autocomplete="off" spellcheck="false" />
      </Field>
    {/if}

    {#if preview}
      <PermissionReview {preview} />
      {#if preview.requiresApproval && preview.compatible}
        <Checkbox checked={approved} disabled={flow.s !== "reviewed"} onchange={(on) => send({ type: "approve", approved: on })} label={t("review.approve")} description={t("review.approveBoth")} />
      {/if}
    {/if}
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </div>
  {#snippet footer()}
    <button class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    {#if flow.s === "reviewed" || flow.s === "installing"}
      <button class="btn primary" type="button" disabled={busy || !ready} onclick={install}>{busy ? t("install.installing") : t("install.confirm")}</button>
    {:else}
      <button class="btn primary" type="button" disabled={busy} onclick={review}>{busy ? t("pkg.reading") : t("pkg.review")}</button>
    {/if}
  {/snippet}
</Drawer>
