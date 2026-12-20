<script lang="ts">
  import Tabs from "../../components/Tabs.svelte";
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import { untrack } from "svelte";
  import { api, errorText } from "../../lib/api";
  import { dataOf, errorOf, fail, idle, loading as loadingState, settle, type AsyncState } from "../../lib/async-state";
  import { codeList, joinList } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { closeIf, none, type Overlay } from "../../lib/overlay";
  import type { MarketplaceItem, MarketplaceResponse, MarketplaceSkillItem, PluginView } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import InstallConfirmDrawer from "./InstallConfirmDrawer.svelte";
  import { deprecationText, pluginDesc, pluginName, retirementText } from "../labels";
  import { CATEGORY_IDS, categoryName, type Category, kindLabel, matchesCategory, riskMeta } from "./meta";
  import { matchingRetired, offersItem } from "./retired-search";
  import SourcesDrawer from "./SourcesDrawer.svelte";

  /** `refreshKey` changes when the page header asks for a fresh fetch. */
  let { refreshKey = 0, onloading, oninstalled }: { refreshKey?: number; onloading?: (loading: boolean) => void; oninstalled: () => void } = $props();

  /** What is on top of the store: the install review or the sources, never both. */
  type OverMap = { install: { item: MarketplaceItem }; sources: object };
  type Over = Overlay<OverMap>;

  /** Every request carries the next number: an older answer never replaces a newer one (a refresh over a load). */
  let counter = 0;
  let storeState = $state<AsyncState<MarketplaceResponse>>(idle);
  const store = $derived(dataOf(storeState));
  const loading = $derived(storeState.status === "loading");
  const error = $derived(errorOf(storeState));
  let query = $state("");
  let category = $state<Category>("all");
  let overlay = $state<Over>(none);
  let busySkill = $state("");
  // The key the page header had when this tab mounted: only a later click refreshes the sources.
  let seenKey = untrack(() => refreshKey);

  async function load(refresh = false) {
    const mine = ++counter;
    storeState = loadingState(storeState, mine);
    onloading?.(true);
    try {
      const next = await api<MarketplaceResponse>("marketplace" + (refresh ? "?refresh=1" : ""));
      storeState = settle(storeState, mine, next, Date.now());
      if (refresh && mine === counter) toast(t("market.refreshed"));
    } catch (err) {
      storeState = fail(storeState, mine, errorText(err));
    } finally {
      onloading?.(storeState.status === "loading");
    }
  }
  void load();

  // Only the header's refresh button reloads on its own; a failure waits for Retry instead of looping.
  $effect(() => {
    if (refreshKey === seenKey) return;
    seenKey = refreshKey;
    untrack(() => void load(true));
  });

  const sourceName = (id: string) => store?.sources.find((s) => s.id === id)?.name ?? id;
  const failed = $derived((store?.sources ?? []).filter((s) => s.enabled && s.error));
  const items = $derived.by(() => {
    const needle = query.trim().toLowerCase();
    return (store?.items ?? []).filter((item) => matchesCategory(item, category) && (!needle
      || [pluginName(item), item.name, item.id, pluginDesc(item), item.description ?? "", item.author ?? "", item.category ?? ""].some((text) => text.toLowerCase().includes(needle))));
  });
  const legacy = $derived((store?.sources ?? []).reduce((n, s) => n + (s.enabled ? (s.legacy ?? 0) : 0), 0));
  const filtered = $derived(query !== "" || category !== "all");
  /** Retired official items the search names (older services send no list); a replacement offered here gets a link. */
  const retiredMatches = $derived(matchingRetired(store?.retired, store?.items ?? [], query));
  const hasItem = (id: string, kind: "plugin" | "skill") => offersItem(store?.items ?? [], id, kind);

  /** A skill grants nothing, so it installs with one click and starts disabled. */
  async function installSkill(item: MarketplaceSkillItem) {
    busySkill = item.sourceId + "/" + item.id;
    try {
      const update = item.installedVersion !== null;
      await api("marketplace/install", "POST", { sourceId: item.sourceId, itemId: item.id });
      toast(t(update ? "market.skillUpdated" : "market.skillInstalled", { name: pluginName(item) }));
      oninstalled();
      await load();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busySkill = "";
    }
  }

  function installed(_plugin: PluginView) {
    overlay = closeIf<OverMap>(overlay, "install");
    oninstalled();
    void load();
  }
