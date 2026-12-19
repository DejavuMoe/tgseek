<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { compact } from "../lib/format";

  interface Point { label: string; full: string; value: number; sub: string }
  /** `label`: the chart's accessible name; by default the usage total ("Usage trend: 1,234 tokens in total"). */
  let { points, unit, empty, label, format = compact }: {
    points: Point[]; unit: string; empty?: string; label?: string;
    /** How a value reads on the axis and in the tooltip; by default a short count. */
    format?: (value: number) => string;
  } = $props();

  const PAD_X = 20;
  const H = 200;
  const PAD_L = 48;
  const PAD_B = 24;
  const PAD_T = 8;
  const MAX_BAR = 24;
  const RADIUS = 4;

  let boxW = $state(800);
  let hover = $state<number | null>(null);

  const W = $derived(Math.max(boxW - PAD_X * 2, 240));
  const max = $derived(Math.max(0, ...points.map((p) => p.value)));
  const total = $derived(points.reduce((sum, p) => sum + p.value, 0));

  /**
   * Smallest "nice" step (1/2/2.5/5 × 10ⁿ) that covers the max in at most 4 intervals. The values are
   * counts, so a step is never fractional (no 2.5 requests, no 0.5 line under a max of 2).
   */
  const ticks = $derived.by(() => {
    if (max <= 0) return [0, 1, 2, 3, 4];
    const rough = max / 4;
    const mag = 10 ** Math.max(0, Math.floor(Math.log10(rough)));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= rough && Number.isInteger(s)) ?? 10 * mag;
    const count = Math.max(1, Math.ceil(max / step));
    return Array.from({ length: count + 1 }, (_, i) => i * step);
  });
  const top = $derived(ticks[ticks.length - 1] || 1);
  const plotW = $derived(W - PAD_L);
  const plotH = H - PAD_B - PAD_T;
  const slot = $derived(plotW / Math.max(points.length, 1));
  const barW = $derived(Math.max(2, Math.min(MAX_BAR, slot - Math.max(2, slot * 0.4))));
  const labelEvery = $derived(Math.max(1, Math.ceil(points.length / Math.max(2, Math.floor(plotW / 72)))));
  const y = (v: number) => PAD_T + plotH - (v / top) * plotH;
  const base = PAD_T + plotH;

  /** A column with a rounded data-end and a square baseline. */
  function bar(x: number, h: number): string {
    const r = Math.min(RADIUS, h, barW / 2);
    const t = base - h;
    return `M${x},${base}V${t + r}Q${x},${t} ${x + r},${t}H${x + barW - r}Q${x + barW},${t} ${x + barW},${t + r}V${base}Z`;
  }

  /** The tooltip's own width (min-width 148 + padding 24 in .chart-tip) and its distance from the column's middle. */
  const TIP_W = 172;
  const TIP_OFFSET = 16;
  /** Room for the tooltip right and left of column `i`, inside the chart's box (which a card clips). */
  const roomRight = (i: number) => PAD_X + slot * (points.length - i - 0.5) - TIP_OFFSET;
  const roomLeft = (i: number) => PAD_X + PAD_L + slot * (i + 0.5) - TIP_OFFSET;
  /**
   * The tooltip sits right of the hovered column, or left of it when there is more room there; where neither side
   * holds its full width (a narrow card) it wraps to a narrower box on the roomier side, so it is never cut off.
   */
  const flip = (i: number) => roomRight(i) < TIP_W && roomLeft(i) > roomRight(i);
  const tight = (i: number) => Math.max(roomRight(i), roomLeft(i)) < TIP_W;
</script>

<div class="chart" class:hovering={hover !== null} bind:clientWidth={boxW}>
  <svg viewBox="0 0 {W} {H}" role="img" aria-label={label ?? t("chart.aria", { total: format(total), unit })}>
    {#each ticks as tick, i (tick)}
      <line class={i === 0 ? "baseline" : "grid"} x1={PAD_L} x2={W} y1={y(tick)} y2={y(tick)} />
      <text class="tick" x={PAD_L - 10} y={y(tick) + 4} text-anchor="end">{format(tick)}</text>
    {/each}
    {#each points as point, i (i)}
      {@const x = PAD_L + slot * i + (slot - barW) / 2}
      {@const h = point.value > 0 ? Math.max(2, (point.value / top) * plotH) : 0}
      {#if hover === i}<rect class="band" x={PAD_L + slot * i} y={PAD_T} width={slot} height={plotH} />{/if}
      {#if h > 0}<path class="bar" class:on={hover === i} d={bar(x, h)} />{/if}
      {#if i % labelEvery === 0}
        <text class="tick" x={PAD_L + slot * i + slot / 2} y={H - 4} text-anchor="middle">{point.label}</text>
      {/if}
    {/each}
  </svg>
  {#if max === 0}<div class="chart-empty">{empty ?? t("chart.empty")}</div>{/if}
  <!-- Hover columns are HTML laid over the plot (offsets mirror PAD_* in .chart-cols), so the tooltip
       is positioned by classes alone: the CSP forbids inline styles. -->
  <div class="chart-cols" role="presentation" onmouseleave={() => (hover = null)}>
    {#each points as point, i (i)}
      <div class="chart-col" role="presentation" onmouseenter={() => (hover = i)}>
        {#if hover === i}
          <div class="chart-tip" class:flip={flip(i)} class:tight={tight(i)} aria-hidden="true">
            <div class="tip-label">{point.full}</div>
            <div><span class="tip-value">{format(point.value)}</span> {unit}</div>
            <div class="tip-label">{point.sub}</div>
          </div>
        {/if}
      </div>
    {/each}
  </div>
</div>
