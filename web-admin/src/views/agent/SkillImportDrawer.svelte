<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import { api, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { Chat, SkillDetail } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import ScopePicker from "./ScopePicker.svelte";

  let { chats = [], onclose, onsaved }: { chats?: Chat[]; onclose: () => void; onsaved: () => void } = $props();

  let url = $state("");
  let scopes = $state<string[]>(["global"]);
  let busy = $state(false);
  let error = $state("");

  const dirty = $derived(url.trim() !== "" || scopes.join("\n") !== "global");
  /** The service fetches HTTPS only; say so before sending. */
  const urlError = $derived(url.trim() && !/^https:\/\//i.test(url.trim()) ? t("skills.import.httpsOnly") : "");
  const canRun = $derived(!busy && url.trim() !== "" && !urlError && scopes.length > 0);

  async function run(event: SubmitEvent) {
    event.preventDefault();
    if (!canRun) return;
    busy = true;
    error = "";
    try {
      const { skill } = await api<{ skill: SkillDetail }>("skills/import-url", "POST", { url: url.trim(), scopes, enabled: true });
      toast(t("skills.imported", { name: skill.name }));
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={t("skills.import.title")} subtitle={t("skills.import.sub")} {dirty} {busy} {onclose}>
  <form id="skill-import" class="form" onsubmit={run}>
    <Field label={t("skills.import.url")} error={urlError}>
      <!-- svelte-ignore a11y_autofocus -->
      <input class="input mono" type="url" bind:value={url} placeholder="https://…/SKILL.md" required readonly={busy} autofocus
        autocomplete="off" spellcheck="false" aria-invalid={urlError ? "true" : undefined} />
    </Field>
    <ScopePicker bind:scopes {chats} disabled={busy} />
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="skill-import" disabled={!canRun}>{busy ? t("skills.import.running") : t("skills.import.run")}</button>
  {/snippet}
</Drawer>
