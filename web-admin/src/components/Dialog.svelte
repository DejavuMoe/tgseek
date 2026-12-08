<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { dialog } from "../lib/ui.svelte";

  let confirmButton = $state<HTMLButtonElement>();
  $effect(() => { if (dialog.current) confirmButton?.focus(); });

  function onkeydown(event: KeyboardEvent) {
    if (dialog.current && event.key === "Escape") { event.stopPropagation(); dialog.current.resolve(false); }
  }
</script>

<svelte:window {onkeydown} />
{#if dialog.current}
  {@const request = dialog.current}
  <div class="backdrop top" role="presentation" onclick={() => request.resolve(false)}></div>
  <div class="dialog" role="alertdialog" aria-modal="true" aria-label={request.title}>
    <div class="dialog-body">
      <h2>{request.title}</h2>
      {#if request.body}<p>{request.body}</p>{/if}
    </div>
    <div class="dialog-footer">
      <button class="btn" type="button" onclick={() => request.resolve(false)}>{t("common.cancel")}</button>
      <button bind:this={confirmButton} class="btn {request.danger ? 'danger-solid' : 'primary'}" type="button" onclick={() => request.resolve(true)}>
        {request.confirmLabel ?? t("common.confirm")}
      </button>
    </div>
  </div>
{/if}
