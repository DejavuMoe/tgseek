<script lang="ts">
  import type { Snippet } from "svelte";

  /** One settings row: what it is on the left, its control on the right. */
  let { title, description = "", nested = false, heading, extra, children }: {
    title: string; description?: string; nested?: boolean;
    /** Replaces the plain title (badges, ids). */
    heading?: Snippet;
    /** Extra lines under the description. */
    extra?: Snippet;
    children?: Snippet;
  } = $props();
</script>

<div class="setting" class:nested>
  <div class="setting-text">
    <span class="setting-title">{#if heading}{@render heading()}{:else}{title}{/if}</span>
    {#if description}<span class="setting-desc">{description}</span>{/if}
    {#if extra}{@render extra()}{/if}
  </div>
  {#if children}<div class="setting-control">{@render children()}</div>{/if}
</div>
