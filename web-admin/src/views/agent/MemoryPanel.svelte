<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select from "../../components/Select.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { count, datetime, datetimeFull, joinList, oneLine } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { none, open, type Overlay } from "../../lib/overlay";
  import { latest } from "../../lib/request-guard";
  import type { Memory } from "../../lib/types";
  import { removed, removeWithUndo, toast } from "../../lib/ui.svelte";
  import { categoryLabel, MEMORY_CATEGORIES, memorySourceLabel } from "../labels";
  import ConsolidationCard from "./ConsolidationCard.svelte";
  import MemoryDrawer from "./MemoryDrawer.svelte";
  import RetiredDrawer from "./RetiredDrawer.svelte";
  import { PINNED_IN_PROMPT } from "./scopes";
  import { reloadLimit, rowsFor } from "./memory-list";

  /** `scopeLabel`: how the drawer names the scope ("Global rules" or the chat's name). */
  let { scope, scopeLabel }: { scope: string; scopeLabel: string } = $props();

  const PAGE = 100;
  let memories = $state<Memory[]>([]);
  let loaded = $state(false);
  let loading = $state(false);
  let hasMore = $state(false);
  let error = $state("");
  let category = $state("");
  /**
   * v0.6.37: the category the rows in `memories` were loaded for (null before the first answer). While it differs
   * from `category` (just switched) the list shows that it is loading, never the previous category's rows.
   */
  let loadedCategory = $state<string | null>(null);
  const current = $derived(loadedCategory === category);
  const rows = $derived(rowsFor(memories, loadedCategory, category));
  let query = $state("");
  type Drawers = { edit: { memory: Memory | null }; retired: object };
  let drawer = $state<Overlay<Drawers>>(none);
  const closeDrawer = () => (drawer = none);
  /** Id of the memory whose pin is being changed; one change at a time. */
  let pinning = $state<number | null>(null);
  /** Bumped after every change, so the statistics in the card above reload. */
  let revision = $state(0);
  /** Only the newest request may write the list (switching the category quickly); an older one is aborted. */
  const guard = latest();
  const retiredGuard = latest();
  $effect(() => () => { guard.cancel(); retiredGuard.cancel(); });

  /**
   * First page, or the next one (`more`); the service lists newest first. `limit` asks for more than a page from the
   * start (a reload after a change keeps the pages already loaded).
   */
  async function load(more = false, limit = PAGE) {
    const ticket = guard.begin();
    loading = true;
    const wanted = category;
    const offset = more ? memories.length : 0;
    try {
      const batch = (await api<{ memories: Memory[] }>("memories?scope=" + enc(scope) + "&limit=" + limit + "&offset=" + offset + (wanted ? "&category=" + enc(wanted) : ""), "GET", undefined, ticket.signal)).memories;
      if (!ticket.current()) return;
      if (more) {
        const known = new Set(memories.map((m) => m.id));
        memories = [...memories, ...batch.filter((m) => !known.has(m.id))];
      } else memories = batch;
      loadedCategory = wanted;
      hasMore = batch.length === limit;
      error = "";
    } catch (err) {
      if (ticket.current()) error = errorText(err);
    } finally {
      if (ticket.current()) {
        loading = false;
        loaded = true;
      }
    }
  }
  $effect(() => { void category; void load(); });

  /** How many memories of this scope wait in the retired list; it reloads with the statistics. */
  let retiredCount = $state(0);
  /** A failed count keeps the last one known (the button still opens the list, which loads on its own). */
  async function loadRetiredCount() {
    const ticket = retiredGuard.begin();
    try {
      const total = (await api<{ total: number }>("memories/retired?scope=" + enc(scope) + "&limit=1", "GET", undefined, ticket.signal)).total;
      if (ticket.current()) retiredCount = total;
    } catch {
      /* the count stays as it was */
    }
  }
  $effect(() => { void revision; void loadRetiredCount(); });

  /** After a pin, an edit, a delete or a restore: the same number of rows comes back, so the operator keeps their place. */
  function changed() {
    revision++;
    void load(false, current ? reloadLimit(memories.length, PAGE) : PAGE);
  }

  const isGlobal = $derived(scope === "global");
  const noun = $derived(isGlobal ? t("mem.noun.rule") : t("mem.noun.memory"));
  const nouns = $derived(isGlobal ? t("mem.nouns.rule") : t("mem.nouns.memory"));
  const pinLimit = $derived(isGlobal ? PINNED_IN_PROMPT.global : PINNED_IN_PROMPT.chat);
  const isExpired = (memory: Memory) => memory.expiresAt !== null && memory.expiresAt < Date.now();

  /**
   * Place of each active pinned entry in the order the prompt takes them (newest id first). Exact for the
   * loaded pages because they are the newest entries; unknown while a category filter hides some.
   */
  const pinRank = $derived.by(() => {
    const rank = new Map<number, number>();
    if (category) return rank;
    for (const memory of [...rows].sort((a, b) => b.id - a.id)) if (memory.pinned && !isExpired(memory)) rank.set(memory.id, rank.size + 1);
    return rank;
  });

  // Pinned first, then the service's order; the search runs on the loaded entries.
  const key = (memory: Memory) => "memory:" + memory.id;
  // Removed entries leave at once (their delete waits out the Undo window); search ignores case and extra spaces.
  const needle = $derived(query.trim().toLowerCase().replace(/\s+/g, " "));
  const visible = $derived(rows.filter((m) => !removed.has(key(m)) && (!needle || m.fact.toLowerCase().replace(/\s+/g, " ").includes(needle)))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned)));
  const tidied = $derived(rows.filter((m) => m.consolidatedAt || m.supersedesId).length);

  /** Optimistic: the pin flips at once and flips back when the service refuses. */
  async function togglePin(memory: Memory) {
    if (pinning !== null) return;
    pinning = memory.id;
    const before = memory.pinned;
    memory.pinned = !before;
    try {
      const updated = await api<Memory>("memories/" + memory.id + "?scope=" + enc(scope), "PATCH", { pinned: !before });
      memory.pinned = updated.pinned;
      revision++;
    } catch (err) {
      memory.pinned = before;
      toast(errorText(err), "danger");
    } finally {
      pinning = null;
    }
  }

  /** Undo instead of a confirmation: the entry leaves at once and is deleted when the Undo window ends. */
  function remove(memory: Memory) {
    removeWithUndo(key(memory), t("mem.deletedUndo", { noun, text: oneLine(memory.fact, 40) }),
      () => api("memories/" + memory.id + "?scope=" + enc(scope), "DELETE"),
      () => { memories = memories.filter((m) => m.id !== memory.id); revision++; });
  }
