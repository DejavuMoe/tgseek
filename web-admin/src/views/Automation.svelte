<script lang="ts">
  import Empty from "../components/Empty.svelte";
  import Icon from "../components/Icon.svelte";
  import Segmented from "../components/Segmented.svelte";
  import Switch from "../components/Switch.svelte";
  import { api, enc, errorText } from "../lib/api";
  import { datetime, JOB_KIND_LABELS, relative } from "../lib/format";
  import type { Chat, Job, Playbook, PluginView } from "../lib/types";
  import { toast } from "../lib/ui.svelte";
  import HistoryDrawer from "./automation/HistoryDrawer.svelte";
  import PreviewDrawer from "./automation/PreviewDrawer.svelte";

  let tab = $state<"jobs" | "templates">(location.hash.includes("templates") ? "templates" : "jobs");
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

  function setTab(next: "jobs" | "templates") {
    tab = next;
    window.history.replaceState(null, "", next === "templates" ? "#/automation/templates" : "#/automation");
  }

  const chatName = (id: number) => chats.find((c) => c.chatId === id)?.title || String(id);

  async function toggleJob(job: Job, enabled: boolean) {
    try {
      await api("jobs/" + enc(job.id) + "/toggle", "POST", { enabled });
      job.enabled = enabled;
      toast((enabled ? "已启用：" : "已暂停：") + job.title);
      load();
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }

  async function runJob(job: Job) {
    running[job.id] = true;
    try {
      await api("jobs/" + enc(job.id) + "/run", "POST");
      toast("已开始运行：" + job.title);
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      running[job.id] = false;
    }
  }

  const disabled = $derived(new Set(pbModule?.config?.disabled ?? []));

  async function toggleModule(enabled: boolean) {
    try {
      pbModule = await api<PluginView>("plugins/playbooks-builtin/toggle", "POST", { enabled });
      toast(enabled ? "任务模板模块已启用" : "任务模板模块已关闭");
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

<header class="page-head">
  <div>
    <h1>自动化</h1>
    <p>定时任务与只读巡检模板。任务可以在 Telegram 中用自然语言创建。</p>
  </div>
  <Segmented label="视图" value={tab} onchange={setTab} options={[{ value: "jobs", label: "定时任务" }, { value: "templates", label: "任务模板" }]} />
</header>

{#if error}<div class="notice danger"><Icon name="alert" /><span>{error}</span></div>{/if}

{#if !loaded}
  <div class="loading">正在加载…</div>
{:else if tab === "jobs"}
  <div class="panel table-wrap">
    <table class="table">
      <thead>
        <tr><th>任务</th><th>目标会话</th><th>周期</th><th>下次运行</th><th>启用</th><th class="right">操作</th></tr>
      </thead>
      <tbody>
        {#each jobs as job (job.id)}
          <tr>
            <td>
              <div class="cell-main">
                <span>{job.title}</span>
                <span class="cell-sub">
                  {JOB_KIND_LABELS[job.jobKind] ?? job.jobKind}{#if job.playbookId}<span class="sep">·</span><span class="mono">{job.playbookId}</span>{/if}
                  {#if job.lastError}<span class="sep">·</span><span class="danger-text" title={job.lastError}><span class="dot danger"></span> 上次失败</span>{/if}
                </span>
              </div>
            </td>
            <td class="secondary"><span class="truncate job-chat" title={String(job.targetChatId)}>{chatName(job.targetChatId)}</span></td>
            <td class="mono nowrap">{job.cronExpr ?? (job.runAt ? "单次" : "—")}</td>
            <td class="nowrap secondary">
              {#if job.enabled && job.nextRunAt}<span title={datetime(job.nextRunAt)}>{relative(job.nextRunAt)}</span>
              {:else if !job.enabled}<span class="muted">已暂停</span>{:else}<span class="muted">—</span>{/if}
            </td>
            <td><Switch checked={job.enabled} label={"启用 " + job.title} onchange={(v) => toggleJob(job, v)} /></td>
            <td>
              <div class="actions">
                <button class="link" type="button" disabled={!job.enabled || running[job.id]} onclick={() => runJob(job)}>立即运行</button>
                {#if job.playbookId}<button class="link" type="button" onclick={() => (preview = job)}>试跑预览</button>{/if}
                <button class="link" type="button" onclick={() => (historyJob = job)}>记录与状态</button>
              </div>
            </td>
          </tr>
        {:else}
          <tr><td colspan="6"><Empty title="还没有定时任务" hint="在 Telegram 里对机器人说“每天早上 9 点巡检 GitHub 安全告警”即可创建。" /></td></tr>
        {/each}
      </tbody>
    </table>
  </div>
{:else}
  <div class="panel rows">
    <div class="row">
      <div class="row-text">
        <span class="row-title"><span class="dot {pbModule?.active ? 'ok' : 'off'}"></span>内置任务模板模块 <span class="muted mono small">playbooks-builtin</span></span>
        <span class="row-desc">关闭后所有内置模板不再注册，使用它们的任务会跳过运行。</span>
      </div>
      {#if pbModule}<Switch checked={pbModule.enabled} label="内置任务模板模块" onchange={toggleModule} />
      {:else}<span class="muted small">{pluginsAvailable ? "未加载" : "当前运行模式不可用"}</span>{/if}
    </div>
    {#each playbooks as pb (pb.id)}
      <div class="row sub">
        <div class="row-text">
          <span class="row-title">{pb.title} <span class="muted mono small">{pb.id}</span></span>
          <span class="row-desc">{pb.description}</span>
        </div>
        <Switch checked={!disabled.has(pb.id)} disabled={!pbModule?.enabled} label={"启用模板 " + pb.title} onchange={(v) => togglePlaybook(pb.id, v)} />
      </div>
    {:else}
      <div class="row"><span class="muted">没有已注册的任务模板。</span></div>
    {/each}
  </div>
{/if}

{#if preview}<PreviewDrawer job={preview} onclose={() => (preview = null)} />{/if}
{#if historyJob}<HistoryDrawer job={historyJob} onclose={() => (historyJob = null)} />{/if}
