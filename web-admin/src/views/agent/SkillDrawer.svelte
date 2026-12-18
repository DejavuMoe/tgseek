<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Tabs from "../../components/Tabs.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { count } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Chat, SkillDetail } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import SkillHistory from "./SkillHistory.svelte";
  import ScopePicker from "./ScopePicker.svelte";
  import { SKILL_FILE_PATH, SKILL_ID } from "./scopes";

  /** `onchanged`: the stored skill changed (a rollback) while the drawer stays open. */
  let { id, chats = [], onclose, onsaved, onchanged }: {
    id: string | null; chats?: Chat[]; onclose: () => void; onsaved: () => void; onchanged?: () => void;
  } = $props();

  /** The service's limit for SKILL.md (64 KiB; characters are counted here, bytes there). */
  const MAX_CHARS = 64 * 1024;
  /** The service's caps for script files (it checks bytes, paths and secrets again). */
  const MAX_SCRIPTS = 10;
  const MAX_SCRIPT_CHARS = 64 * 1024;
  const editing = id !== null;
  type Script = { key: number; path: string; content: string };
  type Snapshot = { content: string; enabled: boolean; scopes: string; files: string };
  let scriptKey = 0;
  let skillId = $state(id ?? "");
  let content = $state(editing ? "" : t("skills.template"));
  let enabled = $state(true);
  let scopes = $state<string[]>(["global"]);
  let scripts = $state<Script[]>([]);
  let loaded = $state(!editing);
  let loadError = $state("");
  let busy = $state(false);
  let error = $state("");
  let tab = $state<"edit" | "history">("edit");
  const filesMap = (list: Script[]) => Object.fromEntries(list.map((s) => [s.path.trim(), s.content]));
  const filesKey = (files: Record<string, string>) => JSON.stringify(Object.keys(files).sort().map((k) => [k, files[k]]));
  /** What the form started from (the stored skill, or the template), so leaving asks only after a change. */
  let snapshot = $state<Snapshot>({ content: editing ? "" : t("skills.template"), enabled: true, scopes: "global", files: filesKey({}) });
  const scriptErrors = $derived(scripts.map((script, i) => {
    const path = script.path.trim();
    if (!path || path.length > 128 || !path.split("/").every((seg) => SKILL_FILE_PATH.test(seg)) || path.split("/").length > 3) return t("skills.f.scriptPathInvalid");
    if (scripts.some((other, j) => j < i && other.path.trim().toLowerCase() === path.toLowerCase())) return t("skills.f.scriptPathDup");
    return "";
  }));
  const scriptsOk = $derived(scripts.length <= MAX_SCRIPTS && scriptErrors.every((e) => !e) && scripts.every((s) => s.content.length <= MAX_SCRIPT_CHARS));
  const dirty = $derived(loaded && (skillId !== (id ?? "") || content !== snapshot.content || enabled !== snapshot.enabled || scopes.join("\n") !== snapshot.scopes || filesKey(filesMap(scripts)) !== snapshot.files));
  const idError = $derived(!editing && skillId.trim() && !SKILL_ID.test(skillId.trim()) ? t("skills.f.idInvalid") : "");
  const canSave = $derived(!busy && loaded && tab === "edit" && content.trim() !== "" && content.length <= MAX_CHARS && !idError && scopes.length > 0 && scriptsOk && (!editing || dirty));

  function fill(skill: SkillDetail) {
    const files = skill.files ?? {};
    content = skill.content; enabled = skill.enabled; scopes = [...skill.scopes]; loaded = true;
    scripts = Object.keys(files).sort().map((path) => ({ key: ++scriptKey, path, content: files[path] ?? "" }));
    snapshot = { content: skill.content, enabled: skill.enabled, scopes: skill.scopes.join("\n"), files: filesKey(files) };
  }

  function addScript() {
    if (scripts.length < MAX_SCRIPTS) scripts.push({ key: ++scriptKey, path: "", content: "" });
  }

  function removeScript(key: number) {
    scripts = scripts.filter((s) => s.key !== key);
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
      const files = filesMap(scripts);
      const { skill } = editing
        ? await api<{ skill: SkillDetail }>("skills/" + enc(id), "PUT", { content, files, enabled, scopes })
        : await api<{ skill: SkillDetail }>("skills", "POST", { ...(skillId.trim() ? { id: skillId.trim() } : {}), content, files, enabled, scopes });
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
    <div class="stack editor-field">
      <Field label={t("skills.f.content")}>
        <textarea class="textarea mono skill-md" rows="16" spellcheck="false" bind:value={content} disabled={!loaded} readonly={busy} maxlength={MAX_CHARS} required onkeydown={shortcut}></textarea>
      </Field>
      <div class="editor-hint"><span class="tnum">{t("skills.f.contentHint", { n: count(content.length), max: count(MAX_CHARS) })}</span><span>{t("common.saveShortcut")}</span></div>
    </div>
    <fieldset class="scripts">
      <legend class="field-label">{t("skills.f.scripts")}</legend>
      <p class="field-hint">{t("skills.f.scriptsHint", { max: MAX_SCRIPTS })}</p>
      {#each scripts as script, i (script.key)}
        <div class="script">
          <div class="script-head">
            <Field label={t("skills.f.scriptPath")} error={scriptErrors[i]}>
              <input class="input mono" bind:value={script.path} readonly={busy} maxlength="128" autocomplete="off" spellcheck="false" placeholder={t("skills.f.scriptPathPh")} aria-invalid={scriptErrors[i] ? "true" : undefined} />
            </Field>
            <button class="btn ghost icon danger" type="button" disabled={busy} aria-label={t("skills.f.removeScript", { path: script.path || "…" })} onclick={() => removeScript(script.key)}><Icon name="trash" size={14} /></button>
          </div>
          <Field label={t("skills.f.scriptContent")} hint={t("skills.f.contentHint", { n: count(script.content.length), max: count(MAX_SCRIPT_CHARS) })}>
            <textarea class="textarea mono" rows="8" spellcheck="false" bind:value={script.content} readonly={busy} maxlength={MAX_SCRIPT_CHARS} onkeydown={shortcut}></textarea>
          </Field>
        </div>
      {/each}
      {#if scripts.length >= MAX_SCRIPTS}
        <p class="field-hint">{t("skills.f.scriptsTooMany", { max: MAX_SCRIPTS })}</p>
      {:else}
        <button class="btn sm" type="button" disabled={busy || !loaded} onclick={addScript}><Icon name="plus" size={14} />{t("skills.f.addScript")}</button>
      {/if}
    </fieldset>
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

<style>
  .scripts { border: 0; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; min-width: 0; }
  .scripts > .btn { align-self: flex-start; }
  .script { display: flex; flex-direction: column; gap: 6px; padding: 10px; border: var(--hairline) solid var(--border); border-radius: var(--r-sm); }
  .script-head { display: flex; gap: 8px; align-items: flex-end; }
  .script-head > :global(:first-child) { flex: 1 1 auto; min-width: 0; }
</style>
