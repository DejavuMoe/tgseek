<script lang="ts" module>
  export interface StatItem {
    label: string;
    value: string;
    unit?: string;
    sub?: string;
    /** Status dot beside the label, so values stay aligned across cells. */
    dot?: "ok" | "warn" | "danger" | "off";
    /** Makes the whole cell a link. */
    href?: string;
    title?: string;
  }
</script>

<script lang="ts">
  let { items, compact = false }: { items: StatItem[]; compact?: boolean } = $props();
</script>

<!-- Plain a/div branches, not <svelte:element>: its dynamic-attribute runtime ships inline-style code the CSP test forbids. -->
<div class="stats cols-{items.length}" class:compact>
  {#each items as item (item.label)}
    {#if item.href}
      <a class="stat" href={item.href} title={item.title}>{@render body(item)}</a>
    {:else}
      <div class="stat" title={item.title}>{@render body(item)}</div>
    {/if}
  {/each}
</div>

{#snippet body(item: StatItem)}
  <span class="stat-label">
    <span class="truncate">{item.label}</span>
    {#if item.dot}<span class="dot stat-dot {item.dot}" class:live={item.dot === "ok"}></span>{/if}
  </span>
  <span class="stat-value">
    <span class="truncate">{item.value}</span>{#if item.unit}<span class="unit">{item.unit}</span>{/if}
  </span>
  {#if item.sub !== undefined}<span class="stat-sub">{item.sub}</span>{/if}
{/snippet}
