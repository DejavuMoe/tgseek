<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Section from "../../components/Section.svelte";
  import Switch from "../../components/Switch.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { relative } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { SkillDraft, SkillView } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import { skillScopeLabel } from "../labels";
  import SkillDrawer from "./SkillDrawer.svelte";
  import SkillImportDrawer from "./SkillImportDrawer.svelte";

  let skills = $state<SkillView[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let editing = $state<{ id: string | null } | null>(null);
  let importing = $state(false);
  let drafts = $state<SkillDraft[]>([]);
  let draftBusy = $state<string | null>(null);

  async function load() {
    try {
      const [list, pending] = await Promise.all([
        api<{ skills: SkillView[] }>("skills"),
        api<{ drafts: SkillDraft[] }>("skill-drafts?status=pending").catch(() => ({ drafts: [] as SkillDraft[] })),
      ]);
      skills = list.skills;
      drafts = pending.drafts;
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  void load();

  async function toggle(skill: SkillView, enabled: boolean) {
    try {
      await api("skills/" + enc(skill.id) + "/" + (enabled ? "enable" : "disable"), "POST");
      skill.enabled = enabled;
      toast(t(enabled ? "skills.enabledToast" : "skills.disabledToast", { name: skill.name }));
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }

  async function resolveDraft(draft: SkillDraft, approve: boolean) {
    if (!approve && !(await confirmAction({ title: t("skills.drafts.rejectTitle", { id: draft.skillId }), body: t("skills.drafts.rejectBody"), confirmLabel: t("skills.drafts.reject"), danger: true }))) return;
    draftBusy = draft.id;
    try {
      await api("skill-drafts/" + enc(draft.id) + "/" + (approve ? "approve" : "reject"), "POST");
      toast(t(approve ? "skills.drafts.approved" : "skills.drafts.rejected", { id: draft.skillId }));
      void load();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      draftBusy = null;
    }
  }

  async function remove(skill: SkillView) {
    if (!(await confirmAction({ title: t("skills.deleteTitle", { name: skill.name }), body: t("skills.deleteBody"), confirmLabel: t("common.delete"), danger: true }))) return;
    try {
      await api("skills/" + enc(skill.id), "DELETE");
      toast(t("skills.deleted", { name: skill.name }));
      void load();
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }
</script>

{#if drafts.length}
  <Section title={t("skills.drafts.title", { n: drafts.length })} description={t("skills.drafts.desc")}>
    <div class="card">
      <div class="list">
        {#each drafts as draft (draft.id)}
          <div class="list-item">
            <div class="list-body">
              <span class="cell-title">
                <Badge tone={draft.action === "create" ? "accent" : "warn"}>{t(draft.action === "create" ? "skills.drafts.create" : "skills.drafts.update")}</Badge>
                <Badge mono outline>{draft.skillId}</Badge>
              </span>
              {#if draft.reason}<span class="list-text fg-2 break-anywhere">{draft.reason}</span>{/if}
              <span class="list-meta">
                <span>{t("skills.scopes")}: {draft.scopes.map(skillScopeLabel).join(", ")}</span>
                <span>{relative(draft.createdAt)}</span>
              </span>
              <details class="manual"><summary>{t("skills.drafts.preview")}</summary><pre class="pre">{draft.content}</pre></details>
            </div>
            <div class="row-actions">
              <button class="btn primary sm" type="button" disabled={draftBusy !== null} onclick={() => resolveDraft(draft, true)}>{t("skills.drafts.approve")}</button>
              <button class="btn ghost danger-fg" type="button" disabled={draftBusy !== null} onclick={() => resolveDraft(draft, false)}>{t("skills.drafts.reject")}</button>
            </div>
          </div>
        {/each}
      </div>
    </div>
  </Section>
{/if}

<Section title={t("skills.title")} description={t("skills.desc")}>
  {#snippet actions()}
    <button class="btn sm" type="button" onclick={() => (importing = true)}><Icon name="download" size={13} />{t("skills.import")}</button>
    <button class="btn primary sm" type="button" onclick={() => (editing = { id: null })}><Icon name="plus" size={13} />{t("skills.new")}</button>
  {/snippet}
  {#if error}<p class="form-error">{error}</p>{/if}
  <div class="card">
    {#if loaded && skills.length === 0}
      <Empty icon="book" title={t("skills.empty")} hint={t("skills.emptyHint")} />
    {:else}
      <div class="list">
        {#each skills as skill (skill.id)}
          <div class="list-item">
            <div class="list-body">
              <span class="cell-title"><span class="break-anywhere">{skill.name}</span><Badge mono outline>{skill.id}</Badge></span>
              <span class="list-text fg-2 clamp-3" title={skill.description}>{skill.description}</span>
              <span class="list-meta">
                <span>{t("skills.scopes")}: {skill.scopes.map(skillScopeLabel).join(", ")}</span>
                {#if skill.triggers.length}<span>{t("skills.triggers")}: {skill.triggers.join(", ")}</span>{/if}
                <span class="tnum">{t("skills.bytes", { n: skill.bytes })}</span>
                {#if skill.sourceUrl}<span class="truncate mono" title={skill.sourceUrl}>{t("skills.source")}: {skill.sourceUrl}</span>{/if}
              </span>
            </div>
            <div class="row-actions">
              <Switch checked={skill.enabled} label={t("skills.enableLabel", { name: skill.name })} onchange={(v) => toggle(skill, v)} />
              <button class="btn ghost" type="button" onclick={() => (editing = { id: skill.id })}>{t("common.edit")}</button>
              <button class="btn ghost danger-fg" type="button" onclick={() => remove(skill)}>{t("common.delete")}</button>
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </div>
</Section>

{#if editing}<SkillDrawer id={editing.id} onclose={() => (editing = null)} onsaved={() => { editing = null; void load(); }} />{/if}
{#if importing}<SkillImportDrawer onclose={() => (importing = false)} onsaved={() => { importing = false; void load(); }} />{/if}
