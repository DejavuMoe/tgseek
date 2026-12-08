<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import { api, errorText } from "../../lib/api";
  import type { MarketplaceItem, PluginPreview, PluginView } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import PermissionReview from "./PermissionReview.svelte";

  let { item, sourceName, onclose, oninstalled }: {
    item: MarketplaceItem; sourceName: string;
    onclose: () => void; oninstalled: (plugin: PluginView) => void;
  } = $props();

  const upgrade = item.installedVersion !== null;
  let preview = $state<PluginPreview | null>(null);
  let approved = $state(false);
  let busy = $state(false);
  let error = $state("");

  // The review comes from the server: it compares the entry with what is installed right now.
  api<{ preview: PluginPreview }>("marketplace/preview", "POST", { sourceId: item.sourceId, itemId: item.id })
    .then((result) => { preview = result.preview; })
    .catch((err) => { error = errorText(err); });

  const ready = $derived(Boolean(preview && preview.compatible && preview.action !== "current" && (!preview.requiresApproval || approved)));

  async function install() {
    if (!preview) return;
    error = "";
    busy = true;
    try {
      const { plugin } = await api<{ plugin: PluginView }>("marketplace/install", "POST", {
        sourceId: item.sourceId, itemId: item.id,
        ...(preview.requiresApproval ? { approved: true, permissionsHash: preview.permissionsHash } : {}),
      });
      toast((upgrade ? "已升级 " : "已安装 ") + item.name + " v" + (plugin.version ?? item.version) + (upgrade ? "" : "，默认保持停用"));
      oninstalled(plugin);
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer
  title={(upgrade ? "升级 " : "安装 ") + item.name}
  subtitle={(upgrade ? "v" + item.installedVersion + " → v" + item.version : "v" + item.version) + "，来自 " + sourceName + (item.author ? "，作者 " + item.author : "")}
  {onclose}
>
  <div class="form">
    {#if item.description}<p class="fg-2">{item.description}</p>{/if}
    {#if preview}
      <PermissionReview {preview} />
      {#if preview.requiresApproval && preview.compatible}
        <Checkbox bind:checked={approved} label="我已审阅并批准这些权限"
          description={upgrade ? "批准后，已启用的插件会在运行中换成新版本。" : "新安装的插件默认停用，之后在“已安装插件”里打开开关才会运行。"} />
      {/if}
    {:else if !error}
      <div class="skeleton"><span></span><span></span><span></span></div>
    {/if}
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </div>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>取消</button>
    <button class="btn primary" type="button" disabled={busy || !ready} onclick={install}>
      {busy ? (upgrade ? "升级中…" : "安装中…") : upgrade ? "升级到 v" + item.version : "确认安装"}
    </button>
  {/snippet}
</Drawer>
