<script lang="ts">
  import Badge from "../components/Badge.svelte";
  import BarChart from "../components/BarChart.svelte";
  import Empty from "../components/Empty.svelte";
  import Icon from "../components/Icon.svelte";
  import Notice from "../components/Notice.svelte";
  import PageHeader from "../components/PageHeader.svelte";
  import Section from "../components/Section.svelte";
  import Segmented from "../components/Segmented.svelte";
  import Stats, { type StatItem } from "../components/Stats.svelte";
  import { api, errorText } from "../lib/api";
  import { compact, dayLabel, datetime, duration, ms, percent, relative } from "../lib/format";
  import { t } from "../lib/i18n.svelte";
  import type { ChannelInstance, DriverInfo, Job, Overview, OwnerIdentity, Provider, Slot, TrendPoint } from "../lib/types";
  import { navigate } from "../lib/ui.svelte";
  import { CHANNEL_TONE, channelStateLabel, jobStatusLabel } from "./labels";

  type Range = "24h" | "7d";
  type Metric = "tokens" | "calls";

  let overview = $state<Overview | null>(null);
  let providers = $state<Provider[]>([]);
  let slots = $state<Slot[]>([]);
  let channels = $state<ChannelInstance[]>([]);
  let drivers = $state<DriverInfo[]>([]);
  let owners = $state<OwnerIdentity[]>([]);
  let jobs = $state<Job[]>([]);
  let error = $state("");
  let range = $state<Range>("7d");
  let metric = $state<Metric>("tokens");
  let now = $state(Date.now());
  let loadedAt = $state(0);
  let refreshing = $state(false);
  /** The finished checklist stays folded away unless asked for. */
  let showChecklist = $state(false);

  async function load() {
    refreshing = true;
    try {
      const [o, p, c, j] = await Promise.all([
        api<Overview>("overview"),
        api<{ providers: Provider[]; slots: Slot[] }>("providers"),
        api<{ channels: ChannelInstance[]; drivers: DriverInfo[]; owners: OwnerIdentity[] }>("channels"),
        api<{ jobs: Job[] }>("jobs"),
      ]);
      overview = o; providers = p.providers; slots = p.slots;
      channels = c.channels; drivers = c.drivers; owners = c.owners; jobs = j.jobs;
      error = "";
      now = loadedAt = Date.now();
    } catch (err) {
      error = errorText(err);
    } finally {
      refreshing = false;
    }
  }

  $effect(() => {
    load();
    const poll = setInterval(load, 30_000);
    const tick = setInterval(() => (now = Date.now()), 5_000);
    return () => { clearInterval(poll); clearInterval(tick); };
  });

  const pad = (n: number) => String(n).padStart(2, "0");
  const MB = 1024 ** 2;

  // ---- First-boot checklist ----
  const hasModel = $derived(providers.length > 0 && slots.some((slot) => slot.slot === "chat"));
  const hasChannel = $derived(channels.length > 0);
  const hasOwner = $derived(owners.length > 0);
  const steps = $derived([
    { n: 1, done: hasModel, title: t("dash.s1.title"), desc: t("dash.s1.desc"), cta: t("dash.s1.cta"), go: () => navigate("models") },
    {
      n: 2, done: hasChannel, title: t("dash.s2.title"), desc: t("dash.s2.desc"),
      cta: drivers.length ? t("dash.s2.cta") : t("dash.s2.ctaInstall"),
      go: () => (drivers.length ? navigate("channels") : navigate("extensions", "marketplace")),
    },
    { n: 3, done: hasOwner, title: t("dash.s3.title"), desc: t("dash.s3.desc"), cta: t("dash.s3.cta"), go: () => navigate("channels") },
  ]);
  const doneCount = $derived(steps.filter((step) => step.done).length);
  const current = $derived(steps.find((step) => !step.done)?.n ?? 0);
  const allDone = $derived(doneCount === steps.length);

  // ---- Usage ----
  function daily(trend: TrendPoint[], days: number) {
    const byDate = new Map(trend.map((p) => [p.date, p]));
    const out = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86_400_000);
      const key = d.getUTCFullYear() + "-" + pad(d.getUTCMonth() + 1) + "-" + pad(d.getUTCDate());
      out.push({ label: key.slice(5), full: dayLabel(key), p: byDate.get(key) });
    }
    return out;
  }

  function hourly(trend: TrendPoint[]) {
    const byHour = new Map(trend.map((p) => [p.date, p]));
    const out = [];
    const base = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    for (let i = 23; i >= 0; i--) {
      const d = new Date(base - i * 3_600_000);
      const key = d.getUTCFullYear() + "-" + pad(d.getUTCMonth() + 1) + "-" + pad(d.getUTCDate()) + " " + pad(d.getUTCHours()) + ":00";
      const label = pad(d.getHours()) + ":00";
      out.push({ label, full: pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + label, p: byHour.get(key) });
    }
    return out;
  }

  const points = $derived.by(() => {
    if (!overview) return [];
    const buckets = range === "24h" ? hourly(overview.usageTrendHourly ?? []) : daily(overview.usageTrend, 7);
    return buckets.map(({ label, full, p }) => ({
      label, full,
      value: metric === "tokens" ? Number(p?.tokens ?? 0) : Number(p?.calls ?? 0),
      sub: metric === "tokens" ? t("dash.usage.callsOf", { n: compact(p?.calls ?? 0) }) : compact(p?.tokens ?? 0) + " tokens",
    }));
  });

  const usage = $derived(overview ? (range === "24h" ? overview.usage24h : overview.usage7d) : null);
  const byModel = $derived(usage ? [...usage.byModel].sort((a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens)).slice(0, 6) : []);
  const rangeLabel = $derived(range === "24h" ? t("dash.usage.r24h") : t("dash.usage.r7d"));
  const cooling = $derived((overview?.cooldowns ?? []).filter((c) => c.until > now));
  const lastInbound = $derived(Math.max(0, ...channels.map((c) => c.health?.lastInboundAt ?? 0)) || null);
  const recentJobs = $derived([...jobs].sort((a, b) => (b.lastRunAt ?? 0) - (a.lastRunAt ?? 0)).slice(0, 6));

  const health = $derived.by((): StatItem[] => {
    if (!overview) return [];
    const running = channels.filter((c) => c.running).length;
    const offline = channels.filter((c) => c.enabled && !c.running).map((c) => c.id);
    return [
      channels.length === 0
        ? { label: t("dash.kpi.channels"), value: t("dash.kpi.channelsNone"), dot: "off", sub: t("dash.kpi.channelsNoneSub") }
        : offline.length === 0
          ? { label: t("dash.kpi.channels"), value: t("dash.kpi.online", { n: running }), dot: running ? "ok" : "off", sub: channels.map((c) => c.id).join(", ") }
          : { label: t("dash.kpi.channels"), value: t("dash.kpi.onlinePartial", { running, total: channels.filter((c) => c.enabled).length }), dot: "warn", sub: t("dash.kpi.offlineList", { list: offline.join(", ") }) },
      providers.length === 0
        ? { label: t("dash.kpi.models"), value: t("dash.kpi.modelsNone"), dot: "warn", sub: t("dash.kpi.modelsNoneSub") }
        : { label: t("dash.kpi.models"), value: t("dash.kpi.providers", { n: providers.length }), dot: "ok", sub: lastInbound ? t("dash.kpi.lastMsg", { when: relative(lastInbound, now) }) : t("dash.kpi.noMsg") },
      { label: t("dash.kpi.uptime"), value: duration(overview.uptimeSec), sub: t("dash.kpi.startedAt", { when: datetime(loadedAt - overview.uptimeSec * 1000) }) },
      { label: t("dash.kpi.memory"), value: String(Math.round(overview.memory.rss / MB)), unit: "MB", sub: t("dash.kpi.heap", { n: Math.round(overview.memory.heapUsed / MB) }) },
      { label: t("dash.kpi.version"), value: overview.version, sub: overview.revision ? t("dash.kpi.build", { rev: overview.revision.slice(0, 7) }) : t("dash.kpi.localBuild") },
    ];
  });

  const counts = $derived.by((): StatItem[] => {
    if (!overview) return [];
    const c = overview.counts;
    return [
      { label: t("dash.count.chats"), value: compact(c.chats), href: "#/agent/memory" },
      { label: t("dash.count.messages"), value: compact(c.messages) },
      { label: t("dash.count.memories"), value: compact(c.memories), href: "#/agent/memory" },
      { label: t("dash.count.jobs"), value: compact(c.jobs), href: "#/automation" },
      { label: t("dash.count.owners"), value: compact(c.owners), href: "#/channels" },
    ];
  });

  const usageStats = $derived.by((): StatItem[] => {
    if (!usage) return [];
    return [
      { label: t("dash.usage.calls"), value: compact(usage.calls), sub: usage.fallbackCalls ? t("dash.usage.callsFallback", { n: compact(usage.fallbackCalls) }) : t("dash.usage.callsPrimary") },
      { label: "Token", value: compact(usage.inputTokens + usage.outputTokens), sub: t("dash.usage.tokensSub", { i: compact(usage.inputTokens), o: compact(usage.outputTokens) }) },
      { label: t("dash.usage.cache"), value: compact(usage.cachedTokens), sub: t("dash.usage.cacheSub", { p: percent(usage.cachedTokens, usage.inputTokens) }) },
      { label: t("dash.usage.failRate"), value: percent(usage.failures, usage.calls), sub: t("dash.usage.latencySub", { v: ms(usage.latencyMs) }) },
    ];
  });
