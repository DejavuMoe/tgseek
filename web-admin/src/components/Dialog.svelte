<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { dialog } from "../lib/ui.svelte";

  let box = $state<HTMLElement>();
  let cancelButton = $state<HTMLButtonElement>();
  let confirmButton = $state<HTMLButtonElement>();

  // A destructive request starts on "Cancel", so Enter never deletes by accident; focus returns where it was.
  $effect(() => {
    const request = dialog.current;
    if (!request) return;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    queueMicrotask(() => (request.danger ? cancelButton : confirmButton)?.focus());
    return () => { if (before?.isConnected) before.focus(); };
  });

  function onkeydown(event: KeyboardEvent) {
    if (!dialog.current) return;
    if (event.key === "Escape") {
      // Drawers and the navigation also listen on window: the dialog alone handles this Escape.
      event.preventDefault();
      event.stopImmediatePropagation();
      dialog.current.resolve(false);
    } else if (event.key === "Tab" && box) {
      // Keep focus inside the dialog.
      const buttons = [cancelButton, confirmButton].filter((button): button is HTMLButtonElement => Boolean(button));
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      event.preventDefault();
      buttons[(index + (event.shiftKey ? buttons.length - 1 : 1)) % buttons.length]?.focus();
    }
  }
</script>

<svelte:window {onkeydown} />
{#if dialog.current}
  {@const request = dialog.current}
  <div class="backdrop top" role="presentation" onclick={() => request.resolve(false)}></div>
  <div class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="dialog-title" aria-describedby={request.body ? "dialog-body" : undefined} bind:this={box}>
    <div class="dialog-body">
      <h2 id="dialog-title">{request.title}</h2>
      {#if request.body}<p id="dialog-body">{request.body}</p>{/if}
    </div>
    <div class="dialog-footer">
      <button bind:this={cancelButton} class="btn" type="button" onclick={() => request.resolve(false)}>{t("common.cancel")}</button>
      <button bind:this={confirmButton} class="btn {request.danger ? 'danger-solid' : 'primary'}" type="button" onclick={() => request.resolve(true)}>
        {request.confirmLabel ?? t("common.confirm")}
      </button>
    </div>
  </div>
{/if}
