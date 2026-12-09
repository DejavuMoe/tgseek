<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import Tabs from "../../components/Tabs.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { count } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Chat, SkillDetail } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import SkillHistory from "./SkillHistory.svelte";
  import ScopePicker from "./ScopePicker.svelte";
  import { SKILL_ID } from "./scopes";

  /** `onchanged`: the stored skill changed (a rollback) while the drawer stays open. */
  let { id, chats = [], onclose, onsaved, onchanged }: {
    id: string | null; chats?: Chat[]; onclose: () => void; onsaved: () => void; onchanged?: () => void;
  } = $props();

  /** The service's limit for SKILL.md (64 KiB; characters are counted here, bytes there). */
  const MAX_CHARS = 64 * 1024;
  const editing = id !== null;
  type Snapshot = { content: string; enabled: boolean; scopes: string };
  let skillId = $state(id ?? "");
  let content = $state(editing ? "" : t("skills.template"));
  let enabled = $state(true);
  let scopes = $state<string[]>(["global"]);
  let loaded = $state(!editing);
  let loadError = $state("");
  let busy = $state(false);
  let error = $state("");
  let tab = $state<"edit" | "history">("edit");
  /** What the form started from (the stored skill, or the template), so leaving asks only after a change. */
  let snapshot = $state<Snapshot>({ content: editing ? "" : t("skills.template"), enabled: true, scopes: "global" });

  const dirty = $derived(loaded && (skillId !== (id ?? "") || content !== snapshot.content || enabled !== snapshot.enabled || scopes.join("\n") !== snapshot.scopes));
  const idError = $derived(!editing && skillId.trim() && !SKILL_ID.test(skillId.trim()) ? t("skills.f.idInvalid") : "");
  const canSave = $derived(!busy && loaded && tab === "edit" && content.trim() !== "" && content.length <= MAX_CHARS && !idError && scopes.length > 0 && (!editing || dirty));

  function fill(skill: SkillDetail) {
    content = skill.content; enabled = skill.enabled; scopes = [...skill.scopes]; loaded = true;
    snapshot = { content: skill.content, enabled: skill.enabled, scopes: skill.scopes.join("\n") };
  }

  async function load() {
    if (!editing || !id) return;
    loadError = "";
    try {
      fill((await api<{ skill: SkillDetail }>("skills/" + enc(id))).skill);
    } catch (err) {
      loadError = errorText(err);
    }
  }
  void load();

  async function save(event?: SubmitEvent) {
    event?.preventDefault();
    if (!canSave) return;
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

  /** Ctrl+S / Cmd+S in the editor saves. */
  function shortcut(event: KeyboardEvent) {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void save();
    }
  }

  /** A rollback replaced the stored skill: show it here and refresh the list behind the drawer. */
  function restored(skill: SkillDetail) {
    fill(skill);
    onchanged?.();
  }
</script>

<Drawer title={editing ? t("skills.drawer.editTitle") : t("skills.drawer.createTitle")} subtitle={t("skills.drawer.sub")} wide {dirty} {busy} {onclose}>
  {#if editing && id}
    <Tabs label={t("skills.drawer.tabs")} value={tab} onchange={(v) => (tab = v)} options={[{ value: "edit", label: t("skills.drawer.tabEdit") }, { value: "history", label: t("skills.drawer.tabHistory") }]} />
  {/if}
  {#if loadError}
    <Notice tone="danger">
      <div class="notice-row">
        <span class="grow">{t("common.loadFailedWith", { error: loadError })}</span>
        <button class="btn sm" type="button" onclick={load}>{t("common.retry")}</button>
      </div>
    </Notice>
  {/if}
  {#if editing && id && tab === "history"}
    <SkillHistory {id} {chats} {dirty} onrestored={restored} />
  {:else}
  <form id="skill-form" class="form" onsubmit={save}>
    <Field label={t("skills.f.id")} hint={t("skills.f.idHint")} error={idError} optional={!editing}>
      <input class="input mono" bind:value={skillId} readonly={editing || busy} maxlength="64" autocomplete="off" spellcheck="false" aria-invalid={idError ? "true" : undefined} />
    </Field>
    <Field label={t("skills.f.content")} hint={t("skills.f.contentHint", { n: count(content.length), max: count(MAX_CHARS) })}>
      <textarea class="textarea mono skill-md" rows="16" spellcheck="false" bind:value={content} disabled={!loaded} readonly={busy} maxlength={MAX_CHARS} required onkeydown={shortcut}></textarea>
    </Field>
    <ScopePicker bind:scopes {chats} disabled={busy || !loaded} />
    <Checkbox bind:checked={enabled} disabled={busy || !loaded} label={t("skills.f.enabled")} />
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {/if}
  {#snippet footer()}
    <button class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="skill-form" disabled={!canSave}>{busy ? t("common.saving") : t("common.save")}</button>
  {/snippet}
</Drawer>
