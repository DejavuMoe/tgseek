<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import { ApiError, api, enc, errorText } from "../../lib/api";
  import { datetime } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Chat, Job, JobReview, JobShape, ReviewFinding, ReviewSeverity } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import { findingText, outcomeLabel, reasonLabel, requirementText, runStatusLabel, scopeLabel } from "./jobLabels";

  /** What a check found about one job, and the fix it proposes, if any (DU-111). A check only reads; applying a fix is a button. */
  let { job, chats = [], onclose, onchanged }: { job: Job; chats?: Chat[]; onclose: () => void; onchanged: () => void } = $props();

  let review = $state<JobReview | null>(null);
  let loading = $state(true);
  let error = $state("");
  /** The fix could not be applied because the job changed after this check. */
  let stale = $state(false);
  let busy = $state(false);
  /** Whether a fix was applied in this session (the job list reloads when the drawer closes). */
  let changed = $state(false);
  let lastRepairAt = $state<number | null>(job.lastRepair?.at ?? null);

  async function load() {
    loading = true;
    error = "";
    try {
      review = await api<JobReview>("jobs/" + enc(job.id) + "/review");
    } catch (err) {
      error = errorText(err);
    } finally {
      loading = false;
    }
  }
  void load();

  function close() {
    if (changed) onchanged();
    onclose();
  }

  async function recheck() {
    stale = false;
    await load();
  }

  async function apply() {
    const proposal = review?.proposal;
    if (!proposal || busy) return;
    busy = true;
    try {
      await api("jobs/" + enc(job.id) + "/repair", "POST", { fingerprint: proposal.fingerprint });
      toast(t("rev.applied"));
      changed = true;
      lastRepairAt = Date.now();
      stale = false;
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.data.code === "REPAIR_STALE") {
        stale = true;
        error = "";
      } else error = errorText(err);
      if (err instanceof ApiError && (err.data.code === "REPAIR_STALE" || err.data.code === "REPAIR_NONE")) onchanged();
    } finally {
      busy = false;
    }
  }

  async function undo() {
    if (busy) return;
    const ok = await confirmAction({ title: t("rev.undo"), body: t("rev.lastRepair", { when: lastRepairAt ? datetime(lastRepairAt) : "" }), confirmLabel: t("rev.undo") });
    if (!ok) return;
    busy = true;
    try {
      await api("jobs/" + enc(job.id) + "/undo-repair", "POST");
      toast(t("rev.undone"));
      changed = true;
      lastRepairAt = null;
      await load();
    } catch (err) {
      if (err instanceof ApiError && (err.data.code === "REPAIR_UNDO_NONE" || err.data.code === "REPAIR_UNDO_CHANGED")) {
        lastRepairAt = null;
        onchanged();
      }
      error = errorText(err);
    } finally {
      busy = false;
    }
  }

  const SEVERITIES: ReviewSeverity[] = ["error", "warning", "info"];
  const SEVERITY_LABEL = { error: "rev.sev.error", warning: "rev.sev.warning", info: "rev.sev.info" } as const;
  const SEVERITY_TONE = { error: "danger", warning: "warn", info: "neutral" } as const;
  const bySeverity = (severity: ReviewSeverity) => review?.findings.filter((f) => f.severity === severity) ?? [];
  const reasons = (f: ReviewFinding) => Object.entries(f.reasons ?? {}).filter(([, why]) => why !== "offered");
  const list = (items: string[]) => (items.length ? items.join(", ") : t("rev.diff.none"));
  const reqs = (shape: JobShape) => list(shape.requires.map(requirementText));
</script>

