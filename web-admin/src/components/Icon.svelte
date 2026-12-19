<script lang="ts" module>
  export type { IconName } from "./icons.generated";
  /** Hover motion: `auto` picks one from the icon's meaning (lib/styles.css), `none` keeps it still. */
  export type IconMotion = "auto" | "none" | "lift" | "tilt" | "spin" | "pulse" | "nudge" | "wiggle";
</script>

<script lang="ts">
  // Line icons of kubai-icons-static (MIT, lib/icons/kubai/), drawn from generated data with plain elements: no
  // markup strings, no inline style. Three sizes: 16 beside body text (the default), 14 in a small control, 12 for a
  // separator inside a label; an empty state alone uses 20. The stroke weight comes from `.ki` in lib/styles.css.
  import { ICONS, type IconName, type IconNode } from "./icons.generated";
  import { scopeAttrs } from "./icon-scope";

  let { name, size = 16, motion = "auto" }: { name: IconName; size?: number; motion?: IconMotion } = $props();
  // Unique per instance, so the masks of two icons on one page never meet.
  const uid = $props.id();
  const nodes = $derived(ICONS[name] ?? []);
</script>

<svg class="ki" data-icon={name} data-motion={motion === "auto" ? undefined : motion} width={size} height={size} viewBox="0 0 24 24"
  fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
  <!-- One branch per element the generator allows, each with its own attributes: plain attribute writes only. -->
  {#snippet draw(n: IconNode)}
    {@const a = scopeAttrs(n[1], uid)}
    {#if n[0] === "path"}
      <path d={a.d} fill={a.fill} stroke={a.stroke} stroke-width={a["stroke-width"]} stroke-linecap={a["stroke-linecap"]} stroke-linejoin={a["stroke-linejoin"]} />
    {:else if n[0] === "rect"}
      <rect x={a.x} y={a.y} width={a.width} height={a.height} rx={a.rx} fill={a.fill} stroke={a.stroke} stroke-width={a["stroke-width"]} />
    {:else if n[0] === "circle"}
      <circle cx={a.cx} cy={a.cy} r={a.r} fill={a.fill} stroke={a.stroke} stroke-width={a["stroke-width"]} />
    {:else if n[0] === "g"}
      <g mask={a.mask}>{#each n[2] ?? [] as child}{@render draw(child)}{/each}</g>
    {:else if n[0] === "mask"}
      <mask id={a.id} maskUnits={a.maskUnits} x={a.x} y={a.y} width={a.width} height={a.height}>{#each n[2] ?? [] as child}{@render draw(child)}{/each}</mask>
    {/if}
  {/snippet}
  {#each nodes as n}{@render draw(n)}{/each}
</svg>
