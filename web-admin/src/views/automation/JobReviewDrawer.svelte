<script lang="ts">
  import { onDestroy } from "svelte";
  import { latest } from "../../lib/request-guard";
  import { busy, canApply, canRecheck, canUndo, initialReview, reviewOf, reviewReducer } from "../../lib/job-review";
  import Badge from "../../components/Badge.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import { ApiError, api, enc, errorText } from "../../lib/api";
  import { codeList, datetime } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Chat, Job, JobReview, JobShape, ReviewFinding, ReviewSeverity } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import { findingText, outcomeLabel, reasonLabel, requirementText, runStatusLabel, scopeLabel } from "./jobLabels";

  /** What a check found about one job, and the fix it proposes, if any (DU-111). A check only reads; applying a fix is a button. */
  /** `onedit`: opens the job's editor in place of this drawer, where required tools are declared. */
  let { job, chats = [], onclose, onchanged, onedit }: { job: Job; chats?: Chat[]; onclose: () => void; onchanged: () => void; onedit?: () => void } = $props();

  let machine = $state(initialReview(job.lastRepair?.at ?? null));
  const review = $derived(reviewOf(machine.review));
  const guard = latest();
  onDestroy(() => guard.cancel());

  async function load() {
    const ticket = guard.begin();
    const gen = machine.gen;
    try {
      const data = await api<JobReview>("jobs/" + enc(job.id) + "/review", "GET", undefined, ticket.signal);
      if (ticket.current()) machine = reviewReducer(machine, { type: "loaded", gen, review: data });
    } catch (err) {
      if (ticket.current()) machine = reviewReducer(machine, { type: "loadFailed", gen, message: errorText(err) });
    }
  }
  void load();

  function close() {
    if (busy(machine.review)) return;
    if (machine.changed) onchanged();
    onclose();
  }

  /** To the editor: nothing is declared on the way, the operator names the tools there. */
  function edit() {
    if (busy(machine.review) || !onedit) return;
    if (machine.changed) onchanged();
    onedit();
  }

  function recheck() {
    if (!canRecheck(machine)) return;
    machine = reviewReducer(machine, { type: "load" });
    void load();
  }

  async function apply() {
    const proposal = review?.proposal;
    if (!proposal || !canApply(machine)) return;
    machine = reviewReducer(machine, { type: "apply" });
    try {
      await api("jobs/" + enc(job.id) + "/repair", "POST", { fingerprint: proposal.fingerprint });
      machine = reviewReducer(machine, { type: "applied", at: Date.now() });
      toast(t("rev.applied"));
      await load();
    } catch (err) {
      const code = err instanceof ApiError ? String(err.data.code) : "";
      machine = reviewReducer(machine, { type: "applyFailed", code, message: errorText(err) });
    }
  }

  async function undo() {
    if (!canUndo(machine)) return;
    const ok = await confirmAction({ title: t("rev.undo"), body: t("rev.lastRepair", { when: datetime(machine.lastRepairAt) }), confirmLabel: t("rev.undo") });
    if (!ok || !canUndo(machine)) return;
    machine = reviewReducer(machine, { type: "undo" });
    try {
      await api("jobs/" + enc(job.id) + "/undo-repair", "POST");
      machine = reviewReducer(machine, { type: "undone" });
      toast(t("rev.undone"));
      await load();
    } catch (err) {
      const code = err instanceof ApiError ? String(err.data.code) : "";
      machine = reviewReducer(machine, { type: "undoFailed", code, message: errorText(err) });
    }
  }

  const SEVERITIES: ReviewSeverity[] = ["error", "warning", "info"];
  const SEVERITY_LABEL = { error: "rev.sev.error", warning: "rev.sev.warning", info: "rev.sev.info" } as const;
  const SEVERITY_TONE = { error: "danger", warning: "warn", info: "neutral" } as const;
  const bySeverity = (severity: ReviewSeverity) => review?.findings.filter((f) => f.severity === severity) ?? [];
  const reasons = (f: ReviewFinding) => Object.entries(f.reasons ?? {}).filter(([, why]) => why !== "offered");
  const list = (items: string[]) => (items.length ? codeList(items) : t("rev.diff.none"));
  const reqs = (shape: JobShape) => list(shape.requires.map(requirementText));
</script>

{#snippet diffRow(label: string, before: string, after: string)}
  {#if before !== after}
    <dt>{label}</dt>
    <dd><span class="stack"><span class="fg-2 pre-wrap">{before}</span><span class="pre-wrap"><Icon name="arrow-right" size={14} /> {after}</span></span></dd>
  {/if}
{/snippet}

<Drawer title={t("rev.title")} subtitle={job.title} wide busy={busy(machine.review)} onclose={close}>
  {#if machine.review.s === "error"}<p class="form-error">{machine.review.message}</p>{/if}
  {#if machine.review.s === "loading" && !review}
    <div class="card card-body" role="status" aria-label={t("rev.loading")}><div class="skeleton"><span></span><span></span><span></span></div></div>
  {:else if review}
    {#if review.lastRun}
      <p class="fg-2 meta tnum">
        <span>{t("rev.lastRun", { status: runStatusLabel(review.lastRun.status), when: datetime(review.lastRun.at) })}</span>{#if review.lastRun.outcome}<span>{outcomeLabel(review.lastRun.outcome)}</span>{/if}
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
                  {#each reasons(f) as [name, why] (name)}<li><span class="mono break-anywhere">{name}</span> <span class="fg-2">— {reasonLabel(why)}</span></li>{/each}
                </ul>
              {/if}
              {#if f.outcome}<div class="fg-2">{t("rev.f.outcome", { outcome: outcomeLabel(f.outcome) })}</div>{/if}
            </div>
          {/each}
        </div>
      {/if}
    {/each}

    {#if review.suggestedRequires.length}
      <div class="block-title">{t("rev.suggested")}</div>
      <p class="fg-2">{t("rev.suggestedNote")}</p>
      <span class="chips">{#each review.suggestedRequires as req (requirementText(req))}<Badge mono outline>{requirementText(req)}</Badge>{/each}</span>
      {#if onedit}
        <div><button class="btn sm" type="button" disabled={busy(machine.review)} onclick={edit}>{t("rev.editJob")}<Icon name="arrow-right" size={14} /></button></div>
      {/if}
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
        {#if machine.review.s === "stale"}
          <Notice tone="warn">
            <span>{t("rev.stale")}</span>
            <span><button class="btn sm" type="button" disabled={!canRecheck(machine)} onclick={recheck}>{t("rev.recheck")}</button></span>
          </Notice>
        {/if}
        <div class="row">
          <button class="btn primary" type="button" disabled={!canApply(machine)} onclick={apply}>{t("rev.apply")}</button>
        </div>
      </div>
    {/if}

    {#if machine.lastRepairAt !== null}
      <div class="block-title">{t("rev.lastRepair", { when: datetime(machine.lastRepairAt) })}</div>
      <div><button class="btn" type="button" disabled={!canUndo(machine)} onclick={undo}>{t("rev.undo")}</button></div>
    {/if}
  {/if}
  {#snippet footer()}
    <button class="btn" type="button" disabled={!canRecheck(machine)} onclick={recheck}>{t("rev.recheck")}</button>
    <button class="btn primary" type="button" disabled={busy(machine.review)} onclick={close}>{t("common.close")}</button>
  {/snippet}
</Drawer>

<style>
  .review-item { display: grid; gap: 8px; min-width: 0; }
  .review-reasons { margin: 0; padding-left: 18px; display: grid; gap: 2px; }
</style>
