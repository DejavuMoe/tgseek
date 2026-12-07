<script lang="ts">
  let { title, hint = "" }: { title: string; hint?: string } = $props();
</script>

<div class="empty"><strong>{title}</strong>{#if hint}<span>{hint}</span>{/if}</div>