{#snippet diffRow(label: string, before: string, after: string)}
  {#if before !== after}
    <dt>{label}</dt>
    <dd><span class="stack"><span class="fg-3 pre-wrap">{before}</span><span class="pre-wrap"><Icon name="arrow-right" size={13} /> {after}</span></span></dd>
  {/if}
{/snippet}

<Drawer title={t("rev.title")} subtitle={job.title} wide busy={busy} onclose={close}>
  {#if error}<p class="form-error">{error}</p>{/if}
  {#if loading && !review}
    <div class="card card-body" role="status" aria-label={t("rev.loading")}><div class="skeleton"><span></span><span></span><span></span></div></div>
  {:else if review}
    {#if review.lastRun}
      <p class="fg-3">
        {t("rev.lastRun", { status: runStatusLabel(review.lastRun.status), when: datetime(review.lastRun.at) })}{#if review.lastRun.outcome}{" · "}{outcomeLabel(review.lastRun.outcome)}{/if}
      </p>
    {/if}

    {#if review.findings.length === 0}
      <Notice><span>{t("rev.clean")}</span></Notice>
    {/if}

    {#each SEVERITIES as severity (severity)}
      {@const items = bySeverity(severity)}
      {#if items.length}
        <div class="block-title">{t(SEVERITY_LABEL[severity])}</div>
        <div class="stack">
          {#each items as f, i (f.code + i)}
            <div class="card card-body review-item">
              <div class="row wrap">
                <Badge tone={SEVERITY_TONE[severity]} dot>{t(SEVERITY_LABEL[severity])}</Badge>
                {#if f.inferred}<Badge tone="accent" outline>{t("rev.inferred")}</Badge>{/if}
              </div>
              <div class="pre-wrap">{findingText(f.code, f.tools)}</div>
              {#if reasons(f).length}
                <ul class="review-reasons">
                  {#each reasons(f) as [name, why] (name)}<li><span class="mono break-anywhere">{name}</span> <span class="fg-3">— {reasonLabel(why)}</span></li>{/each}
                </ul>
              {/if}
              {#if f.outcome}<div class="fg-3">{t("rev.f.outcome", { outcome: outcomeLabel(f.outcome) })}</div>{/if}
            </div>
          {/each}
        </div>
      {/if}
    {/each}

    {#if review.suggestedRequires.length}
      <div class="block-title">{t("rev.suggested")}</div>
      <p class="fg-3">{t("rev.suggestedNote")}</p>
      <span class="chips">{#each review.suggestedRequires as req (requirementText(req))}<Badge mono outline>{requirementText(req)}</Badge>{/each}</span>
    {/if}

    {#if review.proposal}
      {@const p = review.proposal}
      <div class="block-title">{t("rev.proposal")}</div>
      <div class="card card-body review-item">
        <div>{t(p.reason === "move_execution" ? "rev.proposal.move_execution" : "rev.proposal.add_tools")}</div>
        <dl class="kv compact">
          {@render diffRow(t("rev.diff.runsIn"), scopeLabel(p.before.scopeKey, chats), scopeLabel(p.after.scopeKey, chats))}
          {@render diffRow(t("rev.diff.posts"), scopeLabel(p.before.deliveryScopeKey ?? p.before.scopeKey, chats), scopeLabel(p.after.deliveryScopeKey ?? p.after.scopeKey, chats))}
          {#if p.addedTools.length}<dt>{t("rev.diff.added")}</dt><dd><span class="chips">{#each p.addedTools as name (name)}<Badge mono tone="ok">{name}</Badge>{/each}</span></dd>{/if}
          {#if p.removedTools.length}<dt>{t("rev.diff.removed")}</dt><dd><span class="chips">{#each p.removedTools as name (name)}<Badge mono tone="danger">{name}</Badge>{/each}</span></dd>{/if}
          {@render diffRow(t("rev.diff.requires"), reqs(p.before), reqs(p.after))}
        </dl>
        {#if stale}
          <Notice tone="warn">
            <span>{t("rev.stale")}</span>
            <span><button class="btn sm" type="button" disabled={loading} onclick={recheck}>{t("rev.recheck")}</button></span>
          </Notice>
        {/if}
        <div class="row">
          <button class="btn primary" type="button" disabled={busy || stale} onclick={apply}>{t("rev.apply")}</button>
        </div>
      </div>
    {/if}

    {#if lastRepairAt}
      <div class="block-title">{t("rev.lastRepair", { when: datetime(lastRepairAt) })}</div>
      <div><button class="btn" type="button" disabled={busy} onclick={undo}>{t("rev.undo")}</button></div>
    {/if}
  {/if}
  {#snippet footer()}
    <button class="btn" type="button" disabled={loading || busy} onclick={recheck}>{t("rev.recheck")}</button>
    <button class="btn primary" type="button" onclick={close}>{t("common.close")}</button>
  {/snippet}
</Drawer>

<style>
  .review-item { display: grid; gap: 8px; min-width: 0; }
  .review-reasons { margin: 0; padding-left: 18px; display: grid; gap: 2px; }
</style>
