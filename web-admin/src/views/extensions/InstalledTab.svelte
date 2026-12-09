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
  import type { Job, PluginState, PluginView } from "../../lib/types";
  import { confirmAction, navigate, toast } from "../../lib/ui.svelte";
  import { isPluginState, PERMISSION_DOMAINS, permissionMeta, riskMeta, sourceMeta, stateMeta } from "./meta";
  import PluginConfigDrawer from "./PluginConfigDrawer.svelte";
  import UninstallModal from "./UninstallModal.svelte";

  let { refreshKey = 0 }: { refreshKey?: number } = $props();

  let plugins = $state<PluginView[] | null>(null);
  let jobs = $state<Job[]>([]);
  let templateCount = $state(0);
  let loaded = $state(false);
  let error = $state("");
  let pending = $state<Record<string, boolean>>({});
  let reloading = $state<Record<string, boolean>>({});
  let configuring = $state<PluginView | null>(null);
  let removing = $state<{ id: string; name: string; jobs: number } | null>(null);

  async function load() {
    try {
      const [pl, j, tpl] = await Promise.all([
        api<{ plugins: PluginView[] }>("plugins").catch(() => null),
        api<{ jobs: Job[] }>("jobs").catch(() => ({ jobs: [] as Job[] })),
        api<{ playbooks?: unknown[]; templates?: unknown[] }>("playbooks").catch(() => ({ playbooks: [] })),
      ]);
      plugins = pl?.plugins ?? null;
      jobs = j.jobs;
      templateCount = (tpl.templates ?? tpl.playbooks ?? []).length;
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  $effect(() => { void refreshKey; void load(); });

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
      const affected = jobsUsing(p.contributes?.playbooks ?? []).filter((j) => j.enabled);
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

{#if error}<Notice tone="danger">{error}</Notice>{/if}

{#if !loaded}
  <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
{:else if !plugins}
  <div class="card"><Empty icon="plug" title={t("ext.noEngine")} /></div>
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

  <Section title={t("inst.coreTitle")} description={t("inst.coreDesc")}>
    <div class="card settings">
      {#each corePlugins as p (p.id)}{@render pluginRow(p)}{:else}<Empty title={t("inst.coreEmpty")} hint={t("inst.coreEmptyHint")} />{/each}
    </div>
  </Section>
{/if}

{#snippet pluginRow(p: PluginView)}
  {@const state = lifecycle(p)}
  {@const st = stateMeta(state)}
  {@const risk = p.risk ? riskMeta(p.risk) : null}
  {@const src = p.kind === "extension" && p.source ? sourceMeta(p.source) : null}
  {@const c = p.contributes}
  {@const used = jobsUsing(c?.playbooks ?? [])}
  <Setting title={p.name} description={p.description ?? ""}>
    {#snippet heading()}
      <span class="dot {st.dot}" class:live={state === "active"}></span><span class="break-anywhere">{p.name}</span><Badge mono>{p.id}</Badge>
      {#if p.version}<Badge mono outline>v{p.version}</Badge>{/if}
      {#if src}<Badge tone={src.tone} title={src.title}>{src.label}</Badge>{/if}
      {#if risk && p.risk}<Badge tone={risk.tone} title={risk.title}><Icon name="shield" size={12} />{risk.label} <span class="mono">{p.risk}</span></Badge>{/if}
      <Badge tone={st.tone} title={st.title + (p.stateSince ? t("inst.stateSince", { when: datetime(p.stateSince) }) : "")}>
        {#if st.busy}<span class="spin"><Icon name="loader" size={12} /></span>{/if}{st.label} <span class="mono">{state}</span>
      </Badge>
      {#if p.generation}<Badge mono outline title={t("inst.mountGen", { n: p.generation })}>#{p.generation}</Badge>{/if}
    {/snippet}
    {#snippet extra()}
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
    {#if p.kind === "extension"}
      <button class="btn sm" type="button" onclick={() => (configuring = p)} title={p.enabled ? t("inst.configTipOn") : t("inst.configTipOff")}>{t("inst.config")}</button>
    {/if}
    {#if p.removable}
      <button class="btn sm danger-fg" type="button" disabled={pending[p.id]} onclick={() => (removing = { id: p.id, name: p.name, jobs: jobsUsing(p.contributes?.playbooks ?? p.templateIds ?? []).length })} title={t("inst.uninstallTip")}>
        <Icon name="trash" size={14} />{t("inst.uninstall")}
      </button>
    {/if}
    <Switch checked={p.enabled} disabled={pending[p.id] || reloading[p.id] || (state === "error" && !p.enabled && p.lastError?.code === "bundle_unusable")} label={t(p.enabled ? "inst.disableLabel" : "inst.enableLabel", { name: p.name })} onchange={(v) => toggle(p, v)} />
  </Setting>
{/snippet}

{#if configuring}<PluginConfigDrawer plugin={configuring} onclose={() => (configuring = null)} onsaved={(next) => { configuring = null; replacePlugin(next); void load(); }} />{/if}
{#if removing}<UninstallModal id={removing.id} name={removing.name} jobsUsing={removing.jobs} onclose={() => (removing = null)} ondone={() => { removing = null; void load(); }} />{/if}
