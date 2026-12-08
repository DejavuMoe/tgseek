<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import { api, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { MarketplaceItem, PluginPreview, PluginView } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import PermissionReview from "./PermissionReview.svelte";

  let { item, sourceName, onclose, oninstalled }: {
    item: MarketplaceItem; sourceName: string; onclose: () => void; oninstalled: (plugin: PluginView) => void;
  } = $props();

  const upgrade = item.installedVersion !== null;
  const isSkill = item.kind === "skill";
  let preview = $state<PluginPreview | null>(null);
  let approved = $state(false);
  let busy = $state(false);
  let error = $state("");

  // The review comes from the server: it compares the entry with what is installed right now.
  // A skill has no bundle or permissions to preview: it never reaches the plugin preview.
  if (!isSkill) {
    api<{ preview: PluginPreview }>("marketplace/preview", "POST", { sourceId: item.sourceId, itemId: item.id })
      .then((result) => { preview = result.preview; })
      .catch((err) => { error = errorText(err); });
  }

  const ready = $derived(isSkill ? item.compatible : Boolean(preview && preview.compatible && preview.action !== "current" && (!preview.requiresApproval || approved)));

  async function install() {
    if (!isSkill && !preview) return;
    error = "";
    busy = true;
    try {
      const { plugin } = await api<{ plugin: PluginView }>("marketplace/install", "POST", {
        sourceId: item.sourceId, itemId: item.id,
        ...(preview?.requiresApproval ? { approved: true, permissionsHash: preview.permissionsHash } : {}),
      });
      const v = plugin.version ?? item.version;
      toast(upgrade ? t("install.doneUpgrade", { name: item.name, v }) : t("install.doneInstall", { name: item.name, v }));
      oninstalled(plugin);
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={upgrade ? t("install.titleUpgrade", { name: item.name }) : t("install.titleInstall", { name: item.name })}
  subtitle={t("install.sub", { version: upgrade ? "v" + item.installedVersion + " → v" + item.version : "v" + item.version, source: sourceName }) + (item.author ? t("install.subAuthor", { author: item.author }) : "")} {onclose}>
  <div class="form">
    {#if item.description}<p class="fg-2">{item.description}</p>{/if}
    {#if item.kind === "skill"}
      <dl class="kv plain">
        <dt>{t("install.skillName")}</dt><dd>{item.name}</dd>
        <dt>{t("install.skillSha")}</dt><dd><span class="mono truncate" title={item.skillSha256}>{item.skillSha256}</span></dd>
      </dl>
      <p class="fg-3">{t("install.skillNote")}</p>
    {:else if preview}
      <PermissionReview {preview} />
      {#if preview.requiresApproval && preview.compatible}
        <Checkbox bind:checked={approved} label={t("review.approve")} description={upgrade ? t("review.approveUpgrade") : t("review.approveNew")} />
      {/if}
    {:else if !error}
      <div class="skeleton"><span></span><span></span><span></span></div>
    {/if}
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </div>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="button" disabled={busy || !ready} onclick={install}>
      {busy ? (upgrade ? t("install.upgrading") : t("install.installing")) : upgrade ? t("install.upgradeTo", { v: item.version }) : t("install.confirm")}
    </button>
  {/snippet}
</Drawer>
