<script lang="ts">
  import type { Snippet } from "svelte";

  let { tone = "neutral", dot = false, mono = false, outline = false, title, children }: {
    tone?: "neutral" | "ok" | "warn" | "danger" | "accent"; dot?: boolean; mono?: boolean; outline?: boolean;
    title?: string; children: Snippet;
  } = $props();
</script>

<span class="badge {tone === 'neutral' ? '' : tone}" class:mono class:outline {title}>
  {#if dot}<span class="dot {tone === 'neutral' ? 'off' : tone === 'accent' ? '' : tone}"></span>{/if}
  {@render children()}
</span>
