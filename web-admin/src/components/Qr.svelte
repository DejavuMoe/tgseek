<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { qrPath } from "../lib/qr";

  /** An inline SVG QR code (black on white for reliable scanning in either theme). No image, no external service. */
  let { value }: { value: string } = $props();

  const code = $derived.by(() => {
    try {
      return qrPath(value, 3);
    } catch {
      return null;
    }
  });
</script>

{#if code}
  <svg class="qr" viewBox="0 0 {code.size} {code.size}" shape-rendering="crispEdges" role="img" aria-label={t("qr.alt")}>
    <rect class="qr-bg" width={code.size} height={code.size} />
    <path class="qr-fg" d={code.path} />
  </svg>
{/if}
