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
  import { dataOf, errorOf, fail, idle, loading, settle, type AsyncState } from "../../lib/async-state";
  import { datetime, joinList, relative, sentences } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { closeIf, none, type Overlay } from "../../lib/overlay";
  import { createPoller, type PollTicket } from "../../lib/poller";
  import type { Job, MarketplaceItem, MarketplaceResponse, PluginState, PluginView } from "../../lib/types";
  import { confirmAction, navigate, toast } from "../../lib/ui.svelte";
  import { latest } from "../../lib/request-guard";
  import InstallConfirmDrawer from "./InstallConfirmDrawer.svelte";
  import { deprecationText, pluginDesc, pluginName, retirementText } from "../labels";
  import DevModePanel from "./DevModePanel.svelte";
  import { isPluginState, PERMISSION_DOMAINS, permissionMeta, riskMeta, sourceMeta, stateMeta } from "./meta";
  import PluginConfigDrawer from "./PluginConfigDrawer.svelte";
  import PluginDetailDrawer from "./PluginDetailDrawer.svelte";
  import UninstallModal from "./UninstallModal.svelte";

  /** `onchanged`: the list was reloaded (the page header counts the retired items). */
  let { refreshKey = 0, onchanged }: { refreshKey?: number; onchanged?: () => void } = $props();

  type Upgrade = { item: MarketplaceItem; sourceName: string };
  /** What is on top of the list: one drawer or the uninstall question, never two. */
  type OverMap = {
    configure: { plugin: PluginView };
    inspect: { plugin: PluginView };
    uninstall: { id: string; name: string; /** Jobs built from its templates; null when the job list could not be read. */ jobs: number | null };
    upgrade: Upgrade;
  };
  type Over = Overlay<OverMap>;
  /** What the service is doing to one plugin on the operator's request. */
  type PluginOp = "checking" | "enabling" | "disabling" | "reloading";

  /** Every answer carries the next number, so an older one (a poll that was on the way) never replaces a newer. */
  let counter = 0;
  let list = $state<AsyncState<PluginView[]>>(idle);
  let jobs = $state<AsyncState<Job[]>>(idle);
  /** The service has no plugin engine in this mode (the route is missing or not enabled). */
  let unsupported = $state(false);
  let templateCount = $state(0);
  let ops = $state<Record<string, PluginOp>>({});
  let overlay = $state<Over>(none);
  /** Newer versions the enabled marketplace sources offer, by plugin id. */
  let upgrades = $state<Record<string, Upgrade>>({});
  const upgradesGuard = latest({ abortPrevious: false });

  const plugins = $derived(dataOf(list));
  const firstLoad = $derived(list.status === "idle" || (list.status === "loading" && list.previous === null));
  const error = $derived(errorOf(list));
  const jobList = $derived(dataOf(jobs) ?? []);

  const lifecycle = (p: PluginView): PluginState => (p.state && isPluginState(p.state) ? p.state : p.active ? "active" : p.error ? "error" : p.enabled ? "mounting" : "disabled");
  const inTransit = $derived((plugins ?? []).some((p) => stateMeta(lifecycle(p)).busy));

  /** The plugin list alone: what the transit poll refreshes while a plugin settles. */
  async function refreshPlugins(ticket: PollTicket) {
    const gen = ++counter;
    list = loading(list, gen);
    try {
      const next = (await api<{ plugins: PluginView[] }>("plugins", "GET", undefined, ticket.signal)).plugins;
      if (ticket.current()) list = settle(list, gen, next, Date.now());
    } catch {
      // The next tick retries: the list on screen stays and no error is shown for a poll.
      const keep = dataOf(list);
      if (ticket.current() && keep) list = settle(list, gen, keep, Date.now());
    }
  }

  /** The plugin list, the jobs and the template count. Jobs and templates only add detail; the list must load. */
  async function loadAll(ticket: PollTicket) {
    const gen = ++counter;
    const jobsGen = ++counter;
    list = loading(list, gen);
    jobs = loading(jobs, jobsGen);
    const [pl, j, tpl] = await Promise.allSettled([
      api<{ plugins: PluginView[] }>("plugins", "GET", undefined, ticket.signal),
      api<{ jobs: Job[] }>("jobs", "GET", undefined, ticket.signal),
      api<{ playbooks?: unknown[]; templates?: unknown[] }>("playbooks", "GET", undefined, ticket.signal),
    ]);
    if (!ticket.current()) return;
    const at = Date.now();
    if (pl.status === "fulfilled") {
      list = settle(list, gen, pl.value.plugins, at);
      unsupported = false;
    } else {
      const err: unknown = pl.reason;
      if (err instanceof ApiError && (err.status === 404 || err.status === 503)) unsupported = true;
      list = fail(list, gen, errorText(err));
    }
    // A jobs list that failed is kept as a failure: a confirmation never claims that no job uses a plugin it could not check.
    jobs = j.status === "fulfilled" ? settle(jobs, jobsGen, j.value.jobs, at) : fail(jobs, jobsGen, errorText(j.reason));
    if (tpl.status === "fulfilled") templateCount = (tpl.value.templates ?? tpl.value.playbooks ?? []).length;
  }

  /** What the next run does: everything (a load was asked for), or only the list while a plugin is in transit. */
  let fullPending = false;
  const poller = createPoller({
    every: 1500,
    immediate: false,
    visible: () => !document.hidden,
    onVisibility: (listener) => {
      document.addEventListener("visibilitychange", listener);
      return () => document.removeEventListener("visibilitychange", listener);
    },
    async run(ticket) {
      const full = fullPending;
      fullPending = false;
      if (full) await loadAll(ticket);
      else if (inTransit) await refreshPlugins(ticket);
    },
  });
  /** A load now, or right after the run on the way (one at a time, never dropped). */
  function load(): Promise<void> {
    fullPending = true;
    return poller.poke({ force: true });
  }
  // A plugin in transit settles on its own: the poller keeps the list fresh until it does.
  $effect(() => {
    poller.start();
    return () => poller.stop();
  });
  $effect(() => { void refreshKey; void load(); void loadUpgrades(); });

  /** Reads the cached marketplace index; without it the rows simply show no upgrade button. */
  async function loadUpgrades() {
    const ticket = upgradesGuard.begin();
    try {
      const store = await api<MarketplaceResponse>("marketplace");
      if (!ticket.current()) return;
      const next: typeof upgrades = {};
      for (const item of store.items) {
        if (item.kind === "skill" || !item.updateAvailable || !item.installable || !item.compatible) continue;
        if (next[item.id]) continue; // several sources: the first one listed wins, as in the store

        next[item.id] = { item, sourceName: store.sources.find((s) => s.id === item.sourceId)?.name ?? item.sourceId };
      }
      upgrades = next;
    } catch {
      if (ticket.current()) upgrades = {};
    }
  }

  function upgraded() {
    overlay = closeIf<OverMap>(overlay, "upgrade");
    void load();
    void loadUpgrades();
  }

  /** Templates a plugin provides: registered ones while it runs, declared ones while it is off. */
  const templatesOf = (p: PluginView) => [...new Set([...(p.contributes?.playbooks ?? []), ...(p.templateIds ?? [])])];

  const corePlugins = $derived((plugins ?? []).filter((p) => p.kind !== "extension"));
  const extensions = $derived((plugins ?? []).filter((p) => p.kind === "extension"));
  const jobsUsing = (templateIds: string[]) => jobList.filter((j) => j.playbookId !== null && templateIds.includes(j.playbookId));

  /** The jobs as they are now, read again for a confirmation; null when they could not be read. */
  async function freshJobs(): Promise<Job[] | null> {
    const gen = ++counter;
    jobs = loading(jobs, gen);
    try {
      const next = (await api<{ jobs: Job[] }>("jobs")).jobs;
      jobs = settle(jobs, gen, next, Date.now());
      return next;
    } catch (err) {
      jobs = fail(jobs, gen, errorText(err));
      return null;
    }
  }
  const usingTemplates = (all: Job[], templateIds: string[]) => all.filter((j) => j.playbookId !== null && templateIds.includes(j.playbookId));

  const stats = $derived.by((): StatItem[] => {
    const all = plugins ?? [];
    const active = all.filter((p) => p.active).length;
    const failed = all.filter((p) => lifecycle(p) === "error").length;
    const tools = all.reduce((n, p) => n + (p.active ? (p.contributes?.tools.length ?? 0) : 0), 0);
    const loops = all.reduce((n, p) => n + (p.active ? (p.contributes?.intervals ?? 0) : 0), 0);
    return [
      { label: t("ext.stat.running"), value: String(active), unit: "/ " + all.length, dot: failed ? "danger" : active ? "ok" : "off", sub: failed ? t("ext.stat.failed", { n: failed }) : t("ext.stat.runningSub") },
      { label: t("ext.stat.templates"), value: String(templateCount), sub: t("ext.stat.templatesSub") },
      { label: t("ext.stat.tools"), value: String(tools), sub: t("ext.stat.toolsSub") },
      { label: t("ext.stat.loops"), value: String(loops), sub: t("ext.stat.loopsSub") },
    ];
  });

  /** A plugin the service just answered for: newer than any list request that was on the way. */
  function replacePlugin(next: PluginView) {
    const current = dataOf(list);
    if (current) list = settle(list, ++counter, current.map((p) => (p.id === next.id ? next : p)), Date.now());
  }

  const clearOp = (id: string) => { delete ops[id]; };

  async function toggle(p: PluginView, enabled: boolean) {
    if (ops[p.id]) return;
    if (!enabled) {
      ops[p.id] = "checking";
      const read = await freshJobs();
      clearOp(p.id);
      const affected = read ? usingTemplates(read, templatesOf(p)).filter((j) => j.enabled) : null;
      // Never "no job uses it" when the jobs could not be read.
      const body = affected === null ? t("inst.jobsUnchecked") + " " + t("inst.disableBody") : affected.length ? t("inst.disableBlocked", { n: affected.length }) : t("inst.disableBody");
      if (!(await confirmAction({ title: t("inst.disableTitle", { name: pluginName(p) }), body, confirmLabel: t("common.disable") }))) return;
    }
    ops[p.id] = enabled ? "enabling" : "disabling";
    try {
      replacePlugin((await api<{ plugin: PluginView }>("plugins/" + enc(p.id) + (enabled ? "/enable" : "/disable"), "POST")).plugin);
      toast(t(enabled ? "inst.enabledToast" : "inst.disabledToast", { name: pluginName(p) }));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      clearOp(p.id);
    }
    void load();
  }

  async function reload(p: PluginView) {
    if (ops[p.id]) return;
    ops[p.id] = "reloading";
    try {
      const next = (await api<{ plugin: PluginView }>("plugins/" + enc(p.id) + "/reload", "POST")).plugin;
      replacePlugin(next);
      toast(next.generation ? t("inst.reloadedToast", { name: pluginName(p), n: next.generation }) : t("inst.reloadedPlain", { name: pluginName(p) }));
    } catch (err) {
      toast(err instanceof ApiError && err.data.code === "PLUGIN_DISABLED" ? t("inst.reloadNeedsEnable", { name: pluginName(p) }) : errorText(err), "danger");
    } finally {
      clearOp(p.id);
    }
    void load();
  }

  /** Reads the jobs again, then asks: the question never says no job uses the plugin when that could not be checked. */
  async function askUninstall(p: PluginView) {
    if (ops[p.id]) return;
    ops[p.id] = "checking";
    const read = await freshJobs();
    clearOp(p.id);
    overlay = { kind: "uninstall", id: p.id, name: pluginName(p), jobs: read ? usingTemplates(read, templatesOf(p)).length : null };
  }
