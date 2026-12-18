<script lang="ts">
  import type { Snippet } from "svelte";
  import Icon from "./Icon.svelte";

  let { title, hint = "", icon = "", action }: { title: string; hint?: string; icon?: string; action?: Snippet } = $props();
</script>

<div class="empty">
  {#if icon}<span class="empty-icon"><Icon name={icon} size={20} /></span>{/if}
  <span class="empty-title">{title}</span>
  {#if hint}<span class="empty-hint">{hint}</span>{/if}
  {#if action}{@render action()}{/if}
</div>
