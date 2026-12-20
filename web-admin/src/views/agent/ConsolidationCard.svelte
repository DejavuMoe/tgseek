<script lang="ts" module>
  /** Id of the manual run in progress; it outlives the card, which is re-created when the operator switches chats. */
  let tracked = "";
  /** Whether the operator left the card open; it is closed at first, so the list below it gets the room (DEF-04). */
  let keptOpen = false;
</script>

<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Icon from "../../components/Icon.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import Stats, { type StatItem } from "../../components/Stats.svelte";
  import { api, ApiError, enc, errorText } from "../../lib/api";
  import {
    consolidationReducer, idleConsolidation, nextPollIn, running as isRunning, trackedId,
    type Consolidation, type ConsolidationEvent,
  } from "../../lib/consolidation";
  import { compact } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { ConsolidationMode, ConsolidationRun, ScopeStats } from "../../lib/types";
  import { latest } from "../../lib/request-guard";
  import { toast } from "../../lib/ui.svelte";

  /**
   * Scope statistics and the manual "tidy now" action; `scopeKey` limits both to one chat.
   * `revision`: the list below changed (added, pinned, deleted), so the statistics reload.
   * `globalPinMax`: the card sits above the global rules (how many pinned ones apply at a time). Its closed row then
   * counts those rules, while the figures inside stay those of every chat, which is what a run from here tidies.
   */
  let { scopeKey, globalPinMax, revision = 0, ondone }: { scopeKey?: string; globalPinMax?: number; revision?: number; ondone?: () => void } = $props();

  let expanded = $state(keptOpen || tracked !== "");
  $effect(() => { keptOpen = expanded; });

  let stats = $state<ScopeStats[] | null>(null);
  let statsError = $state("");
  let mode = $state<ConsolidationMode>("deterministic");
  /** SM-58: the run this card follows. A failed poll backs off; only several in a row lose track, keeping the id. */
  let cons = $state<Consolidation>(idleConsolidation);
  let now = $state(Date.now());

  let alive = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** v0.6.37: only the newest statistics request writes the tiles (a revision right after the end of a run). */
  const statsGuard = latest();
  $effect(() => () => { alive = false; clearTimeout(timer); statsGuard.cancel(); });

  function send(event: ConsolidationEvent) {
    cons = consolidationReducer(cons, event);
    // The run outlives the card: the next card (another chat, back to this tab) picks it up again.
    if (cons.s !== "starting") tracked = trackedId(cons);
  }

  async function loadStats() {
    const ticket = statsGuard.begin();
    try {
      const scopes = (await api<{ scopes: ScopeStats[] }>("memories/scopes", "GET", undefined, ticket.signal)).scopes;
      if (!alive || !ticket.current()) return;
      stats = scopes;
      statsError = "";
    } catch (err) {
      if (alive && ticket.current()) statsError = errorText(err);
    }
  }
  $effect(() => { void revision; void loadStats(); });

  /** Polls again after the wait the tracker asks for (longer after each failure in a row). */
  function schedule(ms = nextPollIn(cons)) {
    clearTimeout(timer);
    if (!alive || cons.s !== "tracking") return;
    const runId = cons.runId;
    timer = setTimeout(() => void poll(runId), ms);
  }

  if (tracked) {
    send({ type: "resume", runId: tracked });
    schedule(0);
  }

  const totals = $derived.by(() => {
    const list = (stats ?? []).filter((item) => (scopeKey ? item.scopeKey === scopeKey : item.scopeKey !== "global"));
    const sum = (pick: (item: ScopeStats) => number) => list.reduce((n, item) => n + (Number(pick(item)) || 0), 0);
    return {
      scopes: list.length, nightlyEligible: list.some((item) => item.nightlyEligible),
      active: sum((item) => item.active), pinned: sum((item) => item.pinned), unreviewed: sum((item) => item.unreviewed),
      expired: sum((item) => item.expired), threads: sum((item) => item.summaryThreads.length),
    };
  });

  const items = $derived.by((): StatItem[] => {
    // "…" while loading, "—" when the statistics could not be read.
    const value = (n: number) => (stats ? compact(n) : statsError ? "—" : "…");
    const pendingSub = totals.nightlyEligible ? t("cons.stat.pendingTonight") : totals.unreviewed > 0 ? t("cons.stat.pendingLow") : t("cons.stat.pendingSub");
    return [
      { label: t("cons.stat.active"), value: value(totals.active), sub: scopeKey ? t("cons.stat.activeSubOne") : t("cons.stat.activeSubAll", { n: totals.scopes }) },
      { label: t("cons.stat.pinned"), value: value(totals.pinned), sub: t("cons.stat.pinnedSub") },
      { label: t("cons.stat.pending"), value: value(totals.unreviewed), dot: totals.nightlyEligible ? "warn" : undefined, sub: pendingSub },
      { label: t("cons.stat.expired"), value: value(totals.expired), sub: t("cons.stat.expiredSub") },
      { label: t("cons.stat.threads"), value: value(totals.threads), sub: t("cons.stat.threadsSub") },
    ];
  });

  /** The closed row: what this view holds, in one line. */
  const summary = $derived.by(() => {
    if (!stats) return statsError ? "" : t("common.loading");
    if (globalPinMax === undefined) return t("cons.sumOne", { active: compact(totals.active), pinned: compact(totals.pinned), pending: compact(totals.unreviewed) });
    const rules = stats.find((item) => item.scopeKey === "global");
    return t("cons.sumGlobal", { rules: compact(rules?.active ?? 0), pinned: compact(rules?.pinned ?? 0), max: globalPinMax });
  });

  const running = $derived(isRunning(cons));
  /** The run shown under the bar: the one followed, or the one that just ended. */
  const run = $derived<ConsolidationRun | null>(cons.s === "tracking" ? cons.run : cons.s === "finished" ? cons.run : null);
  const error = $derived(cons.s === "failed" || cons.s === "lost" ? cons.message : "");
  const elapsed = $derived(run ? Math.max(0, Math.round(((run.finishedAt ?? now) - run.startedAt) / 1000)) : 0);
  const modeName = (value: ConsolidationMode) => (value === "full" ? t("cons.mode.full") : t("cons.mode.deterministic"));
  /** Why a conversation was left as it was, one line each; nothing from a service that does not say. */
  const failures = $derived(Object.entries(run?.report?.failureReasons ?? {}));

  async function poll(runId: string) {
    try {
      const next = await api<ConsolidationRun>("memories/consolidation/" + enc(runId));
      if (!alive) return;
      now = Date.now();
      send({ type: "polled", runId, run: next });
      if (cons.s === "tracking") { schedule(); return; }
      if (cons.s !== "finished" || cons.run.runId !== runId) return;
      await loadStats();
      ondone?.();
      if (next.status === "success") toast(t("cons.done"));
      // A report means some chats were tidied and others failed; none means the run stopped before any result.
      else toast(next.report ? t("cons.partial") : t("cons.failedToast"), "danger");
    } catch (err) {
      if (!alive) return;
      send({ type: "pollFailed", runId, message: t("cons.pollFailed", { error: errorText(err) }) });
      schedule();
    }
  }

  /** A run the card lost track of: follow the same run again. */
  function checkAgain() {
    if (cons.s !== "lost") return;
    send({ type: "resume", runId: cons.runId });
    schedule(0);
  }

  async function start() {
    if (running) return;
    const chosen = mode;
    send({ type: "start", mode: chosen });
    if (cons.s !== "starting") return;
    try {
      const started = await api<{ runId: string }>("memories/consolidate", "POST", { mode: chosen, ...(scopeKey ? { scopeKey } : {}) });
      now = Date.now();
      send({ type: "started", runId: started.runId, run: { runId: started.runId, source: "manual", mode: chosen, scopeKey: scopeKey ?? null, status: "running", startedAt: now, finishedAt: null, report: null } });
      schedule(500);
    } catch (err) {
      send({ type: "startFailed", message: err instanceof ApiError && err.data.code === "consolidation_running" ? t("cons.busy") : errorText(err) });
    }
  }

  /** Report line; the chat count is plural-aware in English. */
  function report(r: NonNullable<ConsolidationRun["report"]>, full: boolean): string {
    const chats = t("cons.chats", { n: r.scopes });
    return full
      ? t("cons.reportMerged", { chats, expired: r.expired, dedup: r.deduplicated, merged: r.merged, s: elapsed })
      : t("cons.report", { chats, expired: r.expired, dedup: r.deduplicated, s: elapsed });
  }
