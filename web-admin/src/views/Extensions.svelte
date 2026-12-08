<script lang="ts">
  import Icon from "../components/Icon.svelte";
  import PageHeader from "../components/PageHeader.svelte";
  import Tabs from "../components/Tabs.svelte";
  import { t } from "../lib/i18n.svelte";
  import { navigate, route } from "../lib/ui.svelte";
  import InstalledTab from "./extensions/InstalledTab.svelte";
  import InstallPackageDrawer from "./extensions/InstallPackageDrawer.svelte";
  import MarketTab from "./extensions/MarketTab.svelte";
  import McpTab from "./extensions/McpTab.svelte";

  type Tab = "market" | "installed" | "mcp";
  const TABS: Tab[] = ["market", "installed", "mcp"];
  const tab = $derived<Tab>((TABS as string[]).includes(route.sub) ? (route.sub as Tab) : "market");

  let refreshKey = $state(0);
  let installedKey = $state(0);
  let loadingStore = $state(false);
  let manual = $state(false);
</script>

<PageHeader title={t("ext.title")} description={t("ext.desc")}>
  {#snippet actions()}
    {#if tab === "market"}
      <button class="btn sm" type="button" disabled={loadingStore} onclick={() => refreshKey++}>
        <span class:spin={loadingStore}><Icon name="refresh" size={14} /></span>{t("ext.refreshStore")}
      </button>
    {/if}
    <button class="btn sm" type="button" onclick={() => (manual = true)}><Icon name="upload" size={14} />{t("ext.manual")}</button>
  {/snippet}
</PageHeader>
<Tabs label={t("ext.tabs")} value={tab} onchange={(next) => navigate("extensions", next)}
  options={[{ value: "market", label: t("ext.tab.market") }, { value: "installed", label: t("ext.tab.installed") }, { value: "mcp", label: t("ext.tab.mcp") }]} />

<div class="tab-body">
  {#if tab === "market"}
    <MarketTab {refreshKey} onloading={(v) => (loadingStore = v)} oninstalled={() => installedKey++} />
  {:else if tab === "installed"}
    <InstalledTab refreshKey={installedKey} />
  {:else}
    <McpTab />
  {/if}
</div>

{#if manual}<InstallPackageDrawer onclose={() => (manual = false)} oninstalled={() => { manual = false; installedKey++; navigate("extensions", "installed"); }} />{/if}
