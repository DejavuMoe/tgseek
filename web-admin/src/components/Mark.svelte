<script lang="ts">
  let { size = 22 }: { size?: number } = $props();
</script>

<!-- Monochrome whale mark -->
<svg class="brand-mark" width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
  <rect x="0.75" y="0.75" width="30.5" height="30.5" rx="7.25" stroke="currentColor" stroke-width="1.5" />
  <path fill="currentColor" d="M6 17.5c0-4.2 3.9-7.5 8.8-7.5 4.3 0 7.6 2.3 8.6 5.6l2.6-2.4c.5-.4 1.2 0 1 .6l-1 3.6 1 3.6c.2.6-.5 1-1 .6l-2.6-2.4c-1 3.3-4.3 5.6-8.6 5.6H9.5A3.5 3.5 0 0 1 6 21z" />
</svg>
