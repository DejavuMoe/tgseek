<script lang="ts">
  import { untrack } from "svelte";
  import Badge from "../../components/Badge.svelte";
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Switch from "../../components/Switch.svelte";
  import Tabs from "../../components/Tabs.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { dataOf, errorOf, fail, idle, isLoading, loading, settle, type AsyncState } from "../../lib/async-state";
  import { list, tokensShort } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { latest } from "../../lib/request-guard";
  import type { ModelBatchRemoval, Provider, UpstreamListing, UpstreamModel } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import { ISOLATED_MODEL_KINDS, MODEL_KINDS, modelKindBadge, modelKindLabel, slotNameLabel } from "../labels";

  let { provider, onclose }: { provider: Provider; onclose: () => void } = $props();

  type Listing = { upstream: UpstreamModel[]; upstreamError: string; totalCount: number; truncated: boolean };
  /** The provider's model list as one state: a refetch that fails keeps the list it had and says why. */
  let listState = $state<AsyncState<Listing>>(idle);
  const listing = $derived(dataOf(listState));
  const upstream = $derived(listing?.upstream ?? []);
  const fetching = $derived(listState.status === "idle" || isLoading(listState));
  /** The request's own failure, or what the provider reported next to a partial list. */
  const error = $derived(errorOf(listState) || (listing?.upstreamError ?? ""));
  // What the provider had when the picker opened; the service's answer replaces it, and a model added here joins the set.
  let saved = $state(new Set(untrack(() => provider.models).map((m) => m.modelId)));
  /** Models added while the picker is open: taking one back is an undo and asks nothing. */
  let fresh = $state(new Set<string>());
  /** Saved models the provider no longer lists, and those of them a slot still holds (after a removal was tried). */
  let unlisted = $state<string[]>([]);
  let keptInUse = $state<ModelBatchRemoval["skippedInUse"]>([]);

  let query = $state("");
  let kind = $state("all");
  let hideAdded = $state(false);
  /** Dated snapshots fold under the model they belong to. */
  let collapse = $state(true);
  let expanded = $state(new Set<string>());
  let selected = $state(new Set<string>());
  /** Models with a request on its way. */
  let pending = $state(new Set<string>());
  /** A request that names several models runs: the drawer stays until it ends. */
  let batchBusy = $state(false);
  /** Rows are drawn a page at a time: a provider may list two thousand models. */
  const PAGE = 200;
  let limit = $state(PAGE);
  /** Models one request may name (the service's limit), and how large an import may grow (the service reads 64 KiB). */
  const BATCH = 200;
  const BATCH_BYTES = 48_000;
  /** The running fetch: fetching again or closing the drawer cancels it. */
  const guard = latest();

  async function load() {
    const ticket = guard.begin();
    listState = loading(listState, ticket.gen);
    try {
      const data = await api<UpstreamListing>("providers/" + enc(provider.id) + "/models", "GET", undefined, ticket.signal);
      if (!ticket.current()) return;
      const models = data.upstream ?? [];
      listState = settle(listState, ticket.gen, {
        upstream: models, upstreamError: data.upstreamError ?? "", totalCount: data.totalCount ?? models.length, truncated: data.truncated === true,
      }, Date.now());
      saved = new Set(data.saved.map((m) => m.modelId));
      unlisted = data.removedSaved ?? [];
      keptInUse = [];
      const ids = new Set(models.map((m) => m.id));
      selected = new Set([...selected].filter((id) => ids.has(id)));
    } catch (err) {
      if (ticket.current()) listState = fail(listState, ticket.gen, errorText(err));
    }
  }
  void load();
  $effect(() => () => guard.cancel());

  const needle = $derived(query.trim().toLowerCase());
  /** What the search and "hide added" leave; the kind filter counts and narrows these. */
  const searched = $derived(upstream.filter((m) =>
    (!needle || m.id.toLowerCase().includes(needle) || m.baseId.toLowerCase().includes(needle)) && !(hideAdded && saved.has(m.id))));
  const kindCounts = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const m of searched) counts.set(m.kind, (counts.get(m.kind) ?? 0) + 1);
    return counts;
  });
  /** "All" and every kind with a model; the kind in use stays while a search empties it. */
  const kindOptions = $derived([
    { value: "all", label: t("upstream.kindAll"), count: searched.length },
    ...[...new Set<string>([...MODEL_KINDS, ...kindCounts.keys()])]
      .filter((value) => (kindCounts.get(value) ?? 0) > 0 || value === kind)
      .map((value) => ({ value, label: modelKindBadge(value), count: kindCounts.get(value) ?? 0, title: modelKindLabel(value) })),
  ]);
  const filtered = $derived(kind === "all" ? searched : searched.filter((m) => m.kind === kind));

  /** Newest snapshot first: a full date beats a month and day without a year. */
  const snapshotRank = (m: UpstreamModel) => {
    const digits = (m.snapshotTag ?? "").replace(/\D/g, "");
    return digits.length === 4 ? "0000" + digits : digits;
  };
  type Row = { model: UpstreamModel; more: number; open: boolean; child: boolean };
  const rows = $derived.by((): Row[] => {
    if (!collapse) return filtered.map((model) => ({ model, more: 0, open: false, child: false }));
    const groups = new Map<string, UpstreamModel[]>();
    for (const m of filtered) {
      const members = groups.get(m.baseId);
      if (members) members.push(m);
      else groups.set(m.baseId, [m]);
    }
    const out: Row[] = [];
    for (const [baseId, members] of groups) {
      const dated = members.filter((m) => m.snapshotTag !== null).sort((a, b) => snapshotRank(b).localeCompare(snapshotRank(a)));
      // The undated name heads its snapshots; without one the newest snapshot does.
      const head = members.find((m) => m.snapshotTag === null) ?? dated[0]!;
      const rest = members.filter((m) => m !== head && m.snapshotTag !== null).sort((a, b) => snapshotRank(b).localeCompare(snapshotRank(a)));
      const open = expanded.has(baseId);
      out.push({ model: head, more: rest.length, open, child: false });
      if (open) for (const model of rest) out.push({ model, more: 0, open: false, child: true });
    }
    return out;
  });
  const folded = $derived(filtered.length - rows.length);
  const shown = $derived(rows.slice(0, limit));
  // A new filter starts from the first page again.
  $effect(() => {
    void needle; void kind; void hideAdded; void collapse;
    limit = PAGE;
  });

  function toggleGroup(baseId: string) {
    const next = new Set(expanded);
    if (!next.delete(baseId)) next.add(baseId);
    expanded = next;
  }
  function toggle(id: string, on: boolean) {
    const next = new Set(selected);
    if (on) next.add(id);
    else next.delete(id);
    selected = next;
  }
  /** Every row the filters leave that is not in the catalog yet (a folded snapshot is not a row). */
  const selectable = $derived(rows.filter((row) => !saved.has(row.model.id)).map((row) => row.model.id));
  const allSelected = $derived(selectable.length > 0 && selectable.every((id) => selected.has(id)));
  function selectAll() {
    selected = new Set([...selected, ...selectable]);
  }
  const selectedNew = $derived([...selected].filter((id) => !saved.has(id)));
  const selectedSaved = $derived([...selected].filter((id) => saved.has(id)));
  const byId = $derived(new Map(upstream.map((m) => [m.id, m])));
  /** A realtime or moderation model is among the chosen ones: no slot will offer it. */
  const isolatedChosen = $derived(selectedNew.some((id) => ISOLATED_MODEL_KINDS.includes(byId.get(id)?.kind ?? "")));

  function mark(ids: string[], on: boolean) {
    const next = new Set(pending);
    for (const id of ids) {
      if (on) next.add(id);
      else next.delete(id);
    }
    pending = next;
  }
  const without = (set: Set<string>, ids: string[]) => {
    const next = new Set(set);
    for (const id of ids) next.delete(id);
    return next;
  };
  /** What the listing said about a model, sent along so the catalog keeps it: only what was stated, never a guess. */
  function entry(id: string) {
    const m = byId.get(id);
    return {
      modelId: id,
      ...(m?.kindKnown ? { kind: m.kind } : {}),
      ...(m?.visionStated ? { supportsVision: m.supportsVision } : {}),
      ...(m?.contextWindow ? { contextWindow: m.contextWindow } : {}),
      ...(m?.maxOutputTokens ? { maxOutputTokens: m.maxOutputTokens } : {}),
      ...(m?.meta ? { meta: m.meta } : {}),
      metaSource: "provider",
    };
  }

  /** The models as requests: each within the service's count and its body size. */
  function imports(ids: string[]) {
    const encoder = new TextEncoder();
    const out: Array<Array<ReturnType<typeof entry>>> = [];
    let size = 0;
    for (const id of ids) {
      const item = entry(id);
      const bytes = encoder.encode(JSON.stringify(item)).length + 1;
      const last = out.at(-1);
      if (!last || last.length >= BATCH || size + bytes > BATCH_BYTES) {
        out.push([item]);
        size = bytes;
      } else {
        last.push(item);
        size += bytes;
      }
    }
    return out;
  }

  async function add(ids: string[]) {
    ids = ids.filter((id) => !pending.has(id));
    if (!ids.length) return;
    const many = ids.length > 1;
    mark(ids, true);
    if (many) batchBusy = true;
    let done = 0;
    try {
      for (const models of imports(ids)) {
        const result = await api<{ added: string[]; updated: string[] }>("providers/" + enc(provider.id) + "/models/batch", "POST", { models });
        const stored = [...result.added, ...result.updated];
        saved = new Set([...saved, ...stored]);
        fresh = new Set([...fresh, ...result.added]);
        selected = without(selected, stored);
        done += stored.length;
      }
      toast(many ? t("upstream.addedMany", { n: done }) : t("upstream.addedToast", { id: ids[0]! }));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      mark(ids, false);
      if (many) batchBusy = false;
    }
  }

  /** Removes saved models; one a slot still names stays, and the answer says which slots. Returns what stayed. */
  async function remove(ids: string[], ask: boolean): Promise<ModelBatchRemoval["skippedInUse"] | null> {
    ids = ids.filter((id) => !pending.has(id));
    if (!ids.length) return null;
    const many = ids.length > 1;
    if (ask && !(await confirmAction({
      title: many ? t("upstream.removeManyTitle", { n: ids.length }) : t("catalog.removeTitle", { id: ids[0]! }),
      body: t("catalog.removeBody"), confirmLabel: t("catalog.removeConfirm"), danger: true,
    }))) return null;
    mark(ids, true);
    if (many) batchBusy = true;
    const kept: ModelBatchRemoval["skippedInUse"] = [];
    let gone = 0;
    try {
      for (let at = 0; at < ids.length; at += BATCH) {
        const result = await api<ModelBatchRemoval>("providers/" + enc(provider.id) + "/models/batch", "DELETE", { modelIds: ids.slice(at, at + BATCH) });
        saved = without(saved, result.deleted);
        fresh = without(fresh, result.deleted);
        selected = without(selected, result.deleted);
        unlisted = unlisted.filter((id) => !result.deleted.includes(id));
        kept.push(...result.skippedInUse);
        gone += result.deleted.length;
      }
      if (gone) toast(many ? t("upstream.removedMany", { n: gone }) : t("catalog.removed", { id: ids[0]! }));
      if (kept.length === 1) toast(t("upstream.inUse", { id: kept[0]!.modelId, slots: list(kept[0]!.slots.map(slotNameLabel)) }), "danger");
      else if (kept.length) toast(t("upstream.inUseMany", { n: kept.length }), "danger");
      return kept;
    } catch (err) {
      toast(errorText(err), "danger");
      return null;
    } finally {
      mark(ids, false);
      if (many) batchBusy = false;
    }
  }
  async function removeUnlisted() {
    const kept = await remove(unlisted, true);
    if (kept) keptInUse = kept;
  }
  const keptSlots = (id: string) => keptInUse.find((item) => item.modelId === id)?.slots ?? [];
