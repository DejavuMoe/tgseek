<script lang="ts" generics="T extends string">
  /** `title`: the longer name of an option whose label is abbreviated (shown on hover). */
  let { options, value, onchange, label }: {
    options: Array<{ value: T; label: string; title?: string }>; value: T; onchange: (value: T) => void; label: string;
  } = $props();
</script>

<div class="segmented" role="group" aria-label={label}>
  {#each options as option (option.value)}
    <button type="button" aria-pressed={option.value === value} title={option.title} onclick={() => onchange(option.value)}>{option.label}</button>
  {/each}
</div>
