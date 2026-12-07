<script lang="ts">
  import { compact } from "../lib/format";

  interface Point { label: string; full: string; value: number; sub: string }
  let { points, unit }: { points: Point[]; unit: string } = $props();

  let boxW = $state(832);
  const W = $derived(Math.max(boxW - 32, 200));
  const H = 180;
  const PAD_L = 44;
  const PAD_B = 22;
  const PAD_T = 6;

  let hover = $state<number | null>(null);

  const max = $derived(Math.max(1, ...points.map((p) => p.value)));
  const ticks = $derived.by(() => {
    const raw = max / 3;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const norm = raw / mag;
    const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
    return [0, step, step * 2, step * 3];
  });
  const top = $derived(ticks[3] ?? max);
  const plotW = $derived(Math.max(W - PAD_L, 100));
  const plotH = H - PAD_B - PAD_T;
  const slot = $derived(plotW / Math.max(points.length, 1));
  const barW = $derived(Math.max(2, Math.min(28, slot * 0.62)));
  const labelEvery = $derived(Math.max(1, Math.ceil(points.length / Math.max(2, Math.floor(plotW / 64)))));
  const total = $derived(points.reduce((sum, p) => sum + p.value, 0));
  const active = $derived(hover === null ? null : points[hover] ?? null);

  const y = (v: number) => PAD_T + plotH - (v / top) * plotH;
</script>

<div class="chart" class:dimmed={hover !== null} bind:clientWidth={boxW}>
  <div class="chart-readout">
    {#if active}
      <span>{active.full}</span>
      <span><b>{compact(active.value)}</b> {unit}<span class="sep">·</span>{active.sub}</span>
    {:else}
      <span>共 {points.length} 个区间</span>
      <span>合计 <b>{compact(total)}</b> {unit}</span>
    {/if}
  </div>
  <svg viewBox="0 0 {W} {H}" role="img" aria-label="用量趋势" onmouseleave={() => (hover = null)}>
    {#each ticks as tick (tick)}
      <line class="grid" x1={PAD_L} x2={W} y1={y(tick)} y2={y(tick)} />
      <text class="axis" x={PAD_L - 8} y={y(tick) + 3} text-anchor="end">{compact(tick)}</text>
    {/each}
    {#each points as point, i (point.full)}
      {@const x = PAD_L + slot * i + (slot - barW) / 2}
      {@const h = Math.max(point.value > 0 ? 1 : 0, (point.value / top) * plotH)}
      <rect class="bar" class:on={hover === i} x={x} y={PAD_T + plotH - h} width={barW} height={h} rx="1.5" />
      <rect class="hit" x={PAD_L + slot * i} y={PAD_T} width={slot} height={plotH} role="presentation" onmouseenter={() => (hover = i)}>
        <title>{point.full}：{compact(point.value)} {unit}</title>
      </rect>
      {#if i % labelEvery === 0}
        <text class="axis" x={PAD_L + slot * i + slot / 2} y={H - 6} text-anchor="middle">{point.label}</text>
      {/if}
    {/each}
  </svg>
</div>
