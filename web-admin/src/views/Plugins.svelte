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
  import { api, ApiError, enc, errorText } from "../lib/api";
  import { datetime, relative } from "../lib/format";
  import type { Chat, Job, Playbook, PluginRisk, PluginState, PluginView } from "../lib/types";
  import { confirmAction, toast } from "../lib/ui.svelte";
  import PluginConfigDrawer from "./plugins/PluginConfigDrawer.svelte";

  type Group = "core" | "extension";
  type Tone = "ok" | "warn" | "danger" | "neutral" | "accent";

  const GROUPS: Array<{ id: Group; title: string; description: string }> = [
    { id: "core", title: "核心插件", description: "机器人自身的运行部件：Telegram 消息通道与这个管理后台。核心不内置任何功能插件。" },
    { id: "extension", title: "扩展插件", description: "基于 @tgseek/sdk 编译进来的功能插件，可提供工具、任务模板和后台循环。" },
  ];

  /** The seven Cordis lifecycle states. `busy` ones are in transit and get polled. */
  const STATES: Record<PluginState, { tone: Tone; label: string; dot: string; title: string; busy?: boolean }> = {
    registered: { tone: "neutral", label: "已登记", dot: "off", title: "已编译进程序，还没有挂载过" },
    mounting: { tone: "accent", label: "挂载中", dot: "warn", title: "正在启动，等待依赖的服务就绪", busy: true },
    active: { tone: "ok", label: "运行中", dot: "ok", title: "已挂载，工具、模板和后台循环都已注册" },
    reloading: { tone: "accent", label: "重载中", dot: "warn", title: "正在卸载并用最新配置重新挂载", busy: true },
    draining: { tone: "warn", label: "排空中", dot: "warn", title: "不再接收新调用，等待进行中的工作结束", busy: true },
    disabled: { tone: "neutral", label: "已停用", dot: "off", title: "已完整卸载" },
    error: { tone: "danger", label: "错误", dot: "danger", title: "上次挂载失败" },
  };
  const RISKS: Record<PluginRisk, { tone: Tone; label: string; title: string }> = {
    safe: { tone: "ok", label: "安全", title: "插件声明的风险等级：常规能力" },
    elevated: { tone: "warn", label: "高权限", title: "插件声明的风险等级：会访问外部网络、使用凭据等更高权限的能力" },
    dangerous: { tone: "danger", label: "危险", title: "插件声明的风险等级：默认禁止启用，启用后它的工具只有主人在私聊里可以使用" },
  };
  const BLOCKED: Record<string, string> = {
    dangerous_plugins_disabled: "危险插件默认禁止启用。确认风险后，在 .env 里设置 TGSEEK_ALLOW_DANGEROUS_PLUGINS=true 并重启服务，才能打开它。",
  };
  /** Tested examples shipped in the repository; none is compiled in by default. */
  const EXAMPLES: Array<{ id: string; risk: PluginRisk; text: string }> = [
    { id: "github-watch", risk: "elevated", text: "GitHub 每日情报与安全巡检模板" },
    { id: "http-json-watch", risk: "elevated", text: "监控任意 JSON 接口变化的模板" },
    { id: "chat-notes", risk: "safe", text: "群笔记：按会话记下和查看简短笔记" },
    { id: "web-toolkit", risk: "safe", text: "JSON 字段提取与时区时间格式化工具" },
    { id: "shell-exec", risk: "dangerous", text: "运行环境诊断，仅主人私聊可用，演示危险等级的管控" },
  ];

  let plugins = $state<PluginView[] | null>(null);
  let templates = $state<Playbook[]>([]);
  let jobs = $state<Job[]>([]);
  let chats = $state<Chat[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let pending = $state<Record<string, boolean>>({});
  let reloading = $state<Record<string, boolean>>({});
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

  const groupOf = (p: PluginView): Group => (p.kind === "extension" ? "extension" : "core");
  const grouped = $derived(GROUPS.map((g) => ({ ...g, items: (plugins ?? []).filter((p) => groupOf(p) === g.id) })));

  /** Lifecycle state of a plugin; older servers without `state` fall back to the flags. */
  const lifecycle = (p: PluginView): PluginState =>
    p.state && p.state in STATES ? p.state : p.active ? "active" : p.error ? "error" : p.enabled ? "mounting" : "disabled";
  const inTransit = $derived((plugins ?? []).some((p) => STATES[lifecycle(p)].busy));

  // A plugin in transit settles on its own: keep the list fresh until it does.
  $effect(() => {
    if (!inTransit) return;
    const timer = setInterval(refreshPlugins, 1500);
    return () => clearInterval(timer);
  });

  async function refreshPlugins() {
    try {
      plugins = (await api<{ plugins: PluginView[] }>("plugins")).plugins;
    } catch { /* the next tick or a manual refresh retries */ }
  }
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
    const failed = list.filter((p) => lifecycle(p) === "error").length;
    const tools = list.reduce((n, p) => n + (p.active ? (p.contributes?.tools.length ?? 0) : 0), 0);
    const loops = list.reduce((n, p) => n + (p.active ? (p.contributes?.intervals ?? 0) : 0), 0);
    return [
      { label: "运行中插件", value: String(active), unit: "/ " + list.length, dot: failed ? "danger" : active ? "ok" : "off", sub: failed ? failed + " 个启动失败" : "热启停、热重载，无需重启服务" },
      { label: "已注册任务模板", value: String(templates.length), sub: "全部来自插件，核心不内置" },
      { label: "插件工具", value: String(tools), sub: "供模型按权限调用" },
      { label: "后台循环", value: String(loops), sub: "插件注册的定时循环" },
    ];
  });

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

  async function reloadPlugin(p: PluginView) {
    reloading[p.id] = true;
    try {
      const next = await api<PluginView>("plugins/" + enc(p.id) + "/reload", "POST");
      replacePlugin(next);
      toast("已热重载 " + p.name + (next.generation ? "，现在是第 " + next.generation + " 次挂载" : ""));
    } catch (err) {
      const disabled = err instanceof ApiError && err.data.code === "plugin_disabled";
      toast(disabled ? p.name + " 还没有启用，先打开开关再热重载。" : errorText(err), "danger");
    } finally {
      reloading[p.id] = false;
    }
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

<PageHeader title="插件与模板" description="tgseek 运行在 Cordis 微内核上：所有插件都编译进程序，可以在运行中热启停和热重载。启用插件即注册它的工具、任务模板和后台循环，停用即完整卸载。">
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

  <Section title="Cordis 插件" description="开关立即生效并在重启后保持。每个插件显示风险等级、生命周期状态和挂载次数。">
    {#if !plugins}
      <div class="card"><Empty icon="plug" title="当前运行模式不支持插件管理" /></div>
    {:else}
      {#each grouped as group (group.id)}
        <div class="card settings">
          <div class="card-band"><span class="band-title">{group.title}</span><span class="truncate">{group.description}</span></div>
          {#each group.items as p (p.id)}
            {@const state = lifecycle(p)}
            {@const st = STATES[state]}
            {@const risk = p.risk ? RISKS[p.risk] : null}
            {@const c = p.contributes}
            {@const used = jobsUsing(c?.playbooks ?? [])}
            {@const blocked = p.blockedReason ? (BLOCKED[p.blockedReason] ?? "这个插件目前不能启用（" + p.blockedReason + "）。") : ""}
            <Setting title={p.name} description={p.description ?? ""}>
              {#snippet heading()}
                <span class="dot {st.dot}" class:live={state === "active"}></span>{p.name}<Badge mono>{p.id}</Badge>
                {#if p.version}<Badge mono outline>v{p.version}</Badge>{/if}
                {#if risk}<Badge tone={risk.tone} title={risk.title}><Icon name="shield" size={12} />{risk.label} <span class="mono">{p.risk}</span></Badge>{/if}
                <Badge tone={st.tone} title={st.title + (p.stateSince ? "，自 " + datetime(p.stateSince) : "")}>
                  {#if st.busy}<span class="spin"><Icon name="loader" size={12} /></span>{/if}{st.label} <span class="mono">{state}</span>
                </Badge>
                {#if p.generation}<Badge mono outline title={"第 " + p.generation + " 次挂载，每次启用或热重载加一"}>#{p.generation}</Badge>{/if}
              {/snippet}
              {#snippet extra()}
                {#if blocked}
                  <span class="plugin-note danger"><Icon name="lock" size={14} /><span>{blocked}</span></span>
                {/if}
                {#if p.lastError}
                  <span class="plugin-note {state === 'error' ? 'danger' : 'warn'}">
                    <Icon name="alert" size={14} />
                    <span>{state === "error" ? "挂载失败" : "上次出错"}：{p.lastError.message}<span class="plugin-note-meta"><span class="mono">{p.lastError.code}</span> · {datetime(p.lastError.at)}</span></span>
                  </span>
                {:else if p.error}
                  <span class="plugin-note danger"><Icon name="alert" size={14} /><span>{p.error}</span></span>
                {/if}
                {#if p.lastMountedAt || p.lastStoppedAt}
                  <span class="setting-desc plugin-times">
                    {#if p.lastMountedAt}<span title={datetime(p.lastMountedAt)}>上次挂载 {relative(p.lastMountedAt)}</span>{/if}
                    {#if p.lastStoppedAt}<span title={datetime(p.lastStoppedAt)}>上次停止 {relative(p.lastStoppedAt)}</span>{/if}
                  </span>
                {/if}
                {#if p.active && c && (c.tools.length || c.playbooks.length || c.intervals)}
                  <span class="chips">
                    {#each c.tools as tool (tool)}<Badge outline title="工具"><Icon name="zap" size={12} />工具 <span class="mono">{tool}</span></Badge>{/each}
                    {#each c.playbooks as id (id)}<Badge outline title="任务模板"><Icon name="layers" size={12} />任务模板 <span class="mono">{id}</span></Badge>{/each}
                    {#if c.intervals}<Badge outline title="后台循环"><Icon name="refresh" size={12} />后台循环 ×{c.intervals}</Badge>{/if}
                    {#if used.length}<a class="chip-link" href="#/automation">{used.length} 个任务在用</a>{/if}
                  </span>
                {:else if !p.active && p.templateIds?.length}
                  <span class="chips">
                    {#each p.templateIds as id (id)}<Badge outline title="启用后注册的任务模板"><Icon name="layers" size={12} />提供模板 <span class="mono">{id}</span></Badge>{/each}
                    {#if jobsUsing(p.templateIds).length}<a class="chip-link" href="#/automation">{jobsUsing(p.templateIds).length} 个任务已阻塞，启用后恢复</a>{/if}
                  </span>
                {/if}
              {/snippet}
              {#if state === "active" && p.id !== "web-admin"}
                <button class="btn sm" type="button" disabled={reloading[p.id] || pending[p.id]} onclick={() => reloadPlugin(p)} title="不重启服务：卸载后用当前配置重新挂载">
                  <span class:spin={reloading[p.id]}><Icon name="refresh" size={14} /></span>热重载
                </button>
              {/if}
              {#if p.kind === "extension"}
                <button class="btn sm" type="button" onclick={() => (configuring = p)} title={p.enabled ? "修改后热重载" : "停用状态下也可修改，保存不会启用"}>配置</button>
              {/if}
              <Switch checked={p.enabled} disabled={pending[p.id] || reloading[p.id] || (p.available === false && !p.enabled)} label={(p.enabled ? "停用 " : "启用 ") + p.name} onchange={(v) => togglePlugin(p, v)} />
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
              <div class="guide-empty">
                <Empty icon="box" title="还没有编译进任何功能插件"
                  hint="核心不内置功能插件：GitHub 巡检、JSON 监控、群笔记这些都以示例插件的形式放在仓库里，由你决定把哪些编译进自己的程序。" />
                <div class="example-list">
                  {#each EXAMPLES as example (example.id)}
                    {@const tier = RISKS[example.risk]}
                    <div class="example-item">
                      <span class="mono example-id">examples/plugins/{example.id}</span>
                      <span class="grow fg-2">{example.text}</span>
                      <Badge tone={tier.tone} title={tier.title}>{tier.label} <span class="mono">{example.risk}</span></Badge>
                    </div>
                  {/each}
                </div>
                <ol class="example-steps">
                  <li>把需要的示例目录复制到 <code>plugins/</code>，例如 <code>examples/plugins/github-watch</code> 复制为 <code>plugins/github-watch</code>。</li>
                  <li>在 <code>plugins/index.ts</code> 里 import 它，并加进 <code>EXTENSION_PLUGINS</code> 列表。</li>
                  <li>运行 <code>pnpm run build</code> 重新编译并重启服务，插件就会出现在这里，可以热启停、热重载和修改配置。</li>
                </ol>
              </div>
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
          hint="核心不内置任何模板，模板全部由扩展插件提供。把 examples/plugins/ 里的 github-watch 或 http-json-watch 编译进来并在上方启用，它的模板就会注册到这里。" />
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
