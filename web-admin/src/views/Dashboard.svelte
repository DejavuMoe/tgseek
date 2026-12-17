<script lang="ts">
  import { untrack } from "svelte";
  import Badge from "../components/Badge.svelte";
  import BarChart from "../components/BarChart.svelte";
  import Empty from "../components/Empty.svelte";
  import Icon from "../components/Icon.svelte";
  import ModelName from "../components/ModelName.svelte";
  import Notice from "../components/Notice.svelte";
  import PageHeader from "../components/PageHeader.svelte";
  import Section from "../components/Section.svelte";
  import Segmented from "../components/Segmented.svelte";
  import Stats, { type StatItem } from "../components/Stats.svelte";
  import { api, ApiError, errorText, peek } from "../lib/api";
  import { compact, dayLabel, money, datetime, datetimeFull, duration, list, ms, percent, relative, splitModelKey } from "../lib/format";
  import { t } from "../lib/i18n.svelte";
  import type {
    ChannelInstance, ChatAccess, ChatSpend, DriverInfo, HealthHint, Job, OnboardingView, Overview, OwnerIdentity, Provider, Slot, TestMessageResult, TrendPoint,
    UsageFailure,
  } from "../lib/types";
  import { navigate, toast } from "../lib/ui.svelte";
  import GroupAccessDrawer from "./agent/GroupAccessDrawer.svelte";
  import LearningWeekCard from "./agent/LearningWeekCard.svelte";
  import { CHANNEL_TONE, channelError, channelStateLabel, jobStatusLabel, searchProblemLabel, usageErrorClassLabel, usagePurposeLabel } from "./labels";

  type Range = "24h" | "7d";
  type Metric = "tokens" | "calls" | "cost";
  /** The five requests behind the page; each card reports its own failure. */
  type Part = "overview" | "providers" | "channels" | "jobs" | "onboarding";

  const POLL_MS = 30_000;

  let overview = $state<Overview | null>(null);
  let providers = $state<Provider[]>([]);
  let slots = $state<Slot[]>([]);
  let channels = $state<ChannelInstance[]>([]);
  let drivers = $state<DriverInfo[]>([]);
  let owners = $state<OwnerIdentity[]>([]);
  let jobs = $state<Job[]>([]);
  /** Group access, health hints and the test message (v0.6.3). */
  let onboarding = $state<OnboardingView | null>(null);
  /** Errors of the last refresh, per request. */
  let errors = $state<Partial<Record<Part, string>>>({});
  /** Parts that answered at least once: until then a failure shows instead of empty data. */
  let have = $state<Record<Part, boolean>>({ overview: false, providers: false, channels: false, jobs: false, onboarding: false });
  let range = $state<Range>("7d");
  let metric = $state<Metric>("tokens");
  let now = $state(Date.now());
  let loadedAt = $state(0);
  let refreshing = $state(false);
  /** The finished checklist stays folded away unless asked for. */
  let showChecklist = $state(false);
  /** Once the finished setup is acknowledged on this browser, the reminder is gone for good. */
  const SETUP_SEEN_KEY = "tgseek-admin-setup-seen";
  let setupSeen = $state(readSetupSeen());
  function readSetupSeen(): boolean {
    try {
      return localStorage.getItem(SETUP_SEEN_KEY) === "1";
    } catch {
      return false;
    }
  }
  function dismissSetup() {
    setupSeen = true;
    showChecklist = false;
    try {
      localStorage.setItem(SETUP_SEEN_KEY, "1");
    } catch {
      // Private browsing: the reminder stays hidden for this visit only.
    }
  }
  /** When the last refresh started; returning to the tab refreshes only when the data is older than one poll. */
  let lastAttempt = 0;
  /** The drawer of step 4 (who may talk to the bot in each group). */
  let accessOpen = $state(false);
  let sending = $state(false);
  /** What the last test message did; shown under step 5 until the page is left. */
  let testResult = $state<TestMessageResult | null>(null);
  let testError = $state("");

  /**
   * Stale-while-revalidate: a page opened again (or prefetched from its navigation link) shows the last answers at
   * once; the refresh that follows replaces them, and "updated" keeps saying how old they are.
   */
  function seed() {
    const o = peek<Overview>("overview");
    const p = peek<{ providers: Provider[]; slots: Slot[] }>("providers");
    const c = peek<{ channels: ChannelInstance[]; drivers: DriverInfo[]; owners: OwnerIdentity[] }>("channels");
    const j = peek<{ jobs: Job[] }>("jobs");
    const b = peek<OnboardingView>("onboarding");
    if (o) { overview = o.data; loadedAt = o.at; }
    if (p) { providers = p.data.providers; slots = p.data.slots; }
    if (c) { channels = c.data.channels; drivers = c.data.drivers; owners = c.data.owners; }
    if (j) jobs = j.data.jobs;
    if (b) onboarding = b.data;
    have = { overview: Boolean(o), providers: Boolean(p), channels: Boolean(c), jobs: Boolean(j), onboarding: Boolean(b) };
  }
  seed();

  async function load() {
    if (refreshing) return;
    refreshing = true;
    lastAttempt = Date.now();
    try {
      const [o, p, c, j, b] = await Promise.allSettled([
        api<Overview>("overview"),
        api<{ providers: Provider[]; slots: Slot[] }>("providers"),
        api<{ channels: ChannelInstance[]; drivers: DriverInfo[]; owners: OwnerIdentity[] }>("channels"),
        api<{ jobs: Job[] }>("jobs"),
        api<OnboardingView>("onboarding"),
      ]);
      const failed: Partial<Record<Part, string>> = {};
      if (o.status === "fulfilled") { overview = o.value; loadedAt = Date.now(); } else failed.overview = errorText(o.reason);
      if (p.status === "fulfilled") { providers = p.value.providers; slots = p.value.slots; } else failed.providers = errorText(p.reason);
      if (c.status === "fulfilled") { channels = c.value.channels; drivers = c.value.drivers; owners = c.value.owners; } else failed.channels = errorText(c.reason);
      if (j.status === "fulfilled") jobs = j.value.jobs; else failed.jobs = errorText(j.reason);
      if (b.status === "fulfilled") onboarding = b.value; else failed.onboarding = errorText(b.reason);
      have = {
        overview: have.overview || o.status === "fulfilled", providers: have.providers || p.status === "fulfilled",
        channels: have.channels || c.status === "fulfilled", jobs: have.jobs || j.status === "fulfilled",
        onboarding: have.onboarding || b.status === "fulfilled",
      };
      errors = failed;
      now = Date.now();
    } finally {
      refreshing = false;
    }
  }

  // Polls while the tab is visible; coming back to a hidden tab refreshes at once when the data is stale.
  $effect(() => {
    untrack(() => void load());
    const poll = setInterval(() => { if (!document.hidden) void load(); }, POLL_MS);
    const tick = setInterval(() => { if (!document.hidden) now = Date.now(); }, 5_000);
    const onVisibility = () => {
      if (document.hidden) return;
      now = Date.now();
      if (now - lastAttempt >= POLL_MS) void load();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => { clearInterval(poll); clearInterval(tick); document.removeEventListener("visibilitychange", onVisibility); };
  });

  const pad = (n: number) => String(n).padStart(2, "0");
  const MB = 1024 ** 2;
  const driverName = (platform: string) => drivers.find((driver) => driver.platform === platform)?.name ?? platform;

  // ---- First-boot checklist ----
  const chatSlot = $derived(slots.find((slot) => slot.slot === "chat") ?? null);
  const chatModel = $derived(chatSlot ? chatSlot.providerId + "/" + chatSlot.modelId : "");
  /** The bot answers only when the chat slot points at an enabled provider (a disabled one fails every call). */
  const chatReady = $derived(chatSlot !== null && providers.some((p) => p.id === chatSlot.providerId && p.enabled));
  const hasChannel = $derived(channels.length > 0);
  const hasOwner = $derived(owners.length > 0);
  const groups = $derived(onboarding?.access ?? []);
  /** Groups nobody has chosen for yet (a group open to a role, or kept closed on purpose, counts as chosen). */
  const pendingGroups = $derived(groups.filter((group) => !group.decided).length);
  /** The checklist needs the provider and channel lists; without them every step would look undone. */
  const setupKnown = $derived(have.providers && have.channels);
  const steps = $derived([
    { n: 1, done: chatReady, title: t("dash.s1.title"), desc: t("dash.s1.desc"), cta: t("dash.s1.cta"), go: () => navigate("models") },
    {
      n: 2, done: hasChannel, title: t("dash.s2.title"), desc: t("dash.s2.desc"),
      cta: drivers.length ? t("dash.s2.cta") : t("dash.s2.ctaInstall"),
      go: () => (drivers.length ? navigate("channels") : navigate("extensions", "marketplace")),
    },
    { n: 3, done: hasOwner, title: t("dash.s3.title"), desc: t("dash.s3.desc"), cta: t("dash.s3.cta"), go: () => navigate("channels", "owners") },
    // Steps 4 and 5 need GET /api/onboarding; while it has never answered they are left out (a notice says why).
    ...(onboarding
      ? [
          {
            // With no group yet there is nothing to choose: the owners are asked in private chat when the bot joins one.
            n: 4, done: hasOwner && pendingGroups === 0, title: t("dash.s4.title"),
            desc: groups.length === 0 ? t("dash.s4.descNone") : pendingGroups > 0 ? t("dash.s4.descPending", { n: pendingGroups }) : t("dash.s4.desc"),
            cta: t("dash.s4.cta"), go: () => (accessOpen = true),
          },
          {
            n: 5, done: onboarding.testMessage.sentAt !== null, title: t("dash.s5.title"),
            desc: onboarding.testMessage.sentAt !== null ? t("dash.s5.descSent", { when: relative(onboarding.testMessage.sentAt, now) }) : t("dash.s5.desc"),
            cta: sending ? t("dash.s5.sending") : t("dash.s5.cta"), go: () => void sendTest(),
          },
        ]
      : []),
  ]);
  const doneCount = $derived(steps.filter((step) => step.done).length);
  const current = $derived(steps.find((step) => !step.done)?.n ?? 0);
  const allDone = $derived(doneCount === steps.length);

  /** A choice in the access drawer was saved: the step and the hints follow at once, the next refresh confirms. */
  function accessChanged(scopeKey: string, access: ChatAccess) {
    if (!onboarding) return;
    onboarding.access = onboarding.access.map((group) => (group.scopeKey === scopeKey ? { ...group, access, decided: true } : group));
  }

  function closeAccess() {
    accessOpen = false;
    // The "only owners" hint depends on every group's choice: the service words it again.
    void load();
  }

  async function sendTest() {
    if (sending) return;
    sending = true;
    testError = "";
    try {
      const result = await api<TestMessageResult>("onboarding/test-message", "POST");
      testResult = result;
      if (onboarding) onboarding.testMessage.sentAt = result.sentAt;
      if (result.sent > 0) toast(t("dash.s5.sent", { n: result.sent }));
    } catch (err) {
      testResult = null;
      testError = err instanceof ApiError && err.data.code === "NO_OWNER" ? t("dash.s5.noOwner") : errorText(err);
    } finally {
      sending = false;
    }
  }

  const instanceName = (id: string) => channels.find((channel) => channel.id === id)?.name || id;

  /** One health hint as a sentence plus where to fix it. */
  function hintView(hint: HealthHint): { text: string; cta: string; go: () => void } {
    switch (hint.code) {
      case "self_service_wanted": {
        const label = { self_mute: "conv.selfMute", self_kick: "conv.selfKick", self_delete: "conv.selfDelete", self_remind: "conv.selfRemind" } as const;
        return { text: t("dash.hint.wanted", { title: hint.title, action: t(label[hint.kind]), n: hint.count }), cta: t("dash.hint.review"), go: () => navigate("agent", "rbac") };
      }
      case "access_closed":
        return { text: t("dash.hint.access_closed", { n: hint.groups }), cta: t("dash.hint.access_closedCta"), go: () => (accessOpen = true) };
      case "digest_unset":
        return { text: t("dash.hint.digest_unset"), cta: t("dash.hint.digest_unsetCta"), go: () => navigate("models") };
      case "jobs_attention": {
        const parts = [
          ...(hint.failed ? [t("dash.hint.jobs_failed", { n: hint.failed })] : []),
          ...(hint.uncertain ? [t("dash.hint.jobs_uncertain", { n: hint.uncertain })] : []),
        ];
        return { text: parts.join(" "), cta: t("dash.hint.jobs_attentionCta"), go: () => navigate("automation") };
      }
      case "search_off":
        return {
          text: hint.problem ? t("dash.hint.search_broken", { problem: searchProblemLabel(hint.problem) }) : t("dash.hint.search_off"),
          cta: t("dash.hint.search_offCta"), go: () => navigate("system", "search"),
        };
      case "channel_problem":
        // The message is the plugin's own (English) text, shown as it is.
        return {
          text: t("dash.hint.channel_problem", { name: instanceName(hint.instanceId), message: hint.message }),
          cta: t("dash.hint.channel_problemCta"), go: () => navigate("channels"),
        };
    }
  }
  const hints = $derived(onboarding?.hints ?? []);

  // ---- Usage ----
  const utcDate = (d: Date) => d.getUTCFullYear() + "-" + pad(d.getUTCMonth() + 1) + "-" + pad(d.getUTCDate());
  const localDate = (d: Date) => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());

  /** The local offset from UTC at one moment: "UTC+8", "UTC−4", "UTC+5:30". */
  function utcOffset(d: Date): string {
    const total = -d.getTimezoneOffset();
    const abs = Math.abs(total);
    return "UTC" + (total < 0 ? "−" : "+") + Math.floor(abs / 60) + (abs % 60 ? ":" + pad(abs % 60) : "");
  }

  /** The service's local days, one point each (it sends every day, empty ones too); the axis and the tooltip use the same date format. */
  function daily(trend: TrendPoint[], days: number) {
    return trend.slice(-days).map((p) => {
      const label = dayLabel(p.date);
      return { label, full: label, p };
    });
  }

  /** UTC hours from the service, labelled with the local time at which each one starts. */
  function hourly(trend: TrendPoint[]) {
    const byHour = new Map(trend.map((p) => [p.date, p]));
    const out = [];
    const seen = new Set<string>();
    const base = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    for (let i = 23; i >= 0; i--) {
      const d = new Date(base - i * 3_600_000);
      const key = utcDate(d) + " " + pad(d.getUTCHours()) + ":00";
      const label = pad(d.getHours()) + ":" + pad(d.getMinutes());
      // When the clocks go back, one local hour happens twice: the UTC offset tells them apart, which
      // also keeps the chart's keys unique.
      let full = dayLabel(localDate(d)) + " " + label;
      if (seen.has(full)) full += " (" + utcOffset(d) + ")";
      seen.add(full);
      out.push({ label, full, p: byHour.get(key) });
    }
    return out;
  }

  const points = $derived.by(() => {
    if (!overview) return [];
    const buckets = range === "24h" ? hourly(overview.usageTrendHourly ?? []) : daily(overview.usageTrend, 7);
    return buckets.map(({ label, full, p }) => ({
      label, full,
      value: metric === "tokens" ? Number(p?.tokens ?? 0) : metric === "calls" ? Number(p?.calls ?? 0) : Number(p?.costMicroUsd ?? 0),
      sub: metric === "tokens" ? t("dash.usage.callsOf", { n: compact(p?.calls ?? 0) }) : t("dash.usage.tokensOf", { n: compact(p?.tokens ?? 0) }),
    }));
  });
  const chartUnit = $derived(metric === "tokens" ? t("dash.usage.tokenUnit") : metric === "calls" ? t("dash.usage.times") : t("dash.cost.unit"));
  const chartFormat = $derived(metric === "cost" ? money : compact);
  const chartCaption = $derived(
    metric === "tokens" ? t("dash.usage.chartTokens", { range: rangeLabel }) : metric === "calls" ? t("dash.usage.chartCalls", { range: rangeLabel }) : t("dash.cost.chart", { range: rangeLabel }),
  );

  // ---- Cost and budget ----
  const budget = $derived(overview?.budget ?? null);
  const todayTrend = $derived(overview?.usageTrend.at(-1));
  /** Spent since the service's local midnight: the budget's day, which is also the chart's last day. */
  const costToday = $derived(budget ? budget.spent.costMicroUsd : Number(todayTrend?.costMicroUsd ?? 0));
  const cost7d = $derived(Number(overview?.usage7d.costMicroUsd ?? 0));
  const unpriced7d = $derived(Number(overview?.usage7d.unpricedTokens ?? 0));
  const cacheRate7d = $derived(overview ? percent(overview.usage7d.cachedTokens, overview.usage7d.inputTokens) : "0%");
  const restingKeys = $derived((overview?.keyCooldowns ?? []).filter((c) => c.until > now));
  const restingCount = $derived(restingKeys.reduce((sum, c) => sum + c.resting, 0));
  const byChat = $derived(overview?.usageByChat ?? []);
  /** A conversation by its title; `global` and a person's profile by what they are (they are not conversations). */
  const spendName = (row: ChatSpend) =>
    row.scopeKind === "global" ? t("lrn.scope.global") : row.scopeKind === "profile" ? t("lrn.scope.profile", { name: row.title }) : row.title || row.scopeKey;
  const budgetOn = $derived(Boolean(budget && Object.values(budget.limits).some((l) => l.usd > 0 || l.tokens > 0)));
  const costStats = $derived.by((): StatItem[] => {
    if (!overview) return [];
    return [
      { label: t("dash.cost.today"), value: money(costToday), sub: budget ? t("dash.cost.todaySub") : t("dash.cost.todayLocalSub", { zone: overview.timeZone ?? "UTC" }) },
      { label: t("dash.cost.week"), value: money(cost7d), sub: unpriced7d > 0 ? t("dash.cost.unpriced", { n: compact(unpriced7d) }) : t("dash.cost.weekSub") },
      { label: t("dash.cost.cache"), value: cacheRate7d, sub: t("dash.cost.cacheSub", { c: compact(overview.usage7d.cachedTokens), i: compact(overview.usage7d.inputTokens) }) },
      {
        label: t("dash.cost.resting"), value: String(restingCount), dot: restingCount ? "warn" : "ok",
        sub: restingCount ? t("dash.cost.restingSub", { providers: list(restingKeys.map((c) => c.providerId)) }) : t("dash.cost.restingNone"),
      },
    ];
  });
  const PER_KINDS = [{ kind: "chat", label: "dash.budget.chat" }, { kind: "member", label: "dash.budget.member" }] as const;
  /** A spent-over-limit pair; a bar only when there is a limit. */
  const pct = (spent: number, limit: number) => Math.min(100, Math.round((spent / limit) * 100));

  const usage = $derived(overview ? (range === "24h" ? overview.usage24h : overview.usage7d) : null);
  const byModel = $derived(usage ? [...usage.byModel].sort((a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens)).slice(0, 6) : []);
  const rangeLabel = $derived(range === "24h" ? t("dash.usage.r24h") : t("dash.usage.r7d"));
  /** Where the tokens went: one row per purpose (a chat turn, memory extraction, a digest…), largest first. */
  const purposeTokens = $derived(usage ? usage.inputTokens + usage.outputTokens : 0);
  const byPurpose = $derived(
    usage?.byPurpose ? [...usage.byPurpose].sort((a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) || b.calls - a.calls) : [],
  );
  const failures = $derived(overview ? (range === "24h" ? overview.usageFailures24h : overview.usageFailures7d) ?? [] : []);
  /** The reasons of one row, most frequent first: "Timeout 12 · Rate limit 3". */
  const reasons = (row: UsageFailure) =>
    Object.entries(row.byClass).sort((a, b) => b[1] - a[1]).map(([cls, n]) => usageErrorClassLabel(cls) + " " + compact(n)).join(" · ");
  const shareOf = (tokens: number) => (purposeTokens > 0 ? Math.round((tokens / purposeTokens) * 1000) / 10 : 0);
  const cooling = $derived((overview?.cooldowns ?? []).filter((c) => c.until > now));
  const lastInbound = $derived(Math.max(0, ...channels.map((c) => c.health?.lastInboundAt ?? 0)) || null);
  const recentJobs = $derived([...jobs].sort((a, b) => (b.lastRunAt ?? 0) - (a.lastRunAt ?? 0)).slice(0, 6));

  const channelStat = $derived.by((): StatItem => {
    const label = t("dash.kpi.channels");
    if (!have.channels) return { label, value: "—", sub: t("common.loadFailed") };
    if (channels.length === 0) return { label, value: t("dash.kpi.channelsNone"), dot: "off", sub: t("dash.kpi.channelsNoneSub") };
    const enabled = channels.filter((c) => c.enabled);
    const running = channels.filter((c) => c.running).length;
    const offline = enabled.filter((c) => !c.running).map((c) => c.name);
    const lastMsg = lastInbound ? t("dash.kpi.lastMsg", { when: relative(lastInbound, now) }) : t("dash.kpi.noMsg");
    if (enabled.length === 0) return { label, value: t("dash.kpi.allDisabled"), dot: "off", sub: lastMsg };
    if (offline.length === 0) return { label, value: t("dash.kpi.online", { n: running }), dot: "ok", sub: lastMsg };
    const sub = t("dash.kpi.offlineList", { list: list(offline) });
    return { label, value: t("dash.kpi.onlinePartial", { running, total: enabled.length }), dot: "warn", sub, title: sub };
  });

  /** Providers in use, and whether the chat slot can answer: the one model the bot cannot do without. */
  const modelStat = $derived.by((): StatItem => {
    const label = t("dash.kpi.models");
    if (!have.providers) return { label, value: "—", sub: t("common.loadFailed") };
    if (providers.length === 0) return { label, value: t("dash.kpi.modelsNone"), dot: "warn", sub: t("dash.kpi.modelsNoneSub") };
    const value = t("dash.kpi.providers", { n: providers.length });
    if (!chatSlot) return { label, value, dot: "warn", sub: t("dash.kpi.noChatModel") };
    if (!chatReady) return { label, value, dot: "warn", sub: t("dash.kpi.chatProviderOff", { model: chatModel }), title: chatModel };
    return { label, value, dot: "ok", sub: t("dash.kpi.chatModel", { model: chatModel }), title: chatModel };
  });

  const health = $derived.by((): StatItem[] => {
    if (!overview) return [];
    return [
      channelStat,
      modelStat,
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
      { label: t("dash.usage.tokens"), value: compact(usage.inputTokens + usage.outputTokens), sub: t("dash.usage.tokensSub", { i: compact(usage.inputTokens), o: compact(usage.outputTokens) }) },
      { label: t("dash.usage.cache"), value: compact(usage.cachedTokens), sub: t("dash.usage.cacheSub", { p: percent(usage.cachedTokens, usage.inputTokens) }) },
      { label: t("dash.usage.failRate"), value: percent(usage.failures, usage.calls), sub: t("dash.usage.latencySub", { v: ms(usage.latencyMs) }) },
      { label: t("dash.usage.cost"), value: money(usage.costMicroUsd), sub: t("dash.usage.costSub") },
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

{#snippet retry(tone: "warn" | "danger", text: string)}
  <Notice {tone}>
    <div class="notice-row">
      <span class="grow">{text}</span>
      <button class="btn sm" type="button" onclick={load} disabled={refreshing}>{t("common.retry")}</button>
    </div>
  </Notice>
{/snippet}

{#if errors.overview && !overview}
  {@render retry("danger", t("common.loadFailedWith", { error: errors.overview }))}
{:else if !overview}
  <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
{:else}
  {#if errors.overview}{@render retry("warn", t("dash.staleWarn", { when: relative(loadedAt, now), error: errors.overview }))}{/if}

  <!-- 1. Guided first-boot checklist: folds away once every step is done. -->
  {#if !setupKnown}
    <!-- Without the provider and channel lists the steps cannot be judged; the KPI cards below say what failed. -->
  {:else if !allDone || showChecklist}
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
              {#if step.n === 5}
                {#if testError}<span class="setup-desc danger-fg" role="alert">{testError}</span>{/if}
                {#if testResult}
                  {#if testResult.sent > 0}<span class="setup-desc ok-fg" role="status">{t("dash.s5.sent", { n: testResult.sent })}</span>{/if}
                  {#if testResult.failed.length}
                    <span class="setup-desc danger-fg" role="alert">{t("dash.s5.failed", { n: testResult.failed.length })}</span>
                    {#each testResult.failed as failure, index (index)}
                      <span class="setup-desc"><span class="mono">{instanceName(failure.instanceId)}</span> · <span class="break-anywhere">{failure.error}</span></span>
                    {/each}
                  {/if}
                {/if}
              {/if}
            </div>
            {#if step.n === 4 && step.done && groups.length > 0}
              <!-- Done, but the choices stay reachable from here. -->
              <button class="btn ghost sm" type="button" onclick={step.go}>{t("dash.s4.change")}</button>
            {:else if step.done}
              <Badge tone="ok">{t("dash.setup.done")}</Badge>
            {:else}
              <button class="btn {step.n === current ? 'primary' : ''} sm" type="button" disabled={step.n === 5 && sending} onclick={step.go}>
                {#if step.n === 5 && sending}<span class="spin"><Icon name="loader" size={13} /></span>{/if}{step.cta}<Icon name="arrow-right" size={13} />
              </button>
            {/if}
          </li>
        {/each}
      </ol>
    </section>
  {:else if !setupSeen}
    <div class="setup-done">
      <span class="setup-num ok"><Icon name="check" size={14} /></span>
      <span class="grow"><strong>{t("dash.setup.allDone")}</strong> <span class="fg-3">{t("dash.setup.allDoneHint")}</span></span>
      <button class="btn ghost sm" type="button" onclick={() => (showChecklist = true)}>{t("dash.setup.show")}</button>
      <button class="btn ghost sm" type="button" onclick={dismissSetup}>{t("dash.setup.dismiss")}</button>
    </div>
  {/if}

  {#if errors.onboarding}{@render retry(have.onboarding ? "warn" : "danger", t("common.loadFailedWith", { error: errors.onboarding }))}{/if}

  <!-- Health hints: set-up gaps that make the bot look broken although nothing failed. -->
  {#if hints.length > 0}
    <section class="card hints-card" aria-label={t("dash.hints.title")}>
      <div class="card-header">
        <Icon name="alert" size={16} />
        <h3 class="grow">{t("dash.hints.title")}</h3>
        <Badge tone="warn">{hints.length}</Badge>
      </div>
      <div class="list">
        {#each hints as hint, index (index)}
          {@const view = hintView(hint)}
          <div class="list-item">
            <div class="list-body"><span class="list-text">{view.text}</span></div>
            <div class="row-actions"><button class="btn sm" type="button" onclick={view.go}>{view.cta}<Icon name="arrow-right" size={13} /></button></div>
          </div>
        {/each}
      </div>
    </section>
  {/if}

  <!-- System health KPIs -->
  <div class="card">
    <Stats items={health} />
    <Stats items={counts} compact />
  </div>

  <!-- 2. Live channel instance health -->
  <Section title={t("dash.channels.title")} description={t("dash.channels.desc")}>
    {#snippet actions()}<a class="btn sm" href="#/channels">{t("dash.channels.manage")}<Icon name="arrow-right" size={13} /></a>{/snippet}
    {#if errors.channels}{@render retry(have.channels ? "warn" : "danger", t("common.loadFailedWith", { error: errors.channels }))}{/if}
    {#if !have.channels}
      <!-- Nothing loaded yet: the notice above explains why. -->
    {:else if channels.length === 0}
      <div class="card"><Empty icon="hub" title={t("dash.channels.empty")} hint={t("dash.channels.emptyHint")} /></div>
    {:else}
      <div class="tile-grid">
        {#each channels as channel (channel.id)}
          {@const failure = channelError(channel)}
          <a class="tile" href="#/channels">
            <span class="tile-head">
              <span class="dot {CHANNEL_TONE[channel.state]} {channel.state === 'running' ? 'live' : ''}"></span>
              <span class="tile-title truncate" title={channel.name}>{channel.name}</span>
              <Badge tone={CHANNEL_TONE[channel.state] === 'off' ? 'neutral' : CHANNEL_TONE[channel.state]}>{channelStateLabel(channel.state)}</Badge>
            </span>
            <span class="tile-meta"><Badge outline title={channel.platform}>{driverName(channel.platform)}</Badge><span class="mono fg-3 truncate" title={channel.id}>{channel.id}</span></span>
            <span class="tile-foot fg-3">
              {#if failure}<span class="danger-fg truncate" title={failure}>{failure}</span>
              {:else if channel.health?.lastInboundAt}<span title={datetimeFull(channel.health.lastInboundAt)}>{t("dash.channels.lastMsg", { when: relative(channel.health.lastInboundAt, now) })}</span>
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
      <Segmented label={t("dash.usage.metric")} value={metric} onchange={(v) => (metric = v)} options={[{ value: "tokens", label: t("dash.usage.tokens") }, { value: "calls", label: t("dash.usage.calls") }, { value: "cost", label: t("dash.usage.cost") }]} />
      <Segmented label={t("dash.usage.range")} value={range} onchange={(v) => (range = v)} options={[{ value: "24h", label: t("dash.usage.r24h") }, { value: "7d", label: t("dash.usage.r7d") }]} />
    {/snippet}
    <div class="card">
      <Stats items={usageStats} />
      <div class="card-band"><span>{chartCaption}</span></div>
      <BarChart {points} unit={chartUnit} format={chartFormat} empty={t("dash.usage.emptyRange", { range: rangeLabel })} />
      <div class="table-scroll">
        <table class="table">
          <thead>
            <tr>
              <th>{t("dash.usage.colModel")}</th>
              <th class="num">{t("dash.usage.colCalls")}</th>
              <th class="num">{t("dash.usage.colFail")}</th>
              <th class="num">{t("dash.usage.colIn")}</th>
              <th class="num">{t("dash.usage.colOut")}</th>
              <th class="num">{t("dash.usage.cost")}</th>
              <th class="num">{t("dash.usage.colCache")}</th>
              <th class="num">{t("dash.usage.colLatency")}</th>
            </tr>
          </thead>
          <tbody>
            {#each byModel as row (row.providerId + "/" + row.modelId)}
              <tr>
                <td><ModelName provider={row.providerId} model={row.modelId} strong /></td>
                <td class="num">{compact(row.calls)}</td>
                <td class="num" class:danger-fg={row.failures > 0} class:muted-zero={row.failures === 0}>{row.failures || "—"}</td>
                <td class="num">{compact(row.inputTokens)}</td>
                <td class="num">{compact(row.outputTokens)}</td>
                <td class="num" class:muted={!row.costMicroUsd && Number(row.unpricedTokens ?? 0) > 0}>{!row.costMicroUsd && Number(row.unpricedTokens ?? 0) > 0 ? t("dash.cost.noPrice") : money(row.costMicroUsd)}</td>
                <td class="num" class:muted-zero={row.cachedTokens === 0}>{#if row.cachedTokens}{compact(row.cachedTokens)}<span class="rate">({percent(row.cachedTokens, row.inputTokens)})</span>{:else}—{/if}</td>
                <td class="num">{ms(row.latencyMs)}</td>
              </tr>
            {:else}
              <tr><td class="empty-cell" colspan="8"><Empty icon="chart" title={t("dash.usage.noCalls")} hint={t("dash.usage.noCallsHint", { range: rangeLabel })} /></td></tr>
            {/each}
          </tbody>
        </table>
      </div>
      {#if byPurpose.length}
        <div class="card-band after-table"><span>{t("dash.usage.byPurpose", { range: rangeLabel })}</span></div>
        <div class="table-scroll">
          <table class="table purpose-table">
            <thead>
              <tr>
                <th>{t("dash.usage.colPurpose")}</th>
                <th class="num">{t("dash.usage.colCalls")}</th>
                <th class="num">{t("dash.usage.colFail")}</th>
                <th class="num">{t("dash.usage.colIn")}</th>
                <th class="num">{t("dash.usage.colOut")}</th>
                <th class="num">{t("dash.usage.cost")}</th>
                <th>{t("dash.usage.colShare")}</th>
              </tr>
            </thead>
            <tbody>
              {#each byPurpose as row (row.purpose)}
                {@const share = shareOf(row.inputTokens + row.outputTokens)}
                <tr>
                  <td class="cell-nowrap" title={row.purpose}>{usagePurposeLabel(row.purpose)}</td>
                  <td class="num">{compact(row.calls)}</td>
                  <td class="num" class:danger-fg={row.failures > 0} class:muted-zero={row.failures === 0}>{row.failures || "—"}</td>
                  <td class="num">{compact(row.inputTokens)}</td>
                  <td class="num">{compact(row.outputTokens)}</td>
                  <td class="num" class:muted={!row.costMicroUsd && Number(row.unpricedTokens ?? 0) > 0}>{!row.costMicroUsd && Number(row.unpricedTokens ?? 0) > 0 ? t("dash.cost.noPrice") : money(row.costMicroUsd)}</td>
                  <td class="cell-nowrap">
                    <span class="share" title={t("dash.usage.shareOf", { p: share + "%" })}>
                      <progress class="share-bar" max="100" value={share}>{share}%</progress>
                      <span class="tnum share-num">{share}%</span>
                    </span>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
      {#if failures.length}
        <div class="card-band after-table"><span>{t("dash.usage.failures", { range: rangeLabel })}</span></div>
        <div class="table-scroll">
          <table class="table">
            <thead>
              <tr>
                <th>{t("dash.usage.colModel")}</th>
                <th>{t("dash.usage.colPurpose")}</th>
                <th class="num">{t("dash.usage.colFailOf")}</th>
                <th>{t("dash.usage.colClasses")}</th>
                <th>{t("dash.usage.colLastFail")}</th>
              </tr>
            </thead>
            <tbody>
              {#each failures as row (row.providerId + "/" + row.modelId + "/" + row.purpose)}
                <tr>
                  <td><ModelName provider={row.providerId} model={row.modelId} /></td>
                  <td class="cell-nowrap" title={row.purpose}>{usagePurposeLabel(row.purpose)}</td>
                  <td class="num tnum"><span class="danger-fg">{compact(row.failures)}</span> / {compact(row.calls)}</td>
                  <td class="cell-nowrap">{reasons(row)}</td>
                  <td class="cell-nowrap" title={datetimeFull(row.lastAt)}>{usageErrorClassLabel(row.lastClass)} · <span class="tnum">{relative(row.lastAt)}</span></td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
        <div class="card-footer fg-3">{t("dash.usage.failuresTip")}</div>
      {/if}
    </div>
  </Section>

  <!-- 3b. What it cost, the daily budget and the conversations that spent most -->
  <Section title={t("dash.cost.title")} description={t("dash.cost.desc")}>
    <div class="card">
      <Stats items={costStats} />
      {#if budgetOn && budget}
        <div class="card-band"><span>{t("dash.budget.title")}</span></div>
        <dl class="kv">
          {#if budget.limits.global.usd > 0 || budget.limits.global.tokens > 0}
            <dt>{t("dash.budget.global")}</dt>
            <dd>
              {#if budget.limits.global.usd > 0}
                <span class="share" title={t("dash.budget.spentOf", { spent: money(budget.spent.costMicroUsd), limit: "$" + budget.limits.global.usd })}>
                  <progress class="share-bar" max="100" value={pct(budget.spent.costMicroUsd / 1e6, budget.limits.global.usd)}></progress>
                  <span class="tnum">{money(budget.spent.costMicroUsd)} / ${budget.limits.global.usd}</span>
                </span>
              {/if}
              {#if budget.limits.global.tokens > 0}
                <span class="share" title={t("dash.budget.spentOf", { spent: compact(budget.spent.tokens), limit: compact(budget.limits.global.tokens) })}>
                  <progress class="share-bar" max="100" value={pct(budget.spent.tokens, budget.limits.global.tokens)}></progress>
                  <span class="tnum">{t("dash.budget.tokensOf", { spent: compact(budget.spent.tokens), limit: compact(budget.limits.global.tokens) })}</span>
                </span>
              {/if}
            </dd>
          {/if}
          {#each PER_KINDS as { kind, label } (kind)}
            {@const limit = budget.limits[kind]}
            {#if limit.usd > 0 || limit.tokens > 0}
              <dt>{t(label)}</dt>
              <dd class="tnum">{list([...(limit.usd > 0 ? ["$" + limit.usd] : []), ...(limit.tokens > 0 ? [t("dash.budget.tokensLimit", { n: compact(limit.tokens) })] : [])])}</dd>
            {/if}
          {/each}
        </dl>
        <div class="card-footer fg-3">{t("dash.budget.note")} <a href="#/system/general">{t("dash.budget.edit")}</a></div>
      {:else if budget}
        <div class="card-footer fg-3">{t("dash.budget.none")} <a href="#/system/general">{t("dash.budget.set")}</a></div>
      {/if}
      <div class="card-band after-table"><span>{t("dash.cost.byChat")}</span></div>
      <div class="table-scroll">
        <table class="table">
          <thead><tr><th>{t("dash.cost.colChat")}</th><th class="num">{t("dash.usage.colCalls")}</th><th class="num">{t("dash.usage.tokens")}</th><th class="num">{t("dash.usage.cost")}</th></tr></thead>
          <tbody>
            {#each byChat as row (row.scopeKey)}
              <tr>
                <td class="cell-primary"><div class="cell"><span class="cell-title">{spendName(row)}</span>{#if row.title || row.scopeKind === "global"}<span class="cell-sub mono">{row.scopeKey}</span>{/if}</div></td>
                <td class="num">{compact(row.calls)}</td>
                <td class="num">{compact(row.tokens)}</td>
                <td class="num" class:muted={!row.costMicroUsd && Number(row.unpricedTokens ?? 0) > 0}>{!row.costMicroUsd && Number(row.unpricedTokens ?? 0) > 0 ? t("dash.cost.noPrice") : money(row.costMicroUsd)}</td>
              </tr>
            {:else}
              <tr><td class="empty-cell" colspan="4"><Empty icon="chart" title={t("dash.cost.noChats")} hint={t("dash.cost.noChatsHint")} /></td></tr>
            {/each}
          </tbody>
        </table>
      </div>
    </div>
  </Section>

  <!-- 4. Learning this week (hidden when the service has no learning) -->
  <LearningWeekCard refresh={loadedAt} />

  <!-- 5. Recent jobs + fallback/cooldown health -->
  <div class="two-col">
    <Section title={t("dash.jobs.title")} description={t("dash.jobs.desc")}>
      {#snippet actions()}<a class="btn sm" href="#/automation">{t("dash.jobs.all")}<Icon name="arrow-right" size={13} /></a>{/snippet}
      {#if errors.jobs}{@render retry(have.jobs ? "warn" : "danger", t("common.loadFailedWith", { error: errors.jobs }))}{/if}
      <div class="card">
        {#if !have.jobs}
          <Empty icon="clock" title={t("common.loadFailed")} />
        {:else if recentJobs.length === 0}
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

    <!-- Same terms as the fallback card under Models (fb.* keys). -->
    <Section title={t("fb.title")} description={t("dash.fallback.desc")}>
      {#snippet actions()}<a class="btn sm" href="#/models">{t("nav.models")}<Icon name="arrow-right" size={13} /></a>{/snippet}
      <div class="card">
        <dl class="kv">
          <dt>{t("fb.mode")}</dt>
          <dd>{#if overview.fallback}<Badge tone={overview.fallback.mode === "off" ? "neutral" : "accent"}>{t(overview.fallback.mode === "auto" ? "fb.auto" : overview.fallback.mode === "manual" ? "fb.manual" : "fb.off")}</Badge>{:else}<Badge>{t("fb.disabled")}</Badge>{/if}</dd>
          <dt>{t("fb.current")}</dt>
          <dd>
            {#if overview.fallback?.modelId}
              <span class="dot ok"></span><ModelName provider={overview.fallback.providerId ?? ""} model={overview.fallback.modelId} />
            {:else}<span class="fg-3">{t("fb.none")}</span>{/if}
          </dd>
          <dt>{t("fb.cooldowns")}</dt>
          <dd>
            {#each cooling as c (c.target)}
              {@const target = splitModelKey(c.target)}
              <span class="row" title={datetimeFull(c.until)}><ModelName provider={target.provider} model={target.model} /><Badge tone="warn">{t("fb.cooldownEnds", { when: relative(c.until, now) })}</Badge></span>
            {:else}<span class="fg-3">{t("fb.noCooldowns")}</span>{/each}
          </dd>
          {#if restingKeys.length}
            <dt>{t("keys.resting")}</dt>
            <dd>
              {#each restingKeys as c (c.providerId)}
                <span class="row" title={datetimeFull(c.until)}><span class="mono">{c.providerId}</span><Badge tone="warn">{t("keys.restingOf", { n: c.resting, total: c.keys, when: relative(c.until, now) })}</Badge></span>
              {/each}
            </dd>
          {/if}
        </dl>
      </div>
    </Section>
  </div>
{/if}

{#if accessOpen && onboarding}
  <GroupAccessDrawer groups={onboarding.access} onclose={closeAccess} onchange={accessChanged} />
{/if}

<style>
  .hints-card { margin-bottom: 24px; }
  .hints-card .card-header :global(svg) { color: var(--warn-fg); }
</style>
