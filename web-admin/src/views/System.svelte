<script lang="ts">
  import PageHeader from "../components/PageHeader.svelte";
  import Tabs from "../components/Tabs.svelte";
  import { t } from "../lib/i18n.svelte";
  import { navigate, route } from "../lib/ui.svelte";
  import AccountTab from "./system/AccountTab.svelte";
  import GeneralTab from "./system/GeneralTab.svelte";
  import NetworkTab from "./system/NetworkTab.svelte";
  import PlaygroundTab from "./system/PlaygroundTab.svelte";
  import VaultTab from "./system/VaultTab.svelte";

  type Tab = "account" | "vault" | "network" | "general" | "playground";
  const TABS: Tab[] = ["account", "vault", "network", "general", "playground"];
  const tab = $derived<Tab>((TABS as string[]).includes(route.sub) ? (route.sub as Tab) : "account");
</script>

<PageHeader title={t("sys.title")} description={t("sys.desc")} />
<Tabs label={t("sys.tabs")} value={tab} onchange={(next) => navigate("system", next)}
  options={[
    { value: "account", label: t("sys.tab.account") }, { value: "vault", label: t("sys.tab.vault") }, { value: "network", label: t("sys.tab.network") },
    { value: "general", label: t("sys.tab.general") }, { value: "playground", label: t("sys.tab.playground") },
  ]} />

<div class="tab-body">
  {#if tab === "account"}<AccountTab />
  {:else if tab === "vault"}<VaultTab />
  {:else if tab === "network"}<NetworkTab />
  {:else if tab === "general"}<GeneralTab />
  {:else}<PlaygroundTab />{/if}
</div>
