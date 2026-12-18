<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { dismissToast, holdToast, toasts, updateToastAction, type Toast } from "../lib/ui.svelte";
  import Icon from "./Icon.svelte";

  /**
   * Runs the toast's action and closes it. An action that answers `false` could not do what it offered any more
   * (the delete went out before Undo was pressed): the button goes and the toast stays, so what holds is shown.
   */
  function act(item: Toast) {
    const action = item.action;
    if (!action) return;
    if (action.run() === false) { updateToastAction(item.id); return; }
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
      <span class="toast-icon"><Icon name={item.kind === "danger" ? "alert" : item.kind === "ok" ? "check" : "info"} /></span>
      <span class="toast-text">{item.text}</span>
      {#if item.action}
        <button class="btn ghost sm toast-action" type="button" onclick={() => act(item)}>{item.action.label}</button>
      {/if}
      <button class="btn ghost icon sm toast-close" type="button" aria-label={t("common.dismiss")} onclick={() => dismissToast(item.id)}><Icon name="x" size={14} /></button>
    </div>
  {/each}
</div>
