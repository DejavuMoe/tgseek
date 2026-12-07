<script lang="ts">
  import { toasts } from "../lib/ui.svelte";
</script>

<div class="toasts" aria-live="polite">
  {#each toasts as item (item.id)}
    <div class="toast" role="status">
      <span class="dot {item.kind === 'info' ? 'off' : item.kind}"></span>
      <span>{item.text}</span>
    </div>
  {/each}
</div>
