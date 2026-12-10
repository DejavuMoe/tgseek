<script lang="ts">
  import PageHeader from "../components/PageHeader.svelte";
  import Tabs from "../components/Tabs.svelte";
  import { t } from "../lib/i18n.svelte";
  import { navigateSafely, route } from "../lib/ui.svelte";
  import LearningTab from "./agent/LearningTab.svelte";
  import MemoryTab from "./agent/MemoryTab.svelte";
  import PersonaTab from "./agent/PersonaTab.svelte";
  import RbacTab from "./agent/RbacTab.svelte";
  import SkillsTab from "./agent/SkillsTab.svelte";

  type Tab = "persona" | "skills" | "memory" | "learning" | "rbac";
  const TABS: Tab[] = ["persona", "skills", "memory", "learning", "rbac"];
  const tab = $derived<Tab>((TABS as string[]).includes(route.sub) ? (route.sub as Tab) : "persona");
</script>

<PageHeader title={t("agent.title")} description={t("agent.desc")} />
<Tabs label={t("agent.tabs")} value={tab} onchange={(next) => void navigateSafely("agent", next)}
  options={[
    { value: "persona", label: t("agent.tab.persona") }, { value: "skills", label: t("agent.tab.skills") }, { value: "memory", label: t("agent.tab.memory") },
    { value: "learning", label: t("agent.tab.learning") }, { value: "rbac", label: t("agent.tab.rbac") },
  ]} />

<div class="tab-body">
  {#if tab === "persona"}<PersonaTab />
  {:else if tab === "skills"}<SkillsTab />
  {:else if tab === "memory"}<MemoryTab />
  {:else if tab === "learning"}<LearningTab />
  {:else}<RbacTab />{/if}
</div>
