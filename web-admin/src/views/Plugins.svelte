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
  import Tabs from "../components/Tabs.svelte";
  import TemplateDrawer from "../components/TemplateDrawer.svelte";
  import Checkbox from "../components/Checkbox.svelte";
  import { api, ApiError, deleteMcpServer, enc, errorText, exportBundle, listMcpServers, loadTemplates, syncMcpServer, updateMcpServer } from "../lib/api";
  import { CAPABILITY_LABELS, datetime, relative } from "../lib/format";
  import type {
    Chat, Job, MarketplaceItem, MarketplaceKind, MarketplaceResponse,
    McpServerInput, McpServerStatus, McpServerView, McpToolView, PluginState, PluginView, TemplateView,
  } from "../lib/types";
  import { confirmAction, toast } from "../lib/ui.svelte";
  import ImportBundleDrawer from "./plugins/ImportBundleDrawer.svelte";
  import InstallConfirmDrawer from "./plugins/InstallConfirmDrawer.svelte";
  import McpServerDrawer, { SANDBOX_PRESET } from "./plugins/McpServerDrawer.svelte";
  import { CATEGORIES, type Category, KIND_LABELS, matchesCategory, PLUGIN_SOURCES, RISKS, TEMPLATE_SOURCES, type Tone } from "./plugins/meta";
  import PluginConfigDrawer from "./plugins/PluginConfigDrawer.svelte";
  import SourcesDrawer from "./plugins/SourcesDrawer.svelte";
  import UninstallModal from "./plugins/UninstallModal.svelte";

  type Tab = "installed" | "store" | "templates" | "mcp";

  /** The seven Cordis lifecycle states. `busy` ones are in transit and get polled. */
  const STATES: Record<PluginState, { tone: Tone; label: string; dot: string; title: string; busy?: boolean }> = {
    registered: { tone: "neutral", label: "已登记", dot: "off", title: "已安装，还没有挂载过" },
    mounting: { tone: "accent", label: "挂载中", dot: "warn", title: "正在启动，等待依赖的服务就绪", busy: true },
    active: { tone: "ok", label: "运行中", dot: "ok", title: "已挂载，工具、模板和后台循环都已注册" },
    reloading: { tone: "accent", label: "重载中", dot: "warn", title: "正在卸载并用最新配置重新挂载", busy: true },
    draining: { tone: "warn", label: "排空中", dot: "warn", title: "不再接收新调用，等待进行中的工作结束", busy: true },
    disabled: { tone: "neutral", label: "已停用", dot: "off", title: "已完整卸载" },
    error: { tone: "danger", label: "错误", dot: "danger", title: "上次挂载失败" },
  };
  const MCP_STATUS: Record<McpServerStatus, { tone: Tone; label: string; dot: string; title: string }> = {
    connected: { tone: "ok", label: "已连接", dot: "ok", title: "工具已同步并注册" },
    idle: { tone: "neutral", label: "未同步", dot: "off", title: "已启用，还没有成功同步过工具" },
    error: { tone: "danger", label: "连接失败", dot: "danger", title: "上次连接或同步失败" },
    disabled: { tone: "neutral", label: "未启用", dot: "off", title: "已停用，工具不会注册" },
  };
  const BLOCKED: Record<string, string> = {
    dangerous_plugins_disabled: "危险插件默认禁止启用。确认风险后，在 .env 里设置 TGSEEK_ALLOW_DANGEROUS_PLUGINS=true 并重启服务，才能打开它。",
  };

  let tab = $state<Tab>("installed");
  let plugins = $state<PluginView[] | null>(null);
  let templates = $state<TemplateView[]>([]);
  let jobs = $state<Job[]>([]);
  let chats = $state<Chat[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let pending = $state<Record<string, boolean>>({});
  let reloading = $state<Record<string, boolean>>({});
  let exporting = $state<Record<string, boolean>>({});
  let configuring = $state<PluginView | null>(null);
  let creating = $state<TemplateView | null>(null);
  let importing = $state<{ kind: "auto" | MarketplaceKind } | null>(null);
  let removing = $state<{ kind: MarketplaceKind; id: string; name: string; jobs: number } | null>(null);

  // Marketplace: fetched the first time the store opens, then on demand.
  let store = $state<MarketplaceResponse | null>(null);
  let storeLoading = $state(false);
  let storeError = $state("");
  let installing = $state<MarketplaceItem | null>(null);
  let managingSources = $state(false);
  let query = $state("");
  let category = $state<Category>("all");
  const categoryOptions = Object.keys(CATEGORIES) as Category[];

  // MCP remote services: fetched the first time the tab opens.
  let mcp = $state<McpServerView[] | null>(null);
  let mcpLoading = $state(false);
  let mcpError = $state("");
  let mcpBusy = $state<Record<string, boolean>>({});
  let mcpSyncing = $state<Record<string, boolean>>({});
  let mcpExpanded = $state<Record<string, boolean>>({});
  let mcpEditing = $state<{ server: McpServerView | null; preset: McpServerInput | null } | null>(null);

  async function load() {
    try {
      const [pl, t, j, c] = await Promise.all([
        api<{ plugins: PluginView[] }>("plugins").catch(() => null),
        loadTemplates<TemplateView>(),
        api<{ jobs: Job[] }>("jobs").catch(() => ({ jobs: [] })),
        api<{ chats: Chat[] }>("chats").catch(() => ({ chats: [] })),
      ]);
      plugins = pl?.plugins ?? null;
      templates = t;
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

  async function loadStore(refresh = false) {
    storeLoading = true;
    try {
      store = await api<MarketplaceResponse>("marketplace" + (refresh ? "?refresh=1" : ""));
      storeError = "";
      if (refresh) toast("插件商店已刷新");
    } catch (err) {
      storeError = errorText(err);
    } finally {
      storeLoading = false;
    }
  }

  function openTab(next: Tab) {
    tab = next;
    if (next === "store" && !store && !storeLoading) loadStore();
    if (next === "mcp" && !mcp && !mcpLoading) loadMcp();
  }

  async function loadMcp() {
    mcpLoading = true;
    try {
      mcp = await listMcpServers();
      mcpError = "";
    } catch (err) {
      mcpError = err instanceof ApiError && err.status === 404 ? "当前版本的服务端还不支持 MCP 远程服务。" : errorText(err);
    } finally {
      mcpLoading = false;
    }
  }

  function replaceMcp(next: McpServerView) {
    const list = mcp ?? [];
    mcp = list.some((s) => s.id === next.id) ? list.map((s) => (s.id === next.id ? next : s)) : [...list, next];
  }

  function addMcp(preset: McpServerInput | null) {
    if (preset && mcp?.some((s) => s.id === preset.id)) {
      toast("已经有 ID 为 " + preset.id + " 的服务，可以直接配置它。", "info");
      return;
    }
    mcpEditing = { server: null, preset };
  }

  async function toggleMcp(server: McpServerView, enabled: boolean) {
    if (!enabled && !(await confirmAction({ title: "停用 " + server.name + "？", body: "它提供的 " + server.tools.length + " 个工具会立即注销，模型不再能调用。", confirmLabel: "停用" }))) return;
    mcpBusy[server.id] = true;
    try {
      replaceMcp(await updateMcpServer(server.id, { enabled }));
      toast(enabled ? "已启用 " + server.name : "已停用 " + server.name);
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      mcpBusy[server.id] = false;
    }
  }

  async function syncMcp(server: McpServerView) {
    mcpSyncing[server.id] = true;
    try {
      const next = await syncMcpServer(server.id);
      replaceMcp(next);
      if (next.status === "error") toast("同步失败：" + (next.lastError ?? "未知错误"), "danger");
      else toast("已同步 " + next.name + "，共 " + next.tools.length + " 个工具");
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      mcpSyncing[server.id] = false;
    }
  }

  async function removeMcp(server: McpServerView) {
    const ok = await confirmAction({
      title: "删除 " + server.name + "？",
      body: "会注销它的 " + server.tools.length + " 个工具并删除这条配置。保险箱里的凭据不会被删除。",
      confirmLabel: "删除", danger: true,
    });
    if (!ok) return;
    mcpBusy[server.id] = true;
    try {
      await deleteMcpServer(server.id);
      mcp = (mcp ?? []).filter((s) => s.id !== server.id);
      toast("已删除 " + server.name);
    } catch (err) {
      toast(errorText(err), "danger");
      mcpBusy[server.id] = false;
    }
  }

  async function allowWrite(server: McpServerView, tool: McpToolView, on: boolean) {
    const key = server.id + "/" + tool.remoteName;
    if (on && tool.destructive && !(await confirmAction({
      title: "允许调用高危工具 " + tool.remoteName + "？",
      body: "远程服务把它标记为破坏性操作（可能删除或覆盖数据）。允许后，有权限的调用者可以让模型执行它。",
      confirmLabel: "允许写入", danger: true,
    }))) return;
    const current = new Set(server.allowedWriteTools);
    if (on) current.add(tool.remoteName);
    else { current.delete(tool.remoteName); current.delete(tool.name); }
    mcpBusy[key] = true;
    try {
      replaceMcp(await updateMcpServer(server.id, { allowedWriteTools: [...current] }));
      toast((on ? "已允许 " : "已禁止 ") + tool.remoteName + " 的写入调用");
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      mcpBusy[key] = false;
    }
  }

  /** The allow-list is the source of truth; it may hold the remote or the registered name. */
  const writeAllowed = (server: McpServerView, tool: McpToolView) =>
    server.allowedWriteTools.includes(tool.remoteName) || server.allowedWriteTools.includes(tool.name);

  /** Disabled servers report `disabled` whatever the backend said last. */
  const mcpStatus = (server: McpServerView): McpServerStatus => (server.enabled ? server.status : "disabled");

  function refreshStore() {
    tab = "store";
    loadStore(true);
  }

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

  const corePlugins = $derived((plugins ?? []).filter((p) => p.kind !== "extension"));
  const extensions = $derived((plugins ?? []).filter((p) => p.kind === "extension"));
  const telegram = $derived(plugins?.find((p) => p.id === "channel-telegram") ?? null);
  const nameOf = (id: string) => plugins?.find((p) => p.id === id)?.name ?? id;
  const jobsUsing = (templateIds: string[]) => jobs.filter((j) => j.playbookId !== null && templateIds.includes(j.playbookId));
  const isStandalone = (t: TemplateView) => t.source === "declarative" || (!t.pluginId && t.source !== "plugin");

  /** Standalone templates first, then one group per providing plugin. */
  const templateGroups = $derived.by(() => {
    const standalone = templates.filter(isStandalone);
    const byPlugin = new Map<string, TemplateView[]>();
    for (const t of templates) if (!isStandalone(t)) byPlugin.set(t.pluginId, [...(byPlugin.get(t.pluginId) ?? []), t]);
    const groups = [...byPlugin].map(([pluginId, items]) => ({
      key: "plugin:" + pluginId, standalone: false, title: items[0]?.plugin || nameOf(pluginId), meta: pluginId, items,
    }));
    if (standalone.length) groups.unshift({ key: "declarative", standalone: true, title: "独立模板", meta: "/data/templates", items: standalone });
    return groups;
  });

  const sourceName = (id: string) => store?.sources.find((s) => s.id === id)?.name ?? id;
  const failedSources = $derived((store?.sources ?? []).filter((s) => s.enabled && s.error));
  const storeItems = $derived.by(() => {
    const needle = query.trim().toLowerCase();
    return (store?.items ?? []).filter((item) => matchesCategory(item, category) && (!needle
      || [item.name, item.id, item.description, item.author ?? "", item.category ?? ""].some((text) => text.toLowerCase().includes(needle))));
  });
  const updates = $derived((store?.items ?? []).filter((item) => item.updateAvailable && item.compatible).length);

  const stats = $derived.by((): StatItem[] => {
    const list = plugins ?? [];
    const active = list.filter((p) => p.active).length;
    const failed = list.filter((p) => lifecycle(p) === "error").length;
    const tools = list.reduce((n, p) => n + (p.active ? (p.contributes?.tools.length ?? 0) : 0), 0);
    const loops = list.reduce((n, p) => n + (p.active ? (p.contributes?.intervals ?? 0) : 0), 0);
    return [
      { label: "运行中插件", value: String(active), unit: "/ " + list.length, dot: failed ? "danger" : active ? "ok" : "off", sub: failed ? failed + " 个启动失败" : "热启停、热重载，无需重启容器" },
      { label: "已注册任务模板", value: String(templates.length), sub: "来自插件和独立模板" },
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

  async function exportItem(kind: MarketplaceKind, id: string) {
    const key = kind + ":" + id;
    exporting[key] = true;
    try {
      await exportBundle(kind, id);
      toast("已导出 " + id + " 的 JSON 清单");
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      exporting[key] = false;
    }
  }

  function askUninstall(p: PluginView) {
    removing = { kind: "plugin", id: p.id, name: p.name, jobs: jobsUsing(p.contributes?.playbooks ?? p.templateIds ?? []).length };
  }

  function askDeleteTemplate(t: TemplateView) {
    removing = { kind: "template", id: t.id, name: t.title, jobs: jobsUsing([t.id]).length };
  }

  function afterChange() {
    load();
    if (store) loadStore();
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

<PageHeader title="插件与模板" description="从插件商店一键安装，或导入 JSON 清单。插件和模板保存在数据卷 /data 里，可以在运行中热启停、热重载，无需重新编译或重启容器。">
  {#snippet actions()}
    <button class="btn" type="button" onclick={() => (importing = { kind: "auto" })}><Icon name="upload" size={14} />导入 JSON</button>
    <button class="btn" type="button" disabled={storeLoading} onclick={refreshStore}>
      <span class:spin={storeLoading}><Icon name="refresh" size={14} /></span>刷新商店
    </button>
  {/snippet}
</PageHeader>

{#if error}<Notice tone="danger">{error}</Notice>{/if}

{#if !loaded}
  <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
{:else}
  {#if plugins}
    <div class="card"><Stats items={stats} compact /></div>
  {/if}

  <div class="hub-tabs">
    <Tabs label="插件与模板" value={tab} onchange={openTab} options={[
      { value: "installed", label: "已安装插件", count: plugins ? extensions.length : undefined },
      { value: "store", label: "插件商店", count: updates || undefined },
      { value: "templates", label: "任务模板", count: templates.length },
      { value: "mcp", label: "MCP 远程服务", count: mcp ? mcp.length : undefined },
    ]} />
  </div>

  {#if tab === "installed"}
    {#if !plugins}
      <div class="card"><Empty icon="plug" title="当前运行模式不支持插件管理" /></div>
    {:else}
      <Section title="扩展插件" description="从商店安装或导入的数据卷插件，以及编译进程序的插件。开关立即生效并在重启后保持。">
        {#snippet actions()}
          <button class="btn sm" type="button" onclick={() => openTab("store")}><Icon name="store" size={14} />浏览商店</button>
        {/snippet}
        {#if extensions.length}
          <div class="card settings">
            {#each extensions as p (p.id)}
              {@render pluginRow(p)}
            {/each}
          </div>
        {:else}
          <div class="card">
            <Empty icon="box" title="还没有安装扩展插件"
              hint="核心只包含 Telegram 通道和管理后台。GitHub 安全巡检、JSON 接口监控、群笔记等功能都可以从插件商店一键安装，或者导入别人分享的 JSON 清单。安装后保存在数据卷里，升级镜像不会丢失。">
              {#snippet action()}
                <div class="row empty-actions">
                  <button class="btn primary" type="button" onclick={() => openTab("store")}><Icon name="store" size={14} />前往插件商店安装</button>
                  <button class="btn" type="button" onclick={() => (importing = { kind: "plugin" })}><Icon name="upload" size={14} />导入 JSON 文件</button>
                </div>
              {/snippet}
            </Empty>
          </div>
        {/if}
      </Section>

      <Section title="核心插件" description="机器人自身的运行部件，不能卸载。">
        <div class="card settings">
          {#each corePlugins as p (p.id)}
            {@render pluginRow(p)}
            {#if p.id === "channel-telegram"}
              <Setting title="接收新消息" description="长轮询拉取新消息。关闭后机器人不再回应。" nested>
                <Switch checked={p.config?.polling !== false} disabled={!p.enabled} label="接收新消息" onchange={(v) => setTelegram("polling", v)} />
              </Setting>
              <Setting title="定时清理与心跳" description="清理过期数据、写入心跳文件、执行周期维护。" nested>
                <Switch checked={p.config?.runner !== false} disabled={!p.enabled} label="定时清理与心跳" onchange={(v) => setTelegram("runner", v)} />
              </Setting>
            {/if}
          {:else}
            <Empty title="没有核心插件信息" />
          {/each}
        </div>
      </Section>
    {/if}
  {:else if tab === "store"}
    <Section title="插件商店" description="官方商店默认启用，也可以添加自己的 JSON 市场源。安装前会显示风险等级、出站域名、凭据需求和 SHA-256 指纹。">
      {#snippet actions()}
        <button class="btn sm" type="button" disabled={!store} onclick={() => (managingSources = true)}><Icon name="settings" size={14} />管理市场源</button>
      {/snippet}

      {#if storeError}<Notice tone="danger">{storeError}</Notice>{/if}
      {#each failedSources as source (source.id)}
        <Notice tone="warn"><span><strong>{source.name}</strong> 获取失败：{source.error}。这个源的条目暂时不可用，其它源不受影响。</span></Notice>
      {/each}

      <div class="toolbar store-toolbar">
        <div class="search grow"><Icon name="search" size={14} /><input class="input sm" type="search" placeholder="搜索名称、ID、作者或描述" bind:value={query} aria-label="搜索插件商店" /></div>
        <div class="segmented" role="group" aria-label="分类">
          {#each categoryOptions as option (option)}
            <button type="button" aria-pressed={category === option} onclick={() => (category = option)}>{CATEGORIES[option]}</button>
          {/each}
        </div>
      </div>

      {#if !store && storeLoading}
        <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
      {:else if store && !store.sources.some((s) => s.enabled)}
        <div class="card">
          <Empty icon="store" title="所有市场源都已停用" hint="在“管理市场源”里启用官方商店或添加自己的源。">
            {#snippet action()}<button class="btn" type="button" onclick={() => (managingSources = true)}>管理市场源</button>{/snippet}
          </Empty>
        </div>
      {:else if store && storeItems.length}
        <div class="store-grid">
          {#each storeItems as item (item.sourceId + "/" + item.kind + "/" + item.id)}
            {@render storeCard(item)}
          {/each}
        </div>
      {:else if store}
        <div class="card">
          <Empty icon="search" title={query || category !== "全部" ? "没有匹配的条目" : "商店里还没有条目"}
            hint={query || category !== "全部" ? "换个关键词或分类试试。" : "市场源可能还没有发布内容，稍后点“刷新商店”。"} />
        </div>
      {/if}
    </Section>
  {:else if tab === "mcp"}
    <Section title="MCP 远程服务" description="通过 MCP Streamable HTTP 接入远程工具服务。工具按权限交给模型，写入类工具需要逐个允许。">
      {#snippet actions()}
        <button class="btn sm" type="button" disabled={mcpLoading} onclick={loadMcp}><span class:spin={mcpLoading}><Icon name="refresh" size={14} /></span>刷新</button>
        <button class="btn sm" type="button" onclick={() => addMcp(SANDBOX_PRESET)}><Icon name="box" size={14} />一键预设：隔离沙箱 (tgseek-sandbox)</button>
        <button class="btn sm primary" type="button" onclick={() => addMcp(null)}><Icon name="plus" size={14} />添加 MCP 服务</button>
      {/snippet}

      {#if mcpError}<Notice tone="danger">{mcpError}</Notice>{/if}

      {#if !mcp && mcpLoading}
        <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
      {:else if mcp && mcp.length}
        <div class="mcp-list">
          {#each mcp as server (server.id)}
            {@render mcpCard(server)}
          {/each}
        </div>
      {:else if mcp}
        <div class="card">
          <Empty icon="server" title="还没有接入 MCP 远程服务"
            hint="MCP（Model Context Protocol）服务通过 Streamable HTTP 给机器人提供额外工具，例如搜索、知识库或代码执行。需要运行代码时，可以启用可选的 tgseek-sandbox 隔离容器：Python / Bash 只在这个独立容器里执行，主容器始终保持 Distroless、无 shell。">
            {#snippet action()}
              <div class="row empty-actions">
                <button class="btn primary" type="button" onclick={() => addMcp(SANDBOX_PRESET)}><Icon name="box" size={14} />一键预设：隔离沙箱</button>
                <button class="btn" type="button" onclick={() => addMcp(null)}><Icon name="plus" size={14} />添加 MCP 服务</button>
              </div>
            {/snippet}
          </Empty>
        </div>
      {/if}
    </Section>
  {:else}
    <Section title="任务模板" description="模板本身不会运行，点“创建任务”才会生成定时任务。独立模板保存在 /data/templates，可以导出和删除。">
      {#snippet actions()}
        <button class="btn sm" type="button" onclick={() => (importing = { kind: "template" })}><Icon name="upload" size={14} />导入模板 JSON</button>
      {/snippet}
      {#if templateGroups.length}
        {#each templateGroups as group (group.key)}
          {@const src = TEMPLATE_SOURCES[group.standalone ? "declarative" : "plugin"]}
          <div class="card settings">
            <div class="card-band">
              <span class="band-title"><Icon name={group.standalone ? "layers" : "plug"} size={14} />{group.title}</span>
              <span class="row"><Badge tone={src.tone} title={src.title}>{src.label}</Badge><span class="mono">{group.meta}</span></span>
            </div>
            {#each group.items as t (t.id)}
              {@render templateRow(t)}
            {/each}
          </div>
        {/each}
      {:else}
        <div class="card">
          <Empty icon="layers" title="没有可用的任务模板" hint="模板由插件提供，也可以单独导入。去插件商店安装带模板的插件，或者导入一份模板 JSON。">
            {#snippet action()}
              <div class="row empty-actions">
                <button class="btn primary" type="button" onclick={() => openTab("store")}><Icon name="store" size={14} />前往插件商店</button>
                <button class="btn" type="button" onclick={() => (importing = { kind: "template" })}><Icon name="upload" size={14} />导入模板 JSON</button>
              </div>
            {/snippet}
          </Empty>
        </div>
      {/if}
    </Section>
  {/if}
{/if}

{#snippet pluginRow(p: PluginView)}
  {@const state = lifecycle(p)}
  {@const st = STATES[state]}
  {@const risk = p.risk ? RISKS[p.risk] : null}
  {@const src = p.kind === "extension" && p.source ? PLUGIN_SOURCES[p.source] : null}
  {@const c = p.contributes}
  {@const used = jobsUsing(c?.playbooks ?? [])}
  {@const blocked = p.blockedReason ? (BLOCKED[p.blockedReason] ?? "这个插件目前不能启用（" + p.blockedReason + "）。") : ""}
  <Setting title={p.name} description={p.description ?? ""}>
    {#snippet heading()}
      <span class="dot {st.dot}" class:live={state === "active"}></span>{p.name}<Badge mono>{p.id}</Badge>
      {#if p.version}<Badge mono outline>v{p.version}</Badge>{/if}
      {#if src}<Badge tone={src.tone} title={src.title}>{src.label}</Badge>{/if}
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
    {#if p.removable}
      <button class="btn sm" type="button" disabled={exporting["plugin:" + p.id]} onclick={() => exportItem("plugin", p.id)} title="下载这个插件的 JSON 清单，可在别的实例导入">
        <Icon name="download" size={14} />导出 JSON
      </button>
      <button class="btn sm danger" type="button" disabled={pending[p.id]} onclick={() => askUninstall(p)} title="从数据卷删除这个插件">
        <Icon name="trash" size={14} />卸载删除
      </button>
    {/if}
    <Switch checked={p.enabled} disabled={pending[p.id] || reloading[p.id] || (p.available === false && !p.enabled)} label={(p.enabled ? "停用 " : "启用 ") + p.name} onchange={(v) => togglePlugin(p, v)} />
  </Setting>
{/snippet}

{#snippet templateRow(t: TemplateView)}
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
          <Badge outline title="凭据"><Icon name="lock" size={12} />{t.secrets.every((s) => s.optional) ? "凭据可选" : "需要凭据"}</Badge>
        {/if}
        {#if used.length}<a class="chip-link" href="#/automation">{used.length} 个任务在用</a>{/if}
      </span>
    {/snippet}
    {#if t.removable}
      <button class="btn sm" type="button" disabled={exporting["template:" + t.id]} onclick={() => exportItem("template", t.id)} title="下载这个模板的 JSON 清单">
        <Icon name="download" size={14} />导出 JSON
      </button>
      <button class="btn sm danger" type="button" onclick={() => askDeleteTemplate(t)} title="从数据卷删除这个模板"><Icon name="trash" size={14} />删除</button>
    {/if}
    <button class="btn sm" type="button" onclick={() => (creating = t)}><Icon name="plus" size={14} />创建任务</button>
  </Setting>
{/snippet}

{#snippet storeCard(item: MarketplaceItem)}
  {@const risk = RISKS[item.risk]}
  {@const upToDate = item.installedVersion !== null && !item.updateAvailable}
  <article class="store-card">
    <header class="store-card-head">
      <span class="store-card-icon"><Icon name={item.kind === "plugin" ? "plug" : "layers"} size={16} /></span>
      <span class="grow stack">
        <span class="store-card-title truncate">{item.name}</span>
        <span class="mono fg-3 truncate">{item.id}</span>
      </span>
    </header>
    <div class="row wrap">
      <Badge tone="accent">{KIND_LABELS[item.kind]}</Badge>
      <Badge mono outline>v{item.version}</Badge>
      <Badge tone={risk.tone} title={risk.title}><Icon name="shield" size={12} />{risk.label}</Badge>
      {#if item.category}<Badge outline>{item.category}</Badge>{/if}
    </div>
    <p class="store-card-desc">{item.description}</p>
    {#if item.requiredSecrets?.length}
      <span class="store-card-meta"><Icon name="key" size={12} />需要凭据：{item.requiredSecrets.map((s) => s.label + (s.optional ? "（可选）" : "")).join("、")}</span>
    {/if}
    <footer class="store-card-foot">
      <span class="fg-3 truncate">{item.author ? item.author + " · " : ""}{sourceName(item.sourceId)}</span>
      {#if upToDate}
        <Badge tone="ok" dot>已安装 v{item.installedVersion}</Badge>
      {:else if !item.compatible}
        <button class="btn sm" type="button" disabled title={"需要核心 ≥ v" + (item.minCoreVersion ?? "?") + "，请先升级 tgseek 镜像"}>需要核心 ≥ v{item.minCoreVersion ?? "?"}</button>
      {:else if item.updateAvailable}
        <button class="btn sm primary" type="button" onclick={() => (installing = item)} title={"当前已安装 v" + item.installedVersion}>升级到 v{item.version}</button>
      {:else}
        <button class="btn sm primary" type="button" onclick={() => (installing = item)}><Icon name="download" size={14} />安装</button>
      {/if}
    </footer>
  </article>
{/snippet}

{#snippet mcpCard(server: McpServerView)}
  {@const status = mcpStatus(server)}
  {@const st = MCP_STATUS[status]}
  {@const expanded = mcpExpanded[server.id] ?? false}
  {@const writable = server.tools.filter((t) => !t.readOnly).length}
  <div class="card mcp-card">
    <Setting title={server.name} description="">
      {#snippet heading()}
        <span class="dot {st.dot}" class:live={status === "connected"}></span>{server.name}<Badge mono>{server.id}</Badge>
        <Badge tone={st.tone} title={st.title}>{st.label}</Badge>
        {#if server.allowPrivateNetwork}<Badge tone="accent" title="允许连接 Docker 内网地址"><Icon name="box" size={12} />内网沙箱</Badge>{/if}
        {#if server.ownerDmOnly}<Badge outline title="只有主人在私聊里可以调用"><Icon name="lock" size={12} />仅主人私聊</Badge>{/if}
      {/snippet}
      {#snippet extra()}
        <span class="setting-desc mono mcp-url">{server.url}</span>
        <span class="mcp-meta">
          <span><Icon name="key" size={12} />{server.secretName ? "凭据 " + server.secretName : "不使用凭据"}</span>
          <span title="调用者需要的权限"><Icon name="shield" size={12} />{server.capabilities.map((c) => CAPABILITY_LABELS[c] ?? c).join("、") || "无"}</span>
          <span><Icon name="clock" size={12} />超时 {Math.round(server.timeoutMs / 1000)} 秒</span>
          {#if server.lastSyncAt}<span title={datetime(server.lastSyncAt)}>上次同步 {relative(server.lastSyncAt)}</span>{/if}
        </span>
        {#if status === "error" && server.lastError}
          <span class="plugin-note danger"><Icon name="alert" size={14} /><span>连接失败：{server.lastError}</span></span>
        {/if}
      {/snippet}
      <button class="btn sm" type="button" disabled={!server.enabled || mcpSyncing[server.id] || mcpBusy[server.id]} onclick={() => syncMcp(server)} title={server.enabled ? "重新连接并拉取工具列表" : "先启用再同步"}>
        <span class:spin={mcpSyncing[server.id]}><Icon name="refresh" size={14} /></span>同步工具
      </button>
      <button class="btn sm" type="button" disabled={mcpBusy[server.id]} onclick={() => (mcpEditing = { server, preset: null })}>配置</button>
      <button class="btn sm danger" type="button" disabled={mcpBusy[server.id]} onclick={() => removeMcp(server)}><Icon name="trash" size={14} />删除</button>
      <Switch checked={server.enabled} disabled={mcpBusy[server.id]} label={(server.enabled ? "停用 " : "启用 ") + server.name} onchange={(v) => toggleMcp(server, v)} />
    </Setting>
    <button class="mcp-tools-toggle" type="button" aria-expanded={expanded} aria-controls={"mcp-tools-" + server.id}
      onclick={() => (mcpExpanded[server.id] = !expanded)}>
      <span class="chev"><Icon name="chevron" size={14} /></span>
      工具列表 · {server.tools.length} 个{writable ? "，其中 " + writable + " 个可写入" : ""}
    </button>
    {#if expanded}
      <div class="mcp-tools" id={"mcp-tools-" + server.id}>
        {#each server.tools as tool (tool.remoteName)}
          {@const key = server.id + "/" + tool.remoteName}
          <div class="mcp-tool">
            <span class="mcp-tool-text">
              <span class="mcp-tool-name">
                <span class="mono">{tool.remoteName}</span><Icon name="arrow-right" size={12} /><span class="mono fg-3">{tool.name}</span>
                {#if tool.readOnly}<Badge tone="ok">只读</Badge>
                {:else if tool.destructive}<Badge tone="danger" title="远程服务标记为破坏性操作">高危</Badge>
                {:else}<Badge tone="warn">写入</Badge>{/if}
                {#if !tool.registered}<Badge outline title="当前没有注册给模型">未注册</Badge>{/if}
              </span>
              {#if tool.description}<span class="mcp-tool-desc">{tool.description}</span>{/if}
            </span>
            {#if !tool.readOnly}
              <Checkbox checked={writeAllowed(server, tool)} disabled={mcpBusy[key]}
                label="允许写入调用" onchange={(on) => allowWrite(server, tool, on)} />
            {/if}
          </div>
        {:else}
          <div class="mcp-tools-empty">{server.enabled ? "还没有同步到工具。点“同步工具”重新拉取。" : "服务已停用。启用后会自动同步工具。"}</div>
        {/each}
      </div>
    {/if}
  </div>
{/snippet}

{#if mcpEditing}
  <McpServerDrawer server={mcpEditing.server} preset={mcpEditing.preset} onclose={() => (mcpEditing = null)}
    onsaved={(next) => { mcpEditing = null; replaceMcp(next); mcpExpanded[next.id] = true; }} />
{/if}
{#if configuring}
  <PluginConfigDrawer plugin={configuring} onclose={() => (configuring = null)} onsaved={(next) => { configuring = null; replacePlugin(next); load(); }} />
{/if}
{#if creating}
  <TemplateDrawer template={creating} {chats} onclose={() => (creating = null)} onsaved={() => { creating = null; load(); }} />
{/if}
{#if importing}
  <ImportBundleDrawer kind={importing.kind} onclose={() => (importing = null)}
    onimported={(kind) => { importing = null; tab = kind === "plugin" ? "installed" : "templates"; afterChange(); }} />
{/if}
{#if installing}
  <InstallConfirmDrawer item={installing} sourceName={sourceName(installing.sourceId)} onclose={() => (installing = null)}
    oninstalled={() => { installing = null; afterChange(); }} />
{/if}
{#if managingSources && store}
  <SourcesDrawer sources={store.sources} onclose={() => (managingSources = false)}
    onchange={(sources) => { if (store) store = { ...store, sources }; loadStore(); }} />
{/if}
{#if removing}
  <UninstallModal kind={removing.kind} id={removing.id} name={removing.name} jobsUsing={removing.jobs}
    onclose={() => (removing = null)} ondone={() => { removing = null; afterChange(); }} />
{/if}
