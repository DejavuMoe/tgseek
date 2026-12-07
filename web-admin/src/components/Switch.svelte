<script lang="ts">
  let { checked, disabled = false, label, onchange }: {
    checked: boolean; disabled?: boolean; label: string; onchange: (next: boolean) => void;
  } = $props();
</script>

<button class="switch" type="button" role="switch" aria-checked={checked} aria-label={label} {disabled} onclick={() => onchange(!checked)}></button>
