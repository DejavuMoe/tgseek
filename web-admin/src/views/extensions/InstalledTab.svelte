<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import Setting from "../../components/Setting.svelte";
  import Stats, { type StatItem } from "../../components/Stats.svelte";
  import Switch from "../../components/Switch.svelte";
  import { api, ApiError, enc, errorText } from "../../lib/api";
  import { datetime, relative } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Job, MarketplaceItem, MarketplaceResponse, PluginState, PluginView } from "../../lib/types";
  import { confirmAction, navigate, toast } from "../../lib/ui.svelte";
  import InstallConfirmDrawer from "./InstallConfirmDrawer.svelte";
  import { deprecationText, retirementText } from "../labels";
  import DevModePanel from "./DevModePanel.svelte";
  import { isPluginState, PERMISSION_DOMAINS, permissionMeta, riskMeta, sourceMeta, stateMeta } from "./meta";
  import PluginConfigDrawer from "./PluginConfigDrawer.svelte";
  import PluginDetailDrawer from "./PluginDetailDrawer.svelte";
  import UninstallModal from "./UninstallModal.svelte";

  /** `onchanged`: the list was reloaded (the page header counts the retired items). */
  let { refreshKey = 0, onchanged }: { refreshKey?: number; onchanged?: () => void } = $props();

  let plugins = $state<PluginView[] | null>(null);
  /** The service has no plugin engine in this mode (the route is missing or not enabled). */
  let unsupported = $state(false);
  let jobs = $state<Job[]>([]);
  let templateCount = $state(0);
  let loaded = $state(false);
  let error = $state("");
  let pending = $state<Record<string, boolean>>({});
  let reloading = $state<Record<string, boolean>>({});
  let configuring = $state<PluginView | null>(null);
  let inspecting = $state<PluginView | null>(null);
  let removing = $state<{ id: string; name: string; jobs: number } | null>(null);
  /** Newer versions the enabled marketplace sources offer, by plugin id. */
  let upgrades = $state<Record<string, { item: MarketplaceItem; sourceName: string }>>({});
  let upgrading = $state<{ item: MarketplaceItem; sourceName: string } | null>(null);

  async function load() {
    try {
      // Jobs and templates only add detail; the plugin list itself must load.
      const [pl, j, tpl] = await Promise.all([
        api<{ plugins: PluginView[] }>("plugins"),
        api<{ jobs: Job[] }>("jobs").catch(() => ({ jobs: [] as Job[] })),
        api<{ playbooks?: unknown[]; templates?: unknown[] }>("playbooks").catch(() => ({ playbooks: [] })),
      ]);
      plugins = pl.plugins;
      jobs = j.jobs;
      templateCount = (tpl.templates ?? tpl.playbooks ?? []).length;
      error = "";
      unsupported = false;
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 503)) unsupported = true;
      else error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  $effect(() => { void refreshKey; void load(); void loadUpgrades(); });

  /** Reads the cached marketplace index; without it the rows simply show no upgrade button. */
  async function loadUpgrades() {
    try {
      const store = await api<MarketplaceResponse>("marketplace");
      const next: typeof upgrades = {};
      for (const item of store.items) {
        if (item.kind === "skill" || !item.updateAvailable || !item.installable || !item.compatible) continue;
        if (next[item.id]) continue; // several sources: the first one listed wins, as in the store

        next[item.id] = { item, sourceName: store.sources.find((s) => s.id === item.sourceId)?.name ?? item.sourceId };
      }
      upgrades = next;
    } catch {
      upgrades = {};
    }
  }

  function upgraded() {
    upgrading = null;
    void load();
    void loadUpgrades();
  }

  /** Templates a plugin provides: registered ones while it runs, declared ones while it is off. */
  const templatesOf = (p: PluginView) => [...new Set([...(p.contributes?.playbooks ?? []), ...(p.templateIds ?? [])])];

  const lifecycle = (p: PluginView): PluginState => (p.state && isPluginState(p.state) ? p.state : p.active ? "active" : p.error ? "error" : p.enabled ? "mounting" : "disabled");
  const inTransit = $derived((plugins ?? []).some((p) => stateMeta(lifecycle(p)).busy));
  // A plugin in transit settles on its own: keep the list fresh until it does.
  $effect(() => {
    if (!inTransit) return;
    const timer = setInterval(async () => {
      try { plugins = (await api<{ plugins: PluginView[] }>("plugins")).plugins; } catch { /* next tick retries */ }
    }, 1500);
    return () => clearInterval(timer);
  });

  const corePlugins = $derived((plugins ?? []).filter((p) => p.kind !== "extension"));
  const extensions = $derived((plugins ?? []).filter((p) => p.kind === "extension"));
  const jobsUsing = (templateIds: string[]) => jobs.filter((j) => j.playbookId !== null && templateIds.includes(j.playbookId));

  const stats = $derived.by((): StatItem[] => {
    const list = plugins ?? [];
    const active = list.filter((p) => p.active).length;
    const failed = list.filter((p) => lifecycle(p) === "error").length;
    const tools = list.reduce((n, p) => n + (p.active ? (p.contributes?.tools.length ?? 0) : 0), 0);
    const loops = list.reduce((n, p) => n + (p.active ? (p.contributes?.intervals ?? 0) : 0), 0);
    return [
      { label: t("ext.stat.running"), value: String(active), unit: "/ " + list.length, dot: failed ? "danger" : active ? "ok" : "off", sub: failed ? t("ext.stat.failed", { n: failed }) : t("ext.stat.runningSub") },
      { label: t("ext.stat.templates"), value: String(templateCount), sub: t("ext.stat.templatesSub") },
      { label: t("ext.stat.tools"), value: String(tools), sub: t("ext.stat.toolsSub") },
      { label: t("ext.stat.loops"), value: String(loops), sub: t("ext.stat.loopsSub") },
    ];
  });

  function replacePlugin(next: PluginView) {
    if (plugins) plugins = plugins.map((p) => (p.id === next.id ? next : p));
  }

  async function toggle(p: PluginView, enabled: boolean) {
    if (!enabled) {
      const affected = jobsUsing(templatesOf(p)).filter((j) => j.enabled);
      const body = affected.length ? t("inst.disableBlocked", { n: affected.length }) : t("inst.disableBody");
      if (!(await confirmAction({ title: t("inst.disableTitle", { name: p.name }), body, confirmLabel: t("common.disable") }))) return;
    }
    pending[p.id] = true;
    try {
      replacePlugin((await api<{ plugin: PluginView }>("plugins/" + enc(p.id) + (enabled ? "/enable" : "/disable"), "POST")).plugin);
      toast(t(enabled ? "inst.enabledToast" : "inst.disabledToast", { name: p.name }));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      pending[p.id] = false;
    }
    void load();
  }

  async function reload(p: PluginView) {
    reloading[p.id] = true;
    try {
      const next = (await api<{ plugin: PluginView }>("plugins/" + enc(p.id) + "/reload", "POST")).plugin;
      replacePlugin(next);
      toast(next.generation ? t("inst.reloadedToast", { name: p.name, n: next.generation }) : t("inst.reloadedPlain", { name: p.name }));
    } catch (err) {
      toast(err instanceof ApiError && err.data.code === "PLUGIN_DISABLED" ? t("inst.reloadNeedsEnable", { name: p.name }) : errorText(err), "danger");
    } finally {
      reloading[p.id] = false;
    }
    void load();
  }
