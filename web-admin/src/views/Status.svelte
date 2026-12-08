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
  import { compact, datetime, duration, ms, percent, relative } from "../lib/format";
  import type { Overview, TrendPoint } from "../lib/types";

  type Range = "24h" | "7d" | "30d";
  type Metric = "tokens" | "calls";

  let data = $state<Overview | null>(null);
  let error = $state("");
  let range = $state<Range>("7d");
  let metric = $state<Metric>("tokens");
  let now = $state(Date.now());
  let loadedAt = $state(0);
  let refreshing = $state(false);

  async function load() {
    refreshing = true;
    try {
      data = await api<Overview>("overview");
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

  function daily(trend: TrendPoint[], days: number) {
    const byDate = new Map(trend.map((p) => [p.date, p]));
    const out = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86_400_000);
      const key = d.getUTCFullYear() + "-" + pad(d.getUTCMonth() + 1) + "-" + pad(d.getUTCDate());
      out.push({ label: key.slice(5), full: key, p: byDate.get(key) });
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
    if (!data) return [];
    const buckets = range === "24h" ? hourly(data.usageTrendHourly ?? []) : daily(data.usageTrend, range === "7d" ? 7 : 30);
    return buckets.map(({ label, full, p }) => ({
      label, full,
      value: metric === "tokens" ? Number(p?.tokens ?? 0) : Number(p?.calls ?? 0),
      sub: metric === "tokens" ? compact(p?.calls ?? 0) + " 次调用" : compact(p?.tokens ?? 0) + " tokens",
    }));
  });

  const usage = $derived(data ? (range === "24h" ? data.usage24h : range === "7d" ? data.usage7d : data.usage30d) : null);
  const byModel = $derived(usage ? [...usage.byModel].sort((a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens)) : []);
  const cooling = $derived((data?.cooldowns ?? []).filter((c) => c.until > now));
  const lastInbound = $derived(Math.max(0, ...(data?.channels?.channels ?? []).map((c) => c.lastInboundAt ?? 0)) || null);
  const RANGE_LABEL: Record<Range, string> = { "24h": "24 小时", "7d": "7 天", "30d": "30 天" };
  const MODE: Record<string, string> = { auto: "自动选择", manual: "手动指定", off: "已关闭" };

  const health = $derived.by((): StatItem[] => {
    if (!data) return [];
    return [
      !data.channels || data.channels.total === 0
        ? { label: "通道", value: "未连接", dot: "off", sub: "还没有安装或启用任何聊天通道" }
        : data.channels.ok
          ? { label: "通道", value: data.channels.running + " 个在线", dot: "ok", sub: data.channels.channels.map((c) => c.instanceId).join("、") }
          : { label: "通道", value: data.channels.running + " / " + data.channels.total + " 在线", dot: "warn", sub: "未运行：" + data.channels.channels.filter((c) => !c.running).map((c) => c.instanceId).join("、") },
      data.counts.providers === 0
        ? { label: "模型", value: "未配置", dot: "warn", sub: "在“模型”里添加一个供应商" }
        : { label: "模型", value: data.counts.providers + " 个供应商", dot: "ok", sub: lastInbound ? "最近消息 " + relative(lastInbound, now) : "还没有收到消息" },
      { label: "运行时长", value: duration(data.uptimeSec), sub: "启动于 " + datetime(loadedAt - data.uptimeSec * 1000) },
      { label: "内存", value: String(Math.round(data.memory.rss / MB)), unit: "MB", sub: "堆已用 " + Math.round(data.memory.heapUsed / MB) + " MB" },
      { label: "版本", value: data.version, sub: data.revision ? "构建 " + data.revision.slice(0, 7) : "本地构建" },
    ];
  });

  const counts = $derived.by((): StatItem[] => {
    if (!data) return [];
    const c = data.counts;
    return [
      { label: "会话", value: compact(c.chats), href: "#/memory" },
      { label: "消息", value: compact(c.messages) },
      { label: "记忆", value: compact(c.memories), href: "#/memory" },
      { label: "定时任务", value: compact(c.jobs), href: "#/automation" },
      { label: "模型供应商", value: compact(c.providers), href: "#/models" },
    ];
  });

  const usageStats = $derived.by((): StatItem[] => {
    if (!usage) return [];
    return [
      { label: "调用次数", value: compact(usage.calls), sub: usage.fallbackCalls ? "其中 " + compact(usage.fallbackCalls) + " 次走备用线路" : "全部走主线路" },
      { label: "Token", value: compact(usage.inputTokens + usage.outputTokens), sub: "输入 " + compact(usage.inputTokens) + "，输出 " + compact(usage.outputTokens) },
      { label: "缓存命中", value: compact(usage.cachedTokens), sub: "占输入 " + percent(usage.cachedTokens, usage.inputTokens) },
      { label: "失败率", value: percent(usage.failures, usage.calls), sub: "平均延迟 " + ms(usage.latencyMs) },
    ];
  });
