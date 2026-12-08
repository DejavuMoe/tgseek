<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import type { Snippet } from "svelte";

  /** A labelled form control. Use `group` when it wraps several controls (checkbox lists). */
  let { label, hint = "", optional = false, span = false, group = false, children }: {
    label: string; hint?: string; optional?: boolean; span?: boolean; group?: boolean; children: Snippet;
  } = $props();
</script>

<!-- Plain branches, not <svelte:element>: its dynamic-attribute runtime ships inline-style code the CSP test forbids. -->
{#if group}
  <div class="field" class:span role="group" aria-label={label}>{@render body()}</div>
{:else}
  <label class="field" class:span>{@render body()}</label>
{/if}

{#snippet body()}
  <span class="field-label">{label}{#if optional}<span class="field-optional">{t("common.optional")}</span>{/if}</span>
  {@render children()}
  {#if hint}<span class="field-hint">{hint}</span>{/if}
{/snippet}
