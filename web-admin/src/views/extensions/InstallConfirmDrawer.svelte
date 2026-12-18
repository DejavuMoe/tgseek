<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Icon from "../../components/Icon.svelte";
  import { api, errorText } from "../../lib/api";
  import { joinList } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { installReducer, mayInstall, previewing, type InstallEvent, type InstallFlow } from "../../lib/install-flow";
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

  // A plugin goes through the review (SM-35): previewing, review with the approval, installing, or failed.
  let flow = $state<InstallFlow>(previewing);
  const send = (event: InstallEvent) => { flow = installReducer(flow, event); };
  // A skill grants nothing and has no bundle or permissions to preview: it installs with one click.
  let skillOp = $state<{ s: "idle" } | { s: "installing" } | { s: "failed"; message: string }>({ s: "idle" });

  const preview = $derived<PluginPreview | null>(flow.s === "previewing" ? null : flow.preview);
  const approved = $derived(flow.s === "review" ? flow.approved : flow.s === "installing");
  const reviewing = $derived(!isSkill && flow.s === "previewing");
  const busy = $derived(flow.s === "installing" || skillOp.s === "installing");
  const error = $derived(flow.s === "failed" ? flow.message : skillOp.s === "failed" ? skillOp.message : "");

  // The review comes from the server: it compares the entry with what is installed right now.
  async function loadPreview() {
    if (isSkill) return;
    try {
      const next = (await api<{ preview: PluginPreview }>("marketplace/preview", "POST", { sourceId: item.sourceId, itemId: item.id })).preview;
      send({ type: "previewed", preview: next });
    } catch (err) {
      send({ type: "failed", message: errorText(err) });
    }
  }
  void loadPreview();

  /** A failed preview asks again; a failed install returns to the review, where the approval is asked again. */
  function retry() {
    const hadPreview = flow.s === "failed" && flow.preview !== null;
    send({ type: "retry" });
    if (!hadPreview) void loadPreview();
  }

  const ready = $derived(isSkill ? item.compatible : mayInstall(flow) && preview?.action !== "current");

  async function install() {
    if (isSkill) {
      if (!item.compatible || skillOp.s === "installing") return;
      skillOp = { s: "installing" };
      try {
        const { plugin } = await api<{ plugin: PluginView }>("marketplace/install", "POST", { sourceId: item.sourceId, itemId: item.id });
        toast(installedToast(upgrade ? "upgrade" : "install", pluginName(item), plugin.version ?? item.version));
        oninstalled(plugin);
      } catch (err) {
        skillOp = { s: "failed", message: errorText(err) };
      }
      return;
    }
    if (flow.s !== "review" || !ready) return;
    const reviewed = flow.preview;
    send({ type: "install" });
    try {
      const { plugin } = await api<{ plugin: PluginView }>("marketplace/install", "POST", {
        sourceId: item.sourceId, itemId: item.id,
        ...(reviewed.requiresApproval ? { approved: true, permissionsHash: reviewed.permissionsHash } : {}),
      });
      toast(installedToast(reviewed.action, pluginName(item), plugin.version ?? item.version));
      oninstalled(plugin);
    } catch (err) {
      send({ type: "failed", message: errorText(err) });
    }
  }
</script>

<Drawer title={upgrade ? t("install.titleUpgrade", { name: pluginName(item) }) : t("install.titleInstall", { name: pluginName(item) })}
  subtitle={joinList([item.id, t("install.sub", { version: upgrade ? "v" + item.installedVersion + " → v" + item.version : "v" + item.version, source: sourceName }) + (item.author ? t("install.subAuthor", { author: item.author }) : "")])} {busy} {onclose}>
  <div class="form">
    {#if pluginDesc(item)}<p class="fg-2">{pluginDesc(item)}</p>{/if}
    {#if item.kind === "skill"}
      <dl class="kv plain">
        <dt>{t("install.skillName")}</dt><dd>{pluginName(item)}</dd>
        <dt>{t("install.skillSha")}</dt><dd><span class="mono break-anywhere">{item.skillSha256}</span></dd>
      </dl>
      <p class="fg-2">{t("install.skillNote")}</p>
    {:else if preview}
      <PermissionReview {preview} />
      {#if preview.requiresApproval && preview.compatible}
        <Checkbox checked={approved} disabled={flow.s !== "review"} onchange={(on) => send({ type: "approve", approved: on })} label={t("review.approve")} description={upgrade ? t("review.approveUpgrade") : t("review.approveNew")} />
      {/if}
    {:else if reviewing}
      <div class="skeleton"><span></span><span></span><span></span></div>
    {/if}
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </div>
  {#snippet footer()}
    <button class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    {#if !isSkill && flow.s === "failed"}
      <button class="btn primary" type="button" onclick={retry}><Icon name="refresh" size={14} />{t("common.retry")}</button>
    {:else}
      <button class="btn primary" type="button" disabled={busy || !ready} onclick={install}>
        {busy ? (upgrade ? t("install.upgrading") : t("install.installing")) : upgrade ? t("install.upgradeTo", { v: item.version }) : t("install.confirm")}
      </button>
    {/if}
  {/snippet}
</Drawer>
