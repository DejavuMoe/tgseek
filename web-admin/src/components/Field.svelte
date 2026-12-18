<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import type { Snippet } from "svelte";

  /**
   * A labelled form control. Use `group` when it wraps several controls (checkbox lists, segmented buttons,
   * an input with buttons beside it): a <label> may only contain one control. `error` replaces the hint
   * with a message in the danger color that is announced when it appears.
   * The hint and the error sit outside the <label>, so a control's accessible name is just `label`.
   * `hintContent` is a hint with markup in it (a command that must stay on one line).
   */
  let { label, hint = "", hintContent, error = "", optional = false, span = false, group = false, children }: {
    label: string; hint?: string; hintContent?: Snippet; error?: string; optional?: boolean; span?: boolean; group?: boolean; children: Snippet;
  } = $props();
</script>

<!-- Plain branches, not <svelte:element>: its dynamic-attribute runtime ships inline-style code the CSP test forbids. -->
{#if group}
  <div class="field" class:span class:invalid={Boolean(error)} role="group" aria-label={label}>
    {@render caption()}
    {@render children()}
    {@render note()}
  </div>
{:else}
  <!-- The label box takes no layout of its own (display: contents): its parts stay items of the field grid. -->
  <div class="field" class:span class:invalid={Boolean(error)}>
    <label class="field-control">{@render caption()}{@render children()}</label>
    {@render note()}
  </div>
{/if}

{#snippet caption()}
  <span class="field-label">{label}{#if optional}<span class="field-optional">{t("common.optional")}</span>{/if}</span>
{/snippet}

{#snippet note()}
  {#if error}<span class="field-error" role="alert">{error}</span>{:else if hintContent}<span class="field-hint">{@render hintContent()}</span>{:else if hint}<span class="field-hint">{hint}</span>{/if}
{/snippet}
