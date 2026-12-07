<script lang="ts" generics="T extends string">
  let { options, value, onchange, label }: {
    options: Array<{ value: T; label: string }>; value: T; onchange: (value: T) => void; label: string;
  } = $props();
</script>

<div class="segmented" role="group" aria-label={label}>
  {#each options as option (option.value)}
    <button type="button" aria-pressed={option.value === value} onclick={() => onchange(option.value)}>{option.label}</button>
  {/each}
</div>
