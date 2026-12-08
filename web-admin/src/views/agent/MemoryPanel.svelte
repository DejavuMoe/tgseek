<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Select from "../../components/Select.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { datetime } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Memory } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import { categoryLabel, MEMORY_CATEGORIES } from "../labels";
  import ConsolidationCard from "./ConsolidationCard.svelte";
  import MemoryDrawer from "./MemoryDrawer.svelte";

  let { scope }: { scope: string } = $props();

  let memories = $state<Memory[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let category = $state("");
  let query = $state("");
  let editing = $state<{ memory: Memory | null } | null>(null);

  async function load() {
    try {
      memories = (await api<{ memories: Memory[] }>("memories?scope=" + enc(scope) + "&limit=200" + (category ? "&category=" + category : ""))).memories;
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  $effect(() => { void category; void load(); });

  // Pinned first (they always reach the prompt), then the server's order; the search runs on the loaded list.
  const visible = $derived([...(query.trim() ? memories.filter((m) => m.fact.toLowerCase().includes(query.trim().toLowerCase())) : memories)].sort((a, b) => Number(b.pinned) - Number(a.pinned)));
  const noun = scope === "global" ? t("mem.noun.rule") : t("mem.noun.memory");
  const tidied = $derived(memories.filter((m) => m.consolidatedAt || m.supersedesId).length);

  async function togglePin(memory: Memory) {
    try {
      await api("memories/" + memory.id + "?scope=" + enc(scope), "PATCH", { pinned: !memory.pinned });
      memory.pinned = !memory.pinned;
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }

  async function remove(memory: Memory) {
    if (!(await confirmAction({ title: t("mem.deleteTitle", { noun }), body: memory.fact.slice(0, 120), confirmLabel: t("common.delete"), danger: true }))) return;
    try {
      await api("memories/" + memory.id + "?scope=" + enc(scope), "DELETE");
      memories = memories.filter((m) => m.id !== memory.id);
      toast(t("mem.deleted"));
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }
</script>

<ConsolidationCard scopeKey={scope === "global" ? undefined : scope} ondone={load} />

<div class="toolbar">
  <Select class="w-category" size="sm" label={t("mem.category")} bind:value={category}
    options={[{ value: "", label: t("mem.allCategories") }, ...MEMORY_CATEGORIES.map((value) => ({ value: value as string, label: categoryLabel(value) }))]} />
  <div class="search grow"><Icon name="search" size={14} /><input class="input sm" type="search" placeholder={t("mem.searchText")} aria-label={t("mem.searchText")} bind:value={query} /></div>
  <button class="btn primary sm" type="button" onclick={() => (editing = { memory: null })}><Icon name="plus" size={14} />{t("mem.add", { noun })}</button>
</div>

{#if tidied}<p class="panel-note"><Icon name="layers" size={14} />{t("mem.tidied", { n: tidied, noun })}</p>{/if}
{#if error}<p class="form-error">{error}</p>{/if}

<div class="card list-card">
  {#if visible.length}
    <div class="list">
      {#each visible as memory (memory.id)}
        {@const expired = memory.expiresAt !== null && memory.expiresAt < Date.now()}
        <div class="list-item">
          <button class="pin" type="button" aria-pressed={memory.pinned} title={memory.pinned ? t("mem.unpin") : t("mem.pin")} aria-label={memory.pinned ? t("mem.unpin") : t("mem.pin")} onclick={() => togglePin(memory)}><Icon name="pin" size={15} /></button>
          <div class="list-body">
            <div class="list-text" class:fg-3={expired}>{memory.fact}</div>
            <div class="list-meta">
              <Badge>{categoryLabel(memory.category)}</Badge>
              {#if memory.pinned}<Badge tone="accent">{t("mem.pinned")}</Badge>{/if}
              {#if memory.supersedesId}<Badge tone="ok" title={t("mem.mergedTip", { id: memory.supersedesId })}><Icon name="layers" size={12} />{t("mem.merged", { id: memory.supersedesId })}</Badge>{/if}
              {#if memory.consolidatedAt}<Badge title={t("mem.reviewedTip", { when: datetime(memory.consolidatedAt) })}><Icon name="check" size={12} />{t("mem.reviewed")}</Badge>{/if}
              {#if memory.expiresAt}<Badge tone={expired ? "warn" : "neutral"}>{expired ? t("mem.expired") : t("mem.expires", { when: datetime(memory.expiresAt) })}</Badge>{/if}
              <span class="tnum">#{memory.id}</span>
              <span class="tnum">{datetime(memory.updatedAt || memory.createdAt)}</span>
            </div>
          </div>
          <div class="row-actions">
            <button class="btn ghost" type="button" onclick={() => (editing = { memory })}>{t("common.edit")}</button>
            <button class="btn ghost danger-fg" type="button" onclick={() => remove(memory)}>{t("common.delete")}</button>
          </div>
        </div>
      {/each}
    </div>
  {:else if loaded}
    <Empty icon="inbox" title={query || category ? t("mem.emptyFiltered", { noun }) : t("mem.empty", { noun })}
      hint={query || category ? t("mem.emptyHintFilter") : scope === "global" ? t("mem.emptyHintGlobal") : t("mem.emptyHintChat")} />
  {/if}
</div>

{#if editing}<MemoryDrawer {scope} memory={editing.memory} onclose={() => (editing = null)} onsaved={() => { editing = null; void load(); }} />{/if}
