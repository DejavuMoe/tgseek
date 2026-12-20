<script lang="ts" module>
  /**
   * What Tab can reach inside a sheet. v0.6.37: also a <details> heading, a select and an editable region, so a
   * drawer that ends in one of them still keeps focus inside.
   */
  export const FOCUSABLE = [
    "a[href]", "button:not(:disabled)", "input:not(:disabled)", "select:not(:disabled)", "textarea:not(:disabled)",
    "summary", "[contenteditable='true']", "[tabindex]:not([tabindex='-1'])",
  ].join(", ");
</script>

<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { confirmAction, markUnsaved } from "../lib/ui.svelte";
  import type { Snippet } from "svelte";
  import Icon from "./Icon.svelte";

  /**
   * Side sheet. `dirty`: the form holds unsaved edits, so Escape, the backdrop and the close button ask before
   * dropping them (an explicit Cancel button in the footer still closes at once). `busy`: an operation runs
   * and the sheet cannot be dismissed until it ends.
   */
  let { title, subtitle = "", wide = false, dirty = false, busy = false, onclose, children, footer }: {
    title: string; subtitle?: string; wide?: boolean; dirty?: boolean; busy?: boolean; onclose: () => void;
    children: Snippet; footer?: Snippet;
  } = $props();

  let sheet = $state<HTMLElement>();
  const key = "drawer-" + Math.random().toString(36).slice(2);

  // Leaving the page or switching the route also asks while the form is dirty.
  $effect(() => {
    markUnsaved(key, dirty);
    return () => markUnsaved(key, false);
  });

  // Focus moves into the sheet when it opens and back to the control that opened it when it closes.
  $effect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const initial = sheet?.querySelector<HTMLElement>("[autofocus]");
    (initial ?? sheet)?.focus({ preventScroll: true });
    return () => { if (before?.isConnected) before.focus({ preventScroll: true }); };
  });

  /**
   * SM-09: open, asking whether to drop unsaved edits, or sliding back out to the edge it came from (the parent
   * removes it afterwards). The exit timer is cleared when the sheet goes away first, so `onclose` never runs for
   * a sheet that is gone (or closes a newer one in the same slot).
   */
  type DrawerPhase = { s: "open" } | { s: "confirmingClose" } | { s: "closing" };
  let drawerPhase = $state<DrawerPhase>({ s: "open" });
  const closing = $derived(drawerPhase.s === "closing");
  let alive = true;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;

  $effect(() => () => {
    alive = false;
    clearTimeout(exitTimer);
  });

  async function requestClose() {
    if (busy || drawerPhase.s !== "open") return;
    if (dirty) {
      drawerPhase = { s: "confirmingClose" };
      const ok = await confirmAction({ title: t("common.discardTitle"), body: t("common.discardBody"), confirmLabel: t("common.discard"), danger: true });
      if (!alive) return;
      // An operation may have started while the question was open: the sheet stays until it ends.
      if (!ok || busy) { drawerPhase = { s: "open" }; return; }
    }
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      drawerPhase = { s: "closing" };
      onclose();
      return;
    }
    // The length of the sheet's exit (--t-exit).
    drawerPhase = { s: "closing" };
    exitTimer = setTimeout(() => { if (alive) onclose(); }, 200);
  }

  function onkeydown(event: KeyboardEvent) {
    // An open dropdown or the confirm dialog handles Escape first and marks it as handled.
    if (event.key === "Escape" && !event.defaultPrevented) {
      event.preventDefault();
      void requestClose();
    }
  }

  /** Tab and Shift+Tab cycle inside the sheet instead of reaching the page behind it. */
  function trap(event: KeyboardEvent) {
    if (event.key !== "Tab" || !sheet) return;
    // Hidden ones (a closed <details>, display: none) have no box and are left out.
    const focusable = [...sheet.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((element) => element.getClientRects().length > 0);
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) return;
    if (event.shiftKey && (document.activeElement === first || document.activeElement === sheet)) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }
</script>

<svelte:window {onkeydown} />
<div class="backdrop" class:closing role="presentation" onclick={requestClose}></div>
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="drawer" class:wide class:closing role="dialog" aria-modal="true" aria-labelledby="{key}-title" tabindex="-1" bind:this={sheet} onkeydown={trap}>
  <header class="drawer-header">
    <div class="stack">
      <h2 id="{key}-title">{title}</h2>
      {#if subtitle}<p>{subtitle}</p>{/if}
    </div>
    <button class="btn ghost icon sm" type="button" aria-label={t("common.close")} disabled={busy} onclick={requestClose}><Icon name="x" /></button>
  </header>
  <div class="drawer-body">{@render children()}</div>
  {#if footer}<footer class="drawer-footer">{@render footer()}</footer>{/if}
</div>