</script>

<PageHeader title={t("dash.title")} description={t("dash.desc")}>
  {#snippet actions()}
    {#if loadedAt}<span class="updated">{t("common.updatedAt", { when: relative(loadedAt, now) })}</span>{/if}
    <button class="btn icon" type="button" onclick={load} disabled={refreshing} title={t("common.refresh")} aria-label={t("common.refresh")}>
      <span class:spin={refreshing}><Icon name="refresh" size={15} /></span>
    </button>
  {/snippet}
</PageHeader>

{#if error && !overview}
  <Notice tone="danger">{error}</Notice>
{:else if !overview}
  <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
{:else}
  {#if error}<Notice tone="warn">{t("dash.staleWarn", { when: relative(loadedAt, now), error })}</Notice>{/if}

  <!-- 1. Guided first-boot checklist: folds away once every step is done. -->
  {#if !allDone || showChecklist}
    <section class="card setup-card" aria-label={t("dash.setup.title")}>
      <div class="card-header">
        <Icon name="sparkles" size={16} />
        <h3 class="grow">{t("dash.setup.title")}</h3>
        <Badge tone={allDone ? "ok" : "accent"}>{t("dash.setup.progress", { done: doneCount, total: steps.length })}</Badge>
        {#if allDone}<button class="btn ghost sm" type="button" onclick={() => (showChecklist = false)}>{t("dash.setup.hide")}</button>{/if}
      </div>
      <ol class="setup-steps">
        {#each steps as step (step.n)}
          <li class="setup-step" class:done={step.done} class:current={step.n === current}>
            <span class="setup-num">{#if step.done}<Icon name="check" size={14} />{:else}{step.n}{/if}</span>
            <div class="setup-text">
              <span class="setup-title">{step.title}</span>
              <span class="setup-desc">{step.desc}</span>
            </div>
            {#if step.done}
              <Badge tone="ok">{t("dash.setup.done")}</Badge>
            {:else}
              <button class="btn {step.n === current ? 'primary' : ''} sm" type="button" onclick={step.go}>{step.cta}<Icon name="arrow-right" size={13} /></button>
            {/if}
          </li>
        {/each}
      </ol>
    </section>
  {:else}
    <div class="setup-done">
      <span class="setup-num ok"><Icon name="check" size={14} /></span>
      <span class="grow"><strong>{t("dash.setup.allDone")}</strong> <span class="fg-3">{t("dash.setup.allDoneHint")}</span></span>
      <button class="btn ghost sm" type="button" onclick={() => (showChecklist = true)}>{t("dash.setup.show")}</button>
    </div>
  {/if}

  <!-- System health KPIs -->
  <div class="card">
    <Stats items={health} />
    <Stats items={counts} compact />
  </div>

  <!-- 2. Live channel instance health -->
  <Section title={t("dash.channels.title")} description={t("dash.channels.desc")}>
    {#snippet actions()}<a class="btn sm" href="#/channels">{t("dash.channels.manage")}<Icon name="arrow-right" size={13} /></a>{/snippet}
    {#if channels.length === 0}
      <div class="card"><Empty icon="hub" title={t("dash.channels.empty")} hint={t("dash.channels.emptyHint")} /></div>
    {:else}
      <div class="tile-grid">
        {#each channels as channel (channel.id)}
          <a class="tile" href="#/channels">
            <span class="tile-head">
              <span class="dot {CHANNEL_TONE[channel.state]} {channel.state === 'running' ? 'live' : ''}"></span>
              <span class="tile-title truncate" title={channel.name}>{channel.name}</span>
              <Badge tone={CHANNEL_TONE[channel.state] === 'off' ? 'neutral' : CHANNEL_TONE[channel.state]}>{channelStateLabel(channel.state)}</Badge>
            </span>
            <span class="tile-meta"><Badge mono outline>{channel.platform}</Badge><span class="mono fg-3 truncate" title={channel.id}>{channel.id}</span></span>
            <span class="tile-foot fg-3">
              {#if channel.health?.lastError}<span class="danger-fg truncate" title={channel.health.lastError}>{channel.health.lastError}</span>
              {:else if channel.health?.lastInboundAt}{t("dash.channels.lastMsg")} {relative(channel.health.lastInboundAt, now)}
              {:else}{t("dash.channels.noMsg")}{/if}
            </span>
          </a>
        {/each}
      </div>
    {/if}
  </Section>

  <!-- 3. 24h / 7d token and request metrics -->
  <Section title={t("dash.usage.title")} description={range === "24h" ? t("dash.usage.desc24") : t("dash.usage.descDays")}>
    {#snippet actions()}
      <Segmented label={t("dash.usage.metric")} value={metric} onchange={(v) => (metric = v)} options={[{ value: "tokens", label: "Token" }, { value: "calls", label: t("dash.usage.calls") }]} />
      <Segmented label={t("dash.usage.range")} value={range} onchange={(v) => (range = v)} options={[{ value: "24h", label: t("dash.usage.r24h") }, { value: "7d", label: t("dash.usage.r7d") }]} />
    {/snippet}
    <div class="card">
      <Stats items={usageStats} />
      <div class="card-band"><span>{metric === "tokens" ? t("dash.usage.chartTokens", { range: rangeLabel }) : t("dash.usage.chartCalls", { range: rangeLabel })}</span></div>
      <BarChart {points} unit={metric === "tokens" ? "tokens" : t("dash.usage.times")} empty={t("dash.usage.emptyRange", { range: rangeLabel })} />
      <div class="table-scroll">
        <table class="table">
          <thead>
            <tr>
              <th>{t("dash.usage.colModel")}</th>
              <th class="num">{t("dash.usage.colCalls")}</th>
              <th class="num">{t("dash.usage.colFail")}</th>
              <th class="num">{t("dash.usage.colIn")}</th>
              <th class="num">{t("dash.usage.colOut")}</th>
              <th class="num">{t("dash.usage.colCache")}</th>
              <th class="num">{t("dash.usage.colLatency")}</th>
            </tr>
          </thead>
          <tbody>
            {#each byModel as row (row.providerId + "/" + row.modelId)}
              <tr>
                <td><span class="model-name"><span class="provider">{row.providerId}</span><span class="cell-title">{row.modelId}</span></span></td>
                <td class="num">{compact(row.calls)}</td>
                <td class="num" class:danger-fg={row.failures > 0} class:muted-zero={row.failures === 0}>{row.failures || "—"}</td>
                <td class="num">{compact(row.inputTokens)}</td>
                <td class="num">{compact(row.outputTokens)}</td>
                <td class="num" class:muted-zero={row.cachedTokens === 0}>{#if row.cachedTokens}{compact(row.cachedTokens)}<span class="rate">({percent(row.cachedTokens, row.inputTokens)})</span>{:else}—{/if}</td>
                <td class="num">{ms(row.latencyMs)}</td>
              </tr>
            {:else}
              <tr><td class="empty-cell" colspan="7"><Empty icon="chart" title={t("dash.usage.noCalls")} hint={t("dash.usage.noCallsHint", { range: rangeLabel })} /></td></tr>
            {/each}
          </tbody>
        </table>
      </div>
    </div>
  </Section>

  <!-- 4. Recent jobs + fallback/cooldown health -->
  <div class="two-col">
    <Section title={t("dash.jobs.title")} description={t("dash.jobs.desc")}>
      {#snippet actions()}<a class="btn sm" href="#/automation">{t("dash.jobs.all")}<Icon name="arrow-right" size={13} /></a>{/snippet}
      <div class="card">
        {#if recentJobs.length === 0}
          <Empty icon="clock" title={t("dash.jobs.empty")} hint={t("dash.jobs.emptyHint")} />
        {:else}
          <div class="list">
            {#each recentJobs as job (job.id)}
              <div class="list-item">
                <div class="list-body">
                  <span class="cell-title"><span class="break-anywhere">{job.title}</span><Badge tone={job.effectiveStatus === "scheduled" ? "ok" : job.effectiveStatus === "blocked" ? "warn" : "neutral"}>{jobStatusLabel(job.effectiveStatus)}</Badge></span>
                  <span class="list-meta">
                    <span>{job.lastRunAt ? t("dash.jobs.lastRun", { when: relative(job.lastRunAt, now) }) : t("dash.jobs.never")}</span>
                    {#if job.nextRunAt}<span>{t("dash.jobs.next", { when: relative(job.nextRunAt, now) })}</span>{/if}
                  </span>
                  {#if job.lastError}<span class="cell-error clamp-3" title={job.lastError}>{job.lastError}</span>{/if}
                </div>
              </div>
            {/each}
          </div>
        {/if}
      </div>
    </Section>

    <Section title={t("dash.fallback.title")} description={t("dash.fallback.desc")}>
      {#snippet actions()}<a class="btn sm" href="#/models">{t("nav.models")}<Icon name="arrow-right" size={13} /></a>{/snippet}
      <div class="card">
        <dl class="kv">
          <dt>{t("dash.fallback.mode")}</dt>
          <dd>{#if overview.fallback}<Badge tone={overview.fallback.mode === "off" ? "neutral" : "accent"}>{t(overview.fallback.mode === "auto" ? "dash.fallback.auto" : overview.fallback.mode === "manual" ? "dash.fallback.manual" : "dash.fallback.off")}</Badge>{:else}<Badge>{t("dash.fallback.disabled")}</Badge>{/if}</dd>
          <dt>{t("dash.fallback.current")}</dt>
          <dd>
            {#if overview.fallback?.modelId}
              <span class="dot ok"></span><span class="model-name"><span class="provider">{overview.fallback.providerId}</span><span>{overview.fallback.modelId}</span></span>
            {:else}<span class="fg-3">{t("dash.fallback.none")}</span>{/if}
          </dd>
          <dt>{t("dash.fallback.cooling")}</dt>
          <dd>
            {#each cooling as c (c.target)}
              <Badge tone="warn" title={datetime(c.until)}><span class="mono">{c.target}</span>{relative(c.until, now)}</Badge>
            {:else}<span class="fg-3">{t("dash.fallback.noCooling")}</span>{/each}
          </dd>
        </dl>
      </div>
    </Section>
  </div>
{/if}
