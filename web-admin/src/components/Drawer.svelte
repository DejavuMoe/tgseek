<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import type { Snippet } from "svelte";
  import Icon from "./Icon.svelte";

  let { title, subtitle = "", wide = false, onclose, children, footer }: {
    title: string; subtitle?: string; wide?: boolean; onclose: () => void;
    children: Snippet; footer?: Snippet;
  } = $props();

  function onkeydown(event: KeyboardEvent) {
    // An open dropdown inside the drawer handles Escape first and marks it as handled.
    if (event.key === "Escape" && !event.defaultPrevented) onclose();
  }
</script>

<svelte:window {onkeydown} />
<div class="backdrop" role="presentation" onclick={onclose}></div>
<div class="drawer" class:wide role="dialog" aria-modal="true" aria-label={title}>
  <header class="drawer-header">
    <div class="stack">
      <h2>{title}</h2>
      {#if subtitle}<p>{subtitle}</p>{/if}
    </div>
    <button class="btn ghost icon sm" type="button" aria-label={t("common.close")} onclick={onclose}><Icon name="x" /></button>
  </header>
  <div class="drawer-body">{@render children()}</div>
  {#if footer}<footer class="drawer-footer">{@render footer()}</footer>{/if}
</div>
