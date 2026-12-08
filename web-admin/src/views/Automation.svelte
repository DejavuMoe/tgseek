<script lang="ts">
  import Badge from "../components/Badge.svelte";
  import Empty from "../components/Empty.svelte";
  import Icon from "../components/Icon.svelte";
  import Notice from "../components/Notice.svelte";
  import PageHeader from "../components/PageHeader.svelte";
  import Switch from "../components/Switch.svelte";
  import Tabs from "../components/Tabs.svelte";
  import TemplateDrawer from "../components/TemplateDrawer.svelte";
  import { api, ApiError, enc, errorText } from "../lib/api";
  import { datetime, JOB_KIND_LABELS, relative } from "../lib/format";
  import type { Chat, Job, JobStatus, Playbook } from "../lib/types";
  import { toast } from "../lib/ui.svelte";
  import HistoryDrawer from "./automation/HistoryDrawer.svelte";
  import PreviewDrawer from "./automation/PreviewDrawer.svelte";

  type Filter = "all" | JobStatus;

  const BLOCKED_HINT = "对应插件已停用，重新启用后自动恢复调度，历史记录不受影响。";
  const STATUS: Record<JobStatus, { tone: "ok" | "neutral" | "warn"; label: string; title: string }> = {
    scheduled: { tone: "ok", label: "已调度", title: "按计划运行中" },
    disabled: { tone: "neutral", label: "已暂停", title: "已手动暂停，打开开关后恢复调度" },
    blocked: { tone: "warn", label: "插件未启用", title: BLOCKED_HINT },
  };

  let jobs = $state<Job[]>([]);
  let chats = $state<Chat[]>([]);
  let templates = $state<Playbook[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let filter = $state<Filter>("all");
  let running = $state<Record<string, boolean>>({});
  let preview = $state<Job | null>(null);
  let historyJob = $state<Job | null>(null);
  let editing = $state<{ job: Job; template: Playbook } | null>(null);

  async function load() {
    try {
      const [j, c, p] = await Promise.all([
        api<{ jobs: Job[] }>("jobs"),
        api<{ chats: Chat[] }>("chats").catch(() => ({ chats: [] })),
        api<{ playbooks: Playbook[] }>("playbooks").catch(() => ({ playbooks: [] })),
      ]);
      jobs = j.jobs;
      chats = c.chats;
      templates = p.playbooks;
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  load();

  const chatOf = (id: number) => chats.find((c) => c.chatId === id);
  const templateOf = (job: Job) => (job.playbookId ? templates.find((t) => t.id === job.playbookId) : undefined);
  const blocked = (job: Job) => job.effectiveStatus === "blocked";

  const counts = $derived({
    all: jobs.length,
    scheduled: jobs.filter((j) => j.effectiveStatus === "scheduled").length,
    disabled: jobs.filter((j) => j.effectiveStatus === "disabled").length,
    blocked: jobs.filter((j) => j.effectiveStatus === "blocked").length,
  });
  const visible = $derived(filter === "all" ? jobs : jobs.filter((j) => j.effectiveStatus === filter));

  async function toggleJob(job: Job, enabled: boolean) {
    try {
      await api("jobs/" + enc(job.id) + "/toggle", "POST", { enabled });
      toast((enabled ? "已启用 " : "已暂停 ") + job.title);
    } catch (err) {
      toast(errorText(err), "danger");
    }
    load();
  }

  async function runJob(job: Job) {
    running[job.id] = true;
    try {
      await api("jobs/" + enc(job.id) + "/run", "POST");
      toast("已开始运行 " + job.title);
    } catch (err) {
      // 409: the template's plugin went away (or the job was paused) since the page loaded.
      toast(err instanceof ApiError && err.status === 409 ? errorText(err) + BLOCKED_HINT : errorText(err), "danger");
      if (err instanceof ApiError && err.status === 409) load();
    } finally {
      running[job.id] = false;
    }
  }

  function editParams(job: Job) {
    const template = templateOf(job);
    if (template) editing = { job, template };
  }
</script>

<PageHeader title="自动化" description="按计划运行的任务。任务模板由插件提供，在“插件与模板”里启用插件并创建任务；也可以在 Telegram 里用一句话创建。">
  {#snippet actions()}
    <a class="btn primary" href="#/plugins"><Icon name="plus" size={15} />从模板创建</a>
  {/snippet}
</PageHeader>

{#if error}<Notice tone="danger">{error}</Notice>{/if}

{#if counts.blocked}
  <Notice tone="warn">
    <span><strong>{counts.blocked} 个任务已阻塞：</strong>{BLOCKED_HINT}</span>
    <span><a href="#/plugins">前往插件与模板</a></span>
  </Notice>
{/if}

<Tabs label="任务状态" value={filter} onchange={(v) => (filter = v)} options={[
  { value: "all", label: "全部", count: counts.all },
  { value: "scheduled", label: "已调度", count: counts.scheduled },
  { value: "disabled", label: "已暂停", count: counts.disabled },
  { value: "blocked", label: "已阻塞", count: counts.blocked },
]} />

<div class="tab-panel">
  {#if !loaded}
    <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
  {:else}
    <div class="card table-scroll">
      <table class="table">
        <thead>
          <tr><th>任务</th><th>状态</th><th>发送到</th><th>时间</th><th>下次运行</th><th>启用</th><th class="right">操作</th></tr>
        </thead>
        <tbody>
          {#each visible as job (job.id)}
            {@const target = chatOf(job.targetChatId)}
            {@const status = STATUS[job.effectiveStatus] ?? STATUS.disabled}
            {@const template = templateOf(job)}
            <tr class:row-muted={job.effectiveStatus !== "scheduled"}>
              <td>
                <div class="cell">
                  <span class="cell-title">{job.title}{#if job.lastError}<Badge tone="danger" dot title={job.lastError}>上次失败</Badge>{/if}</span>
                  <span class="cell-sub">
                    {JOB_KIND_LABELS[job.jobKind] ?? job.jobKind}
                    {#if job.playbookId}<span class="mono">{job.playbookId}</span>{/if}
                    {#if template}<span class="truncate" title={"由插件 " + template.plugin + " 提供"}>· {template.plugin}</span>{/if}
                  </span>
                </div>
              </td>
              <td><Badge tone={status.tone} dot title={status.title}>{status.label}</Badge></td>
              <td><span class="truncate job-target" title={String(job.targetChatId)}>{target?.title || job.targetChatId}</span></td>
              <td class="nowrap">{#if job.cronExpr}<span class="mono">{job.cronExpr}</span>{:else if job.runAt}<span class="tnum">单次，{datetime(job.runAt)}</span>{:else}<span class="fg-3">—</span>{/if}</td>
              <td class="nowrap tnum">
                {#if job.effectiveStatus === "blocked"}<span class="warn-fg" title={BLOCKED_HINT}>插件启用后恢复</span>
                {:else if job.effectiveStatus === "disabled"}<span class="fg-3">已暂停</span>
                {:else if job.nextRunAt}<span title={datetime(job.nextRunAt)}>{relative(job.nextRunAt)}</span>
                {:else}<span class="fg-3">—</span>{/if}
              </td>
              <td><Switch checked={job.enabled} label={"启用 " + job.title} onchange={(v) => toggleJob(job, v)} /></td>
              <td>
                <div class="row-actions">
                  <button class="btn ghost" type="button" disabled={!job.enabled || blocked(job) || running[job.id]}
                    title={blocked(job) ? BLOCKED_HINT : !job.enabled ? "先启用任务" : "立即运行一次并发送结果"} onclick={() => runJob(job)}>运行</button>
                  {#if job.playbookId}
                    <button class="btn ghost" type="button" disabled={blocked(job)} title={blocked(job) ? BLOCKED_HINT : "不发送、不改基线地试跑一次"} onclick={() => (preview = job)}>试跑</button>
                    <button class="btn ghost" type="button" disabled={!template} title={template ? "修改检查项、凭据等参数" : BLOCKED_HINT} onclick={() => editParams(job)}>编辑参数</button>
                  {/if}
                  <button class="btn ghost" type="button" onclick={() => (historyJob = job)}>记录</button>
                </div>
              </td>
            </tr>
          {:else}
            <tr>
              <td class="empty-cell" colspan="7">
                {#if filter === "all"}
                  <Empty icon="clock" title="还没有定时任务" hint="在“插件与模板”里从模板创建，或在 Telegram 里对机器人说“每天早上 9 点巡检 GitHub 安全告警”。">
                    {#snippet action()}<a class="btn" href="#/plugins">查看可用模板</a>{/snippet}
                  </Empty>
                {:else}
                  <Empty icon="clock" title="没有这个状态的任务" />
                {/if}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</div>

{#if preview}<PreviewDrawer job={preview} onclose={() => (preview = null)} />{/if}
{#if editing}
  <TemplateDrawer template={editing.template} job={editing.job} {chats} onclose={() => (editing = null)} onsaved={() => { editing = null; load(); }} />
{/if}
{#if historyJob}<HistoryDrawer job={historyJob} onclose={() => (historyJob = null)} />{/if}
