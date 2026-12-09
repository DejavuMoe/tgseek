<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { datetime } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { SkillDetail, SkillRevision, SkillRevisionSource } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import { skillScopeLabel } from "../labels";

  let { id, onrestored }: { id: string; onrestored: (skill: SkillDetail) => void } = $props();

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
    if (!(await confirmAction({ title: t("skills.history.rollbackTitle", { n: revision.id }), body: t("skills.history.rollbackBody"), confirmLabel: t("skills.history.rollback") }))) return;
    busy = true;
    try {
      const { skill } = await api<{ skill: SkillDetail }>("skills/" + enc(id) + "/rollback", "POST", { revisionId: revision.id });
      toast(t("skills.history.restored", { n: revision.id }));
      onrestored(skill);
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = false;
    }
  }
</script>

{#if error}<p class="form-error" role="alert">{error}</p>{/if}
{#if loaded && revisions.length === 0}
  <Empty icon="book" title={t("skills.history.empty")} />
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
            <span class="tnum">{datetime(revision.createdAt)}</span>
            <span>{t("skills.scopes")}: {revision.scopes.map(skillScopeLabel).join(", ")}</span>
          </span>
          <details class="manual"><summary>{t("skills.history.view")}</summary><pre class="pre">{revision.content}</pre></details>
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