</script>

{#if error && plugins}<Notice tone="danger">{t("common.loadFailedWith", { error })}</Notice>{/if}

{#if !loaded}
  <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
{:else if unsupported}
  <div class="card"><Empty icon="plug" title={t("ext.noEngine")} /></div>
{:else if !plugins}
  <div class="card">
    <Empty icon="alert" title={t("common.loadFailed")} hint={error}>
      {#snippet action()}<button class="btn" type="button" onclick={() => void load()}><Icon name="refresh" size={14} />{t("common.retry")}</button>{/snippet}
    </Empty>
  </div>
{:else}
  <div class="card"><Stats items={stats} compact /></div>

  <Section title={t("inst.extTitle")} description={t("inst.extDesc")}>
    {#snippet actions()}<button class="btn sm" type="button" onclick={() => navigate("extensions", "market")}><Icon name="store" size={14} />{t("inst.browse")}</button>{/snippet}
    {#if extensions.length}
      <div class="card settings">{#each extensions as p (p.id)}{@render pluginRow(p)}{/each}</div>
    {:else}
      <div class="card">
        <Empty icon="box" title={t("inst.empty")} hint={t("inst.emptyHint")}>
          {#snippet action()}<button class="btn primary" type="button" onclick={() => navigate("extensions", "market")}><Icon name="store" size={14} />{t("inst.goMarket")}</button>{/snippet}
        </Empty>
      </div>
    {/if}
  </Section>

  <!-- The core ships no built-in plugins today: the section appears only when a build adds some. -->
  {#if corePlugins.length}
    <Section title={t("inst.coreTitle")} description={t("inst.coreDesc")}>
      <div class="card settings">{#each corePlugins as p (p.id)}{@render pluginRow(p)}{/each}</div>
    </Section>
  {/if}

  <DevModePanel />
{/if}

{#snippet pluginRow(p: PluginView)}
  {@const state = lifecycle(p)}
  {@const st = stateMeta(state)}
  {@const risk = p.risk ? riskMeta(p.risk) : null}
  {@const src = p.kind === "extension" && p.source ? sourceMeta(p.source) : null}
  {@const c = p.contributes}
  {@const used = jobsUsing(c?.playbooks ?? [])}
  {@const upgrade = p.removable ? upgrades[p.id] : undefined}
  {@const configurable = Boolean(p.configSchema) || Object.keys(p.config ?? {}).length > 0}
  {@const unusable = state === "error" && !p.enabled && p.lastError?.code === "bundle_unusable"}
  <Setting title={p.name} description={p.description ?? ""}>
    {#snippet heading()}
      <span class="dot {st.dot}" class:live={state === "active"}></span><span class="break-anywhere">{p.name}</span><Badge mono>{p.id}</Badge>
      {#if p.version}<Badge mono outline>v{p.version}</Badge>{/if}
      {#if src}<Badge tone={src.tone} title={src.title}>{src.label}</Badge>{/if}
      {#if risk}<Badge tone={risk.tone} title={risk.title}><Icon name="shield" size={12} />{risk.label}</Badge>{/if}
      {#if p.retired}<Badge tone="warn" title={retirementText(p.retired)}>{t("retired.badge")}</Badge>
      {:else if p.deprecated}<Badge tone="warn" title={deprecationText(p.deprecated)}>{t("deprecated.badge")}</Badge>{/if}
      <Badge tone={st.tone} title={st.title + (p.stateSince ? t("inst.stateSince", { when: datetime(p.stateSince) }) : "") + (p.generation ? " · " + t("inst.mountGen", { n: p.generation }) : "")}>
        {#if st.busy}<span class="spin"><Icon name="loader" size={12} /></span>{/if}{st.label}
      </Badge>
    {/snippet}
    {#snippet extra()}
      {#if p.retired}
        <span class="plugin-note warn retired-note">
          <Icon name="info" size={14} />
          <span class="grow">{retirementText(p.retired)} {t("retired.keepsWorking")}</span>
          {#if p.removable}
            <button class="btn sm danger-fg" type="button" disabled={pending[p.id]} onclick={() => (removing = { id: p.id, name: p.name, jobs: jobsUsing(templatesOf(p)).length })}>
              <Icon name="trash" size={14} />{t("inst.uninstall")}
            </button>
          {/if}
        </span>
      {/if}
      {#if p.deprecated && !p.retired}
        <span class="plugin-note warn deprecated-note">
          <Icon name="info" size={14} />
          <span class="grow">{deprecationText(p.deprecated)} {t("deprecated.advice")}</span>
          {#if p.deprecated.replacedBy}
            <button class="btn sm" type="button" onclick={() => navigate("extensions", "market")}><Icon name="store" size={14} />{t("deprecated.find")}</button>
          {/if}
        </span>
      {/if}
      {#if p.lastError}
        <span class="plugin-note {state === 'error' ? 'danger' : 'warn'}">
          <Icon name="alert" size={14} />
          <span>{state === "error" ? t("inst.mountFailed") : t("inst.lastError")}: {p.lastError.message}<span class="plugin-note-meta"><span class="mono">{p.lastError.code}</span> · {datetime(p.lastError.at)}</span></span>
        </span>
      {:else if p.error}
        <span class="plugin-note danger"><Icon name="alert" size={14} /><span>{p.error}</span></span>
      {/if}
      {#if p.lastMountedAt || p.lastStoppedAt}
        <span class="setting-desc plugin-times">
          {#if p.lastMountedAt}<span title={datetime(p.lastMountedAt)}>{t("inst.lastMounted", { when: relative(p.lastMountedAt) })}</span>{/if}
          {#if p.lastStoppedAt}<span title={datetime(p.lastStoppedAt)}>{t("inst.lastStopped", { when: relative(p.lastStoppedAt) })}</span>{/if}
        </span>
      {/if}
      {#if p.permissions && PERMISSION_DOMAINS.some((domain) => p.permissions?.[domain].length)}
        <span class="chips">
          {#each PERMISSION_DOMAINS as domain (domain)}
            {#if p.permissions[domain].length}
              {@const meta = permissionMeta(domain)}
              <Badge outline title={t("inst.permTip", { label: meta.label, list: p.permissions[domain].join(", ") })}><Icon name={meta.icon} size={12} />{meta.label} ×{p.permissions[domain].length}</Badge>
            {/if}
          {/each}
        </span>
      {/if}
      {#if p.active && c && (c.tools.length || c.playbooks.length || c.channels?.length || c.intervals)}
        <span class="chips">
          {#each c.channels ?? [] as platform (platform)}<Badge outline><Icon name="plug" size={12} />{t("inst.chip.channel")} <span class="mono">{platform}</span></Badge>{/each}
          {#each c.tools as tool (tool)}<Badge outline><Icon name="zap" size={12} />{t("inst.chip.tool")} <span class="mono">{tool}</span></Badge>{/each}
          {#each c.playbooks as id (id)}<Badge outline><Icon name="layers" size={12} />{t("inst.chip.template")} <span class="mono">{id}</span></Badge>{/each}
          {#if c.intervals}<Badge outline><Icon name="refresh" size={12} />{t("inst.chip.loop")} ×{c.intervals}</Badge>{/if}
          {#if used.length}<a class="chip-link" href="#/automation">{t("inst.jobsUsing", { n: used.length })}</a>{/if}
        </span>
      {:else if !p.active && p.templateIds?.length}
        <span class="chips">
          {#each p.templateIds as id (id)}<Badge outline><Icon name="layers" size={12} />{t("inst.chip.provides")} <span class="mono">{id}</span></Badge>{/each}
          {#if jobsUsing(p.templateIds).length}<a class="chip-link" href="#/automation">{t("inst.jobsBlocked", { n: jobsUsing(p.templateIds).length })}</a>{/if}
        </span>
      {/if}
    {/snippet}
    {#if state === "active"}
      <button class="btn sm" type="button" disabled={reloading[p.id] || pending[p.id]} onclick={() => reload(p)} title={t("inst.reloadTip")}>
        <span class:spin={reloading[p.id]}><Icon name="refresh" size={14} /></span>{t("inst.reload")}
      </button>
    {/if}
    {#if upgrade}
      <button class="btn sm primary" type="button" disabled={pending[p.id]} onclick={() => (upgrading = upgrade)} title={t("inst.upgradeTip", { source: upgrade.sourceName, v: upgrade.item.version })}>
        <Icon name="download" size={14} />{t("market.upgradeTo", { v: upgrade.item.version })}
      </button>
    {/if}
    <button class="btn sm" type="button" onclick={() => (inspecting = p)} title={t("inst.detailsTip")}>{t("inst.details")}</button>
    {#if p.kind === "extension" && configurable}
      <button class="btn sm" type="button" onclick={() => (configuring = p)} title={p.enabled ? t("inst.configTipOn") : t("inst.configTipOff")}>{t("inst.config")}</button>
    {/if}
    {#if p.removable}
      <button class="btn sm danger-fg" type="button" disabled={pending[p.id]} onclick={() => (removing = { id: p.id, name: p.name, jobs: jobsUsing(templatesOf(p)).length })} title={t("inst.uninstallTip")}>
        <Icon name="trash" size={14} />{t("inst.uninstall")}
      </button>
    {/if}
    <span class="inline-switch" title={unusable ? t("inst.unusableTip") : undefined}>
      <Switch checked={p.enabled} disabled={pending[p.id] || reloading[p.id] || unusable} label={t("inst.enableLabel", { name: p.name })} onchange={(v) => toggle(p, v)} />
    </span>
  </Setting>
{/snippet}

{#if inspecting}<PluginDetailDrawer plugin={inspecting} onclose={() => (inspecting = null)} />{/if}
{#if configuring}<PluginConfigDrawer plugin={configuring} onclose={() => (configuring = null)} onsaved={(next) => { configuring = null; replacePlugin(next); void load(); }} />{/if}
{#if removing}<UninstallModal id={removing.id} name={removing.name} jobsUsing={removing.jobs} onclose={() => (removing = null)} ondone={() => { removing = null; void load(); void loadUpgrades(); onchanged?.(); }} />{/if}

<style>
  .retired-note, .deprecated-note { align-items: center; flex-wrap: wrap; }
  .retired-note > span, .deprecated-note > span { flex: 1 1 220px; }
  .retired-note > .btn, .deprecated-note > .btn { flex-shrink: 0; }
</style>
{#if upgrading}<InstallConfirmDrawer item={upgrading.item} sourceName={upgrading.sourceName} onclose={() => (upgrading = null)} oninstalled={upgraded} />{/if}
