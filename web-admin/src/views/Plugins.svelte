<script lang="ts">
  import Badge from "../components/Badge.svelte";
  import Empty from "../components/Empty.svelte";
  import Icon from "../components/Icon.svelte";
  import Notice from "../components/Notice.svelte";
  import PageHeader from "../components/PageHeader.svelte";
  import Section from "../components/Section.svelte";
  import Setting from "../components/Setting.svelte";
  import Stats, { type StatItem } from "../components/Stats.svelte";
  import Switch from "../components/Switch.svelte";
  import TemplateDrawer from "../components/TemplateDrawer.svelte";
  import { api, enc, errorText } from "../lib/api";
  import type { Chat, Job, Playbook, PluginView } from "../lib/types";
  import { confirmAction, toast } from "../lib/ui.svelte";
  import PluginConfigDrawer from "./plugins/PluginConfigDrawer.svelte";

  type Group = "core" | "provider" | "extension";

  /** Kernel plugins that run the bot itself; every other built-in ships task templates. */
  const CORE = new Set(["channel-telegram", "web-admin"]);
  const GROUPS: Array<{ id: Group; title: string; description: string }> = [
    { id: "core", title: "核心插件", description: "机器人自身的运行部件：Telegram 消息通道与这个管理后台。" },
    { id: "provider", title: "内置分发插件", description: "随程序分发的任务模板提供者。启用即注册模板，停用即卸载，用它创建的任务会暂时阻塞。" },
    { id: "extension", title: "扩展插件", description: "基于 @tgseek/sdk 编译进来的扩展，默认关闭。可提供工具、任务模板和后台循环。" },
  ];

  let plugins = $state<PluginView[] | null>(null);
  let templates = $state<Playbook[]>([]);
  let jobs = $state<Job[]>([]);
  let chats = $state<Chat[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let pending = $state<Record<string, boolean>>({});
  let configuring = $state<PluginView | null>(null);
  let creating = $state<Playbook | null>(null);

  async function load() {
    try {
      const [pl, p, j, c] = await Promise.all([
        api<{ plugins: PluginView[] }>("plugins").catch(() => null),
        api<{ playbooks: Playbook[] }>("playbooks"),
        api<{ jobs: Job[] }>("jobs").catch(() => ({ jobs: [] })),
        api<{ chats: Chat[] }>("chats").catch(() => ({ chats: [] })),
      ]);
      plugins = pl?.plugins ?? null;
      templates = p.playbooks;
      jobs = j.jobs;
      chats = c.chats;
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  load();

  const groupOf = (p: PluginView): Group => (p.kind === "extension" ? "extension" : CORE.has(p.id) ? "core" : "provider");
  const grouped = $derived(GROUPS.map((g) => ({ ...g, items: (plugins ?? []).filter((p) => groupOf(p) === g.id) })));
  const telegram = $derived(plugins?.find((p) => p.id === "channel-telegram") ?? null);
  const nameOf = (id: string) => plugins?.find((p) => p.id === id)?.name ?? id;
  const jobsUsing = (templateIds: string[]) => jobs.filter((j) => j.playbookId !== null && templateIds.includes(j.playbookId));

  const templateGroups = $derived.by(() => {
    const byPlugin = new Map<string, Playbook[]>();
    for (const t of templates) byPlugin.set(t.pluginId, [...(byPlugin.get(t.pluginId) ?? []), t]);
    return [...byPlugin].map(([pluginId, items]) => ({ pluginId, name: items[0]?.plugin ?? nameOf(pluginId), items }));
  });

  const stats = $derived.by((): StatItem[] => {
    const list = plugins ?? [];
    const active = list.filter((p) => p.active).length;
    const failed = list.filter((p) => p.error).length;
    const tools = list.reduce((n, p) => n + (p.active ? (p.contributes?.tools.length ?? 0) : 0), 0);
    const loops = list.reduce((n, p) => n + (p.active ? (p.contributes?.intervals ?? 0) : 0), 0);
    return [
      { label: "运行中插件", value: String(active), unit: "/ " + list.length, dot: failed ? "danger" : active ? "ok" : "off", sub: failed ? failed + " 个启动失败" : "热启停，无需重启服务" },
      { label: "已注册任务模板", value: String(templates.length), sub: "全部来自插件，核心不内置" },
      { label: "插件工具", value: String(tools), sub: "供模型按权限调用" },
      { label: "后台循环", value: String(loops), sub: "插件注册的定时循环" },
    ];
  });

  function stateOf(p: PluginView): { tone: "ok" | "warn" | "danger" | "neutral"; label: string; dot: string } {
    if (p.active) return { tone: "ok", label: "运行中", dot: "ok" };
    if (p.error) return { tone: "danger", label: "错误", dot: "danger" };
    if (p.enabled) return { tone: "warn", label: "等待依赖", dot: "warn" };
    return { tone: "neutral", label: "已停用", dot: "off" };
  }

  function replacePlugin(next: PluginView) {
    if (plugins) plugins = plugins.map((p) => (p.id === next.id ? next : p));
  }

  async function togglePlugin(p: PluginView, enabled: boolean) {
    if (p.id === "web-admin" && !enabled) return disableAdmin();
    if (!enabled) {
      const affected = jobsUsing(p.contributes?.playbooks ?? []).filter((j) => j.enabled);
      const body = affected.length
        ? affected.length + " 个任务会显示为“已阻塞”并停止调度。重新启用后自动恢复调度，历史记录和状态基线不受影响。"
        : p.id === "channel-telegram"
          ? "机器人会停止接收消息，也不再执行定时清理与心跳。"
          : "插件注册的工具、任务模板和后台循环会被立即卸载。";
      if (!(await confirmAction({ title: "停用 " + p.name + "？", body, confirmLabel: "停用" }))) return;
    }
    pending[p.id] = true;
    try {
      replacePlugin(await api<PluginView>("plugins/" + enc(p.id) + "/toggle", "POST", { enabled }));
      toast(enabled ? "已热加载 " + p.name : "已卸载 " + p.name);
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      pending[p.id] = false;
    }
    // Registrations changed: templates, contributions and blocked jobs follow the plugin.
    load();
  }

  async function setTelegram(key: "polling" | "runner", value: boolean) {
    if (!telegram) return;
    const config = { polling: telegram.config?.polling !== false, runner: telegram.config?.runner !== false, [key]: value };
    try {
      replacePlugin(await api<PluginView>("plugins/channel-telegram/config", "PUT", { config }));
      toast("已保存");
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }

  async function disableAdmin() {
    const ok = await confirmAction({
      title: "关闭管理后台？",
      body: "这个页面会立即断开。之后要在 Telegram 里或重启服务才能重新开启。",
      confirmLabel: "关闭管理后台", danger: true,
    });
    if (!ok) return;
    try {
      await api("plugins/web-admin/toggle", "POST", { enabled: false, confirmSelfDisable: true });
    } catch { /* connection drops by design */ }
    toast("管理后台已关闭", "info");
  }
</script>

<PageHeader title="插件与模板" description="tgseek 运行在 Cordis 微内核上：所有插件都编译进程序，可以在运行中热启停。启用插件即注册它的工具、任务模板和后台循环，停用即完整卸载。">
  {#snippet actions()}
    <button class="btn icon" type="button" onclick={load} title="刷新" aria-label="刷新"><Icon name="refresh" size={15} /></button>
  {/snippet}
</PageHeader>

{#if error}<Notice tone="danger">{error}</Notice>{/if}

{#if !loaded}
  <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
{:else}
  {#if plugins}
    <div class="card"><Stats items={stats} compact /></div>
  {/if}

  <Section title="Cordis 插件" description="开关立即生效并在重启后保持。停用中的插件也可以先修改配置。">
    {#if !plugins}
      <div class="card"><Empty icon="plug" title="当前运行模式不支持插件管理" /></div>
    {:else}
      {#each grouped as group (group.id)}
        <div class="card settings">
          <div class="card-band"><span class="band-title">{group.title}</span><span class="truncate">{group.description}</span></div>
          {#each group.items as p (p.id)}
            {@const st = stateOf(p)}
            {@const c = p.contributes}
            {@const used = jobsUsing(c?.playbooks ?? [])}
            <Setting title={p.name} description={p.description ?? ""}>
              {#snippet heading()}
                <span class="dot {st.dot}"></span>{p.name}<Badge mono>{p.id}</Badge>
                {#if p.version}<Badge mono outline>v{p.version}</Badge>{/if}
                <Badge tone={st.tone}>{st.label}</Badge>
              {/snippet}
              {#snippet extra()}
                {#if p.error}<span class="setting-desc danger-fg">{p.error}</span>{/if}
                {#if p.active && c && (c.tools.length || c.playbooks.length || c.intervals)}
                  <span class="chips">
                    {#each c.tools as tool (tool)}<Badge outline title="工具"><Icon name="zap" size={12} />工具 <span class="mono">{tool}</span></Badge>{/each}
                    {#each c.playbooks as id (id)}<Badge outline title="任务模板"><Icon name="layers" size={12} />任务模板 <span class="mono">{id}</span></Badge>{/each}
                    {#if c.intervals}<Badge outline title="后台循环"><Icon name="refresh" size={12} />后台循环 ×{c.intervals}</Badge>{/if}
                    {#if used.length}<a class="chip-link" href="#/automation">{used.length} 个任务在用</a>{/if}
                  </span>
                {:else if group.id === "provider" && !p.enabled}
                  <span class="setting-desc">已停用：模板已卸载，用它创建的任务处于“已阻塞”，重新启用后自动恢复。</span>
                {/if}
              {/snippet}
              {#if p.kind === "extension"}
                <button class="btn sm" type="button" onclick={() => (configuring = p)} title={p.enabled ? "修改后热重载" : "停用状态下也可修改，保存不会启用"}>配置</button>
              {/if}
              <Switch checked={p.enabled} disabled={pending[p.id]} label={(p.enabled ? "停用 " : "启用 ") + p.name} onchange={(v) => togglePlugin(p, v)} />
            </Setting>
            {#if p.id === "channel-telegram"}
              <Setting title="接收新消息" description="长轮询拉取新消息。关闭后机器人不再回应。" nested>
                <Switch checked={p.config?.polling !== false} disabled={!p.enabled} label="接收新消息" onchange={(v) => setTelegram("polling", v)} />
              </Setting>
              <Setting title="定时清理与心跳" description="清理过期数据、写入心跳文件、执行周期维护。" nested>
                <Switch checked={p.config?.runner !== false} disabled={!p.enabled} label="定时清理与心跳" onchange={(v) => setTelegram("runner", v)} />
              </Setting>
            {/if}
          {:else}
            {#if group.id === "extension"}
              <Empty icon="box" title="还没有扩展插件" hint="把插件放进 plugins/ 目录并在 plugins/index.ts 里登记，重新编译后会出现在这里。" />
            {:else}
              <Empty title="这一组没有插件" />
            {/if}
          {/each}
        </div>
      {/each}
    {/if}
  </Section>

  <Section title="可用任务模板" description="当前已注册的模板。模板本身不会运行，点“创建任务”才会生成定时任务。">
    {#if templateGroups.length}
      {#each templateGroups as group (group.pluginId)}
        <div class="card settings">
          <div class="card-band">
            <span class="band-title"><Icon name="plug" size={14} />{group.name}</span>
            <span class="mono">{group.pluginId}</span>
          </div>
          {#each group.items as t (t.id)}
            {@const used = jobsUsing([t.id])}
            <Setting title={t.title} description={t.description}>
              {#snippet heading()}
                {t.title}<Badge mono>{t.id}</Badge>
                {#if t.ready}<Badge tone="ok" dot>可以创建</Badge>{:else}<Badge tone="warn" dot>缺少凭据</Badge>{/if}
              {/snippet}
              {#snippet extra()}
                {#if !t.ready}{#each t.missing as m (m)}<span class="setting-desc warn-fg">{m}</span>{/each}{/if}
                <span class="chips">
                  <Badge outline title="默认执行时间"><Icon name="clock" size={12} /><span class="mono">{t.defaultCron}</span></Badge>
                  {#if t.secrets.length}
                    <Badge outline title="凭据">
                      <Icon name="lock" size={12} />{t.secrets.every((s) => s.optional) ? "凭据可选" : "需要凭据"}
                    </Badge>
                  {/if}
                  {#if used.length}<a class="chip-link" href="#/automation">{used.length} 个任务在用</a>{/if}
                </span>
              {/snippet}
              <button class="btn sm" type="button" onclick={() => (creating = t)}><Icon name="plus" size={14} />创建任务</button>
            </Setting>
          {/each}
        </div>
      {/each}
    {:else}
      <div class="card">
        <Empty icon="layers" title="没有可用的任务模板"
          hint="核心不内置任何硬编码模板，模板全部由插件提供。在上方启用一个模板插件（例如 GitHub 每日情报与安全巡检），它的模板会被动态注册到这里。" />
      </div>
    {/if}
  </Section>
{/if}

{#if configuring}
  <PluginConfigDrawer plugin={configuring} onclose={() => (configuring = null)} onsaved={(next) => { configuring = null; replacePlugin(next); load(); }} />
{/if}
{#if creating}
  <TemplateDrawer template={creating} {chats} onclose={() => (creating = null)} onsaved={() => { creating = null; load(); }} />
{/if}
