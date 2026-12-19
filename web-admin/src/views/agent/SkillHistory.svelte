<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { codeList, datetime, datetimeFull, list } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Chat, SkillDetail, SkillRevision, SkillRevisionSource } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import { skillScopeName } from "./scopes";

  /** `dirty`: the edit tab holds unsaved changes, which a rollback replaces. */
  let { id, chats = [], dirty = false, onrestored }: {
    id: string; chats?: Chat[]; dirty?: boolean; onrestored: (skill: SkillDetail) => void;
  } = $props();

  let revisions = $state<SkillRevision[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let busy = $state(false);

  function sourceLabel(source: SkillRevisionSource): string {
    switch (source) {
      case "agent": return t("skills.history.source.agent");
      case "reflection": return t("skills.history.source.reflection");
      case "rollback": return t("skills.history.source.rollback");
      default: return t("skills.history.source.admin");
    }
  }

  async function load() {
    try {
      revisions = (await api<{ revisions: SkillRevision[] }>("skills/" + enc(id) + "/revisions")).revisions;
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  void load();

  async function rollback(revision: SkillRevision) {
    if (busy) return;
    const body = dirty ? t("skills.history.rollbackBodyDirty") : t("skills.history.rollbackBody");
    if (!(await confirmAction({ title: t("skills.history.rollbackTitle", { n: revision.id }), body, confirmLabel: t("skills.history.rollback"), danger: dirty }))) return;
    busy = true;
    try {
      const { skill } = await api<{ skill: SkillDetail }>("skills/" + enc(id) + "/rollback", "POST", { revisionId: revision.id });
      toast(t("skills.history.restored", { n: revision.id }));
      onrestored(skill);
      // The rollback is recorded as a new revision at the top.
      await load();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = false;
    }
  }

  const scopeNames = (scopes: string[]) => list(scopes.map((scope) => skillScopeName(scope, chats)));
</script>

{#if error}
  <Notice tone="danger">
    <div class="notice-row">
      <span class="grow">{t("common.loadFailedWith", { error })}</span>
      <button class="btn sm" type="button" onclick={load}>{t("common.retry")}</button>
    </div>
  </Notice>
{/if}
{#if !loaded}
  <p class="fg-2" role="status">{t("common.loading")}</p>
{:else if revisions.length === 0}
  {#if !error}<Empty icon="book" title={t("skills.history.empty")} />{/if}
{:else}
  <div class="list">
    {#each revisions as revision, index (revision.id)}
      <div class="list-item">
        <div class="list-body">
          <span class="cell-title">
            <Badge mono outline>#{revision.id}</Badge>
            <Badge tone={revision.source === "agent" || revision.source === "reflection" ? "accent" : revision.source === "rollback" ? "warn" : "neutral"}>{sourceLabel(revision.source)}</Badge>
            {#if index === 0}<Badge tone="ok">{t("skills.history.current")}</Badge>{/if}
          </span>
          {#if revision.note}<span class="list-text fg-2 break-anywhere">{revision.note}</span>{/if}
          <span class="list-meta">
            <span class="tnum" title={datetimeFull(revision.createdAt)}>{datetime(revision.createdAt)}</span>
            <span>{t("skills.scopesIn", { list: scopeNames(revision.scopes) })}</span>
            {#if Object.keys(revision.files ?? {}).length}<span class="mono break-anywhere">{t("skills.scriptsList", { list: codeList(Object.keys(revision.files).sort()) })}</span>{/if}
          </span>
          <details class="manual"><summary>{t("skills.history.view")}</summary><pre class="pre">{revision.content}</pre></details>
          {#each Object.keys(revision.files ?? {}).sort() as path (path)}
            <details class="manual"><summary class="mono">{path}</summary><pre class="pre">{revision.files[path]}</pre></details>
          {/each}
        </div>
        {#if index > 0}
          <div class="row-actions">
            <button class="btn sm" type="button" disabled={busy} onclick={() => rollback(revision)}>{t("skills.history.rollback")}</button>
          </div>
        {/if}
      </div>
    {/each}
  </div>
{/if}
