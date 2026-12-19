<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { dialog } from "../lib/ui.svelte";

  let box = $state<HTMLElement>();
  let cancelButton = $state<HTMLButtonElement>();
  let confirmButton = $state<HTMLButtonElement>();

  // A destructive request starts on "Cancel", so Enter never deletes by accident; focus returns where it was.
  // A dialog closed by the end of the session (`dialog.closeAll()`) leaves focus where the next screen puts it.
  $effect(() => {
    const request = dialog.current;
    if (!request) return;
    const epoch = dialog.epoch;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    queueMicrotask(() => { if (dialog.current === request) (request.danger ? cancelButton : confirmButton)?.focus(); });
    return () => { if (dialog.epoch === epoch && before?.isConnected) before.focus(); };
  });

  /** Answers the request on screen only: a click that lands after it was replaced or closed does nothing. */
  function answer(request: NonNullable<typeof dialog.current>, ok: boolean) {
    if (dialog.current === request) request.resolve(ok);
  }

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
  <div class="backdrop top" role="presentation" onclick={() => answer(request, false)}></div>
  <div class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="dialog-title" aria-describedby={request.body ? "dialog-body" : undefined} bind:this={box}>
    <div class="dialog-body">
      <h2 id="dialog-title">{request.title}</h2>
      {#if request.body}<p id="dialog-body">{request.body}</p>{/if}
      {#if request.items?.length}
        <ul class="dialog-list mono">{#each request.items as item, i (i)}<li>{item}</li>{/each}</ul>
      {/if}
      {#if request.note}<p class="dialog-note">{request.note}</p>{/if}
    </div>
    <div class="dialog-footer">
      <button bind:this={cancelButton} class="btn" type="button" onclick={() => answer(request, false)}>{t("common.cancel")}</button>
      <button bind:this={confirmButton} class="btn {request.danger ? 'danger-solid' : 'primary'}" type="button" onclick={() => answer(request, true)}>
        {request.confirmLabel ?? t("common.confirm")}
      </button>
    </div>
  </div>
{/if}
