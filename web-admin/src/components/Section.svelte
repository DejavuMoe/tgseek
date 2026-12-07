<script lang="ts">
  import type { Snippet } from "svelte";

  let { title, description = "", actions, children }: {
    title: string; description?: string; actions?: Snippet; children: Snippet;
  } = $props();
</script>

<section class="section">
  <div class="section-header">
    <div class="stack">
      <h2>{title}</h2>
      {#if description}<p>{description}</p>{/if}
    </div>
    {#if actions}<div class="section-actions">{@render actions()}</div>{/if}
  </div>
  {@render children()}
</section>
