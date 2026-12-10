<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { dismissToast, holdToast, toasts, type Toast } from "../lib/ui.svelte";
  import Icon from "./Icon.svelte";

  function act(item: Toast) {
    item.action?.run();
    dismissToast(item.id);
  }
</script>

<!--
  Errors are announced at once (alert); confirmations politely. Pointer or focus on a toast keeps it.
  A toast with an action (Undo) shows a countdown line, so the operator sees how long the offer lasts.
-->
<div class="toasts">
  {#each toasts as item (item.id)}
    <div class="toast {item.kind}" class:has-action={Boolean(item.action)} role={item.kind === "danger" ? "alert" : "status"}
      onpointerenter={() => holdToast(item.id, true)}
      onpointerleave={(event) => { if (!event.currentTarget.matches(":focus-within")) holdToast(item.id, false); }}
      onfocusin={() => holdToast(item.id, true)}
      onfocusout={(event) => { if (!event.currentTarget.matches(":hover") && !event.currentTarget.contains(event.relatedTarget as Node | null)) holdToast(item.id, false); }}>
      <span class="toast-icon"><Icon name={item.kind === "danger" ? "alert" : item.kind === "ok" ? "check" : "info"} size={14} /></span>
      <span class="toast-text">{item.text}</span>
      {#if item.action}
        <button class="btn ghost sm toast-action" type="button" onclick={() => act(item)}>{item.action.label}</button>
      {/if}
      <button class="btn ghost icon sm toast-close" type="button" aria-label={t("common.dismiss")} onclick={() => dismissToast(item.id)}><Icon name="x" size={14} /></button>
    </div>
  {/each}
</div>