</script>

<Section title={t("market.title")} description={t("market.desc")}>
  {#snippet actions()}<button class="btn sm" type="button" disabled={!store} onclick={() => (overlay = { kind: "sources" })}><Icon name="settings" size={14} />{t("market.sources")}</button>{/snippet}

  {#if error && store}<Notice tone="danger">{t("common.loadFailedWith", { error })}</Notice>{/if}
  {#each failed as source (source.id)}
    <Notice tone="warn"><span>{t("market.sourceFailed", { name: source.name, error: source.error ?? "" })}</span></Notice>
  {/each}
  {#if legacy}<Notice>{t("market.legacy", { n: legacy })}</Notice>{/if}

  <div class="toolbar store-toolbar">
    <div class="search grow"><Icon name="search" size={14} /><input class="input sm" type="search" placeholder={t("market.search")} aria-label={t("market.search")} bind:value={query} /></div>
    <Tabs pills label={t("market.category")} value={category} onchange={(next) => (category = next)}
      options={CATEGORY_IDS.map((option) => ({ value: option, label: categoryName(option) }))} />
  </div>

  {#if store && retiredMatches.length > 0}
    <div class="retired-hint">
      <Notice tone="info">
        <span>{t("market.retiredTitle")}</span>
        <ul class="retired-list">
          {#each retiredMatches as entry (entry.kind + ":" + entry.id)}
            <li class="retired-entry">
              <span class="retired-text"><code class="mono">{entry.id}</code> <span class="break-anywhere">{retirementText(entry)}</span></span>
              {#if entry.replacedBy && hasItem(entry.replacedBy, entry.kind)}
                {@const target = entry.replacedBy}
                <button class="btn sm" type="button" onclick={() => { query = target; category = "all"; }}><Icon name="search" size={14} />{t("market.retiredView", { id: target })}</button>
              {/if}
            </li>
          {/each}
        </ul>
      </Notice>
    </div>
  {/if}

  {#if !store && loading}
    <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
  {:else if !store && error}
    <div class="card">
      <Empty icon="alert" title={t("common.loadFailed")} hint={error}>
        {#snippet action()}<button class="btn" type="button" onclick={() => void load()}><Icon name="refresh" size={14} />{t("common.retry")}</button>{/snippet}
      </Empty>
    </div>
  {:else if store && !store.sources.some((s) => s.enabled)}
    <div class="card">
      <Empty icon="store" title={t("market.allOff")} hint={t("market.allOffHint")}>
        {#snippet action()}<button class="btn" type="button" onclick={() => (overlay = { kind: "sources" })}>{t("market.sources")}</button>{/snippet}
      </Empty>
    </div>
  {:else if store && items.length}
    <div class="store-grid">
      {#each items as item (item.sourceId + "/" + item.kind + "/" + item.id)}
        {@const risk = riskMeta(item.risk)}
        {@const upToDate = item.installedVersion !== null && !item.updateAvailable}
        <article class="store-card">
          <header class="store-card-head">
            <span class="store-card-icon"><Icon name={item.kind === "plugin" ? "plug" : item.kind === "skill" ? "book" : "layers"} size={16} /></span>
            <span class="grow stack"><span class="store-card-title truncate" title={pluginName(item)}>{pluginName(item)}</span><span class="mono fg-2 truncate" title={item.id}>{item.id}</span></span>
          </header>
          <div class="row wrap">
            <Badge tone="accent">{kindLabel(item.kind)}</Badge>
            <Badge mono outline>v{item.version}</Badge>
            <Badge tone={risk.tone} title={risk.title}><Icon name="shield" size={12} />{risk.label}</Badge>
            <Badge outline>{categoryName(item.category)}</Badge>
            {#if item.deprecated}<Badge tone="warn" title={deprecationText({ replacedBy: item.replacedBy ?? null })}>{t("deprecated.badge")}</Badge>{/if}
          </div>
          <p class="store-card-desc clamp-3" title={pluginDesc(item)}>{pluginDesc(item)}</p>
          {#if item.deprecated}
            <span class="store-card-meta warn-fg"><Icon name="info" size={12} /><span class="break-anywhere">{deprecationText({ replacedBy: item.replacedBy ?? null })}</span></span>
          {/if}
          {#if item.kind !== "skill" && (item.permissions.network.length || item.permissions.secrets.length)}
            <span class="store-card-meta">
              {#if item.permissions.network.length}<span class="store-card-perm"><Icon name="globe" size={12} />{t("market.outbound")}{codeList(item.permissions.network)}</span>{/if}
              {#if item.permissions.secrets.length}<span class="store-card-perm"><Icon name="key" size={12} />{t("market.secretKinds")}{codeList(item.permissions.secrets)}</span>{/if}
            </span>
          {/if}
          <footer class="store-card-foot">
            <span class="meta fg-2" title={joinList([item.author, sourceName(item.sourceId)])}>{#if item.author}<span>{item.author}</span>{/if}<span>{sourceName(item.sourceId)}</span></span>
            {#if item.kind === "skill" && item.compatible && (!upToDate)}
              {@const skillUpdate = item.installedVersion !== null}
              {@const working = busySkill === item.sourceId + "/" + item.id}
              <button class="btn sm primary" type="button" disabled={busySkill !== ""} title={t("market.skillTip")} onclick={() => void installSkill(item)}>
                <span class:spin={working}><Icon name={working ? "loader" : "download"} size={14} /></span>{working ? t("install.installing") : t(skillUpdate ? "market.updateSkill" : "market.installSkill")}
              </button>
            {:else if upToDate}
              <Badge tone="ok" dot>{t("market.installed", { v: item.installedVersion ?? "" })}</Badge>
            {:else if !item.compatible}
              <button class="btn sm" type="button" disabled title={t("market.needsCoreTip", { v: item.minCoreVersion })}>{t("market.needsCore", { v: item.minCoreVersion })}</button>
            {:else if !item.installable}
              <button class="btn sm" type="button" disabled title={t("market.unsupportedTip")}>{t("market.unsupported")}</button>
            {:else if item.updateAvailable}
              <button class="btn sm primary" type="button" onclick={() => (overlay = { kind: "install", item })} title={t("market.upgradeTip", { v: item.installedVersion ?? "" })}><Icon name="download" size={14} />{t("market.upgradeTo", { v: item.version })}</button>
            {:else}
              <button class="btn sm" class:primary={!item.deprecated} type="button" onclick={() => (overlay = { kind: "install", item })}><Icon name="download" size={14} />{t("common.install")}</button>
            {/if}
          </footer>
        </article>
      {/each}
    </div>
  {:else if store}
    <div class="card">
      <Empty icon="search" title={filtered ? t("market.noMatch") : t("market.emptyStore")} hint={filtered ? t("market.tryOther") : t("market.maybeLater")}>
        {#snippet action()}
          {#if filtered}<button class="btn sm" type="button" onclick={() => { query = ""; category = "all"; }}><Icon name="x" size={14} />{t("common.clearFilters")}</button>{/if}
        {/snippet}
      </Empty>
    </div>
  {/if}
</Section>

{#if overlay.kind === "install"}<InstallConfirmDrawer item={overlay.item} sourceName={sourceName(overlay.item.sourceId)} onclose={() => (overlay = closeIf<OverMap>(overlay, "install"))} oninstalled={installed} />{/if}
{#if overlay.kind === "sources" && store}<SourcesDrawer sources={store.sources} onclose={() => (overlay = closeIf<OverMap>(overlay, "sources"))} onchange={(sources) => { if (store) storeState = settle(storeState, ++counter, { ...store, sources }, Date.now()); void load(); }} />{/if}

<style>
  .retired-hint { margin-bottom: 16px; }
  .retired-list { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; min-width: 0; }
  .retired-entry { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; min-width: 0; }
  .retired-text { flex: 1 1 220px; min-width: 0; overflow-wrap: anywhere; }
  .retired-entry .btn { flex-shrink: 0; }
</style>
