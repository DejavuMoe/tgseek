<script lang="ts" generics="T extends string">
  /**
   * Chooses one value (a setting, a chart's metric or range, a form's source). To switch what a page or a section shows,
   * use `Tabs` (with `pills` inside a section) instead.
   * `title`: the longer name of an option whose label is abbreviated (shown on hover).
   * `disabled`: the choice cannot change right now (it is being saved).
   */
  let { options, value, onchange, label, disabled = false }: {
    options: Array<{ value: T; label: string; title?: string }>; value: T; onchange: (value: T) => void; label: string; disabled?: boolean;
  } = $props();
</script>

<div class="segmented" role="group" aria-label={label}>
  {#each options as option (option.value)}
    <button type="button" aria-pressed={option.value === value} title={option.title} {disabled} onclick={() => onchange(option.value)}>{option.label}</button>
  {/each}
</div>
