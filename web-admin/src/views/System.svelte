<script lang="ts">
  import PageHeader from "../components/PageHeader.svelte";
  import Tabs from "../components/Tabs.svelte";
  import { t } from "../lib/i18n.svelte";
  import { navigateSafely, route } from "../lib/ui.svelte";
  import AccountTab from "./system/AccountTab.svelte";
  import GeneralTab from "./system/GeneralTab.svelte";
  import NetworkTab from "./system/NetworkTab.svelte";
  import PlaygroundTab from "./system/PlaygroundTab.svelte";
  import SearchTab from "./system/SearchTab.svelte";
  import VaultTab from "./system/VaultTab.svelte";

  type Tab = "general" | "account" | "vault" | "network" | "search" | "playground";
  const TABS: Tab[] = ["general", "account", "vault", "network", "search", "playground"];
  const tab = $derived<Tab>((TABS as string[]).includes(route.sub) ? (route.sub as Tab) : "general");
</script>

<PageHeader title={t("sys.title")} description={t("sys.desc")} />
<!-- Each tab unmounts when another opens: unsaved edits on the current one are confirmed first. -->
<Tabs label={t("sys.tabs")} value={tab} onchange={(next) => void navigateSafely("system", next)}
  options={[
    { value: "general", label: t("sys.tab.general") }, { value: "account", label: t("sys.tab.account") }, { value: "vault", label: t("sys.tab.vault") },
    { value: "network", label: t("sys.tab.network") }, { value: "search", label: t("sys.tab.search") }, { value: "playground", label: t("sys.tab.playground") },
  ]} />

<div class="tab-body">
  {#if tab === "general"}<GeneralTab />
  {:else if tab === "account"}<AccountTab />
  {:else if tab === "vault"}<VaultTab />
  {:else if tab === "network"}<NetworkTab />
  {:else if tab === "search"}<SearchTab />
  {:else}<PlaygroundTab />{/if}
</div>
