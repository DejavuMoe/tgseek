<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Icon from "../../components/Icon.svelte";
  import { api, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { MarketplaceItem, PluginPreview, PluginView } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { pluginDesc, pluginName } from "../labels";
  import { installedToast } from "./meta";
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

  let reviewing = $state(false);

  // The review comes from the server: it compares the entry with what is installed right now.
  // A skill has no bundle or permissions to preview: it never reaches the plugin preview.
  async function loadPreview() {
    if (isSkill) return;
    error = "";
    reviewing = true;
    try {
      preview = (await api<{ preview: PluginPreview }>("marketplace/preview", "POST", { sourceId: item.sourceId, itemId: item.id })).preview;
    } catch (err) {
      error = errorText(err);
    } finally {
      reviewing = false;
    }
  }
  void loadPreview();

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
      toast(installedToast(preview?.action ?? (upgrade ? "upgrade" : "install"), pluginName(item), plugin.version ?? item.version));
      oninstalled(plugin);
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={upgrade ? t("install.titleUpgrade", { name: pluginName(item) }) : t("install.titleInstall", { name: pluginName(item) })}
  subtitle={item.id + " · " + t("install.sub", { version: upgrade ? "v" + item.installedVersion + " → v" + item.version : "v" + item.version, source: sourceName }) + (item.author ? t("install.subAuthor", { author: item.author }) : "")} {busy} {onclose}>
  <div class="form">
    {#if pluginDesc(item)}<p class="fg-2">{pluginDesc(item)}</p>{/if}
    {#if item.kind === "skill"}
      <dl class="kv plain">
        <dt>{t("install.skillName")}</dt><dd>{pluginName(item)}</dd>
        <dt>{t("install.skillSha")}</dt><dd><span class="mono break-anywhere">{item.skillSha256}</span></dd>
      </dl>
      <p class="fg-3">{t("install.skillNote")}</p>
    {:else if preview}
      <PermissionReview {preview} />
      {#if preview.requiresApproval && preview.compatible}
        <Checkbox bind:checked={approved} label={t("review.approve")} description={upgrade ? t("review.approveUpgrade") : t("review.approveNew")} />
      {/if}
    {:else if reviewing}
      <div class="skeleton"><span></span><span></span><span></span></div>
    {/if}
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </div>
  {#snippet footer()}
    <button class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    {#if !isSkill && !preview && !reviewing}
      <button class="btn primary" type="button" onclick={() => void loadPreview()}><Icon name="refresh" size={14} />{t("common.retry")}</button>
    {:else}
      <button class="btn primary" type="button" disabled={busy || !ready} onclick={install}>
        {busy ? (upgrade ? t("install.upgrading") : t("install.installing")) : upgrade ? t("install.upgradeTo", { v: item.version }) : t("install.confirm")}
      </button>
    {/if}
  {/snippet}
</Drawer>
