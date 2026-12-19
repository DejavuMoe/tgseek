<script lang="ts">
  import PageHeader from "../components/PageHeader.svelte";
  import Tabs from "../components/Tabs.svelte";
  import { t } from "../lib/i18n.svelte";
  import { navigateSafely, route } from "../lib/ui.svelte";
  import AccountTab from "./system/AccountTab.svelte";
  import GeneralTab from "./system/GeneralTab.svelte";
  import NetworkTab from "./system/NetworkTab.svelte";
  import SandboxTab from "./system/SandboxTab.svelte";
  import SearchTab from "./system/SearchTab.svelte";
  import VaultTab from "./system/VaultTab.svelte";

  type Tab = "general" | "sandbox" | "account" | "vault" | "network" | "search";
  // A link to a tab that no longer exists (the model playground of earlier versions) opens General.
  const TABS: Tab[] = ["general", "sandbox", "account", "vault", "network", "search"];
  const tab = $derived<Tab>((TABS as string[]).includes(route.sub) ? (route.sub as Tab) : "general");
</script>

<PageHeader title={t("sys.title")} />
<!-- Each tab unmounts when another opens: unsaved edits on the current one are confirmed first. -->
<Tabs label={t("sys.tabs")} value={tab} onchange={(next) => void navigateSafely("system", next)}
  options={[
    { value: "general", label: t("sys.tab.general") }, { value: "sandbox", label: t("sys.tab.sandbox") }, { value: "account", label: t("sys.tab.account") },
    { value: "vault", label: t("sys.tab.vault") }, { value: "network", label: t("sys.tab.network") }, { value: "search", label: t("sys.tab.search") },
  ]} />

<div class="tab-body">
  {#if tab === "sandbox"}<SandboxTab />
  {:else if tab === "account"}<AccountTab />
  {:else if tab === "vault"}<VaultTab />
  {:else if tab === "network"}<NetworkTab />
  {:else if tab === "search"}<SearchTab />
  {:else}<GeneralTab />{/if}
</div>