</script>

<ConsolidationCard scopeKey={isGlobal ? undefined : scope} globalPinMax={isGlobal ? pinLimit : undefined} {revision} ondone={() => { void load(); void loadRetiredCount(); }} />

<div class="toolbar">
  <Select class="w-category" size="sm" label={t("mem.category")} bind:value={category}
    options={[{ value: "", label: t("mem.allCategories") }, ...MEMORY_CATEGORIES.map((value) => ({ value: value as string, label: categoryLabel(value) }))]} />
  <div class="search grow"><Icon name="search" size={14} /><input class="input sm" type="search" placeholder={t("mem.searchText")} aria-label={t("mem.searchText")} bind:value={query} /></div>
  <button class="btn sm" type="button" title={t("ret.buttonTip")} onclick={() => (drawer = open<Drawers, "retired">("retired", {}))}><Icon name="history" size={14} />{t("ret.button", { n: count(retiredCount) })}</button>
  <button class="btn primary sm" type="button" onclick={() => (drawer = open<Drawers, "edit">("edit", { memory: null }))}><Icon name="plus" size={14} />{t("mem.add", { noun })}</button>
</div>

<p class="panel-note"><Icon name="pin" size={14} />{isGlobal ? t("mem.pinNoteGlobal", { max: pinLimit }) : t("mem.pinNoteChat", { max: pinLimit })}</p>
{#if tidied}<p class="panel-note"><Icon name="layers" size={14} />{t("mem.tidied", { count: t(isGlobal ? "mem.count.rule" : "mem.count.memory", { n: count(tidied) }) })}</p>{/if}
{#if query.trim() && hasMore && current}<p class="panel-note"><Icon name="search" size={14} />{t("mem.searchLoaded", { n: count(memories.length) })}</p>{/if}
{#if error}
  <Notice tone="danger">
    <div class="notice-row">
      <span class="grow">{t("common.loadFailedWith", { error })}</span>
      <button class="btn sm" type="button" disabled={loading} onclick={() => load()}>{t("common.retry")}</button>
    </div>
  </Notice>
{/if}

{#if visible.length || !error}
  <div class="card list-card">
    {#if visible.length}
      <div class="list">
        {#each visible as memory (memory.id)}
          {@const expired = isExpired(memory)}
          {@const rank = pinRank.get(memory.id)}
          <div class="list-item">
            <button class="pin" type="button" aria-pressed={memory.pinned} disabled={pinning === memory.id} aria-busy={pinning === memory.id}
              title={memory.pinned ? t("mem.unpin") : isGlobal ? t("mem.pinGlobal") : t("mem.pin")} aria-label={memory.pinned ? t("mem.unpin") : isGlobal ? t("mem.pinGlobal") : t("mem.pin")}
              onclick={() => togglePin(memory)}><Icon name="pin" size={14} /></button>
            <div class="list-body">
              <div class="list-text" class:fg-2={expired}>{memory.fact}</div>
              <div class="list-meta">
                <Badge>{categoryLabel(memory.category)}</Badge>
                {#if memory.pinned}<Badge tone="accent">{t("mem.pinned")}</Badge>{/if}
                {#if isGlobal && !memory.pinned && !expired}<Badge tone="warn" title={t("mem.inactiveTip")}>{t("mem.inactive")}</Badge>{/if}
                {#if memory.repeatsPersona}<Badge tone="warn" title={t("mem.repeatsPersonaTip", { layer: t(`persona.${memory.repeatsPersona}`) })}>{t("mem.repeatsPersona")}</Badge>{/if}
                {#if rank !== undefined && rank > pinLimit}<Badge tone="warn" title={t("mem.overLimitTip", { max: pinLimit })}>{t("mem.overLimit")}</Badge>{/if}
                {#if memory.supersedesId}<Badge tone="ok" title={t("mem.mergedTip", { id: memory.supersedesId })}><Icon name="layers" size={12} />{t("mem.merged", { id: memory.supersedesId })}</Badge>{/if}
                {#if memory.consolidatedAt}<Badge title={t("mem.reviewedTip", { when: datetime(memory.consolidatedAt) })}><Icon name="check" size={12} />{t("mem.reviewed")}</Badge>{/if}
                {#if memory.expiresAt}<Badge tone={expired ? "warn" : "neutral"}>{expired ? t("mem.expired") : t("mem.expires", { when: datetime(memory.expiresAt) })}</Badge>{/if}
                <span class="tnum">#{memory.id}</span>
                {#if memory.source}
                  <span title={joinList([t("mem.sourceTip", { source: memorySourceLabel(memory.source) }), memory.confidence !== undefined && memory.confidence < 1 && t("mem.confidenceTip", { p: Math.round(memory.confidence * 100) + "%" })])}>{memorySourceLabel(memory.source)}</span>
                {/if}
                {#if memory.useCount}
                  <span class="tnum" title={memory.lastUsedAt ? t("mem.usedTip", { when: datetimeFull(memory.lastUsedAt) }) : undefined}>{t("mem.used", { n: memory.useCount })}</span>
                {/if}
                <span class="tnum" title={datetimeFull(memory.updatedAt || memory.createdAt)}>{t("common.updatedAt", { when: datetime(memory.updatedAt || memory.createdAt) })}</span>
              </div>
            </div>
            <div class="row-actions">
              <button class="btn ghost" type="button" onclick={() => (drawer = open<Drawers, "edit">("edit", { memory }))}>{t("common.edit")}</button>
              <button class="btn ghost danger" type="button" onclick={() => remove(memory)}>{t("common.delete")}</button>
            </div>
          </div>
        {/each}
      </div>
    {:else if loaded && current}
      <Empty icon="inbox" title={query.trim() || category ? t("mem.emptyFiltered", { noun: nouns }) : t("mem.empty", { noun: nouns })}
        hint={query.trim() || category ? t("mem.emptyHintFilter") : isGlobal ? t("mem.emptyHintGlobal") : ""}>
        {#snippet action()}
          {#if query.trim() || category}<button class="btn sm" type="button" onclick={() => { query = ""; category = ""; }}><Icon name="x" size={14} />{t("common.clearFilters")}</button>
          {:else}<button class="btn sm primary" type="button" onclick={() => (drawer = open<Drawers, "edit">("edit", { memory: null }))}><Icon name="plus" size={14} />{t("mem.add", { noun })}</button>{/if}
        {/snippet}
      </Empty>
    {:else}
      <p class="card-body fg-2" role="status">{t("common.loading")}</p>
    {/if}
  </div>
{/if}
{#if hasMore && current}
  <div class="load-more">
    <button class="btn sm" type="button" disabled={loading} onclick={() => load(true)}>{loading ? t("common.loading") : t("mem.loadMore")}</button>
  </div>
{/if}

{#if drawer.kind === "edit"}<MemoryDrawer {scope} {scopeLabel} memory={drawer.memory} onclose={closeDrawer} onsaved={() => { closeDrawer(); changed(); }} />
{:else if drawer.kind === "retired"}<RetiredDrawer {scope} {scopeLabel} onclose={closeDrawer} onrestored={changed} />{/if}

<style>
  /* Inside the scrolling workspace column nothing here may shrink. */
  .toolbar, .panel-note, .load-more, .list-card { flex-shrink: 0; }
  .panel-note + .panel-note { margin-top: 6px; }
  .toolbar + :global(.notice), .panel-note + :global(.notice) { margin-top: 16px; }
  :global(.notice) + .list-card { margin-top: 12px; }
  .load-more { display: flex; justify-content: center; margin-top: 12px; }
</style>