</script>

<details class="card consolidate" bind:open={expanded}>
  <summary class="consolidate-head">
    <span class="band-title"><Icon name="sparkles" size={14} />{t("cons.title")}</span>
    <span class="consolidate-sum">{summary}</span>
    {#if running}<Badge tone="accent" dot>{t("cons.runningBadge")}</Badge>{/if}
  </summary>
  <div class="card-band">
    <span>{scopeKey ? t("cons.scopeOne") : t("cons.scopeAll")}</span>
    {#if !scopeKey}<Badge>{t("cons.allChats")}</Badge>{/if}
  </div>
  {#if statsError}<p class="consolidate-result danger-fg" role="alert"><Icon name="alert" size={14} />{t("common.loadFailedWith", { error: statsError })}</p>{/if}
  <Stats {items} />
  <div class="consolidate-bar">
    <Segmented label={t("cons.mode")} value={mode} onchange={(value) => (mode = value)}
      options={[{ value: "deterministic", label: t("cons.mode.deterministic") }, { value: "full", label: t("cons.mode.full") }]} />
    <span class="consolidate-hint grow">{mode === "full" ? t("cons.hint.full") : t("cons.hint.deterministic")}</span>
    <button class="btn primary sm" type="button" disabled={running} onclick={start}>
      {#if running}<span class="spin"><Icon name="loader" size={14} /></span>{t("cons.running")}{:else}<Icon name="sparkles" size={14} />{scopeKey ? t("cons.run") : t("cons.runAll")}{/if}
    </button>
  </div>
  {#if error}
    <p class="consolidate-result danger-fg" role="alert">
      <Icon name="alert" size={14} /><span class="grow">{error}</span>
      {#if cons.s === "lost"}<button class="btn sm" type="button" onclick={checkAgain}>{t("common.retry")}</button>{/if}
    </p>
  {/if}
  {#if run}
    <div class="consolidate-result" role="status">
      {#if run.status === "running"}
        <Badge tone="accent" dot>{t("cons.runningBadge")}</Badge>
        <span>{t("cons.runningText", { mode: modeName(run.mode), s: elapsed })}</span>
      {:else}
        <Badge tone={run.status === "success" ? "ok" : "danger"} dot>{run.status === "success" ? t("cons.doneBadge") : t("cons.failBadge")}</Badge>
        <!-- Which kind of run the figures are from: the choice above may have changed since. -->
        <Badge outline>{modeName(run.mode)}</Badge>
        {#if run.report}
          <span class="grow">
            {report(run.report, run.mode === "full")}
            {#if run.report.failedScopes}<span class="danger-fg">{t("cons.failedScopes", { n: run.report.failedScopes })}</span>{/if}
          </span>
        {:else}
          <span class="grow">{t("cons.failedRun")}</span>
        {/if}
        <button class="btn ghost icon sm consolidate-dismiss" type="button" title={t("cons.dismiss")} aria-label={t("cons.dismiss")} onclick={() => send({ type: "dismiss" })}>
          <Icon name="x" size={14} />
        </button>
      {/if}
    </div>
    {#if run.status !== "running" && failures.length}
      <div class="consolidate-fails">
        <span class="field-label">{t("cons.failures")}</span>
        <ul>
          {#each failures as [scope, reason] (scope)}
            <li><span class="mono break-anywhere">{scope}</span><span class="fg-2 break-anywhere">{reason}</span></li>
          {/each}
        </ul>
      </div>
    {/if}
  {/if}
</details>

<style>
  .consolidate-head { flex-wrap: wrap; gap: 4px 12px; min-height: var(--h-lg); padding: 6px 12px 6px 20px; font-size: var(--text-sm); line-height: var(--lh-sm); color: var(--fg-2); }
  .consolidate[open] > .consolidate-head { border-bottom: var(--hairline) solid var(--border); }
  .consolidate-sum { flex: 1 1 200px; min-width: 0; overflow-wrap: anywhere; }
  /* The button is taller than a line of the report: it keeps the bar's height by standing out of the line. */
  .consolidate-dismiss { margin-block: calc((var(--lh) - var(--h-sm)) / 2); flex-shrink: 0; }
  .consolidate-fails { display: grid; gap: 6px; padding: 0 20px 14px; }
  .consolidate-fails ul { display: grid; gap: 4px; margin: 0; padding: 0; list-style: none; max-height: 168px; overflow-y: auto; }
  .consolidate-fails li { display: grid; grid-template-columns: minmax(0, 240px) minmax(0, 1fr); gap: 12px; font-size: var(--text-sm); line-height: var(--lh-sm); }
  @media (max-width: 640px) {
    .consolidate-fails { padding-inline: 16px; }
    .consolidate-fails li { grid-template-columns: minmax(0, 1fr); gap: 0; }
  }
</style>
