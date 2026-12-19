<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import HoldButton from "../../components/HoldButton.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import Switch from "../../components/Switch.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { dataOf, errorOf, fail, idle, loading, settle, type AsyncState } from "../../lib/async-state";
  import { codeList, count, datetimeFull, list, relative, sentences, size } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { none, open, type Overlay } from "../../lib/overlay";
  import { latest } from "../../lib/request-guard";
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
  type Drawers = { edit: { id: string | null }; import: object };
  let drawer = $state<Overlay<Drawers>>(none);
  /** Drafts waiting for an owner; a failed load says so instead of showing none (SM-44). */
  let draftsState = $state<AsyncState<SkillDraft[]>>(idle);
  const drafts = $derived(dataOf(draftsState) ?? []);
  const draftsError = $derived(errorOf(draftsState));
  let draftBusy = $state<string | null>(null);
  /** Skills whose on/off switch is being saved. */
  let toggling = $state<Record<string, boolean>>({});

  /** Only the newest load applies (a save, a delete and a draft decision each reload). */
  const guard = latest();
  $effect(() => () => guard.cancel());
  async function load() {
    const ticket = guard.begin();
    draftsState = loading(draftsState, ticket.gen);
    const [listed, pending, known] = await Promise.allSettled([
      api<{ skills: SkillView[] }>("skills", "GET", undefined, ticket.signal),
      api<{ drafts: SkillDraft[] }>("skill-drafts?status=pending", "GET", undefined, ticket.signal),
      api<{ chats: Chat[] }>("chats", "GET", undefined, ticket.signal),
    ]);
    if (!ticket.current()) return;
    if (known.status === "fulfilled") chats = known.value.chats;
    draftsState = pending.status === "fulfilled" ? settle(draftsState, ticket.gen, pending.value.drafts, Date.now()) : fail(draftsState, ticket.gen, errorText(pending.reason));
    if (listed.status === "fulfilled") {
      skills = listed.value.skills;
      error = "";
    } else error = errorText(listed.reason);
    loaded = true;
  }
  void load();
  const closeDrawer = () => (drawer = none);

  /** Skills a pending draft would change: the row says so, the draft itself is in the list above. */
  const drafted = $derived(new Set(drafts.map((draft) => draft.skillId)));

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

  const remove = (skill: SkillView) => api("skills/" + enc(skill.id), "DELETE");
</script>

{#if draftsError}
  <Notice tone="danger">
    <div class="notice-row">
      <span class="grow">{t("skills.drafts.loadFailed", { error: draftsError })}</span>
      <button class="btn sm" type="button" disabled={draftsState.status === "loading"} onclick={load}>{t("common.retry")}</button>
    </div>
  </Notice>
{/if}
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
                <span class="tnum" title={datetimeFull(draft.createdAt)}>{relative(draft.createdAt)}</span>
              </span>
              {#if Object.keys(draft.files ?? {}).length}<span class="list-meta"><span class="mono break-anywhere">{t("skills.scriptsList", { list: codeList(Object.keys(draft.files).sort()) })}</span></span>{/if}
              <details class="manual"><summary>{t("skills.drafts.preview")}</summary><pre class="pre">{draft.content}</pre></details>
              {#each Object.keys(draft.files ?? {}).sort() as path (path)}
                <details class="manual"><summary class="mono">{path}</summary><pre class="pre">{draft.files[path]}</pre></details>
              {/each}
            </div>
            <div class="row-actions">
              <button class="btn primary sm" type="button" disabled={draftBusy !== null} onclick={() => resolveDraft(draft, true)}>{t("skills.drafts.approve")}</button>
              <button class="btn sm danger" type="button" disabled={draftBusy !== null} onclick={() => resolveDraft(draft, false)}>{t("skills.drafts.reject")}</button>
            </div>
          </div>
        {/each}
      </div>
    </div>
  </Section>
{/if}

<Section title={t("skills.title")} description={t("skills.desc")}>
  {#snippet actions()}
    <button class="btn sm" type="button" onclick={() => (drawer = open<Drawers, "import">("import", {}))}><Icon name="download" size={14} />{t("skills.import")}</button>
    <button class="btn primary sm" type="button" onclick={() => (drawer = open<Drawers, "edit">("edit", { id: null }))}><Icon name="plus" size={14} />{t("skills.new")}</button>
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
      <p class="card-body fg-2" role="status">{t("common.loading")}</p>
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
                {#if drafted.has(skill.id)}<Badge tone="accent" dot title={t("skills.draftPendingHint")}>{t("skills.draftPending")}</Badge>{/if}
                {#if skill.retired}<Badge tone="warn" title={retirementText(skill.retired)}>{t("retired.badge")}</Badge>{/if}
              </span>
              <span class="list-text fg-2 clamp-3" title={skill.description}>{skill.description}</span>
              {#if skill.retired}
                <span class="plugin-note warn retired-note">
                  <Icon name="info" size={14} />
                  <span>{sentences(retirementText(skill.retired), t("retired.keepsWorkingSkill"))}</span>
                </span>
              {/if}
              <span class="list-meta">
                <span>{t("skills.scopesIn", { list: scopeNames(skill.scopes) })}</span>
                {#if skill.triggers.length}<span>{t("skills.triggersList", { list: codeList(skill.triggers) })}</span>{/if}
                {#if skill.scripts?.length}<span class="mono break-anywhere">{t("skills.scriptsList", { list: codeList(skill.scripts.map((f) => f.path)) })}</span>{/if}
                {#if skill.useCount !== undefined}
                  <span class="tnum skill-uses" title={skill.lastUsedAt ? t("skills.lastUsed", { when: datetimeFull(skill.lastUsedAt) }) : undefined}>
                    {skill.useCount > 0 ? t("skills.uses", { n: count(skill.useCount) }) : t("skills.unused")}
                  </span>
                {/if}
                <span class="tnum">{size(skill.bytes)}</span>
                {#if skill.sourceUrl}<span class="line-clip mono" title={skill.sourceUrl}><span>{t("skills.sourceUrl", { url: skill.sourceUrl })}</span></span>{/if}
              </span>
            </div>
            <div class="row-actions">
              <Switch checked={skill.enabled} disabled={toggling[skill.id] === true} label={t("skills.enableLabel", { name: skill.name })} onchange={(v) => toggle(skill, v)} />
              <button class="btn ghost sm" type="button" aria-label={t("common.editNamed", { name: skill.name })} onclick={() => (drawer = open<Drawers, "edit">("edit", { id: skill.id }))}>{t("common.edit")}</button>
              <HoldButton class="btn ghost sm danger" label={t("common.delete")} name={t("common.deleteNamed", { name: skill.name })} hint={t("skills.deleteBody")} action={() => remove(skill)} ondone={() => void load()} />
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </div>
</Section>

{#if drawer.kind === "edit"}<SkillDrawer id={drawer.id} {chats} onclose={closeDrawer} onsaved={() => { closeDrawer(); void load(); }} onchanged={() => void load()} />
{:else if drawer.kind === "import"}<SkillImportDrawer {chats} onclose={closeDrawer} onsaved={() => { closeDrawer(); void load(); }} />{/if}

<style>
  :global(.notice) + .skills-card { margin-top: 12px; }
  .retired-note { align-items: center; flex-wrap: wrap; }
  .retired-note > span { flex: 1 1 220px; }
</style>
