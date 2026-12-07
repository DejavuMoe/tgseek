<script lang="ts">
  import Badge from "../components/Badge.svelte";
  import Empty from "../components/Empty.svelte";
  import Icon from "../components/Icon.svelte";
  import Notice from "../components/Notice.svelte";
  import PageHeader from "../components/PageHeader.svelte";
  import Setting from "../components/Setting.svelte";
  import Switch from "../components/Switch.svelte";
  import Tabs from "../components/Tabs.svelte";
  import { api, enc, errorText } from "../lib/api";
  import { datetime, JOB_KIND_LABELS, relative } from "../lib/format";
  import type { Chat, Job, Playbook, PluginView } from "../lib/types";
  import { toast } from "../lib/ui.svelte";
  import HistoryDrawer from "./automation/HistoryDrawer.svelte";
  import PreviewDrawer from "./automation/PreviewDrawer.svelte";
  import TemplateDrawer from "./automation/TemplateDrawer.svelte";

  type Tab = "jobs" | "templates";

  let tab = $state<Tab>(location.hash.includes("templates") ? "templates" : "jobs");
  let jobs = $state<Job[]>([]);
  let chats = $state<Chat[]>([]);
  let playbooks = $state<Playbook[]>([]);
  let pbModule = $state<PluginView | null>(null);
  let pluginsAvailable = $state(true);
  let loaded = $state(false);
  let error = $state("");
  let running = $state<Record<string, boolean>>({});
  let preview = $state<Job | null>(null);
  let historyJob = $state<Job | null>(null);
  let creating = $state<Playbook | null>(null);

  async function load() {
    try {
      const [j, c, p, pl] = await Promise.all([
        api<{ jobs: Job[] }>("jobs"),
        api<{ chats: Chat[] }>("chats").catch(() => ({ chats: [] })),
        api<{ playbooks: Playbook[] }>("playbooks"),
        api<{ plugins: PluginView[] }>("plugins").catch(() => null),
      ]);
      jobs = j.jobs;
      chats = c.chats;
      playbooks = p.playbooks;
      pluginsAvailable = Boolean(pl);
      pbModule = pl?.plugins.find((x) => x.id === "playbooks-builtin") ?? null;
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  load();

  function setTab(next: Tab) {
    tab = next;
    window.history.replaceState(null, "", next === "templates" ? "#/automation/templates" : "#/automation");
  }

  const chatOf = (id: number) => chats.find((c) => c.chatId === id);

  async function toggleJob(job: Job, enabled: boolean) {
    try {
      await api("jobs/" + enc(job.id) + "/toggle", "POST", { enabled });
      job.enabled = enabled;
      toast((enabled ? "已启用 " : "已暂停 ") + job.title);
      load();
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }

  async function runJob(job: Job) {
    running[job.id] = true;
    try {
      await api("jobs/" + enc(job.id) + "/run", "POST");
      toast("已开始运行 " + job.title);
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      running[job.id] = false;
    }
  }

  const disabled = $derived(new Set(pbModule?.config?.disabled ?? []));
  const builtinTemplates = $derived(playbooks.filter((pb) => !pb.plugin));
  const pluginTemplates = $derived(playbooks.filter((pb) => pb.plugin));

  async function toggleModule(enabled: boolean) {
    try {
      pbModule = await api<PluginView>("plugins/playbooks-builtin/toggle", "POST", { enabled });
      toast(enabled ? "已启用任务模板" : "已关闭任务模板");
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }

  async function togglePlaybook(id: string, enabled: boolean) {
    const next = enabled ? [...disabled].filter((x) => x !== id) : [...disabled, id];
    try {
      pbModule = await api<PluginView>("plugins/playbooks-builtin/config", "PUT", { config: { disabled: next } });
      toast((enabled ? "已启用模板 " : "已停用模板 ") + id);
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }
</script>

<PageHeader title="自动化" description="定时运行的任务，以及用来创建任务的模板。也可以在 Telegram 里用一句话创建任务。" />

{#if error}<Notice tone="danger">{error}</Notice>{/if}

<Tabs label="自动化" value={tab} onchange={setTab} options={[
  { value: "jobs", label: "定时任务", count: jobs.length },
  { value: "templates", label: "任务模板", count: playbooks.length },
]} />

<div class="tab-panel">
  {#if !loaded}
    <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
  {:else if tab === "jobs"}
    <div class="card table-scroll">
      <table class="table">
        <thead>
          <tr><th>任务</th><th>发送到</th><th>时间</th><th>下次运行</th><th>启用</th><th class="right">操作</th></tr>
        </thead>
        <tbody>
          {#each jobs as job (job.id)}
            {@const target = chatOf(job.targetChatId)}
            <tr>
              <td>
                <div class="cell">
                  <span class="cell-title">{job.title}{#if job.lastError}<Badge tone="danger" dot title={job.lastError}>上次失败</Badge>{/if}</span>
                  <span class="cell-sub">{JOB_KIND_LABELS[job.jobKind] ?? job.jobKind}{#if job.playbookId}<span class="mono">{job.playbookId}</span>{/if}</span>
                </div>
              </td>
              <td><span class="truncate job-target" title={String(job.targetChatId)}>{target?.title || job.targetChatId}</span></td>
              <td class="nowrap">{#if job.cronExpr}<span class="mono">{job.cronExpr}</span>{:else if job.runAt}<span class="tnum">单次，{datetime(job.runAt)}</span>{:else}<span class="fg-3">—</span>{/if}</td>
              <td class="nowrap tnum">
                {#if !job.enabled}<span class="fg-3">已暂停</span>
                {:else if job.nextRunAt}<span title={datetime(job.nextRunAt)}>{relative(job.nextRunAt)}</span>
                {:else}<span class="fg-3">—</span>{/if}
              </td>
              <td><Switch checked={job.enabled} label={"启用 " + job.title} onchange={(v) => toggleJob(job, v)} /></td>
              <td>
                <div class="row-actions">
                  <button class="btn ghost" type="button" disabled={!job.enabled || running[job.id]} onclick={() => runJob(job)}>运行</button>
                  {#if job.playbookId}<button class="btn ghost" type="button" onclick={() => (preview = job)}>试跑</button>{/if}
                  <button class="btn ghost" type="button" onclick={() => (historyJob = job)}>记录</button>
                </div>
              </td>
            </tr>
          {:else}
            <tr>
              <td class="empty-cell" colspan="6">
                <Empty icon="clock" title="还没有定时任务" hint="从任务模板创建，或在 Telegram 里对机器人说“每天早上 9 点巡检 GitHub 安全告警”。">
                  {#snippet action()}<button class="btn" type="button" onclick={() => setTab("templates")}>查看任务模板</button>{/snippet}
                </Empty>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <div class="card settings">
      <Setting title="内置任务模板" description="模板本身不会运行。开关只决定模板能不能用，点“创建任务”才会生成定时任务；关闭后，用这些模板创建的任务会暂停运行。">
        {#snippet heading()}<span class="dot {pbModule?.active ? 'ok' : 'off'}"></span>内置任务模板<Badge mono>playbooks-builtin</Badge>{/snippet}
        {#if pbModule}<Switch checked={pbModule.enabled} label="内置任务模板" onchange={toggleModule} />
        {:else}<span class="fg-3">{pluginsAvailable ? "未加载" : "当前运行模式不支持"}</span>{/if}
      </Setting>
      {#each builtinTemplates as pb (pb.id)}
        {@const off = disabled.has(pb.id)}
        <Setting title={pb.title} description={pb.description} nested>
          {#snippet heading()}
            {pb.title}<Badge mono>{pb.id}</Badge>
            {#if off}<Badge>已停用</Badge>{:else if pb.ready}<Badge tone="ok" dot>可以创建</Badge>{:else}<Badge tone="warn" dot>缺少凭据</Badge>{/if}
          {/snippet}
          {#snippet extra()}
            {#if !pb.ready && !off}{#each pb.missing as m (m)}<span class="setting-desc warn-fg">{m}</span>{/each}{/if}
          {/snippet}
          <button class="btn sm" type="button" disabled={!pb.registered || off} onclick={() => (creating = pb)}><Icon name="plus" size={14} />创建任务</button>
          <Switch checked={!off} disabled={!pbModule?.enabled} label={"启用模板 " + pb.title} onchange={(v) => togglePlaybook(pb.id, v)} />
        </Setting>
      {:else}
        <Setting title="没有已注册的模板" description="启用内置任务模板后，这里会列出可用的模板。" nested />
      {/each}
      {#if pluginTemplates.length}
        <Setting title="扩展插件提供的模板" description="随插件一起开关，在“系统 › 扩展插件”里管理。" />
        {#each pluginTemplates as pb (pb.id)}
          <Setting title={pb.title} description={pb.description} nested>
            {#snippet heading()}
              {pb.title}<Badge mono>{pb.id}</Badge><Badge outline title="由扩展插件提供"><Icon name="box" size={12} />{pb.plugin}</Badge>
              {#if pb.ready}<Badge tone="ok" dot>可以创建</Badge>{:else}<Badge tone="warn" dot>缺少凭据</Badge>{/if}
            {/snippet}
            {#snippet extra()}
              {#if !pb.ready}{#each pb.missing as m (m)}<span class="setting-desc warn-fg">{m}</span>{/each}{/if}
            {/snippet}
            <button class="btn sm" type="button" onclick={() => (creating = pb)}><Icon name="plus" size={14} />创建任务</button>
            <span class="switch-slot" aria-hidden="true"></span>
          </Setting>
        {/each}
      {/if}
    </div>
  {/if}
</div>

{#if preview}<PreviewDrawer job={preview} onclose={() => (preview = null)} />{/if}
{#if creating}<TemplateDrawer template={creating} {chats} onclose={() => (creating = null)} oncreated={() => { creating = null; setTab("jobs"); load(); }} />{/if}
{#if historyJob}<HistoryDrawer job={historyJob} onclose={() => (historyJob = null)} />{/if}
