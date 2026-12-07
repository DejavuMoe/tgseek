<script lang="ts">
  import BarChart from "../components/BarChart.svelte";
  import Empty from "../components/Empty.svelte";
  import Icon from "../components/Icon.svelte";
  import Segmented from "../components/Segmented.svelte";
  import { api, errorText } from "../lib/api";
  import { bytes, compact, duration, ms, relative } from "../lib/format";
  import type { Overview, TrendPoint } from "../lib/types";

  type Range = "24h" | "7d" | "30d";
  type Metric = "tokens" | "calls";

  let data = $state<Overview | null>(null);
  let error = $state("");
  let range = $state<Range>("7d");
  let metric = $state<Metric>("tokens");
  let now = $state(Date.now());
  let refreshing = $state(false);

  async function load() {
    refreshing = true;
    try {
      data = await api<Overview>("overview");
      error = "";
      now = Date.now();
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

  function daily(trend: TrendPoint[], days: number) {
    const byDate = new Map(trend.map((p) => [p.date, p]));
    const out = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86_400_000);
      const key = d.getUTCFullYear() + "-" + pad(d.getUTCMonth() + 1) + "-" + pad(d.getUTCDate());
      const p = byDate.get(key);
      out.push({ key, label: key.slice(5), full: key, p });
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
      out.push({ key, label, full: pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + label, p: byHour.get(key) });
    }
    return out;
  }

  const points = $derived.by(() => {
    if (!data) return [];
    const buckets = range === "24h" ? hourly(data.usageTrendHourly ?? []) : daily(data.usageTrend, range === "7d" ? 7 : 30);
    return buckets.map(({ label, full, p }) => ({
      label, full,
      value: metric === "tokens" ? Number(p?.tokens ?? 0) : Number(p?.calls ?? 0),
      sub: metric === "tokens" ? compact(p?.calls ?? 0) + " 次调用" : compact(p?.tokens ?? 0) + " tokens",
    }));
  });

  const usage = $derived(data ? (range === "24h" ? data.usage24h : range === "7d" ? data.usage7d : data.usage30d) : null);
  const failRate = $derived(usage && usage.calls ? ((usage.failures / usage.calls) * 100).toFixed(1) + "%" : "0%");
  const byModel = $derived(usage ? [...usage.byModel].sort((a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens)) : []);
  const cooling = $derived((data?.cooldowns ?? []).filter((c) => c.until > now));
  const heartbeatAge = $derived(data?.heartbeatAt ? now - data.heartbeatAt : null);
  const fallbackMode: Record<string, string> = { auto: "自动", manual: "手动指定", off: "已关闭" };
</script>

<header class="page-head">
  <div>
    <h1>状态</h1>
    <p>运行状况、模型用量与备用线路。每 30 秒自动刷新。</p>
  </div>
  <button class="btn sm" type="button" onclick={load} disabled={refreshing}>
    <span class:spin={refreshing}><Icon name="refresh" size={14} /></span>刷新
  </button>
</header>

