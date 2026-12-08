<script lang="ts">
  import Qr from "../../components/Qr.svelte";
  import { t } from "../../lib/i18n.svelte";
  import type { ChannelInstance } from "../../lib/types";

  /** Generic QR binding panel: any channel driver that reports state "awaiting_qr" with a "qr" string gets one. */
  let { channel }: { channel: ChannelInstance } = $props();

  const qr = $derived(typeof channel.status?.qr === "string" ? channel.status.qr : "");
  const hint = $derived(channel.status?.qrStatus === "scaned" ? t("chan.qr.scanned") : channel.status?.qrStatus === "expired" ? t("chan.qr.expired") : t("chan.qr.wait"));
  const message = $derived(typeof channel.status?.message === "string" ? channel.status.message : "");
</script>

{#if channel.state === "awaiting_qr" && qr.length > 0}
  <div class="channel-qr">
    <strong class="channel-qr-title">{t("chan.qr.title")}</strong>
    <Qr value={qr} />
    <span class="channel-qr-hint">{hint}</span>
    {#if message}<span class="channel-qr-msg">{message}</span>{/if}
  </div>
{/if}
