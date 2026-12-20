<script lang="ts">
  import { untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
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
  import { api, ApiError, enc, errorText, peek } from "../lib/api";
  import { type AsyncState, dataOf, errorOf, fail, idle, loading, settle } from "../lib/async-state";
  import { codeList, compact, dayLabel, money, datetime, datetimeFull, duration, joinList, list, ms, oneLine, percent, relative, usageHours } from "../lib/format";
  import { t } from "../lib/i18n.svelte";
  import { createPoller, type PollTicket } from "../lib/poller";
  import type {
    ChannelInstance, ChatAccess, ChatSpend, DriverInfo, HealthHint, Job, OnboardingView, Overview, OwnerIdentity, Provider, Slot, TestMessageResult, TrendPoint,
    UsageFailure,
  } from "../lib/types";
  import { documentVisibility, navigate, toast } from "../lib/ui.svelte";
  import GroupAccessDrawer from "./agent/GroupAccessDrawer.svelte";
  import LearningWeekCard from "./agent/LearningWeekCard.svelte";
  import { CHANNEL_TONE, channelError, channelStateLabel, jobStatusLabel, modelKindLabel, searchProblemLabel, slotLabel, slotNameLabel, usageErrorClassLabel, usagePurposeLabel } from "./labels";

  type Range = "24h" | "7d";
  type Metric = "tokens" | "calls" | "cost";
  type ProviderList = { providers: Provider[]; slots: Slot[] };
  type ChannelList = { channels: ChannelInstance[]; drivers: DriverInfo[]; owners: OwnerIdentity[] };
  type JobList = { jobs: Job[] };
  /** The test message of step 5: one state, so "sending", a result and an error can never show together. */
  type TestSendState =
    | { s: "idle" }
    | { s: "sending" }
    | { s: "sent"; result: TestMessageResult }
    | { s: "error"; message: string };
  /**
   * Changes the service already accepted, shown on top of its answers until one arrives from a request that began
   * after the change. `gen` is the poller's generation when the change was made: an answer of that generation or an
   * older one may have been read before the change, so the change stays on top of it.
   */
  interface Patches {
    access: Record<string, { gen: number; access: ChatAccess }>;
    sentAt: { gen: number; value: number } | null;
  }

  const POLL_MS = 30_000;

  /**
   * Stale-while-revalidate: a page opened again (or prefetched from its navigation link) shows the last answers at
   * once; the refresh that follows replaces them, and "updated" keeps saying how old they are.
   */
  function seeded<T>(path: string): AsyncState<T> {
    const hit = peek<T>(path);
    return hit ? { status: "ready", data: hit.data, at: hit.at, gen: 0 } : idle;
  }

  // The five requests behind the page. Each keeps its last good answer while it refreshes or after it failed, and
  // each card reports its own failure. They are replaced whole, never changed in place.
  let overviewState = $state.raw<AsyncState<Overview>>(seeded("overview"));
  let providersState = $state.raw<AsyncState<ProviderList>>(seeded("providers"));
  let channelsState = $state.raw<AsyncState<ChannelList>>(seeded("channels"));
  let jobsState = $state.raw<AsyncState<JobList>>(seeded("jobs"));
  /** Group access, health hints and the test message (v0.6.3), as the service last answered. */
  let onboardingState = $state.raw<AsyncState<OnboardingView>>(seeded("onboarding"));
  let patches = $state.raw<Patches>({ access: {}, sentAt: null });
  /** When the overview last answered: "updated 20 seconds ago". */
  let loadedAt = $state(peek<Overview>("overview")?.at ?? 0);
  let range = $state<Range>("7d");
  let metric = $state<Metric>("tokens");
  let now = $state(Date.now());
  /** The drawer of step 4 (who may talk to the bot in each group). */
  let accessOpen = $state(false);
  let testSend = $state<TestSendState>({ s: "idle" });

  const overview = $derived(dataOf(overviewState));
  const providers = $derived(dataOf(providersState)?.providers ?? []);
  const slots = $derived(dataOf(providersState)?.slots ?? []);
  const channels = $derived(dataOf(channelsState)?.channels ?? []);
  const drivers = $derived(dataOf(channelsState)?.drivers ?? []);
  const owners = $derived(dataOf(channelsState)?.owners ?? []);
  const jobs = $derived(dataOf(jobsState)?.jobs ?? []);
  /** The service's answer with the changes it has not confirmed yet on top. */
  const onboarding = $derived.by((): OnboardingView | null => {
    const view = dataOf(onboardingState);
    if (!view) return null;
    return {
      ...view,
      access: view.access.map((group) => {
        const patch = patches.access[group.scopeKey];
        return patch ? { ...group, access: patch.access, decided: true } : group;
      }),
      testMessage: patches.sentAt ? { ...view.testMessage, sentAt: patches.sentAt.value } : view.testMessage,
    };
  });
  /** Parts that answered at least once: until then a failure shows instead of empty data. */
  const have = $derived({
    providers: dataOf(providersState) !== null, channels: dataOf(channelsState) !== null,
    jobs: dataOf(jobsState) !== null, onboarding: dataOf(onboardingState) !== null,
  });
  /** Errors of the last refresh, per request. */
  const errors = $derived({
    overview: errorOf(overviewState), providers: errorOf(providersState), channels: errorOf(channelsState),
    jobs: errorOf(jobsState), onboarding: errorOf(onboardingState),
  });
  /** The five requests move together, so one of them tells whether a refresh is on the way. */
  const refreshing = $derived(overviewState.status === "loading");

  const applied = <T,>(state: AsyncState<T>, result: PromiseSettledResult<T>, gen: number, at: number): AsyncState<T> =>
    result.status === "fulfilled" ? settle(state, gen, result.value, at) : fail(state, gen, errorText(result.reason));

  async function refresh(ticket: PollTicket) {
    const { gen, signal } = ticket;
    overviewState = loading(overviewState, gen);
    providersState = loading(providersState, gen);
    channelsState = loading(channelsState, gen);
    jobsState = loading(jobsState, gen);
    onboardingState = loading(onboardingState, gen);
    const get = <T,>(path: string) => api<T>(path, "GET", undefined, signal);
    const [o, p, c, j, b] = await Promise.allSettled([
      get<Overview>("overview"), get<ProviderList>("providers"), get<ChannelList>("channels"), get<JobList>("jobs"), get<OnboardingView>("onboarding"),
    ]);
    // The page was left while the requests ran: nothing is applied.
    if (!ticket.current()) return;
    const at = Date.now();
    overviewState = applied(overviewState, o, gen, at);
    providersState = applied(providersState, p, gen, at);
    channelsState = applied(channelsState, c, gen, at);
    jobsState = applied(jobsState, j, gen, at);
    onboardingState = applied(onboardingState, b, gen, at);
    if (o.status === "fulfilled") loadedAt = at;
    // This answer began after every change of an older generation, so it already carries them.
    if (b.status === "fulfilled") {
      patches = {
        access: Object.fromEntries(Object.entries(patches.access).filter(([, patch]) => patch.gen >= gen)),
        sentAt: patches.sentAt && patches.sentAt.gen >= gen ? patches.sentAt : null,
      };
    }
    now = at;
  }

  // One refresh at a time, every 30 s while the tab is visible; coming back to a hidden tab refreshes at once when
  // the data is older than that. A refresh asked for while one runs (`poke`) follows right after it: none is dropped.
  const visibility = documentVisibility();
  const poller = createPoller({ run: refresh, every: POLL_MS, ...visibility });
  /** The clock behind every relative time on the page; it rests with the tab and catches up on return, like the refresh. */
  const clock = createPoller({ run: async () => { now = Date.now(); }, every: 5_000, immediate: false, ...visibility });
  const refreshNow = () => void poller.poke();

  $effect(() => {
    // `start` runs the first refresh at once; its reads of the states are not this effect's dependencies.
    untrack(() => { poller.start(); clock.start(); });
    return () => { poller.stop(); clock.stop(); };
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
  const sending = $derived(testSend.s === "sending");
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
            // With no group yet there is nothing to choose: the owners are asked in a direct chat when the bot joins one.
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
  /**
   * A finished checklist is not shown at all. The one exception: the test message that finished it also reported
   * owners it could not reach, and that list is read under step 5.
   */
  const showSetup = $derived(setupKnown && (doneCount < steps.length || (testSend.s === "sent" && testSend.result.failed.length > 0)));

  /** A choice in the access drawer was saved: the step and the hints follow at once, the next refresh confirms. */
  function accessChanged(scopeKey: string, access: ChatAccess) {
    patches = { ...patches, access: { ...patches.access, [scopeKey]: { gen: poller.gen, access } } };
  }

  function closeAccess() {
    accessOpen = false;
    // The "only owners" hint depends on every group's choice: the service words it again.
    refreshNow();
  }

  async function sendTest() {
    if (testSend.s === "sending") return;
    testSend = { s: "sending" };
    try {
      const result = await api<TestMessageResult>("onboarding/test-message", "POST");
      testSend = { s: "sent", result };
      if (result.sentAt !== null) patches = { ...patches, sentAt: { gen: poller.gen, value: result.sentAt } };
      if (result.sent > 0) toast(t("dash.s5.sent", { n: result.sent }));
    } catch (err) {
      testSend = { s: "error", message: err instanceof ApiError && err.data.code === "NO_OWNER" ? t("dash.s5.noOwner") : errorText(err) };
    }
  }

  const instanceName = (id: string) => channels.find((channel) => channel.id === id)?.name || id;

  /** Something to look at, as a sentence plus where to fix it. */
  interface Attention { id?: string; reason?: string; text: string; cta: string; go: () => void }

  const dismissed = $derived(onboarding?.dismissedHints?.count ?? 0);
  const changingHints = new SvelteSet<string | null>();
  // null restores all hints, so it must not overlap an individual dismissal.
  async function changeHints(id: string | null) {
    if (changingHints.has(null) || changingHints.has(id) || (id === null && changingHints.size)) return;
    changingHints.add(id);
    try {
      await api(id === null ? "health-hints/restore" : "health-hints/" + enc(id) + "/dismiss", "POST");
      await poller.poke();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      changingHints.delete(id);
    }
  }

  function hintView(hint: HealthHint): Attention {
    switch (hint.code) {
      case "low_prompt_cache":
        return {
          text: t("dash.hint.cache", { model: hint.providerId + "/" + hint.modelId, rate: percent(hint.rate, 1) }),
          cta: t("dash.hint.cooldownCta"), go: () => navigate("models"),
        };
      case "rules_failing":
        return {
          text: t("dash.hint.rules", { title: hint.title || hint.scopeKey, n: hint.failures, hours: hint.windowHours }),
          cta: t("dash.hint.review"), go: () => navigate("agent", "rbac?scope=" + enc(hint.scopeKey)),
        };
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
          ...(hint.pausedFailed ? [t("dash.hint.jobs_pausedFailed", { n: hint.pausedFailed })] : []),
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
      case "model_cooling":
        return {
          text: t("dash.hint.model_cooling", { model: hint.providerId + "/" + hint.modelId, n: hint.minutesLeft }),
          cta: t("dash.hint.cooldownCta"), go: () => navigate("models"),
        };
      case "stale_override":
        return {
          text: t("dash.hint.stale_override", { title: hint.title || hint.scopeKey, model: hint.providerId + "/" + hint.modelId }),
          cta: t("dash.hint.stale_overrideCta"), go: () => navigate("agent", "rbac?scope=" + enc(hint.scopeKey)),
        };
      case "slot_kind_mismatch":
        return {
          text: t("dash.hint.slot_kind_mismatch", { slot: slotLabel(hint.slot), model: hint.providerId + "/" + hint.modelId, kind: modelKindLabel(hint.kind) }),
          cta: t("dash.hint.cooldownCta"), go: () => navigate("models"),
        };
      case "plugin_hooks_degraded":
        return {
          text: t("dash.hint.plugin_hooks_degraded", { plugin: hint.pluginId, dropped: hint.dropped, timedOut: hint.timedOut, failed: hint.failed }),
          cta: t("dash.hint.plugin_hooks_degradedCta"), go: () => navigate("extensions"),
        };
      case "vault_consumers_issue":
        return {
          text: t("dash.hint.vault_consumers_issue", { n: hint.count }),
          cta: t("dash.hint.vault_consumers_issueCta"), go: () => navigate("system", "vault"),
        };
      case "sandbox_tmp_unmanaged":
        return {
          text: t("dash.hint.sandbox_tmp_unmanaged"),
          cta: t("dash.hint.sandbox_tmp_unmanagedCta"), go: () => navigate("system", "sandbox?part=files"),
        };
      case "slot_provider_disabled":
        return {
          text: t("dash.hint.slot_provider_disabled", { slots: hint.slots.map(slotNameLabel).join(t("common.listSep")) }),
          cta: t("dash.hint.slot_provider_disabledCta"), go: () => navigate("models"),
        };
      case "media_slot_failing":
        return {
          text: t("dash.hint.media_slot_failing", {
            slots: hint.slots.map((s) => `${slotNameLabel(s.slot)} (${s.providerId}/${s.modelId})`).join(t("common.listSep")),
          }),
          cta: t("dash.hint.media_slot_failingCta"), go: () => navigate("models"),
        };
      case "plugin_updates":
        return {
          text: t("dash.hint.plugin_updates", { n: hint.count, plugins: hint.pluginIds.join(t("common.listSep")) }),
          cta: t("dash.hint.plugin_updatesCta"), go: () => navigate("extensions", "installed"),
        };
      default: {
        // A hint from a newer service: its code is shown rather than nothing.
        const unknown = hint as { code?: unknown; message?: unknown };
        const text = typeof unknown.message === "string" && unknown.message ? unknown.message : String(unknown.code ?? "");
        return { text, cta: "", go: () => {} };
      }
    }
  }
  const coolingHintTargets = $derived(
    new Set((onboarding?.hints ?? []).filter((h): h is Extract<HealthHint, { code: "model_cooling" }> => h.code === "model_cooling").map((h) => h.providerId + "/" + h.modelId)),
  );
  const cooling = $derived((overview?.cooldowns ?? []).filter((c) => c.until > now && !coolingHintTargets.has(c.target)));
  /** The service's health hints, then every model that is cooling down (the fallback chain itself lives under Models). */
  const attention = $derived<Attention[]>([
    // A slot hint that names no slot, or an update hint that names no plugin, has nothing to say.
    ...(onboarding?.hints ?? [])
      .filter((hint) => !("slots" in hint) || hint.slots.length > 0)
      .filter((hint) => hint.code !== "plugin_updates" || (hint.pluginIds.length > 0 && hint.count > 0)).map((hint) => ({ ...hintView(hint), id: hint.id })),
    ...cooling.map((c) => ({
      reason: c.reason && usageErrorClassLabel(c.reason),
      text: t("dash.hint.cooldown", { model: c.target, when: relative(c.until, now) }),
      cta: t("dash.hint.cooldownCta"), go: () => navigate("models"),
    })),
  ]);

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
  function hourly(data: Overview) {
    const byHour = new Map((data.usageTrendHourly ?? []).map((p) => [p.date, p]));
    const out = [];
    const seen = new Set<string>();
    for (const d of usageHours(data)) {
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

  const rangeLabel = $derived(range === "24h" ? t("dash.usage.r24h") : t("dash.usage.r7d"));
  const points = $derived.by(() => {
    if (!overview) return [];
    const buckets = range === "24h" ? hourly(overview) : daily(overview.usageTrend, 7);
    return buckets.map(({ label, full, p }) => ({
      label, full,
      value: metric === "tokens" ? Number(p?.tokens ?? 0) : metric === "calls" ? Number(p?.calls ?? 0) : Number(p?.costMicroUsd ?? 0),
      sub: metric === "tokens" ? t("dash.usage.callsOf", { n: compact(p?.calls ?? 0) }) : t("dash.usage.tokensOf", { n: compact(p?.tokens ?? 0) }),
    }));
  });
  const chartUnit = $derived(metric === "tokens" ? t("dash.usage.tokenUnit") : metric === "calls" ? t("dash.usage.times") : t("dash.cost.unit"));
  const chartFormat = $derived(metric === "cost" ? money : compact);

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
        sub: restingCount ? t("dash.cost.restingSub", { providers: codeList(restingKeys.map((c) => c.providerId)) }) : t("dash.cost.restingNone"),
      },
    ];
  });
  const PER_KINDS = [{ kind: "chat", label: "dash.budget.chat" }, { kind: "member", label: "dash.budget.member" }] as const;
  /** A spent-over-limit pair; a bar only when there is a limit. */
  const pct = (spent: number, limit: number) => Math.min(100, Math.round((spent / limit) * 100));

  const usage = $derived(overview ? (range === "24h" ? overview.usage24h : overview.usage7d) : null);
  const byModel = $derived(usage ? [...usage.byModel].sort((a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens)).slice(0, 6) : []);
  /** Where the tokens went: one row per purpose (a chat turn, memory extraction, a digest…), largest first. */
  const purposeTokens = $derived(usage ? usage.inputTokens + usage.outputTokens : 0);
  const byPurpose = $derived(
    usage?.byPurpose ? [...usage.byPurpose].sort((a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) || b.calls - a.calls) : [],
  );
  const failures = $derived(overview ? (range === "24h" ? overview.usageFailures24h : overview.usageFailures7d) ?? [] : []);
  /** The reasons of one row with their counts, most frequent first. */
  const reasons = (row: UsageFailure) =>
    Object.entries(row.byClass).sort((a, b) => b[1] - a[1]).map(([cls, n]) => usageErrorClassLabel(cls) + " " + compact(n)).join(t("common.sep"));
  const shareOf = (tokens: number) => (purposeTokens > 0 ? Math.round((tokens / purposeTokens) * 1000) / 10 : 0);
  const lastInbound = $derived(Math.max(0, ...channels.map((c) => c.health?.lastInboundAt ?? 0)) || null);
  const recentJobs = $derived([...jobs].sort((a, b) => (b.lastRunAt ?? 0) - (a.lastRunAt ?? 0)).slice(0, 6));
  /** The next scheduled run of any job; 0 when nothing is scheduled. */
  const nextRun = $derived(jobs.reduce((soonest, job) => (job.nextRunAt && job.nextRunAt > now && (!soonest || job.nextRunAt < soonest) ? job.nextRunAt : soonest), 0));

  const channelStat = $derived.by((): StatItem => {
    const label = t("dash.kpi.channels");
    if (!have.channels) return { label, value: "—", sub: t("common.loadFailed") };
    if (channels.length === 0) return { label, value: t("dash.kpi.channelsNone"), dot: "off", sub: t("dash.kpi.channelsNoneSub") };
    const enabled = channels.filter((c) => c.enabled);
    // Online means connected: an instance that is starting, waiting for a scan or dialling again is not there yet.
    const running = enabled.filter((c) => c.state === "running").length;
    const offline = enabled.filter((c) => c.state !== "running").map((c) => c.name);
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

  /** The one row of figures at the top: what is connected, what it holds, how long it has been up. */
  const glance = $derived.by((): StatItem[] => {
    if (!overview) return [];
    const c = overview.counts;
    const build = overview.revision ? t("dash.kpi.build", { rev: overview.revision.slice(0, 7) }) : t("dash.kpi.localBuild");
    return [
      channelStat,
      modelStat,
      { label: t("dash.count.chats"), value: compact(c.chats), sub: t("dash.count.chatsSub", { messages: compact(c.messages), memories: compact(c.memories) }), href: "#/agent/memory" },
      { label: t("dash.count.jobs"), value: compact(c.jobs), sub: nextRun ? t("dash.jobs.next", { when: relative(nextRun, now) }) : undefined, href: "#/automation" },
      {
        label: t("dash.kpi.uptime"), value: duration(overview.uptimeSec),
        sub: joinList([t("dash.kpi.memorySub", { n: Math.round(overview.memory.rss / MB) }), build]),
        title: joinList([t("dash.kpi.startedAt", { when: datetime(loadedAt - overview.uptimeSec * 1000) }), t("dash.kpi.heap", { n: Math.round(overview.memory.heapUsed / MB) })]),
      },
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

<PageHeader title={t("dash.title")}>
  {#snippet actions()}
    {#if loadedAt}<span class="updated">{t("common.updatedAt", { when: relative(loadedAt, now) })}</span>{/if}
    <button class="btn icon" type="button" onclick={refreshNow} disabled={refreshing} title={t("common.refresh")} aria-label={t("common.refresh")}>
      <span class:spin={refreshing}><Icon name="refresh" size={16} /></span>
    </button>
  {/snippet}
</PageHeader>

{#snippet retry(tone: "warn" | "danger", text: string)}
  <Notice {tone}>
    <div class="notice-row">
      <span class="grow">{text}</span>
      <button class="btn sm" type="button" onclick={refreshNow} disabled={refreshing}>{t("common.retry")}</button>
    </div>
  </Notice>
{/snippet}

<!-- A cost, or "no price" when the model has none and only its tokens were counted. -->
{#snippet cost(row: { costMicroUsd?: number; unpricedTokens?: number })}
  {@const unpriced = !row.costMicroUsd && Number(row.unpricedTokens ?? 0) > 0}
  <td class="num" class:muted={unpriced}>{unpriced ? t("dash.cost.noPrice") : money(row.costMicroUsd)}</td>
{/snippet}

{#if errors.overview && !overview}
  {@render retry("danger", t("common.loadFailedWith", { error: errors.overview }))}
{:else if !overview}
  <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
{:else}
  {#if errors.overview}{@render retry("warn", t("dash.staleWarn", { when: relative(loadedAt, now), error: errors.overview }))}{/if}

  <!-- 1. Guided first-boot checklist. Without the provider and channel lists the steps cannot be judged (the figures below say what failed); once every step is done it is gone. -->
  {#if showSetup}
    <section class="card setup-card" aria-label={t("dash.setup.title")}>
      <div class="card-header">
        <h3 class="card-title grow">{t("dash.setup.title")}</h3>
        <Badge>{t("dash.setup.progress", { done: doneCount, total: steps.length })}</Badge>
      </div>
      <ol class="setup-steps">
        {#each steps as step (step.n)}
          <li class="setup-step" class:done={step.done} class:current={step.n === current}>
            <span class="setup-num">{#if step.done}<Icon name="check" size={14} />{:else}{step.n}{/if}</span>
            <div class="setup-text">
              <span class="setup-title">{step.title}</span>
              <span class="setup-desc">{step.desc}</span>
              {#if step.n === 5}
                {#if testSend.s === "error"}
                  <span class="setup-desc danger-fg" role="alert">{testSend.message}</span>
                {:else if testSend.s === "sent"}
                  {#if testSend.result.sent > 0}<span class="setup-desc ok-fg" role="status">{t("dash.s5.sent", { n: testSend.result.sent })}</span>{/if}
                  {#if testSend.result.failed.length}
                    <span class="setup-desc danger-fg" role="alert">{t("dash.s5.failed", { n: testSend.result.failed.length })}</span>
                    {#each testSend.result.failed as failure, index (index)}
                      <span class="setup-desc meta"><span class="mono">{instanceName(failure.instanceId)}</span><span class="break-anywhere">{failure.error}</span></span>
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
                {#if step.n === 5 && sending}<span class="spin"><Icon name="loader" size={14} /></span>{/if}{step.cta}<Icon name="arrow-right" size={14} />
              </button>
            {/if}
          </li>
        {/each}
      </ol>
    </section>
  {/if}

  {#if errors.onboarding}{@render retry(have.onboarding ? "warn" : "danger", t("common.loadFailedWith", { error: errors.onboarding }))}{/if}

  <!-- 2. What needs a look: set-up gaps that make the bot seem broken although nothing failed, and models that are cooling down. -->
  {#if attention.length > 0 || dismissed > 0}
    <section class="card hints-card" class:quiet={attention.length === 0} aria-label={t("dash.hints.title")}>
      <div class="card-header">
        <Icon name="alert" size={16} />
        <h3 class="card-title grow">{t("dash.hints.title")}</h3>
        {#if attention.length}<Badge tone="warn">{attention.length}</Badge>{/if}
        {#if dismissed}
          <button class="btn ghost sm" type="button" disabled={changingHints.size > 0} onclick={() => changeHints(null)}>{t("dash.hint.restore", { n: dismissed })}</button>
        {/if}
      </div>
      <!-- With every hint dismissed only the header stays: it carries the button that brings them back. -->
      {#if attention.length}
        <div class="list">
          {#each attention as item, index (index)}
            <div class="list-item">
              <div class="list-body"><span class="list-text tnum">{item.text}</span>{#if item.reason}<Badge tone="warn">{item.reason}</Badge>{/if}</div>
              <div class="row-actions">
                {#if item.id}
                  {@const id = item.id}
                  <button class="btn ghost sm" type="button" disabled={changingHints.has(null) || changingHints.has(id)} onclick={() => changeHints(id)}>{t("dash.hint.dismiss")}</button>
                {/if}
                {#if item.cta}<button class="btn sm" type="button" onclick={item.go}>{item.cta}<Icon name="arrow-right" size={14} /></button>{/if}
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </section>
  {/if}

  <!-- 3. One row of figures -->
  <div class="card"><Stats items={glance} /></div>

  <!-- 4. Live channel instance health -->
  <Section title={t("dash.channels.title")}>
    {#snippet actions()}<a class="btn sm" href="#/channels">{t("dash.channels.manage")}<Icon name="arrow-right" size={14} /></a>{/snippet}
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
              <span class="dot {CHANNEL_TONE[channel.state]}"></span>
              <span class="tile-title truncate" title={channel.name}>{channel.name}</span>
              <Badge tone={CHANNEL_TONE[channel.state] === 'off' ? 'neutral' : CHANNEL_TONE[channel.state]}>{channelStateLabel(channel.state)}</Badge>
            </span>
            <span class="tile-meta"><Badge outline title={channel.platform}>{driverName(channel.platform)}</Badge><span class="mono fg-2 truncate" title={channel.id}>{channel.id}</span></span>
            <span class="tile-foot fg-2">
              {#if channel.state === "reconnecting"}<span class="warn-fg truncate" title={failure || undefined}>{failure ? oneLine(failure) : t("dash.channels.reconnecting")}</span>
              {:else if failure}<span class="danger-fg truncate" title={failure}>{failure}</span>
              {:else if channel.health?.lastInboundAt}<span title={datetimeFull(channel.health.lastInboundAt)}>{t("dash.channels.lastMsg", { when: relative(channel.health.lastInboundAt, now) })}</span>
              {:else}{t("dash.channels.noMsg")}{/if}
            </span>
          </a>
        {/each}
      </div>
    {/if}
  </Section>

  <!-- 5. Model usage over 24 hours or 7 days: the trend, then one card per breakdown -->
  <Section title={t("dash.usage.title")} description={range === "7d" ? t("dash.usage.descDays", { zone: overview.timeZone ?? "UTC" }) : ""}>
    {#snippet actions()}
      <Segmented label={t("dash.usage.metric")} value={metric} onchange={(v) => (metric = v)} options={[{ value: "tokens", label: t("dash.usage.tokens") }, { value: "calls", label: t("dash.usage.calls") }, { value: "cost", label: t("dash.usage.cost") }]} />
      <Segmented label={t("dash.usage.range")} value={range} onchange={(v) => (range = v)} options={[{ value: "24h", label: t("dash.usage.r24h") }, { value: "7d", label: t("dash.usage.r7d") }]} />
    {/snippet}
    <div class="card usage-trend">
      <Stats items={usageStats} />
      <BarChart {points} unit={chartUnit} format={chartFormat} empty={t("dash.usage.emptyRange", { range: rangeLabel })} />
    </div>

    <div class="card">
      <div class="card-header"><h3 class="card-title">{t("dash.usage.byModel", { range: rangeLabel })}</h3></div>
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
                {@render cost(row)}
                <td class="num" class:muted-zero={row.cachedTokens === 0}>{#if row.cachedTokens}{compact(row.cachedTokens)}<span class="rate">({percent(row.cachedTokens, row.inputTokens)})</span>{:else}—{/if}</td>
                <td class="num">{ms(row.latencyMs)}</td>
              </tr>
            {:else}
              <tr><td class="empty-cell" colspan="8"><Empty icon="chart" title={t("dash.usage.noCalls")} /></td></tr>
            {/each}
          </tbody>
        </table>
      </div>
    </div>

    {#if byPurpose.length}
      <div class="card">
        <div class="card-header"><h3 class="card-title">{t("dash.usage.byPurpose", { range: rangeLabel })}</h3></div>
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
                  {@render cost(row)}
                  <td class="cell-nowrap">
                    <span class="share" title={t("dash.usage.shareOf", { p: share + "%" })}>
                      <progress class="share-bar" max="100" value={share}>{share}%</progress>
                      <span class="share-num">{share}%</span>
                    </span>
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </div>
    {/if}

    {#if failures.length}
      <div class="card">
        <div class="card-header"><h3 class="card-title">{t("dash.usage.failures", { range: rangeLabel })}</h3></div>
        <div class="table-scroll">
          <table class="table">
            <thead>
              <tr>
                <th>{t("dash.usage.colModel")}</th>
                <th>{t("dash.usage.colPurpose")}</th>
                <th class="num">{t("dash.usage.colCalls")}</th>
                <th class="num">{t("dash.usage.colFail")}</th>
                <th>{t("dash.usage.colClasses")}</th>
                <th>{t("dash.usage.colLastClass")}</th>
                <th>{t("dash.usage.colLastFail")}</th>
              </tr>
            </thead>
            <tbody>
              {#each failures as row (row.providerId + "/" + row.modelId + "/" + row.purpose)}
                <tr>
                  <td><ModelName provider={row.providerId} model={row.modelId} /></td>
                  <td class="cell-nowrap" title={row.purpose}>{usagePurposeLabel(row.purpose)}</td>
                  <td class="num">{compact(row.calls)}</td>
                  <td class="num danger-fg">{compact(row.failures)}</td>
                  <td class="cell-nowrap">{reasons(row)}</td>
                  <td class="cell-nowrap">{usageErrorClassLabel(row.lastClass)}</td>
                  <td class="cell-nowrap" title={datetimeFull(row.lastAt)}>{relative(row.lastAt, now)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
        <div class="card-footer">{t("dash.usage.failuresTip")}</div>
      </div>
    {/if}
  </Section>

  <!-- 6. What it cost, the daily budget and the conversations that spent most -->
  <Section title={t("dash.cost.title")} description={t("dash.cost.desc")}>
    <div class="card">
      <Stats items={costStats} />
      {#if budget && !budgetOn}
        <div class="card-footer">{t("dash.budget.none")} <a href="#/system/general">{t("dash.budget.set")}</a></div>
      {/if}
    </div>

    {#if budget && budgetOn}
      <div class="card">
        <div class="card-header">
          <h3 class="card-title grow">{t("dash.budget.title")}</h3>
          <a class="btn sm" href="#/system/general">{t("dash.budget.edit")}</a>
        </div>
        <dl class="kv">
          {#if budget.limits.global.usd > 0 || budget.limits.global.tokens > 0}
            <dt>{t("dash.budget.global")}</dt>
            <dd>
              {#if budget.limits.global.usd > 0}
                <span class="share" title={t("dash.budget.spentOf", { spent: money(budget.spent.costMicroUsd), limit: "$" + budget.limits.global.usd })}>
                  <progress class="share-bar" max="100" value={pct(budget.spent.costMicroUsd / 1e6, budget.limits.global.usd)}></progress>
                  <span>{money(budget.spent.costMicroUsd)} / ${budget.limits.global.usd}</span>
                </span>
              {/if}
              {#if budget.limits.global.tokens > 0}
                <span class="share" title={t("dash.budget.spentOf", { spent: compact(budget.spent.tokens), limit: compact(budget.limits.global.tokens) })}>
                  <progress class="share-bar" max="100" value={pct(budget.spent.tokens, budget.limits.global.tokens)}></progress>
                  <span>{t("dash.budget.tokensOf", { spent: compact(budget.spent.tokens), limit: compact(budget.limits.global.tokens) })}</span>
                </span>
              {/if}
            </dd>
          {/if}
          {#each PER_KINDS as { kind, label } (kind)}
            {@const limit = budget.limits[kind]}
            {#if limit.usd > 0 || limit.tokens > 0}
              <dt>{t(label)}</dt>
              <dd>{list([...(limit.usd > 0 ? ["$" + limit.usd] : []), ...(limit.tokens > 0 ? [t("dash.budget.tokensLimit", { n: compact(limit.tokens) })] : [])])}</dd>
            {/if}
          {/each}
        </dl>
        <div class="card-footer">{t("dash.budget.note")}</div>
      </div>
    {/if}

    <div class="card">
      <div class="card-header"><h3 class="card-title">{t("dash.cost.byChat")}</h3></div>
      <div class="table-scroll">
        <table class="table">
          <thead><tr><th>{t("dash.cost.colChat")}</th><th class="num">{t("dash.usage.colCalls")}</th><th class="num">{t("dash.usage.tokens")}</th><th class="num">{t("dash.usage.cost")}</th></tr></thead>
          <tbody>
            {#each byChat as row (row.scopeKey)}
              <tr>
                <td class="cell-primary"><div class="cell"><span class="cell-title">{spendName(row)}</span>{#if row.title || row.scopeKind === "global"}<span class="cell-sub mono">{row.scopeKey}</span>{/if}</div></td>
                <td class="num">{compact(row.calls)}</td>
                <td class="num">{compact(row.tokens)}</td>
                {@render cost(row)}
              </tr>
            {:else}
              <tr><td class="empty-cell" colspan="4"><Empty icon="chart" title={t("dash.cost.noChats")} /></td></tr>
            {/each}
          </tbody>
        </table>
      </div>
    </div>
  </Section>

  <!-- 7. Learning this week (hidden when the service has no learning) -->
  <LearningWeekCard refresh={loadedAt} />

  <!-- 8. Recent scheduled jobs -->
  <Section title={t("dash.jobs.title")}>
    {#snippet actions()}<a class="btn sm" href="#/automation">{t("dash.jobs.all")}<Icon name="arrow-right" size={14} /></a>{/snippet}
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
{/if}

{#if accessOpen && onboarding}
  <GroupAccessDrawer groups={onboarding.access} onclose={closeAccess} onchange={accessChanged} />
{/if}

<style>
  .hints-card { margin-bottom: 24px; }
  .hints-card .card-header :global(svg) { color: var(--warn-fg); }
  /* Nothing listed: the icon alerts to nothing, and the header is the card's last row. */
  .hints-card.quiet .card-header :global(svg) { color: var(--fg-2); }
  .hints-card .card-header:last-child { border-bottom: 0; }
  /* One grid for the whole list: every Dismiss stands in one column, every button to a page in the next, all of one width. */
  @media (min-width: 641px) {
    .hints-card .list { grid-template-columns: minmax(0, 1fr) auto auto; }
    .hints-card .list-item { display: grid; grid-template-columns: subgrid; grid-column: 1 / -1; column-gap: 8px; }
    .hints-card .row-actions { display: contents; }
    .hints-card .row-actions > .btn.ghost { grid-column: 2; }
    .hints-card .row-actions > .btn:last-child { grid-column: 3; }
  }
  /* Phones: the actions sit under the text, and the label of the borderless first one starts where the text starts. */
  @media (max-width: 640px) {
    .hints-card .row-actions > .btn.ghost:first-child { margin-left: -8px; }
  }
</style>
