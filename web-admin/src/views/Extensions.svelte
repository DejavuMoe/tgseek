<script lang="ts">
  import Icon from "../components/Icon.svelte";
  import Notice from "../components/Notice.svelte";
  import PageHeader from "../components/PageHeader.svelte";
  import Tabs from "../components/Tabs.svelte";
  import { api } from "../lib/api";
  import { codeList } from "../lib/format";
  import { t } from "../lib/i18n.svelte";
  import type { PluginView, SkillView } from "../lib/types";
  import { latest } from "../lib/request-guard";
  import { navigate, navigateSafely, route } from "../lib/ui.svelte";
  import { pluginName } from "./labels";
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

  /** Installed plugins and skills the official catalog no longer maintains; they keep working. */
  let retired = $state<{ plugins: string[]; skills: string[] }>({ plugins: [], skills: [] });
  /** Two quick reloads never let the older answer overwrite the newer. */
  const retiredGuard = latest({ abortPrevious: false });
  async function loadRetired() {
    const ticket = retiredGuard.begin();
    const [plugins, skills] = await Promise.all([
      api<{ plugins: PluginView[] }>("plugins").then((data) => data.plugins).catch(() => [] as PluginView[]),
      api<{ skills: SkillView[] }>("skills").then((data) => data.skills).catch(() => [] as SkillView[]),
    ]);
    if (!ticket.current()) return;
    retired = { plugins: plugins.filter((p) => p.retired).map((p) => pluginName(p)), skills: skills.filter((s) => s.retired).map((s) => s.name) };
  }
  $effect(() => { void installedKey; void loadRetired(); });
  const retiredCount = $derived(retired.plugins.length + retired.skills.length);
</script>

<PageHeader title={t("ext.title")}>
  {#snippet actions()}
    {#if tab === "market"}
      <button class="btn sm" type="button" disabled={loadingStore} onclick={() => refreshKey++}>
        <span class:spin={loadingStore}><Icon name="refresh" size={14} /></span>{t("ext.refreshStore")}
      </button>
    {/if}
    {#if tab !== "mcp"}<button class="btn sm" type="button" onclick={() => (manual = true)}><Icon name="upload" size={14} />{t("ext.manual")}</button>{/if}
  {/snippet}
</PageHeader>
{#if retiredCount}
  <div class="retired-banner">
    <Notice tone="warn">
      <div class="notice-row">
        <span class="grow">
          <strong>{t("retired.banner", { n: retiredCount })}</strong>
          {t("retired.bannerBody", { names: codeList([...retired.plugins, ...retired.skills]) })}
        </span>
        <span class="row wrap">
          {#if retired.plugins.length && tab !== "installed"}<button class="btn sm" type="button" onclick={() => void navigateSafely("extensions", "installed")}>{t("retired.viewPlugins")}</button>{/if}
          {#if retired.skills.length}<button class="btn sm" type="button" onclick={() => void navigateSafely("agent", "skills")}>{t("retired.viewSkills")}</button>{/if}
        </span>
      </div>
    </Notice>
  </div>
{/if}
<Tabs label={t("ext.tabs")} value={tab} onchange={(next) => navigate("extensions", next)}
  options={[{ value: "market", label: t("ext.tab.market") }, { value: "installed", label: t("ext.tab.installed") }, { value: "mcp", label: t("ext.tab.mcp") }]} />

<div class="tab-body">
  {#if tab === "market"}
    <MarketTab {refreshKey} onloading={(v) => (loadingStore = v)} oninstalled={() => installedKey++} />
  {:else if tab === "installed"}
    <InstalledTab refreshKey={installedKey} onchanged={loadRetired} />
  {:else}
    <McpTab />
  {/if}
</div>

{#if manual}<InstallPackageDrawer onclose={() => (manual = false)} oninstalled={() => { manual = false; installedKey++; navigate("extensions", "installed"); }} />{/if}

<style>
  .retired-banner { margin-bottom: 20px; }
  /* The text and the buttons share one row while there is room, then the buttons move below. */
  .retired-banner .notice-row { flex-wrap: wrap; }
  .retired-banner .notice-row > .grow { flex: 1 1 260px; }
</style>
