<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Tabs from "../../components/Tabs.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { Chat, SkillDetail } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import SkillHistory from "./SkillHistory.svelte";
  import ScopePicker from "./ScopePicker.svelte";

  let { id, onclose, onsaved }: { id: string | null; onclose: () => void; onsaved: () => void } = $props();

  const editing = id !== null;
  let skillId = $state(id ?? "");
  let content = $state(editing ? "" : t("skills.template"));
  let enabled = $state(true);
  let scopes = $state<string[]>(["global"]);
  let chats = $state<Chat[]>([]);
  let loaded = $state(!editing);
  let busy = $state(false);
  let error = $state("");
  let tab = $state<"edit" | "history">("edit");

  function fill(skill: SkillDetail) {
    content = skill.content; enabled = skill.enabled; scopes = skill.scopes; loaded = true;
  }

  api<{ chats: Chat[] }>("chats").then((data) => { chats = data.chats; }).catch(() => {});
  if (editing) {
    api<{ skill: SkillDetail }>("skills/" + enc(id)).then(({ skill }) => fill(skill)).catch((err) => { error = errorText(err); });
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    error = "";
    try {
      const { skill } = editing
        ? await api<{ skill: SkillDetail }>("skills/" + enc(id), "PUT", { content, enabled, scopes })
        : await api<{ skill: SkillDetail }>("skills", "POST", { ...(skillId.trim() ? { id: skillId.trim() } : {}), content, enabled, scopes });
      toast(t("skills.saved", { name: skill.name }));
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={editing ? t("skills.drawer.editTitle") : t("skills.drawer.createTitle")} subtitle={t("skills.drawer.sub")} wide {onclose}>
  {#if editing && id}
    <Tabs label={t("skills.drawer.tabs")} value={tab} onchange={(v) => (tab = v)} options={[{ value: "edit", label: t("skills.drawer.tabEdit") }, { value: "history", label: t("skills.drawer.tabHistory") }]} />
  {/if}
  {#if editing && id && tab === "history"}
    <SkillHistory {id} onrestored={(skill) => { fill(skill); onsaved(); }} />
  {:else}
  <form id="skill-form" class="form" onsubmit={save}>
    <Field label={t("skills.f.id")} hint={t("skills.f.idHint")} optional={!editing}>
      <input class="input mono" bind:value={skillId} readonly={editing} autocomplete="off" spellcheck="false" />
    </Field>
    <Field label={t("skills.f.content")} hint={t("skills.f.contentHint")}>
      <textarea class="textarea mono skill-md" rows="16" spellcheck="false" bind:value={content} disabled={!loaded} required></textarea>
    </Field>
    <ScopePicker bind:scopes {chats} />
    <Checkbox bind:checked={enabled} label={t("skills.f.enabled")} />
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {/if}
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="skill-form" disabled={busy || !loaded || !content.trim() || tab === "history"}>{busy ? t("common.saving") : t("common.save")}</button>
  {/snippet}
</Drawer>
