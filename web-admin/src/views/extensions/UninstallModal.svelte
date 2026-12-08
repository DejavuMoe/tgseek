<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import { toast } from "../../lib/ui.svelte";

  let { id, name, jobsUsing = 0, onclose, ondone }: {
    id: string; name: string;
    /** Scheduled jobs built from this plugin's templates. */
    jobsUsing?: number;
    onclose: () => void; ondone: () => void;
  } = $props();

  let purgeData = $state(false);
  let busy = $state(false);
  let error = $state("");
  let cancelButton = $state<HTMLButtonElement>();
  $effect(() => { cancelButton?.focus(); });

  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Escape" && !busy) { event.stopPropagation(); onclose(); }
  }

  async function confirm() {
    error = "";
    busy = true;
    try {
      const result = await api<{ removed: true; purgedData: boolean }>("plugins/" + enc(id), "DELETE", { purgeData });
      toast(t(result.purgedData ? "un.donePurge" : "un.done", { name }));
      ondone();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<svelte:window {onkeydown} />
<div class="backdrop top" role="presentation" onclick={() => { if (!busy) onclose(); }}></div>
<div class="dialog" role="alertdialog" aria-modal="true" aria-label={t("un.title", { name })}>
  <div class="dialog-body">
    <h2>{t("un.title", { name })}</h2>
    <p>{t("un.body")}{#if jobsUsing} {t("un.jobs", { n: jobsUsing })}{/if}</p>
    <Checkbox bind:checked={purgeData} label={t("un.purge")} description={t("un.purgeHint")} />
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </div>
  <div class="dialog-footer">
    <button bind:this={cancelButton} class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn danger-solid" type="button" disabled={busy} onclick={confirm}>{busy ? t("un.busy") : purgeData ? t("un.runPurge") : t("un.run")}</button>
  </div>
</div>