{#if error && !data}
  <div class="notice danger"><Icon name="alert" /><span>{error}</span></div>
{:else if !data}
  <div class="loading">正在加载…</div>
{:else}
  <div class="statusbar">
    <div class="cell">
      <span class="k">机器人</span>
      <span class="v">
        {#if data.polling === null}<span class="dot off"></span>未知
        {:else if data.polling}<span class="dot ok"></span>在线
        {:else}<span class="dot warn"></span>未接收消息{/if}
      </span>
    </div>
    <div class="cell"><span class="k">运行时长</span><span class="v">{duration(data.uptimeSec)}</span></div>
    <div class="cell">
      <span class="k">内存 RSS / Heap</span>
      <span class="v mono">{bytes(data.memory.rss)} / {bytes(data.memory.heapUsed)}</span>
    </div>
    <div class="cell"><span class="k">版本</span><span class="v mono">{data.version}{#if data.revision}<span class="muted">&nbsp;{data.revision.slice(0, 7)}</span>{/if}</span></div>
    <div class="cell">
      <span class="k">心跳</span>
      <span class="v">
        {#if heartbeatAge === null}<span class="dot off"></span>—
        {:else}<span class="dot {heartbeatAge < 120_000 ? 'ok' : 'warn'}"></span>{relative(data.heartbeatAt, now)}{/if}
      </span>
    </div>
    <div class="cell">
      <span class="k">数据</span>
      <span class="counts">
        <span class="nowrap"><b>{compact(data.counts.chats)}</b> 会话</span><span class="sep">·</span>
        <span class="nowrap"><b>{compact(data.counts.messages)}</b> 消息</span><span class="sep">·</span>
        <span class="nowrap"><b>{compact(data.counts.memories)}</b> 记忆</span><span class="sep">·</span>
        <span class="nowrap"><b>{compact(data.counts.jobs)}</b> 任务</span><span class="sep">·</span>
        <span class="nowrap"><b>{compact(data.counts.providers)}</b> 供应商</span>
      </span>
    </div>
  </div>

  <section class="section">
    <div class="section-head">
      <div>
        <h2>用量</h2>
        <p class="desc">按{range === "24h" ? "小时" : "天"}统计的 LLM 调用（UTC 分桶）。</p>
      </div>
      <div class="toolbar">
        <Segmented label="指标" value={metric} onchange={(v) => (metric = v)} options={[{ value: "tokens", label: "Token" }, { value: "calls", label: "调用次数" }]} />
        <Segmented label="时间范围" value={range} onchange={(v) => (range = v)} options={[{ value: "24h", label: "24h" }, { value: "7d", label: "7d" }, { value: "30d", label: "30d" }]} />
      </div>
    </div>
    <div class="panel">
      {#if usage}
        <div class="metrics">
          <div class="metric"><div class="k">调用次数</div><div class="v">{compact(usage.calls)}</div></div>
          <div class="metric"><div class="k">输入 / 输出 Token</div><div class="v">{compact(usage.inputTokens)}<small>/ {compact(usage.outputTokens)}</small></div></div>
          <div class="metric"><div class="k">缓存命中 Token</div><div class="v">{compact(usage.cachedTokens)}</div></div>
          <div class="metric"><div class="k">失败率 · 平均延迟</div><div class="v">{failRate}<small>· {ms(usage.latencyMs)}</small></div></div>
        </div>
      {/if}
      <BarChart {points} unit={metric === "tokens" ? "tokens" : "次"} />
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>模型</th>
              <th class="right">调用</th>
              <th class="right">失败</th>
              <th class="right">输入</th>
              <th class="right">输出</th>
              <th class="right">缓存</th>
              <th class="right">平均延迟</th>
            </tr>
          </thead>
          <tbody>
            {#each byModel as row (row.providerId + "/" + row.modelId)}
              <tr>
                <td><span class="mono"><span class="muted">{row.providerId} /</span> {row.modelId}</span></td>
                <td class="num">{compact(row.calls)}</td>
                <td class="num" class:danger-text={row.failures > 0}>{row.failures}</td>
                <td class="num">{compact(row.inputTokens)}</td>
                <td class="num">{compact(row.outputTokens)}</td>
                <td class="num">{compact(row.cachedTokens)}</td>
                <td class="num">{ms(row.latencyMs)}</td>
              </tr>
            {:else}
              <tr><td colspan="7"><Empty title="这段时间没有模型调用" /></td></tr>
            {/each}
          </tbody>
        </table>
      </div>
    </div>
  </section>

  <section class="section">
    <div class="section-head"><h2>备用线路与冷却</h2></div>
    <div class="panel">
      <div class="strip">
        {#if data.fallback}
          <span class="item"><span class="k">备用模式</span>{fallbackMode[data.fallback.mode] ?? data.fallback.mode}</span>
          <span class="item">
            <span class="k">当前备用</span>
            {#if data.fallback.modelId}
              <span class="dot ok"></span><span class="mono">{data.fallback.providerId} / {data.fallback.modelId}</span>
            {:else}<span class="dot off"></span><span class="muted">未选定</span>{/if}
          </span>
          {#if data.fallback.checkedAt}<span class="item"><span class="k">上次检查</span>{relative(data.fallback.checkedAt, now)}</span>{/if}
        {:else}
          <span class="item"><span class="dot off"></span><span class="muted">未启用备用线路</span></span>
        {/if}
        <span class="item">
          <span class="k">冷却中</span>
          {#if cooling.length === 0}<span class="muted">无</span>
          {:else}
            {#each cooling as c (c.target)}
              <span class="item"><span class="dot warn"></span><span class="mono">{c.target}</span><span class="muted small">{relative(c.until, now)}恢复</span></span>
            {/each}
          {/if}
        </span>
      </div>
      {#if data.fallback?.note}<div class="panel-foot">{data.fallback.note}</div>{/if}
    </div>
  </section>
{/if}
