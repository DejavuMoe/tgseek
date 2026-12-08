<script lang="ts">
  let { size = 28 }: { size?: number } = $props();
</script>

<!--
  tgseek mark: a multi-channel AI hub. One central node (the accent colour, so it follows the
  chosen theme accent) wired to six channel nodes on a hexagon. The satellites and spokes use
  currentColor and follow light/dark text. Kept in step with web-admin/public/favicon.svg.
-->
<svg class="brand-mark" width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
  <path d="M16 6.5 24.2 11.25V20.75L16 25.5 7.8 20.75V11.25Z" stroke="currentColor" stroke-opacity="0.3" stroke-width="1.1" stroke-linejoin="round" />
  <path d="M16 16V6.5M16 16 24.2 11.25M16 16 24.2 20.75M16 16V25.5M16 16 7.8 20.75M16 16 7.8 11.25" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
  <g fill="currentColor">
    <circle cx="16" cy="6.5" r="2" /><circle cx="24.2" cy="11.25" r="2" /><circle cx="24.2" cy="20.75" r="2" />
    <circle cx="16" cy="25.5" r="2" /><circle cx="7.8" cy="20.75" r="2" /><circle cx="7.8" cy="11.25" r="2" />
  </g>
  <circle class="hub" cx="16" cy="16" r="4.6" fill="currentColor" />
  <circle class="hub-dot" cx="16" cy="16" r="1.7" />
</svg>
