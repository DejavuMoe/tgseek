<script lang="ts">
  import type { Snippet } from "svelte";

  /** `description` is accepted and not shown: a page title needs no sentence under it. The prop goes with the views (Batch C). */
  let { title, actions }: { title: string; /** @deprecated Not rendered. */ description?: string; actions?: Snippet } = $props();
</script>

<header class="page-header">
  <div class="stack">
    <h1>{title}</h1>
  </div>
  {#if actions}<div class="page-actions">{@render actions()}</div>{/if}
</header>
