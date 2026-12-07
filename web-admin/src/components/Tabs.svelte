<script lang="ts" generics="T extends string">
  let { options, value, onchange, label }: {
    options: Array<{ value: T; label: string; count?: number }>; value: T; onchange: (value: T) => void; label: string;
  } = $props();
</script>

<div class="tabs" role="tablist" aria-label={label}>
  {#each options as option (option.value)}
    <button class="tab" type="button" role="tab" aria-selected={option.value === value} onclick={() => onchange(option.value)}>
      {option.label}{#if option.count !== undefined}<span class="count">{option.count}</span>{/if}
    </button>
  {/each}
</div>
