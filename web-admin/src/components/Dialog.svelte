<script lang="ts">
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
    <div class="dialog-foot">
      <button class="btn sm" type="button" onclick={() => request.resolve(false)}>取消</button>
      <button bind:this={confirmButton} class="btn sm {request.danger ? 'danger-solid' : 'primary'}" type="button" onclick={() => request.resolve(true)}>
        {request.confirmLabel ?? "确认"}
      </button>
    </div>
  </div>
{/if}
