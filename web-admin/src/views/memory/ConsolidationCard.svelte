<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Icon from "../../components/Icon.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import Stats, { type StatItem } from "../../components/Stats.svelte";
  import { api, ApiError, enc, errorText } from "../../lib/api";
  import { compact } from "../../lib/format";
  import type { ConsolidationMode, ConsolidationRun, ScopeStats } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  /**
   * Scope statistics plus the manual "tidy now" action.
   * `scopeKey` limits both to one conversation; without it they cover every
   * conversation (global rules are never auto-edited).
   */
  let { scopeKey, ondone }: { scopeKey?: string; ondone?: () => void } = $props();

  const POLL_MS = 1500;
  const MODES: Array<{ value: ConsolidationMode; label: string }> = [
    { value: "deterministic", label: "快速去重" },
    { value: "full", label: "深度合并" },
  ];
  const MODE_HINTS: Record<ConsolidationMode, string> = {
    deterministic: "清理已过期和完全重复的记忆，不调用模型，几秒内完成。",
    full: "在快速去重之后，再让模型合并相近或前后矛盾的记忆，会消耗 Token。",
  };

  let stats = $state<ScopeStats[] | null>(null);
  let mode = $state<ConsolidationMode>("deterministic");
  let run = $state<ConsolidationRun | null>(null);
  let starting = $state(false);
  let error = $state("");
  let now = $state(Date.now());

  let alive = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => () => { alive = false; clearTimeout(timer); });

  async function loadStats() {
    try {
      stats = (await api<{ scopes: ScopeStats[] }>("memories/scopes")).scopes;
    } catch (err) {
      if (alive) error = errorText(err);
    }
  }
  loadStats();

  const totals = $derived.by(() => {
    const list = (stats ?? []).filter((item) => (scopeKey ? item.scopeKey === scopeKey : item.scopeKey !== "global"));
    const sum = (pick: (item: ScopeStats) => number) => list.reduce((n, item) => n + (Number(pick(item)) || 0), 0);
    return {
      scopes: list.length,
      nightlyEligible: list.some((item) => item.nightlyEligible),
      active: sum((item) => item.active), pinned: sum((item) => item.pinned),
      unreviewed: sum((item) => item.unreviewed), expired: sum((item) => item.expired),
      threads: sum((item) => item.summaryThreads.length),
    };
  });

  const items = $derived.by((): StatItem[] => {
    const value = (n: number) => (stats ? compact(n) : "…");
    return [
      { label: "有效记忆", value: value(totals.active), sub: scopeKey ? "还会被想起" : totals.scopes + " 个会话合计" },
      { label: "置顶", value: value(totals.pinned), sub: "不参与自动整理" },
      { label: "待整理", value: value(totals.unreviewed), dot: totals.nightlyEligible ? "warn" : undefined,
        sub: totals.unreviewed > 0 && !totals.nightlyEligible ? "未达自动整理阈值，可选深度合并手动复核" : "还没整理复核过" },
      { label: "已过期", value: value(totals.expired), sub: "整理时清除" },
      { label: "摘要线程", value: value(totals.threads), sub: "滚动摘要的话题数" },
    ];
  });

  const running = $derived(starting || run?.status === "running");
  const elapsed = $derived(run ? Math.max(0, Math.round(((run.finishedAt ?? now) - run.startedAt) / 1000)) : 0);

  async function poll(runId: string) {
    try {
      const next = await api<ConsolidationRun>("memories/consolidation/" + enc(runId));
      if (!alive) return;
      run = next;
      now = Date.now();
      if (next.status === "running") { timer = setTimeout(() => poll(runId), POLL_MS); return; }
      await loadStats();
      ondone?.();
      if (next.status === "success") toast("记忆整理完成");
      else toast("记忆整理没有全部成功，详情见下方结果", "danger");
    } catch (err) {
      if (!alive) return;
      // Leave the "running" state so the action is usable again; the run itself may still finish on the server.
      run = null;
      error = "查询整理进度失败：" + errorText(err);
    }
  }

  async function start() {
    starting = true;
    error = "";
    try {
      const started = await api<{ runId: string }>("memories/consolidate", "POST", { mode, ...(scopeKey ? { scopeKey } : {}) });
      now = Date.now();
      run = { runId: started.runId, source: "manual", mode, scopeKey: scopeKey ?? null, status: "running", startedAt: now, finishedAt: null, report: null };
      timer = setTimeout(() => poll(started.runId), 500);
    } catch (err) {
      error = err instanceof ApiError && err.data.code === "consolidation_running"
        ? "已有一个整理任务正在运行（可能是每晚的自动整理）。等它结束后再试。"
        : errorText(err);
    } finally {
      starting = false;
    }
  }
</script>

<div class="card consolidate">
  <div class="card-band">
    <span class="band-title"><Icon name="sparkles" size={14} />记忆整理</span>
    <span class="truncate">{scopeKey ? "只整理这个会话" : "整理全部会话的记忆，全局规则不会被自动改动"}</span>
  </div>
  <Stats {items} compact />
  <div class="consolidate-bar">
    <Segmented label="整理方式" options={MODES} value={mode} onchange={(value) => (mode = value)} />
    <span class="consolidate-hint grow">{MODE_HINTS[mode]}</span>
    <button class="btn primary sm" type="button" disabled={running} onclick={start}>
      {#if running}<span class="spin"><Icon name="loader" size={14} /></span>整理中…{:else}<Icon name="sparkles" size={14} />立即整理记忆{/if}
    </button>
  </div>
  {#if error}<p class="consolidate-result danger-fg" role="alert"><Icon name="alert" size={14} />{error}</p>{/if}
  {#if run}
    <div class="consolidate-result" role="status">
      {#if run.status === "running"}
        <Badge tone="accent" dot>正在整理</Badge>
        <span>{run.mode === "full" ? "深度合并" : "快速去重"}进行中，已用时 <span class="tnum">{elapsed}</span> 秒。离开这个页面不会中断。</span>
      {:else}
        <Badge tone={run.status === "success" ? "ok" : "danger"} dot>{run.status === "success" ? "整理完成" : "整理未全部成功"}</Badge>
        {#if run.report}
          <span>
            检查了 <strong class="tnum">{run.report.scopes}</strong> 个会话，清除过期 <strong class="tnum">{run.report.expired}</strong> 条，
            去重 <strong class="tnum">{run.report.deduplicated}</strong> 条{#if run.mode === "full"}，合并 <strong class="tnum">{run.report.merged}</strong> 条{/if}，用时 <span class="tnum">{elapsed}</span> 秒。
            {#if run.report.failedScopes}<span class="danger-fg">{run.report.failedScopes} 个会话的模型合并失败，已保留原样。</span>{/if}
          </span>
        {:else}
          <span>整理中途失败，记忆保持原样。请查看服务日志后重试。</span>
        {/if}
      {/if}
    </div>
  {/if}
</div>
