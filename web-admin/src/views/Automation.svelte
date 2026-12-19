<script lang="ts">
  import Badge from "../components/Badge.svelte";
  import Drawer from "../components/Drawer.svelte";
  import Empty from "../components/Empty.svelte";
  import HoldButton from "../components/HoldButton.svelte";
  import Icon from "../components/Icon.svelte";
  import IdText from "../components/IdText.svelte";
  import Notice from "../components/Notice.svelte";
  import PageHeader from "../components/PageHeader.svelte";
  import Section from "../components/Section.svelte";
  import Switch from "../components/Switch.svelte";
  import Tabs from "../components/Tabs.svelte";
  import { api, loadTemplates, ApiError, enc, errorText } from "../lib/api";
  import { cronText, datetime, relative, tokensShort } from "../lib/format";
  import { t } from "../lib/i18n.svelte";
  import { allReviews } from "../lib/job-review";
  import type { Chat, Job, JobReview, JobReviewPage, JobStatus, PendingApproval, Playbook } from "../lib/types";
  import { confirmAction, navigateSafely, route, toast } from "../lib/ui.svelte";
  import ApprovalsTab from "./automation/ApprovalsTab.svelte";
  import BackgroundTasksTab from "./automation/BackgroundTasksTab.svelte";
  import GoalsTab from "./automation/GoalsTab.svelte";
  import HistoryDrawer from "./automation/HistoryDrawer.svelte";
  import JobEditDrawer from "./automation/JobEditDrawer.svelte";
  import JobReviewDrawer from "./automation/JobReviewDrawer.svelte";
  import { runStatusLabel, runStatusTone, scopeLabel } from "./automation/jobLabels";
  import { spendCost } from "./automation/spend";
  import { onDestroy, untrack } from "svelte";
  import { dataOf, fail, idle, loading, settle, type AsyncState } from "../lib/async-state";
  import { none, type Overlay } from "../lib/overlay";
  import { latest, type RequestTicket } from "../lib/request-guard";
  import { pollList, tick } from "./automation/refresh";
  import PreviewDrawer from "./automation/PreviewDrawer.svelte";
  import TemplateDrawer from "./automation/TemplateDrawer.svelte";
  import { jobKindLabel, jobStatusLabel } from "./labels";

  type Section = "jobs" | "goals" | "tasks" | "approvals";
  const SECTIONS: Section[] = ["jobs", "goals", "tasks", "approvals"];
  const section = $derived<Section>((SECTIONS as string[]).includes(route.sub) ? (route.sub as Section) : "jobs");

  type Filter = "all" | Exclude<JobStatus, "ended"> | "ended" | "archived";
  const STATUS_TONE: Record<JobStatus, "ok" | "neutral" | "warn"> = { scheduled: "ok", disabled: "neutral", blocked: "warn", ended: "neutral" };
  const statusLabel = (s: JobStatus) => jobStatusLabel(s);
  const statusTip = (s: JobStatus) => t(`job.status.${s}.tip` as const);

  let jobs = $state<Job[]>([]);
  let chatState = $state<AsyncState<Chat[]>>(idle);
  let templateState = $state<AsyncState<Playbook[]>>(idle);
  const chats = $derived(dataOf(chatState) ?? []);
  const templates = $derived(dataOf(templateState) ?? []);
  let loaded = $state(false);
  let error = $state("");
  let filter = $state<Filter>("all");
  let pending = $state<Record<string, "running" | "toggling" | undefined>>({});
  type JobsOverlay = Overlay<{
    pick: {};
    create: { template: Playbook };
    params: { job: Job; template: Playbook };
    edit: { job: Job };
    review: { job: Job };
    history: { job: Job };
    preview: { job: Job };
  }>;
  let overlay = $state<JobsOverlay>(none);
  const close = () => { overlay = none; };
  const saved = () => { close(); void load(); };
  /** The jobs a "Check all" found something to do about. */
  let attention = $state<JobReview[] | null>(null);
  let checkingAll = $state(false);
  /** The zone cron expressions run in, when the service reports it. */
  let timeZone = $state<string | null>(null);

  // "In 5 min" goes stale: re-render relative times every 30 s while the page is visible.
  let now = $state(Date.now());
  $effect(() => tick(30_000, (time) => (now = time)));

  const guard = latest();
  const reviewGuard = latest();
  onDestroy(() => { guard.cancel(); reviewGuard.cancel(); });
  async function load() {
    reviewGuard.cancel();
    checkingAll = false;
    attention = null;
    const ticket = guard.begin();
    const { gen, signal } = ticket;
    chatState = loading(chatState, gen);
    templateState = loading(templateState, gen);
    const [j, c, p] = await Promise.allSettled([
      api<{ jobs: Job[]; timeZone?: string }>("jobs", "GET", undefined, signal),
      api<{ chats: Chat[] }>("chats", "GET", undefined, signal),
      loadTemplates<Playbook>(),
    ]);
    if (!ticket.current()) return;
    chatState = c.status === "fulfilled" ? settle(chatState, gen, c.value.chats, Date.now()) : fail(chatState, gen, errorText(c.reason));
    templateState = p.status === "fulfilled" ? settle(templateState, gen, p.value, Date.now()) : fail(templateState, gen, errorText(p.reason));
    if (j.status === "fulfilled") {
      jobs = j.value.jobs;
      timeZone = j.value.timeZone ?? null;
      error = "";
    } else error = errorText(j.reason);
    loaded = true;
  }
  void load();

  // What waits for a button in a chat (V23-4). Read on every section: its tab carries the count, and the jobs list
  // says so above itself. Faster while something waits or the list is open.
  let approvals = $state<PendingApproval[]>([]);
  let approvalsLoaded = $state(false);
  let approvalsError = $state("");
  async function loadApprovals(ticket: RequestTicket) {
    try {
      const data = await api<{ items: PendingApproval[] }>("approvals", "GET", undefined, ticket.signal);
      if (!ticket.current()) return;
      approvals = data.items;
      approvalsError = "";
    } catch (err) {
      if (ticket.current()) approvalsError = errorText(err);
    } finally {
      if (ticket.current()) approvalsLoaded = true;
    }
  }
  const refreshApprovals = pollList(loadApprovals, () => approvals.length > 0 || section === "approvals", 5000);
  // Opening the list reads it again: nobody looks at an answer that is half a minute old.
  let seenSection = untrack(() => section);
  $effect(() => {
    const next = section;
    if (next === seenSection) return;
    seenSection = next;
    if (next === "approvals") void refreshApprovals();
  });

  const chatOf = (scopeKey: string) => chats.find((c) => c.scopeKey === scopeKey);
  const templateOf = (job: Job) => (job.playbookId ? templates.find((tpl) => tpl.id === job.playbookId) : undefined);
  const blocked = (job: Job) => job.effectiveStatus === "blocked";

  // Ended one-time jobs stay out of the default list (DU-95): under Ended for a week, then under Archived.
  const current = $derived(jobs.filter((j) => j.effectiveStatus !== "ended"));
  const ended = $derived(jobs.filter((j) => j.effectiveStatus === "ended" && !j.archived));
  const archived = $derived(jobs.filter((j) => j.archived));
  const counts = $derived({
    all: current.length,
    scheduled: jobs.filter((j) => j.effectiveStatus === "scheduled").length,
    disabled: jobs.filter((j) => j.effectiveStatus === "disabled").length,
    blocked: jobs.filter((j) => j.effectiveStatus === "blocked").length,
    ended: ended.length,
    archived: archived.length,
  });
  const visible = $derived(
    filter === "all" ? current : filter === "ended" ? ended : filter === "archived" ? archived : jobs.filter((j) => j.effectiveStatus === filter),
  );

  async function toggleJob(job: Job, enabled: boolean) {
    if (pending[job.id]) return;
    pending[job.id] = "toggling";
    try {
      await api("jobs/" + enc(job.id) + "/toggle", "POST", { enabled });
      toast(t(enabled ? "auto.enabledToast" : "auto.pausedToast", { title: job.title }));
    } catch (err) {
      toast(errorText(err), "danger");
    }
    await load();
    delete pending[job.id];
  }

  async function runJob(job: Job, confirm = false) {
    if (pending[job.id] && !confirm) return;
    pending[job.id] = "running";
    try {
      await api("jobs/" + enc(job.id) + "/run", "POST", confirm ? { confirm: true } : undefined);
      toast(t("auto.started", { title: job.title }));
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.data.code === "RUN_UNCERTAIN" && !confirm) {
        // The last result may already have been posted: run again only when the person says so.
        const ok = await confirmAction({ title: t("jobx.uncertainTitle"), body: t("jobx.uncertainBody"), confirmLabel: t("jobx.uncertainConfirm"), danger: true });
        if (ok) await runJob(job, true);
        return;
      }
      if (err instanceof ApiError && err.status === 409) {
        // The job changed since the page loaded (paused, or its template's plugin went away): reload, and
        // explain the plugin only when that is what happened.
        await load();
        const unavailable = err.data.code === "TEMPLATE_UNAVAILABLE";
        toast(unavailable ? errorText(err) + " " + t("auto.blockedHint") : errorText(err), "danger");
      } else toast(errorText(err), "danger");
    } finally {
      delete pending[job.id];
    }
  }

  async function checkAll() {
    if (checkingAll) return;
    const ticket = reviewGuard.begin();
    checkingAll = true;
    attention = null;
    try {
      const reviews = await allReviews((after) => api<JobReviewPage>(
        "jobs/review?limit=200" + (after ? "&after=" + enc(after) : ""), "GET", undefined, ticket.signal,
      ), ticket.signal);
      if (!ticket.current()) return;
      if (!reviews) { toast(t("jobx.checkIncomplete"), "danger"); return; }
      const needs = reviews.filter((r) => r.proposal || r.findings.some((f) => f.severity !== "info"));
      attention = needs;
      if (!needs.length) toast(t("jobx.checkAllClean"));
    } catch (err) {
      if (ticket.current()) toast(t("jobx.checkAllFailed", { error: errorText(err) }), "danger");
    } finally {
      if (ticket.current()) checkingAll = false;
    }
  }

  function editParams(job: Job) {
    const template = templateOf(job);
    if (template) overlay = { kind: "params", job, template };
  }

  function startFromTemplate(template: Playbook) {
    overlay = { kind: "create", template };
  }
