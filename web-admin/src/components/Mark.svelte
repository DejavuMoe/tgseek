<script lang="ts">
  let { size = 22 }: { size?: number } = $props();
</script>

<!--
  本鲸 whale mark: one solid body in currentColor (follows light/dark text colour),
  a cut-out eye, and a small spout in the accent colour. Kept in step with web-admin/public/favicon.svg.
-->
<svg class="brand-mark" width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
  <path class="brand-mark-spout" d="M11.5 9V6.6M11.5 6.6C10.9 5.3 9.8 4.7 8.6 4.9M11.5 6.6C12.1 5.3 13.2 4.7 14.4 4.9" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
  <path fill="currentColor" fill-rule="evenodd" d="M3 19.4C3 14.2 7.3 10.4 12.8 10.4C17.6 10.4 21.3 13 22.5 16.8L25.3 12.5C25.8 11.8 26.8 11.8 27.2 12.6L27.9 14 29.3 13.2C30 12.8 30.8 13.5 30.5 14.3L27.6 21.2C26.2 24.4 22.9 26 19 26H9.4C5.9 26 3 23.1 3 19.6ZM9.8 18.3A1.4 1.4 0 1 0 9.8 15.5A1.4 1.4 0 1 0 9.8 18.3Z" />
</svg>