</script>

{#if error && plugins}<Notice tone="danger">{t("common.loadFailedWith", { error })}</Notice>{/if}

{#if unsupported}
  <div class="card"><Empty icon="plug" title={t("ext.noEngine")} /></div>
{:else if firstLoad}
  <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
{:else if !plugins}
  <div class="card">
    <Empty icon="alert" title={t("common.loadFailed")} hint={error}>
      {#snippet action()}<button class="btn" type="button" onclick={() => void load()}><Icon name="refresh" size={14} />{t("common.retry")}</button>{/snippet}
    </Empty>
  </div>
{:else}
  <div class="card"><Stats items={stats} /></div>

  <Section title={t("inst.extTitle")} description={t("inst.extDesc")}>
    {#snippet actions()}<button class="btn sm" type="button" onclick={() => navigate("extensions", "market")}><Icon name="store" size={14} />{t("inst.browse")}</button>{/snippet}
    {#if extensions.length}
      <div class="card settings">{#each extensions as p (p.id)}{@render pluginRow(p)}{/each}</div>
    {:else}
      <div class="card">
        <Empty icon="box" title={t("inst.empty")} hint={t("inst.emptyHint")}>
          {#snippet action()}<button class="btn" type="button" onclick={() => navigate("extensions", "market")}><Icon name="store" size={14} />{t("inst.goMarket")}</button>{/snippet}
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
  {@const up = state === "active" || state === "reloading" || state === "mounting"}
  {@const st = stateMeta(state)}
  {@const risk = p.risk ? riskMeta(p.risk) : null}
  {@const src = p.kind === "extension" && p.source ? sourceMeta(p.source) : null}
  {@const c = p.contributes}
  {@const used = jobsUsing(c?.playbooks ?? [])}
  {@const upgrade = p.removable ? upgrades[p.id] : undefined}
  {@const configurable = Boolean(p.configSchema) || Object.keys(p.config ?? {}).length > 0}
  {@const unusable = state === "error" && !p.enabled && p.lastError?.code === "bundle_unusable"}
  <Setting title={pluginName(p)} description={pluginDesc(p)}>
    {#snippet heading()}
      <span class="dot {st.dot}"></span><span class="break-anywhere">{pluginName(p)}</span><Badge mono>{p.id}</Badge>
      {#if p.version}<Badge mono outline>v{p.version}</Badge>{/if}
      {#if src}<Badge tone={src.tone} title={src.title}>{src.label}</Badge>{/if}
      {#if risk}<Badge tone={risk.tone} title={risk.title}><Icon name="shield" size={12} />{risk.label}</Badge>{/if}
      {#if p.retired}<Badge tone="warn" title={retirementText(p.retired)}>{t("retired.badge")}</Badge>
      {:else if p.deprecated}<Badge tone="warn" title={deprecationText(p.deprecated)}>{t("deprecated.badge")}</Badge>{/if}
      <Badge tone={st.tone} title={joinList([st.title + (p.stateSince ? t("inst.stateSince", { when: datetime(p.stateSince) }) : ""), p.generation ? t("inst.mountGen", { n: p.generation }) : false])}>
        {#if st.busy}<span class="spin"><Icon name="loader" size={12} /></span>{/if}{st.label}
      </Badge>
    {/snippet}
    {#snippet extra()}
      {#if p.retired}
        <span class="plugin-note warn retired-note">
          <Icon name="info" size={14} />
          <span class="grow">{sentences(retirementText(p.retired), t("retired.keepsWorking"))}</span>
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
          <span>{state === "error" ? t("inst.mountFailed") : t("inst.lastError")}: {p.lastError.message}<span class="plugin-note-meta meta"><span class="mono">{p.lastError.code}</span><span class="tnum">{datetime(p.lastError.at)}</span></span></span>
        </span>
      {:else if p.error}
        <span class="plugin-note danger"><Icon name="alert" size={14} /><span>{p.error}</span></span>
      {/if}
      <!-- A plugin that runs again shows when it started; the stop before that start is history, not its state. -->
      {#if p.lastMountedAt || (p.lastStoppedAt && !up)}
        <span class="setting-desc plugin-times">
          {#if p.lastMountedAt}<span class="tnum" title={datetime(p.lastMountedAt)}>{t("inst.lastMounted", { when: relative(p.lastMountedAt) })}</span>{/if}
          {#if p.lastStoppedAt && !up}<span class="tnum" title={datetime(p.lastStoppedAt)}>{t("inst.lastStopped", { when: relative(p.lastStoppedAt) })}</span>{/if}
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
      <button class="btn sm" type="button" disabled={ops[p.id] !== undefined} onclick={() => reload(p)} title={t("inst.reloadTip")}>
        <span class:spin={ops[p.id] === "reloading"}><Icon name="refresh" size={14} /></span>{t("inst.reload")}
      </button>
    {/if}
    {#if upgrade}
      <button class="btn sm primary" type="button" disabled={ops[p.id] !== undefined} onclick={() => (overlay = { kind: "upgrade", ...upgrade })} title={t("inst.upgradeTip", { source: upgrade.sourceName, v: upgrade.item.version })}>
        <Icon name="download" size={14} />{t("market.upgradeTo", { v: upgrade.item.version })}
      </button>
    {/if}
    <button class="btn sm" type="button" onclick={() => (overlay = { kind: "inspect", plugin: p })} title={t("inst.detailsTip")}>{t("inst.details")}</button>
    {#if p.kind === "extension" && configurable}
      <button class="btn sm" type="button" onclick={() => (overlay = { kind: "configure", plugin: p })} title={p.enabled ? t("inst.configTipOn") : t("inst.configTipOff")}>{t("inst.config")}</button>
    {/if}
    {#if p.removable}
      <button class="btn sm danger" type="button" disabled={ops[p.id] !== undefined} onclick={() => void askUninstall(p)} title={t("inst.uninstallTip")}>
        <Icon name="trash" size={14} />{t("inst.uninstall")}
      </button>
    {/if}
    <span class="inline-switch" title={unusable ? t("inst.unusableTip") : undefined}>
      <Switch checked={p.enabled} disabled={ops[p.id] !== undefined || unusable} label={t("inst.enableLabel", { name: pluginName(p) })} onchange={(v) => toggle(p, v)} />
    </span>
  </Setting>
{/snippet}

{#if overlay.kind === "inspect"}
  {@const offered = overlay.plugin.removable ? upgrades[overlay.plugin.id] : undefined}
  <PluginDetailDrawer plugin={overlay.plugin} update={offered ? { version: offered.item.version, sourceName: offered.sourceName } : null} onclose={() => (overlay = closeIf<OverMap>(overlay, "inspect"))} />{/if}
{#if overlay.kind === "configure"}<PluginConfigDrawer plugin={overlay.plugin} onclose={() => (overlay = closeIf<OverMap>(overlay, "configure"))} onsaved={(next) => { overlay = closeIf<OverMap>(overlay, "configure"); replacePlugin(next); void load(); }} />{/if}
{#if overlay.kind === "uninstall"}<UninstallModal id={overlay.id} name={overlay.name} jobsUsing={overlay.jobs} onclose={() => (overlay = closeIf<OverMap>(overlay, "uninstall"))} ondone={() => { overlay = closeIf<OverMap>(overlay, "uninstall"); void load(); void loadUpgrades(); onchanged?.(); }} />{/if}
{#if overlay.kind === "upgrade"}<InstallConfirmDrawer item={overlay.item} sourceName={overlay.sourceName} onclose={() => (overlay = closeIf<OverMap>(overlay, "upgrade"))} oninstalled={upgraded} />{/if}

<style>
  .retired-note, .deprecated-note { align-items: center; flex-wrap: wrap; }
  .retired-note > span, .deprecated-note > span { flex: 1 1 220px; }
  .deprecated-note > .btn { flex-shrink: 0; }
</style>
