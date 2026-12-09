<script lang="ts" module>
  /** Id of the manual run in progress; it outlives the card, which is re-created when the operator switches chats. */
  let tracked = "";
</script>

<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Icon from "../../components/Icon.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import Stats, { type StatItem } from "../../components/Stats.svelte";
  import { api, ApiError, enc, errorText } from "../../lib/api";
  import { compact } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { ConsolidationMode, ConsolidationRun, ScopeStats } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  /**
   * Scope statistics and the manual "tidy now" action; `scopeKey` limits both to one chat.
   * `revision`: the list below changed (added, pinned, deleted), so the statistics reload.
   */
  let { scopeKey, revision = 0, ondone }: { scopeKey?: string; revision?: number; ondone?: () => void } = $props();

  const POLL_MS = 1500;
  let stats = $state<ScopeStats[] | null>(null);
  let statsError = $state("");
  let mode = $state<ConsolidationMode>("deterministic");
  let run = $state<ConsolidationRun | null>(null);
  let starting = $state(false);
  /** Picking up a run that started before this card existed. */
  let resuming = $state(false);
  let error = $state("");
  let now = $state(Date.now());

  let alive = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => () => { alive = false; clearTimeout(timer); });

  async function loadStats() {
    try {
      const scopes = (await api<{ scopes: ScopeStats[] }>("memories/scopes")).scopes;
      if (!alive) return;
      stats = scopes;
      statsError = "";
    } catch (err) {
      if (alive) statsError = errorText(err);
    }
  }
  $effect(() => { void revision; void loadStats(); });

  if (tracked) {
    resuming = true;
    void poll(tracked);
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

  const running = $derived(starting || resuming || run?.status === "running");
  const elapsed = $derived(run ? Math.max(0, Math.round(((run.finishedAt ?? now) - run.startedAt) / 1000)) : 0);
  const modeName = (value: ConsolidationMode) => (value === "full" ? t("cons.mode.full") : t("cons.mode.deterministic"));

  async function poll(runId: string) {
    try {
      const next = await api<ConsolidationRun>("memories/consolidation/" + enc(runId));
      if (!alive) return;
      run = next;
      resuming = false;
      now = Date.now();
      if (next.status === "running") { timer = setTimeout(() => poll(runId), POLL_MS); return; }
      tracked = "";
      await loadStats();
      ondone?.();
      if (next.status === "success") toast(t("cons.done"));
      // A report means some chats were tidied and others failed; none means the run stopped before any result.
      else toast(next.report ? t("cons.partial") : t("cons.failedToast"), "danger");
    } catch (err) {
      if (!alive) return;
      tracked = "";
      resuming = false;
      run = null;
      error = t("cons.pollFailed", { error: errorText(err) });
    }
  }

  async function start() {
    if (running) return;
    starting = true;
    error = "";
    try {
      const started = await api<{ runId: string }>("memories/consolidate", "POST", { mode, ...(scopeKey ? { scopeKey } : {}) });
      tracked = started.runId;
      now = Date.now();
      run = { runId: started.runId, source: "manual", mode, scopeKey: scopeKey ?? null, status: "running", startedAt: now, finishedAt: null, report: null };
      timer = setTimeout(() => poll(started.runId), 500);
    } catch (err) {
      error = err instanceof ApiError && err.data.code === "consolidation_running" ? t("cons.busy") : errorText(err);
    } finally {
      starting = false;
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

<div class="card consolidate">
  <div class="card-band">
    <span class="band-title"><Icon name="sparkles" size={14} />{t("cons.title")}</span>
    <span>{scopeKey ? t("cons.scopeOne") : t("cons.scopeAll")}</span>
  </div>
  {#if statsError}<p class="consolidate-result danger-fg" role="alert"><Icon name="alert" size={14} />{t("common.loadFailedWith", { error: statsError })}</p>{/if}
  <Stats {items} compact />
  <div class="consolidate-bar">
    <Segmented label={t("cons.mode")} value={mode} onchange={(value) => (mode = value)}
      options={[{ value: "deterministic", label: t("cons.mode.deterministic") }, { value: "full", label: t("cons.mode.full") }]} />
    <span class="consolidate-hint grow">{mode === "full" ? t("cons.hint.full") : t("cons.hint.deterministic")}</span>
    <button class="btn primary sm" type="button" disabled={running} onclick={start}>
      {#if running}<span class="spin"><Icon name="loader" size={14} /></span>{t("cons.running")}{:else}<Icon name="sparkles" size={14} />{t("cons.run")}{/if}
    </button>
  </div>
  {#if error}<p class="consolidate-result danger-fg" role="alert"><Icon name="alert" size={14} />{error}</p>{/if}
  {#if run}
    <div class="consolidate-result" role="status">
      {#if run.status === "running"}
        <Badge tone="accent" dot>{t("cons.runningBadge")}</Badge>
        <span>{t("cons.runningText", { mode: modeName(run.mode), s: elapsed })}</span>
      {:else}
        <Badge tone={run.status === "success" ? "ok" : "danger"} dot>{run.status === "success" ? t("cons.doneBadge") : t("cons.failBadge")}</Badge>
        {#if run.report}
          <span>
            {report(run.report, run.mode === "full")}
            {#if run.report.failedScopes}<span class="danger-fg">{t("cons.failedScopes", { n: run.report.failedScopes })}</span>{/if}
          </span>
        {:else}
          <span>{t("cons.failedRun")}</span>
        {/if}
      {/if}
    </div>
  {/if}
</div>
