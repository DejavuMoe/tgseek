<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { dismissToast, holdToast, toasts } from "../lib/ui.svelte";
  import Icon from "./Icon.svelte";
</script>

<!-- Errors are announced at once (alert); confirmations politely. Pointer or focus on a toast keeps it. -->
<div class="toasts">
  {#each toasts as item (item.id)}
    <div class="toast {item.kind}" role={item.kind === "danger" ? "alert" : "status"}
      onpointerenter={() => holdToast(item.id, true)} onpointerleave={() => holdToast(item.id, false)}
      onfocusin={() => holdToast(item.id, true)} onfocusout={() => holdToast(item.id, false)}>
      <span class="toast-icon"><Icon name={item.kind === "danger" ? "alert" : item.kind === "ok" ? "check" : "info"} size={14} /></span>
      <span class="toast-text">{item.text}</span>
      <button class="btn ghost icon sm toast-close" type="button" aria-label={t("common.dismiss")} onclick={() => dismissToast(item.id)}><Icon name="x" size={14} /></button>
    </div>
  {/each}
</div>