</script>

<PageHeader title={t("auto.title")}>
  {#snippet actions()}
    {#if section === "jobs" && jobs.length}<button class="btn" type="button" disabled={checkingAll} title={t("jobx.checkAllTip")} onclick={checkAll}>{t("jobx.checkAll")}</button>{/if}
    {#if section === "jobs"}<button class="btn primary" type="button" disabled={!templates.length} onclick={() => (templates.length === 1 ? startFromTemplate(templates[0]!) : (overlay = { kind: "pick" }))}><Icon name="plus" size={16} />{t("auto.create")}</button>{/if}
  {/snippet}
</PageHeader>

<Tabs label={t("auto.sections")} value={section} onchange={(next) => navigateSafely("automation", next)} options={[
  { value: "jobs", label: t("auto.section.jobs"), count: loaded ? counts.all : undefined },
  { value: "goals", label: t("auto.section.goals") },
  { value: "tasks", label: t("auto.section.tasks") },
  { value: "approvals", label: t("auto.section.approvals"), count: approvals.length > 0 ? approvals.length : undefined },
]} />

{#if section === "goals"}
  <GoalsTab />
{:else if section === "tasks"}
  <BackgroundTasksTab />
{:else if section === "approvals"}
  <ApprovalsTab items={approvals} loaded={approvalsLoaded} error={approvalsError} {chats} refresh={refreshApprovals} />
{:else}
{#if approvals.length}
  <Notice>
    <div class="notice-row">
      <span class="grow">{t("appr.notice", { n: approvals.length })}</span>
      <button class="btn sm" type="button" onclick={() => navigateSafely("automation", "approvals")}>{t("appr.view")}</button>
    </div>
  </Notice>
{/if}

{#if error}
  <Notice tone="danger">
    <span>{t("common.loadFailedWith", { error })}</span>
    <span><button class="btn sm" type="button" onclick={() => void load()}>{t("common.retry")}</button></span>
  </Notice>
{/if}

{#each [templateState, chatState] as state, i (i)}
  {#if state.status === "error"}
    <Notice tone="danger">
      <span>{t(i === 0 ? "auto.templatesFailed" : "auto.chatsFailed", { error: state.message })}</span>
      <button class="btn sm" type="button" onclick={() => void load()}>{t("common.retry")}</button>
    </Notice>
  {/if}
{/each}

{#if counts.blocked}
  <Notice tone="warn">
    <span><strong>{t("auto.blockedTitle", { n: counts.blocked })}</strong>{t("auto.blockedHint")}</span>
    <span><a href="#/extensions/installed">{t("auto.toExt")}</a></span>
  </Notice>
{/if}

{#if attention?.length}
  <Notice tone="warn">
    <span class="stack">
      <strong>{t("jobx.checkAllResult", { n: attention.length })}</strong>
      <span class="row wrap">
        {#each attention as review (review.jobId)}
          {@const job = jobs.find((j) => j.id === review.jobId)}
          {#if job}<button class="btn sm" type="button" onclick={() => (overlay = { kind: "review", job })}>{review.title}</button>{/if}
        {/each}
      </span>
    </span>
    <span><button class="btn sm ghost" type="button" onclick={() => (attention = null)}>{t("common.close")}</button></span>
  </Notice>
{/if}

<div class="tab-subtabs"><Tabs pills label={t("auto.filterTabs")} value={filter} onchange={(v) => (filter = v)} options={[
  { value: "all", label: t("auto.filter.all"), count: counts.all },
  { value: "scheduled", label: t("auto.filter.scheduled"), count: counts.scheduled },
  { value: "disabled", label: t("auto.filter.disabled"), count: counts.disabled },
  { value: "blocked", label: t("auto.filter.blocked"), count: counts.blocked },
  { value: "ended", label: t("auto.filter.ended"), count: counts.ended },
  ...(counts.archived ? [{ value: "archived" as const, label: t("auto.filter.archived"), count: counts.archived }] : []),
]} /></div>

<div class="tab-panel">
  {#if !loaded}
    <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
  {:else}
    <div class="card table-scroll">
      <table class="table automation-table jobs">
        <colgroup>
          <col class="col-name" /><col class="col-target" /><col class="col-time" /><col class="col-next" /><col class="col-latest" /><col class="col-spend" /><col class="col-status" /><col class="col-actions" />
        </colgroup>
        <thead>
          <tr>
            <th>{t("auto.col.task")}</th>
            <th>{t("auto.col.target")}</th>
            <th title={timeZone ? t("auto.zoneTip", { zone: timeZone }) : undefined}>{timeZone ? t("auto.col.timeZone", { zone: timeZone }) : t("auto.col.time")}</th>
            <th>{t("auto.col.next")}</th>
            <th>{t("hist.lastRun")}</th>
            <th class="cell-nowrap num" title={t("auto.col.spendTip")}>{t("auto.col.spend")}</th>
            <th>{t("auto.col.status")}</th>
            <th class="cell-actions">{t("auto.col.actions")}</th>
          </tr>
        </thead>
        <tbody>
          {#each visible as job (job.id)}
            {@const target = chatOf(job.scopeKey)}
            {@const status = job.effectiveStatus in STATUS_TONE ? job.effectiveStatus : "disabled"}
            {@const template = templateOf(job)}
            <tr class:row-muted={job.effectiveStatus !== "scheduled"}>
              <td class="cell-primary">
                <div class="cell">
                  <span class="cell-title"><span class="clamp-2" title={job.title}>{job.title}</span></span>
                  <span class="cell-sub meta">
                    <span>{jobKindLabel(job.jobKind)}</span>
                    {#if job.playbookId}<IdText text={job.playbookId} />{/if}
                    {#if template}<span class="truncate" title={t("auto.providedBy", { name: template.plugin })}>{template.plugin}</span>{/if}
                  </span>
                </div>
              </td>
              <td>
                {#if job.jobKind === "agent" && job.deliveryScopeKey && job.deliveryScopeKey !== job.scopeKey}
                  <span class="cell">
                    <span class="truncate job-target" title={job.deliveryScopeKey}>{scopeLabel(job.deliveryScopeKey, chats)}</span>
                    <span class="cell-sub"><span class="truncate job-target" title={job.scopeKey}>{t("jobx.runsIn", { run: scopeLabel(job.scopeKey, chats) })}</span></span>
                  </span>
                {:else}
                  <span class="truncate job-target" title={target?.title ? `${target.title} (${job.scopeKey})` : job.scopeKey}>{target?.title || job.scopeKey}</span>
                {/if}
              </td>
              <td class="tnum">
                {#if job.cronExpr}
                  {@const human = cronText(job.cronExpr)}
                  {#if human}<span class="cell"><span>{human}</span><span class="mono fg-2">{job.cronExpr}</span></span>{:else}<span class="mono">{job.cronExpr}</span>{/if}
                {:else if job.runAt}<span class="tnum">{t("auto.once", { when: datetime(job.runAt) })}</span>{:else}<span class="fg-2">—</span>{/if}
              </td>
              <td class="tnum">
                {#if job.endedAt !== null}<span class="fg-2" title={datetime(job.endedAt)}>{t("auto.endedAt", { when: relative(job.endedAt, now) })}</span>
                {:else if job.effectiveStatus === "blocked"}<span class="warn-fg" title={t("auto.blockedHint")}>{t("auto.resumesOnEnable")}</span>
                {:else if job.effectiveStatus === "disabled"}<span class="fg-2">{t("auto.pausedShort")}</span>
                {:else if job.nextRunAt}<span title={datetime(job.nextRunAt)}>{relative(job.nextRunAt, now)}</span>
                {:else}<span class="fg-2">—</span>{/if}
              </td>
              <td class="tnum">
                {#if job.lastRun}
                  <div class="cell">
                    <div><Badge tone={runStatusTone(job.lastRun.status)} title={job.lastError ?? undefined}>{runStatusLabel(job.lastRun.status)}</Badge></div>
                    <span class="cell-sub" title={datetime(job.lastRun.at)}>{relative(job.lastRun.at, now)}</span>
                    {#if job.lastError}<span class="cell-error clamp-2" title={job.lastError}>{job.lastError}</span>{/if}
                  </div>
                {:else if job.lastError}
                  <div class="cell">
                    <div><Badge tone="danger">{t("auto.lastFailed")}</Badge></div>
                    <span class="cell-error clamp-2" title={job.lastError}>{job.lastError}</span>
                  </div>
                {:else if job.lastRunAt}<span title={datetime(job.lastRunAt)}>{relative(job.lastRunAt, now)}</span>
                {:else}<span class="fg-2">—</span>{/if}
              </td>
              <td class="cell-nowrap num tnum">
                {#if job.spend7d.calls}<span class="cell"><span>{tokensShort(job.spend7d.tokens)}</span><span class="fg-2">{spendCost(job.spend7d)}</span></span>{:else}<span class="fg-2">—</span>{/if}
              </td>
              <td>
                <div class="cell">
                  <div><Badge tone={STATUS_TONE[status]} dot title={statusTip(status)}>{statusLabel(status)}</Badge></div>
                  {#if job.endedAt === null}<Switch checked={job.enabled} disabled={!!pending[job.id]} label={t("auto.enableLabel", { title: job.title })} onchange={(v) => toggleJob(job, v)} />{/if}
                </div>
              </td>
              <td class="cell-actions">
                <!-- Two lines in every row: what the job does on the first, its record and removal on the second. -->
                <div class="job-actions">
                  <div class="row-actions">
                    <button class="btn ghost" type="button" disabled={!job.enabled || blocked(job) || !!pending[job.id]}
                      title={blocked(job) ? t("auto.blockedHint") : !job.enabled ? t("auto.runNeedsEnable") : t("auto.runTip")} onclick={() => runJob(job)}>{t("auto.run")}</button>
                    {#if job.playbookId}
                      <button class="btn ghost" type="button" disabled={blocked(job)} title={blocked(job) ? t("auto.blockedHint") : t("auto.dryRunTip")} onclick={() => (overlay = { kind: "preview", job })}>{t("auto.dryRun")}</button>
                      <button class="btn ghost" type="button" disabled={!template} title={template ? t("auto.editParamsTip") : templateState.status === "error" ? templateState.message : t("auto.blockedHint")} onclick={() => editParams(job)}>{t("auto.editParams")}</button>
                    {/if}
                    {#if !job.playbookId && job.jobKind !== "mod_curfew"}
                      <button class="btn ghost" type="button" onclick={() => (overlay = { kind: "edit", job })}>{t("auto.edit")}</button>
                    {/if}
                    {#if job.jobKind === "agent"}<button class="btn ghost" type="button" title={t("jobx.checkTip")} onclick={() => (overlay = { kind: "review", job })}>{t("jobx.check")}</button>{/if}
                  </div>
                  <div class="row-actions">
                    <button class="btn ghost" type="button" onclick={() => (overlay = { kind: "history", job })}>{t("auto.history")}</button>
                    <HoldButton class="btn ghost sm danger" label={t("common.delete")} name={t("common.deleteNamed", { name: job.title })} hint={t("auto.deleteHint")}
                      action={() => api("jobs/" + enc(job.id), "DELETE")} ondone={load} />
                  </div>
                </div>
              </td>
            </tr>
          {:else}
            <tr>
              <td class="empty-cell" colspan="8">
                {#if filter === "all"}
                  <Empty icon="clock" title={t("auto.emptyTitle")} hint={t("auto.emptyHint")} />
                {:else}
                  <Empty icon="clock" title={t("auto.emptyFiltered")} />
                {/if}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>

    <Section title={t("auto.tpl.title")} description={t("auto.tpl.desc")}>
      {#if templates.length}
        <div class="store-grid">
          {#each templates as template (template.id)}
            <article class="store-card">
              <header class="store-card-head">
                <span class="store-card-icon"><Icon name="layers" size={16} /></span>
                <span class="grow stack"><span class="store-card-title truncate">{template.title}</span><span class="mono fg-2 truncate">{template.id}</span></span>
              </header>
              <p class="store-card-desc clamp-3" title={template.description}>{template.description}</p>
              <footer class="store-card-foot">
                <span class="fg-2 meta tnum" title={template.defaultCron}><span class="truncate">{template.plugin}</span><span>{t("auto.tpl.cron", { cron: cronText(template.defaultCron) || template.defaultCron })}</span></span>
                {#if template.ready}
                  <button class="btn sm primary" type="button" onclick={() => startFromTemplate(template)}><Icon name="plus" size={14} />{t("auto.tpl.use")}</button>
                {:else}
                  <button class="btn sm" type="button" title={template.missing.join(" ")} onclick={() => startFromTemplate(template)}>{t("auto.tpl.notReady")}</button>
                {/if}
              </footer>
            </article>
          {/each}
        </div>
      {:else if templateState.status === "ready"}
        <div class="card">
          <Empty icon="plug" title={t("auto.tpl.empty")} hint={t("auto.tpl.emptyHint")}>
            {#snippet action()}<button class="btn" type="button" onclick={() => navigateSafely("extensions", "market")}>{t("auto.tpl.goExt")}</button>{/snippet}
          </Empty>
        </div>
      {/if}
    </Section>
  {/if}
</div>

{/if}

{#if overlay.kind === "pick"}
  <Drawer title={t("auto.pick.title")} subtitle={t("auto.pick.sub")} onclose={close}>
    <div class="picker">
      {#each templates as template (template.id)}
        <button class="picker-item" type="button" onclick={() => startFromTemplate(template)}>
          <span class="stack grow"><span>{template.title}</span><span class="fg-2 clamp-2" title={template.description}>{template.description}</span></span>
          <span class="mono fg-2">{template.id}</span>
        </button>
      {/each}
    </div>
  </Drawer>
{:else if overlay.kind === "preview"}
  <PreviewDrawer job={overlay.job} onclose={close} />
{:else if overlay.kind === "create" || overlay.kind === "params"}
  <TemplateDrawer template={overlay.template} job={overlay.kind === "params" ? overlay.job : undefined}
    {chats} {timeZone} onclose={close} onsaved={saved} />
{:else if overlay.kind === "history"}
  <HistoryDrawer job={overlay.job} {chats} onclose={close} />
{:else if overlay.kind === "edit"}
  <JobEditDrawer job={overlay.job} {chats} onclose={close} onsaved={saved} />
{:else if overlay.kind === "review"}
  {@const reviewed = overlay.job}
  <JobReviewDrawer job={reviewed} {chats} onclose={close} onchanged={load} onedit={() => (overlay = { kind: "edit", job: reviewed })} />
{/if}
