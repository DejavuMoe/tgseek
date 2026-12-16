<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { Job } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  /** The name and, for an agent job, the instruction of a scheduled job (DU-94). Its schedule and target stay as they are. */
  let { job, onclose, onsaved }: { job: Job; onclose: () => void; onsaved: () => void } = $props();

  const agent = job.jobKind === "agent";
  let title = $state(job.title);
  let instruction = $state(job.instructionPrompt);
  let busy = $state(false);
  let error = $state("");
  const dirty = $derived(title.trim() !== job.title || (agent && instruction.trim() !== job.instructionPrompt));
  const invalid = $derived(!title.trim() || (agent && !instruction.trim()));

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy || invalid || !dirty) return;
    busy = true;
    error = "";
    try {
      await api("jobs/" + enc(job.id), "PATCH", {
        ...(title.trim() !== job.title ? { title: title.trim() } : {}),
        ...(agent && instruction.trim() !== job.instructionPrompt ? { instruction: instruction.trim() } : {}),
      });
      toast(t("job.edit.saved", { title: title.trim() }));
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={t("job.edit.title")} subtitle={job.id} wide {dirty} {busy} {onclose}>
  <form id="job-edit-form" class="form" onsubmit={save} novalidate>
    {#if error}<p class="form-error">{error}</p>{/if}
    <div class="form-grid">
      <Field label={t("job.edit.name")} span error={title.trim() ? "" : t("job.edit.required")}>
        <input class="input" bind:value={title} maxlength="40" required />
      </Field>
      {#if agent}
        <Field label={t("job.edit.instruction")} hint={t("job.edit.instructionHint")} span error={instruction.trim() ? "" : t("job.edit.required")}>
          <textarea class="textarea" rows="8" bind:value={instruction} maxlength="2000" required></textarea>
        </Field>
      {/if}
    </div>
  </form>
  {#snippet footer()}
    <button class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="job-edit-form" disabled={busy || invalid || !dirty}>{t("common.save")}</button>
  {/snippet}
</Drawer>
