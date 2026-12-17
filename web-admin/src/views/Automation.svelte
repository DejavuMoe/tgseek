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
  import type { Chat, Job, JobReview, JobStatus, Playbook } from "../lib/types";
  import { confirmAction, navigate, route, toast } from "../lib/ui.svelte";
  import BackgroundTasksTab from "./automation/BackgroundTasksTab.svelte";
  import GoalsTab from "./automation/GoalsTab.svelte";
  import HistoryDrawer from "./automation/HistoryDrawer.svelte";
  import JobEditDrawer from "./automation/JobEditDrawer.svelte";
  import JobReviewDrawer from "./automation/JobReviewDrawer.svelte";
  import { runStatusLabel, runStatusTone, scopeLabel } from "./automation/jobLabels";
  import { spendCost } from "./automation/spend";
  import { whileVisible } from "./automation/poll";
  import PreviewDrawer from "./automation/PreviewDrawer.svelte";
  import TemplateDrawer from "./automation/TemplateDrawer.svelte";
  import { jobKindLabel, jobStatusLabel } from "./labels";

  type Section = "jobs" | "goals" | "tasks";
  const SECTIONS: Section[] = ["jobs", "goals", "tasks"];
  const section = $derived<Section>((SECTIONS as string[]).includes(route.sub) ? (route.sub as Section) : "jobs");

  type Filter = "all" | Exclude<JobStatus, "ended"> | "ended" | "archived";
  const STATUS_TONE: Record<JobStatus, "ok" | "neutral" | "warn"> = { scheduled: "ok", disabled: "neutral", blocked: "warn", ended: "neutral" };
  const statusLabel = (s: JobStatus) => jobStatusLabel(s);
  const statusTip = (s: JobStatus) => t(`job.status.${s}.tip` as const);

  let jobs = $state<Job[]>([]);
  let chats = $state<Chat[]>([]);
  let templates = $state<Playbook[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let filter = $state<Filter>("all");
  let running = $state<Record<string, boolean>>({});
  let toggling = $state<Record<string, boolean>>({});
  let preview = $state<Job | null>(null);
  let historyJob = $state<Job | null>(null);
  let editingJob = $state<Job | null>(null);
  let reviewJob = $state<Job | null>(null);
  /** The jobs a "Check all" found something to do about. */
  let attention = $state<JobReview[] | null>(null);
  let checkingAll = $state(false);
  let editing = $state<{ job: Job; template: Playbook } | null>(null);
  let creating = $state<Playbook | null>(null);
  let picking = $state(false);
  /** The zone cron expressions run in, when the service reports it. */
  let timeZone = $state<string | null>(null);

  // "In 5 min" goes stale: re-render relative times every 30 s while the page is visible.
  let now = $state(Date.now());
  $effect(() => whileVisible(() => (now = Date.now()), 30_000));

  async function load() {
    try {
      const [j, c, p] = await Promise.all([
        api<{ jobs: Job[]; timeZone?: string }>("jobs"),
        api<{ chats: Chat[] }>("chats").catch(() => ({ chats: [] })),
        loadTemplates<Playbook>().catch(() => [] as Playbook[]),
      ]);
      jobs = j.jobs;
      timeZone = j.timeZone ?? null;
      chats = c.chats;
      templates = p;
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  load();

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
    toggling[job.id] = true;
    try {
      await api("jobs/" + enc(job.id) + "/toggle", "POST", { enabled });
      toast(t(enabled ? "auto.enabledToast" : "auto.pausedToast", { title: job.title }));
    } catch (err) {
      toast(errorText(err), "danger");
    }
    await load();
    toggling[job.id] = false;
  }

  async function runJob(job: Job, confirm = false) {
    running[job.id] = true;
    try {
      await api("jobs/" + enc(job.id) + "/run", "POST", confirm ? { confirm: true } : undefined);
      toast(t("auto.started", { title: job.title }));
      void load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.data.code === "RUN_UNCERTAIN" && !confirm) {
        // The last result may already have been posted: run again only when the person says so.
        running[job.id] = false;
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
      running[job.id] = false;
    }
  }

  async function checkAll() {
    if (checkingAll) return;
    checkingAll = true;
    try {
      const { reviews } = await api<{ reviews: JobReview[] }>("jobs/review");
      const needs = reviews.filter((r) => r.proposal || r.findings.some((f) => f.severity !== "info"));
      attention = needs;
      if (!needs.length) toast(t("jobx.checkAllClean"));
    } catch (err) {
      toast(t("jobx.checkAllFailed", { error: errorText(err) }), "danger");
    } finally {
      checkingAll = false;
    }
  }

  function editParams(job: Job) {
    const template = templateOf(job);
    if (template) editing = { job, template };
  }

  function startFromTemplate(template: Playbook) {
    picking = false;
    creating = template;
  }
</script>

<PageHeader title={t("auto.title")} description={t("auto.desc")}>
  {#snippet actions()}
    {#if section === "jobs" && jobs.length}<button class="btn" type="button" disabled={checkingAll} title={t("jobx.checkAllTip")} onclick={checkAll}>{t("jobx.checkAll")}</button>{/if}
    {#if section === "jobs"}<button class="btn primary" type="button" disabled={!templates.length} onclick={() => (templates.length === 1 ? startFromTemplate(templates[0]!) : (picking = true))}><Icon name="plus" size={15} />{t("auto.create")}</button>{/if}
  {/snippet}
</PageHeader>

<Tabs label={t("auto.sections")} value={section} onchange={(next) => navigate("automation", next)} options={[
  { value: "jobs", label: t("auto.section.jobs"), count: loaded ? counts.all : undefined },
  { value: "goals", label: t("auto.section.goals") },
  { value: "tasks", label: t("auto.section.tasks") },
]} />

{#if section === "goals"}
  <GoalsTab />
{:else if section === "tasks"}
  <BackgroundTasksTab />
{:else}
{#if error}
  <Notice tone="danger">
    <span>{t("common.loadFailedWith", { error })}</span>
    <span><button class="btn sm" type="button" onclick={() => void load()}>{t("common.retry")}</button></span>
  </Notice>
{/if}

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
          {#if job}<button class="btn sm" type="button" onclick={() => (reviewJob = job)}>{review.title}</button>{/if}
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
      <table class="table">
        <!-- Fixed widths for the short columns, so switching the filter or holding a button never moves the columns. -->
        <colgroup>
          <col /><col class="col-status" /><col class="col-target" /><col class="col-time" /><col class="col-next" /><col class="col-spend" /><col class="col-switch" /><col />
        </colgroup>
        <thead>
          <tr>
            <th>{t("auto.col.task")}</th><th class="cell-nowrap">{t("auto.col.status")}</th><th>{t("auto.col.target")}</th><th class="cell-nowrap" title={timeZone ? t("auto.zoneTip", { zone: timeZone }) : undefined}>{timeZone ? t("auto.col.timeZone", { zone: timeZone }) : t("auto.col.time")}</th>
            <th class="cell-nowrap">{t("auto.col.next")}</th><th class="cell-nowrap num" title={t("auto.col.spendTip")}>{t("auto.col.spend")}</th><th class="cell-nowrap">{t("auto.col.enabled")}</th><th class="cell-actions">{t("auto.col.actions")}</th>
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
                  <span class="cell-title"><span class="clamp-2" title={job.title}>{job.title}</span>{#if job.lastError}<Badge tone="danger" dot title={job.lastError}>{t("auto.lastFailed")}</Badge>{/if}</span>
                  <span class="cell-sub">
                    {jobKindLabel(job.jobKind)}
                    {#if job.playbookId}<IdText text={job.playbookId} />{/if}
                    {#if template}<span class="truncate" title={t("auto.providedBy", { name: template.plugin })}>· {template.plugin}</span>{/if}
                  </span>
                </div>
              </td>
              <td class="cell-nowrap">
                <span class="cell">
                  <Badge tone={STATUS_TONE[status]} dot title={statusTip(status)}>{statusLabel(status)}</Badge>
                  <!-- A failed run already carries the badge beside the title; an unconfirmed one needs its own word. -->
                  {#if job.lastRun?.status === "uncertain"}
                    <Badge tone={runStatusTone(job.lastRun.status)} title={datetime(job.lastRun.at)}>{t("jobx.last", { status: runStatusLabel(job.lastRun.status) })}</Badge>
                  {/if}
                </span>
              </td>
              <td>
                {#if job.jobKind === "agent" && job.deliveryScopeKey && job.deliveryScopeKey !== job.scopeKey}
                  <span class="cell">
                    <span class="truncate job-target" title={job.deliveryScopeKey}>{scopeLabel(job.deliveryScopeKey, chats)}</span>
                    <span class="cell-sub"><span class="truncate job-target" title={job.scopeKey}>{t("jobx.runsIn", { run: scopeLabel(job.scopeKey, chats) })}</span></span>
                  </span>
                {:else}
                  <span class="truncate job-target" title={job.scopeKey}>{target?.title || job.scopeKey}</span>
                {/if}
              </td>
              <td class="cell-nowrap">
                {#if job.cronExpr}
                  {@const human = cronText(job.cronExpr)}
                  {#if human}<span class="cell"><span>{human}</span><span class="mono fg-3">{job.cronExpr}</span></span>{:else}<span class="mono">{job.cronExpr}</span>{/if}
                {:else if job.runAt}<span class="tnum">{t("auto.once", { when: datetime(job.runAt) })}</span>{:else}<span class="fg-3">—</span>{/if}
              </td>
              <td class="cell-nowrap tnum">
                {#if job.endedAt !== null}<span class="fg-3" title={datetime(job.endedAt)}>{t("auto.endedAt", { when: relative(job.endedAt, now) })}</span>
                {:else if job.effectiveStatus === "blocked"}<span class="warn-fg" title={t("auto.blockedHint")}>{t("auto.resumesOnEnable")}</span>
                {:else if job.effectiveStatus === "disabled"}<span class="fg-3">{t("auto.pausedShort")}</span>
                {:else if job.nextRunAt}<span title={datetime(job.nextRunAt)}>{relative(job.nextRunAt, now)}</span>
                {:else}<span class="fg-3">—</span>{/if}
              </td>
              <td class="cell-nowrap num tnum">
                {#if job.spend7d.calls}<span class="cell"><span>{tokensShort(job.spend7d.tokens)}</span><span class="fg-3">{spendCost(job.spend7d)}</span></span>{:else}<span class="fg-3">—</span>{/if}
              </td>
              <td class="cell-nowrap">{#if job.endedAt === null}<Switch checked={job.enabled} disabled={toggling[job.id]} label={t("auto.enableLabel", { title: job.title })} onchange={(v) => toggleJob(job, v)} />{/if}</td>
              <td class="cell-actions">
                <div class="row-actions">
                  <button class="btn ghost" type="button" disabled={!job.enabled || blocked(job) || running[job.id]}
                    title={blocked(job) ? t("auto.blockedHint") : !job.enabled ? t("auto.runNeedsEnable") : t("auto.runTip")} onclick={() => runJob(job)}>{t("auto.run")}</button>
                  {#if job.playbookId}
                    <button class="btn ghost" type="button" disabled={blocked(job)} title={blocked(job) ? t("auto.blockedHint") : t("auto.dryRunTip")} onclick={() => (preview = job)}>{t("auto.dryRun")}</button>
                    <button class="btn ghost" type="button" disabled={!template} title={template ? t("auto.editParamsTip") : t("auto.blockedHint")} onclick={() => editParams(job)}>{t("auto.editParams")}</button>
                  {/if}
                  {#if !job.playbookId && job.jobKind !== "mod_curfew"}
                    <button class="btn ghost" type="button" onclick={() => (editingJob = job)}>{t("auto.edit")}</button>
                  {/if}
                  {#if job.jobKind === "agent"}<button class="btn ghost" type="button" title={t("jobx.checkTip")} onclick={() => (reviewJob = job)}>{t("jobx.check")}</button>{/if}
                  <button class="btn ghost" type="button" onclick={() => (historyJob = job)}>{t("auto.history")}</button>
                  <HoldButton label={t("common.delete")} name={t("common.deleteNamed", { name: job.title })} hint={t("auto.deleteHint")}
                    action={() => api("jobs/" + enc(job.id), "DELETE")} ondone={load} />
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
                <span class="grow stack"><span class="store-card-title truncate">{template.title}</span><span class="mono fg-3 truncate">{template.id}</span></span>
              </header>
              <p class="store-card-desc clamp-3" title={template.description}>{template.description}</p>
              <footer class="store-card-foot">
                <span class="fg-3 truncate" title={template.defaultCron}>{template.plugin} · {t("auto.tpl.cron", { cron: cronText(template.defaultCron) || template.defaultCron })}</span>
                {#if template.ready}
                  <button class="btn sm primary" type="button" onclick={() => startFromTemplate(template)}><Icon name="plus" size={14} />{t("auto.tpl.use")}</button>
                {:else}
                  <button class="btn sm" type="button" title={template.missing.join(" ")} onclick={() => startFromTemplate(template)}>{t("auto.tpl.notReady")}</button>
                {/if}
              </footer>
            </article>
          {/each}
        </div>
      {:else}
        <div class="card">
          <Empty icon="plug" title={t("auto.tpl.empty")} hint={t("auto.tpl.emptyHint")}>
            {#snippet action()}<button class="btn" type="button" onclick={() => navigate("extensions", "market")}>{t("auto.tpl.goExt")}</button>{/snippet}
          </Empty>
        </div>
      {/if}
    </Section>
  {/if}
</div>

{/if}

{#if picking}
  <Drawer title={t("auto.pick.title")} subtitle={t("auto.pick.sub")} onclose={() => (picking = false)}>
    <div class="picker">
      {#each templates as template (template.id)}
        <button class="picker-item" type="button" onclick={() => startFromTemplate(template)}>
          <span class="stack grow"><span>{template.title}</span><span class="fg-3 clamp-2" title={template.description}>{template.description}</span></span>
          <span class="mono fg-3">{template.id}</span>
        </button>
      {/each}
    </div>
  </Drawer>
{/if}
{#if preview}<PreviewDrawer job={preview} onclose={() => (preview = null)} />{/if}
{#if creating}
  <TemplateDrawer template={creating} {chats} {timeZone} onclose={() => (creating = null)} onsaved={() => { creating = null; load(); }} />
{/if}
{#if editing}
  <TemplateDrawer template={editing.template} job={editing.job} {chats} {timeZone} onclose={() => (editing = null)} onsaved={() => { editing = null; load(); }} />
{/if}
{#if historyJob}<HistoryDrawer job={historyJob} {chats} onclose={() => (historyJob = null)} />{/if}
{#if editingJob}<JobEditDrawer job={editingJob} {chats} onclose={() => (editingJob = null)} onsaved={() => { editingJob = null; load(); }} />{/if}
{#if reviewJob}<JobReviewDrawer job={reviewJob} {chats} onclose={() => (reviewJob = null)} onchanged={load} />{/if}
