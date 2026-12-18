<script lang="ts">
  import type { Snippet } from "svelte";

  let { title, actions }: { title: string; actions?: Snippet } = $props();
</script>

<header class="page-header">
  <div class="stack">
    <h1>{title}</h1>
  </div>
  {#if actions}<div class="page-actions">{@render actions()}</div>{/if}
</header>
