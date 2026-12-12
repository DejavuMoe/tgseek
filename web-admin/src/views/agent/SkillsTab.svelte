<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import Switch from "../../components/Switch.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { datetimeFull, list, relative, size } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Chat, SkillDraft, SkillView } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import { retirementText } from "../labels";
  import { skillScopeName } from "./scopes";
  import SkillDrawer from "./SkillDrawer.svelte";
  import SkillImportDrawer from "./SkillImportDrawer.svelte";

  let skills = $state<SkillView[]>([]);
  /** Known chats, to show chat scopes by name; the drawers pick from them too. */
  let chats = $state<Chat[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let editing = $state<{ id: string | null } | null>(null);
  let importing = $state(false);
  let drafts = $state<SkillDraft[]>([]);
  let draftBusy = $state<string | null>(null);
  /** Skills whose on/off switch is being saved. */
  let toggling = $state<Record<string, boolean>>({});

  async function load() {
    try {
      const [listed, pending, known] = await Promise.all([
        api<{ skills: SkillView[] }>("skills"),
        api<{ drafts: SkillDraft[] }>("skill-drafts?status=pending").catch(() => ({ drafts: [] as SkillDraft[] })),
        api<{ chats: Chat[] }>("chats").catch(() => null),
      ]);
      skills = listed.skills;
      drafts = pending.drafts;
      if (known) chats = known.chats;
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  void load();

  const scopeNames = (scopes: string[]) => list(scopes.map((scope) => skillScopeName(scope, chats)));

  async function toggle(skill: SkillView, enabled: boolean) {
    if (toggling[skill.id]) return;
    toggling[skill.id] = true;
    try {
      await api("skills/" + enc(skill.id) + "/" + (enabled ? "enable" : "disable"), "POST");
      skill.enabled = enabled;
      toast(t(enabled ? "skills.enabledToast" : "skills.disabledToast", { name: skill.name }));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      delete toggling[skill.id];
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
                <span>{t("skills.scopesIn", { list: scopeNames(draft.scopes) })}</span>
                <span title={datetimeFull(draft.createdAt)}>{relative(draft.createdAt)}</span>
              </span>
              {#if Object.keys(draft.files ?? {}).length}<span class="list-meta"><span class="mono break-anywhere">{t("skills.scriptsList", { list: list(Object.keys(draft.files).sort()) })}</span></span>{/if}
              <details class="manual"><summary>{t("skills.drafts.preview")}</summary><pre class="pre">{draft.content}</pre></details>
              {#each Object.keys(draft.files ?? {}).sort() as path (path)}
                <details class="manual"><summary class="mono">{path}</summary><pre class="pre">{draft.files[path]}</pre></details>
              {/each}
            </div>
            <div class="row-actions">
              <button class="btn primary sm" type="button" disabled={draftBusy !== null} onclick={() => resolveDraft(draft, true)}>{t("skills.drafts.approve")}</button>
              <button class="btn sm danger-fg" type="button" disabled={draftBusy !== null} onclick={() => resolveDraft(draft, false)}>{t("skills.drafts.reject")}</button>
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
  {#if error}
    <Notice tone="danger">
      <div class="notice-row">
        <span class="grow">{t("common.loadFailedWith", { error })}</span>
        <button class="btn sm" type="button" onclick={load}>{t("common.retry")}</button>
      </div>
    </Notice>
  {/if}
  <div class="card skills-card">
    {#if !loaded}
      <p class="card-body fg-3" role="status">{t("common.loading")}</p>
    {:else if skills.length === 0}
      <Empty icon="book" title={t("skills.empty")} hint={t("skills.emptyHint")} />
    {:else}
      <div class="list">
        {#each skills as skill (skill.id)}
          <div class="list-item">
            <div class="list-body">
              <span class="cell-title">
                <span class="break-anywhere">{skill.name}</span><Badge mono outline>{skill.id}</Badge>
                {#if !skill.enabled}<Badge>{t("common.disabled")}</Badge>{/if}
                {#if skill.retired}<Badge tone="warn" title={retirementText(skill.retired)}>{t("retired.badge")}</Badge>{/if}
              </span>
              <span class="list-text fg-2 clamp-3" title={skill.description}>{skill.description}</span>
              {#if skill.retired}
                <span class="plugin-note warn retired-note">
                  <Icon name="info" size={14} />
                  <span>{retirementText(skill.retired)} {t("retired.keepsWorkingSkill")}</span>
                  <button class="btn sm danger-fg" type="button" onclick={() => remove(skill)}><Icon name="trash" size={14} />{t("common.delete")}</button>
                </span>
              {/if}
              <span class="list-meta">
                <span>{t("skills.scopesIn", { list: scopeNames(skill.scopes) })}</span>
                {#if skill.triggers.length}<span>{t("skills.triggersList", { list: list(skill.triggers) })}</span>{/if}
                {#if skill.scripts?.length}<span class="mono break-anywhere">{t("skills.scriptsList", { list: list(skill.scripts.map((f) => f.path)) })}</span>{/if}
                <span class="tnum">{size(skill.bytes)}</span>
                {#if skill.sourceUrl}<span class="line-clip mono" title={skill.sourceUrl}><span>{t("skills.sourceUrl", { url: skill.sourceUrl })}</span></span>{/if}
              </span>
            </div>
            <div class="row-actions">
              <Switch checked={skill.enabled} disabled={toggling[skill.id] === true} label={t("skills.enableLabel", { name: skill.name })} onchange={(v) => toggle(skill, v)} />
              <button class="btn ghost" type="button" aria-label={t("common.editNamed", { name: skill.name })} onclick={() => (editing = { id: skill.id })}>{t("common.edit")}</button>
              <button class="btn ghost danger-fg" type="button" aria-label={t("common.deleteNamed", { name: skill.name })} onclick={() => remove(skill)}>{t("common.delete")}</button>
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </div>
</Section>

{#if editing}<SkillDrawer id={editing.id} {chats} onclose={() => (editing = null)} onsaved={() => { editing = null; void load(); }} onchanged={() => void load()} />{/if}
{#if importing}<SkillImportDrawer {chats} onclose={() => (importing = false)} onsaved={() => { importing = false; void load(); }} />{/if}

<style>
  :global(.notice) + .skills-card { margin-top: 12px; }
  .retired-note { align-items: center; flex-wrap: wrap; }
  .retired-note > span { flex: 1 1 220px; }
  .retired-note > .btn { flex-shrink: 0; }
</style>