</script>

<PageHeader title="状态" description="机器人运行情况、模型用量与备用线路，每 30 秒自动刷新。">
  {#snippet actions()}
    {#if loadedAt}<span class="updated">更新于 {relative(loadedAt, now)}</span>{/if}
    <button class="btn icon" type="button" onclick={load} disabled={refreshing} title="立即刷新" aria-label="立即刷新">
      <span class:spin={refreshing}><Icon name="refresh" size={15} /></span>
    </button>
  {/snippet}
</PageHeader>

{#if error && !data}
  <Notice tone="danger">{error}</Notice>
{:else if !data}
  <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
{:else}
  {#if error}<Notice tone="warn">刷新失败，显示的是 {relative(loadedAt, now)} 的数据：{error}</Notice>{/if}
  <div class="card">
    <Stats items={health} />
    <Stats items={counts} compact />
  </div>

  <Section title="用量" description="按{range === '24h' ? '小时' : '天'}统计的模型调用，日期按 UTC 划分。">
    {#snippet actions()}
      <Segmented label="指标" value={metric} onchange={(v) => (metric = v)} options={[{ value: "tokens", label: "Token" }, { value: "calls", label: "调用次数" }]} />
      <Segmented label="时间范围" value={range} onchange={(v) => (range = v)} options={(["24h", "7d", "30d"] as Range[]).map((value) => ({ value, label: RANGE_LABEL[value] }))} />
    {/snippet}
    <div class="card">
      <Stats items={usageStats} />
      <div class="card-band"><span>{metric === "tokens" ? "Token 用量" : "调用次数"}，最近 {RANGE_LABEL[range]}</span></div>
      <BarChart {points} unit={metric === "tokens" ? "tokens" : "次"} empty="最近 {RANGE_LABEL[range]}没有模型调用" />
      <div class="table-scroll">
        <table class="table">
          <thead>
            <tr>
              <th>模型</th>
              <th class="num">调用</th>
              <th class="num">失败</th>
              <th class="num">输入</th>
              <th class="num">输出</th>
              <th class="num">缓存命中</th>
              <th class="num">平均延迟</th>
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
              <tr><td class="empty-cell" colspan="7"><Empty icon="chart" title="没有模型调用" hint="最近 {RANGE_LABEL[range]}内没有记录。" /></td></tr>
            {/each}
          </tbody>
        </table>
      </div>
    </div>
  </Section>

  <Section title="备用线路" description="主模型连续失败时自动切换到备用模型，失败的线路会冷却一段时间。">
    <div class="card">
      <dl class="kv">
        <dt>切换方式</dt>
        <dd>{#if data.fallback}<Badge tone={data.fallback.mode === "off" ? "neutral" : "accent"}>{MODE[data.fallback.mode] ?? data.fallback.mode}</Badge>{:else}<Badge>未启用</Badge>{/if}</dd>
        <dt>当前备用</dt>
        <dd>
          {#if data.fallback?.modelId}
            <span class="dot ok"></span><span class="model-name"><span class="provider">{data.fallback.providerId}</span><span>{data.fallback.modelId}</span></span>
          {:else}<span class="fg-3">未选定</span>{/if}
        </dd>
        {#if data.fallback?.backups.length}
          <dt>候选模型</dt>
          <dd>{#each data.fallback.backups as b (b.providerId + "/" + b.modelId)}<Badge mono>{b.providerId}/{b.modelId}</Badge>{/each}</dd>
        {/if}
        <dt>上次检查</dt>
        <dd>{#if data.fallback?.checkedAt}<span title={datetime(data.fallback.checkedAt)}>{relative(data.fallback.checkedAt, now)}</span>{:else}<span class="fg-3">—</span>{/if}</dd>
        <dt>冷却中</dt>
        <dd>
          {#each cooling as c (c.target)}
            <Badge tone="warn" title={"预计 " + datetime(c.until) + " 恢复"}><span class="mono">{c.target}</span>{relative(c.until, now)}恢复</Badge>
          {:else}<span class="fg-3">没有冷却中的线路</span>{/each}
        </dd>
      </dl>
      {#if data.fallback?.note}<div class="card-footer"><Icon name="info" size={14} />{data.fallback.note}</div>{/if}
    </div>
  </Section>
{/if}
