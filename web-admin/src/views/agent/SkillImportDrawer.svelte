<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import { api, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { Chat, SkillDetail } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import ScopePicker from "./ScopePicker.svelte";

  let { onclose, onsaved }: { onclose: () => void; onsaved: () => void } = $props();

  let url = $state("");
  let scopes = $state<string[]>(["global"]);
  let chats = $state<Chat[]>([]);
  let busy = $state(false);
  let error = $state("");
  api<{ chats: Chat[] }>("chats").then((data) => { chats = data.chats; }).catch(() => {});

  async function run(event: SubmitEvent) {
    event.preventDefault();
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

<Drawer title={t("skills.import.title")} subtitle={t("skills.import.sub")} {onclose}>
  <form id="skill-import" class="form" onsubmit={run}>
    <Field label={t("skills.import.url")}>
      <input class="input mono" type="url" bind:value={url} placeholder="https://…/SKILL.md" required />
    </Field>
    <ScopePicker bind:scopes {chats} />
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="skill-import" disabled={busy || !url.trim()}>{busy ? t("common.loading") : t("skills.import.run")}</button>
  {/snippet}
</Drawer>
