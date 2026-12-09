<script lang="ts" module>
  let seq = 0;
</script>

<script lang="ts">
  import type { Snippet } from "svelte";

  /**
   * The one checkbox of the console: a drawn box and tick, never the OS control.
   * Use it bound (`bind:checked`) or controlled (`checked` + `onchange`).
   */
  let { checked = $bindable(false), onchange, label = "", description = "", meta = "", metaMono = false, disabled = false, hideLabel = false, title, children }: {
    checked?: boolean;
    onchange?: (next: boolean) => void;
    label?: string;
    /** Second line under the label. */
    description?: string;
    /** Right-aligned note (ids, counts). */
    meta?: string;
    metaMono?: boolean;
    disabled?: boolean;
    /** Keep the label for screen readers only (e.g. inside a matrix table cell). */
    hideLabel?: boolean;
    title?: string;
    /** Replaces the plain label. */
    children?: Snippet;
  } = $props();

  const id = "check-" + ++seq;

  function toggle() {
    if (disabled) return;
    // Controlled (`checked` + `onchange`): the parent owns the value, so a refused change leaves the box as it was.
    if (onchange) onchange(!checked);
    else checked = !checked;
  }
</script>

<label class="check" class:disabled class:compact={hideLabel} {title}>
  <button class="checkbox" type="button" role="checkbox" aria-checked={checked} aria-labelledby={id} {disabled} onclick={toggle}>
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="m3.5 8.4 3 3 6-6.8" />
    </svg>
  </button>
  <span class="check-text" class:sr-only={hideLabel}>
    <span class="check-label" {id}>{#if children}{@render children()}{:else}{label}{/if}</span>
    {#if description}<span class="check-desc">{description}</span>{/if}
  </span>
  {#if meta}<span class="check-meta" class:mono={metaMono}>{meta}</span>{/if}
</label>