</script>

<Drawer title={t("upstream.title")} subtitle={t("upstream.sub", { id: provider.id })} busy={batchBusy} {onclose}>
  <div class="form">
    {#if unlisted.length}
      <Notice tone="warn">
        <div class="up-unlisted">
          <div class="notice-row">
            <span class="grow">{t("upstream.unlisted", { n: unlisted.length, id: provider.id })}</span>
            <button class="btn sm" type="button" disabled={batchBusy || unlisted.some((id) => pending.has(id))} onclick={removeUnlisted}>{t("upstream.unlistedRemove")}</button>
          </div>
          <details>
            <summary>{t("upstream.unlistedShow")}</summary>
            <ul>
              {#each unlisted as id (id)}
                <li><span class="mono">{id}</span>{#if keptSlots(id).length}<span class="up-kept">{t("upstream.unlistedKept", { slots: list(keptSlots(id).map(slotNameLabel)) })}</span>{/if}</li>
              {/each}
            </ul>
          </details>
        </div>
      </Notice>
    {/if}
    <div class="up-filters">
      <div class="toolbar">
        <div class="search grow"><Icon name="search" size={14} /><input class="input" type="search" placeholder={t("upstream.search")} aria-label={t("upstream.search")} bind:value={query} /></div>
        <button class="btn" type="button" onclick={load} disabled={fetching || batchBusy}><Icon name="refresh" size={14} />{t("upstream.refetch")}</button>
      </div>
      {#if upstream.length}
        <Tabs pills label={t("upstream.kindFilter")} options={kindOptions} value={kind} onchange={(value) => (kind = value)} />
        <div class="up-toggles">
          <label class="up-toggle"><Switch checked={hideAdded} label={t("upstream.hideAdded")} onchange={(value) => (hideAdded = value)} /><span>{t("upstream.hideAdded")}</span></label>
          <label class="up-toggle"><Switch checked={collapse} label={t("upstream.collapse")} onchange={(value) => (collapse = value)} /><span>{t("upstream.collapse")}</span></label>
        </div>
      {/if}
    </div>
    {#if error}<Notice tone="danger">{error}</Notice>{/if}
    {#if listing?.truncated}<Notice tone="warn">{t("upstream.truncated", { total: listing.totalCount, max: upstream.length })}</Notice>{/if}
    {#if fetching && !upstream.length}
      <div class="loading"><span class="spin"><Icon name="loader" /></span>{t("upstream.loading")}</div>
    {:else if upstream.length}
      <div class="up-status">
        <span class="fg-2 tnum" role="status">
          {t("upstream.showing", { shown: filtered.length, total: listing?.totalCount ?? upstream.length })}{#if folded > 0}<span class="up-folded">{t("upstream.folded", { n: folded })}</span>{/if}
        </span>
        <span class="row">
          <button class="btn ghost sm" type="button" disabled={!selectable.length || allSelected} onclick={selectAll}>{t("upstream.selectAll")}</button>
          <button class="btn ghost sm" type="button" disabled={!selected.size} onclick={() => (selected = new Set())}>{t("upstream.clearSelection")}</button>
        </span>
      </div>
      {#if isolatedChosen}<p class="panel-note"><Icon name="info" size={14} /><span>{t("upstream.isolatedNote")}</span></p>{/if}
      {#if rows.length}
        <ul class="up-list">
          {#each shown as row (row.model.id)}
            {@const m = row.model}
            {@const added = saved.has(m.id)}
            <li class="up-row" class:child={row.child}>
              <Checkbox hideLabel label={t("upstream.selectNamed", { id: m.id })} checked={selected.has(m.id)} disabled={pending.has(m.id)} onchange={(on) => toggle(m.id, on)} />
              <div class="up-main">
                <span class="mono up-id" title={m.id}>{m.id}</span>
                <span class="up-badges">
                  <Badge outline={m.kind === "chat"} title={modelKindLabel(m.kind)}>{modelKindBadge(m.kind)}</Badge>
                  {#if m.contextWindow}<Badge title={t("catalog.window", { n: tokensShort(m.contextWindow) })}><span class="tnum">{tokensShort(m.contextWindow)}</span></Badge>{/if}
                  {#if m.supportsVision}<Badge>{t("slots.vision")}</Badge>{/if}
                  {#if row.more}
                    <button class="up-more" type="button" aria-expanded={row.open} aria-label={t("upstream.snapshotsOf", { n: row.more, id: m.baseId })} onclick={() => toggleGroup(m.baseId)}>
                      <span class="tnum">{t("upstream.snapshots", { n: row.more })}</span><Icon name={row.open ? "chevron-up" : "chevron-down"} size={12} />
                    </button>
                  {/if}
                </span>
              </div>
              <div class="up-actions">
                {#if added}
                  <Badge tone="ok"><Icon name="check" size={12} />{t("upstream.added")}</Badge>
                  <button class="btn ghost icon sm danger" type="button" disabled={pending.has(m.id)} aria-label={t("upstream.removeNamed", { id: m.id })} title={t("upstream.removeNamed", { id: m.id })}
                    onclick={() => remove([m.id], !fresh.has(m.id))}><Icon name="x" size={14} /></button>
                {:else}
                  <button class="btn ghost sm" type="button" disabled={pending.has(m.id)} aria-label={t("upstream.addNamed", { id: m.id })} onclick={() => add([m.id])}><Icon name="plus" size={14} />{t("common.add")}</button>
                {/if}
              </div>
            </li>
          {/each}
        </ul>
        {#if rows.length > limit}
          <button class="btn sm up-more-rows" type="button" onclick={() => (limit += PAGE)}>{t("upstream.showMore", { n: Math.min(PAGE, rows.length - limit) })}</button>
        {/if}
      {:else}
        <Empty title={t("upstream.noMatch")} hint={t("upstream.tryOther")} />
      {/if}
    {:else if !error}
      <!-- A failed fetch already says why the list is empty. -->
      <Empty title={t("upstream.noModels")} />
    {/if}
  </div>
  {#snippet footer()}
    {#if selected.size}<span class="start fg-2 tnum">{t("upstream.selected", { n: selected.size })}</span>{/if}
    {#if selectedSaved.length}
      <button class="btn danger" type="button" disabled={batchBusy} onclick={() => remove(selectedSaved, true)}>{t("upstream.removeSelected", { n: selectedSaved.length })}</button>
    {/if}
    {#if selectedNew.length}
      <button class="btn primary" type="button" disabled={batchBusy} onclick={() => add(selectedNew)}><Icon name="plus" size={16} />{t("upstream.addSelected", { n: selectedNew.length })}</button>
    {/if}
    <button class="btn" class:primary={!selectedNew.length} type="button" disabled={batchBusy} onclick={onclose}>{t("common.done")}</button>
  {/snippet}
</Drawer>

<style>
  .up-filters { display: grid; gap: 12px; min-width: 0; }
  .up-toggles { display: flex; flex-wrap: wrap; gap: 8px 20px; }
  .up-toggle { display: inline-flex; align-items: center; gap: 10px; min-height: var(--h-sm); cursor: pointer; }
  .up-status { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 12px; min-width: 0; font-size: var(--text-sm); line-height: var(--lh-sm); }
  .up-folded { margin-left: 12px; }
  .up-list { display: grid; margin: 0; padding: 0; list-style: none; border: var(--hairline) solid var(--border); border-radius: var(--r); }
  .up-row { display: flex; align-items: center; gap: 12px; min-width: 0; padding: 8px 12px; }
  .up-row + .up-row { border-top: var(--hairline) solid var(--border); }
  /* A snapshot sits under the model it belongs to. */
  .up-row.child { padding-left: 28px; background: var(--bg-subtle); }
  .up-main { display: flex; flex: 1 1 0; flex-wrap: wrap; align-items: center; gap: 4px 8px; min-width: 0; }
  .up-id { flex: 1 1 160px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .up-badges { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; min-width: 0; }
  .up-actions { display: flex; flex-shrink: 0; align-items: center; justify-content: flex-end; gap: 4px; }
  .up-more {
    display: inline-flex; align-items: center; gap: 4px; height: var(--h-inline); padding: 0 6px 0 8px; border: var(--hairline) solid var(--border);
    border-radius: var(--r-full); background: transparent; color: var(--fg-2); font-size: var(--text-sm); line-height: 16px; white-space: nowrap; cursor: pointer;
  }
  .up-more:hover { background: var(--fill-2); color: var(--fg); }
  .up-more-rows { justify-self: center; }
  .up-unlisted { display: grid; gap: 6px; min-width: 0; }
  .up-unlisted summary { color: inherit; font-size: var(--text-sm); line-height: var(--lh-sm); cursor: pointer; }
  .up-unlisted ul { display: grid; gap: 2px; margin: 6px 0 0; padding: 0; list-style: none; font-size: var(--text-sm); line-height: var(--lh-sm); overflow-wrap: anywhere; }
  .up-kept { margin-left: 8px; color: var(--fg-2); }
</style>
