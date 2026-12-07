<script lang="ts">
  import Badge from "../components/Badge.svelte";
  import Empty from "../components/Empty.svelte";
  import Icon from "../components/Icon.svelte";
  import Notice from "../components/Notice.svelte";
  import PageHeader from "../components/PageHeader.svelte";
  import Section from "../components/Section.svelte";
  import Setting from "../components/Setting.svelte";
  import Switch from "../components/Switch.svelte";
  import { api, enc, errorText } from "../lib/api";
  import { datetime } from "../lib/format";
  import type { Playbook, PluginView, Secret } from "../lib/types";
  import { confirmAction, toast } from "../lib/ui.svelte";
  import PluginConfigDrawer from "./system/PluginConfigDrawer.svelte";
  import SecretDrawer from "./system/SecretDrawer.svelte";

  let configured = $state(true);
  let secrets = $state<Secret[]>([]);
  let playbooks = $state<Playbook[]>([]);
  let plugins = $state<PluginView[] | null>(null);
  let loaded = $state(false);
  let error = $state("");
  let editing = $state<{ secret: Secret | null } | null>(null);
  let configuring = $state<PluginView | null>(null);

  async function load() {
    try {
      const [s, p, pl] = await Promise.all([
        api<{ configured: boolean; secrets: Secret[] }>("secrets"),
        api<{ playbooks: Playbook[] }>("playbooks"),
        api<{ plugins: PluginView[] }>("plugins").catch(() => null),
      ]);
      configured = s.configured;
      secrets = s.secrets;
      playbooks = p.playbooks;
      plugins = pl?.plugins ?? null;
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  load();

  const telegram = $derived(plugins?.find((p) => p.id === "channel-telegram") ?? null);
  const admin = $derived(plugins?.find((p) => p.id === "web-admin") ?? null);
  const extensions = $derived(plugins?.filter((p) => p.kind === "extension") ?? []);
  const pluginOf = (consumer: string) =>
    consumer.startsWith("plugin:") ? (plugins?.find((p) => "plugin:" + p.id === consumer) ?? null) : null;
  const consumerTitle = (id: string) =>
    id === "*" ? "全部模板" : (pluginOf(id)?.name ?? playbooks.find((p) => p.id === id)?.title ?? id);

  /** What a running extension adds, e.g. "工具 notes_add、notes_list，后台任务 1 个". */
  function contributionText(p: PluginView): string {
    const c = p.contributes;
    if (!p.active || !c) return "";
    const parts = [
      c.tools.length ? "工具 " + c.tools.join("、") : "",
      c.playbooks.length ? "任务模板 " + c.playbooks.join("、") : "",
      c.intervals ? "后台任务 " + c.intervals + " 个" : "",
    ];
    return parts.filter(Boolean).join("，");
  }

  async function removeSecret(secret: Secret) {
    if (!(await confirmAction({ title: "删除凭据 " + secret.name + "？", body: "用到它的任务将无法再访问对应的服务。", confirmLabel: "删除凭据", danger: true }))) return;
    try {
      await api("secrets/" + enc(secret.name), "DELETE");
      toast("已删除 " + secret.name);
      load();
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }

  function replacePlugin(next: PluginView) {
    if (plugins) plugins = plugins.map((p) => (p.id === next.id ? next : p));
  }

  async function togglePlugin(id: string, enabled: boolean) {
    try {
      replacePlugin(await api<PluginView>("plugins/" + enc(id) + "/toggle", "POST", { enabled }));
      toast(enabled ? "已开启" : "已关闭");
    } catch (err) {
      toast(errorText(err), "danger");
      load();
    }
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

<PageHeader title="系统" description="任务和插件使用的凭据、运行模块的开关，以及编译进来的扩展插件。" />

{#if error}<Notice tone="danger">{error}</Notice>{/if}

{#if !loaded}
  <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
{:else}
  <Section title="凭据保险箱" description="用 AES-256-GCM 加密保存，只能写入不能读出。明文不会出现在页面、日志或模型上下文里。">
    {#snippet actions()}
      <button class="btn primary" type="button" disabled={!configured} onclick={() => (editing = { secret: null })}><Icon name="plus" size={15} />添加凭据</button>
    {/snippet}
    {#if !configured}
      <Notice tone="warn"><span><strong>保险箱还没有启用。</strong>在 <code>.env</code> 里设置 <code>SECRET_ENCRYPTION_KEY</code> 并重启服务后，才能保存凭据。</span></Notice>
    {/if}
    <div class="card table-scroll">
      <table class="table">
        <thead><tr><th>凭据</th><th>授权给</th><th>更新时间</th><th class="right">操作</th></tr></thead>
        <tbody>
          {#each secrets as secret (secret.name)}
            <tr>
              <td>
                <div class="cell">
                  <span class="cell-title"><Icon name="lock" size={14} /><span class="mono">{secret.name}</span></span>
                  <span class="cell-sub">类型 <span class="mono">{secret.kind}</span></span>
                </div>
              </td>
              <td>
                <span class="row wrap">
                  {#each secret.allowedPlaybooks as id (id)}
                    {#if id.startsWith("plugin:")}
                      <Badge outline title={"扩展插件 " + id.slice(7)}><Icon name="box" size={12} />{consumerTitle(id)}</Badge>
                    {:else}
                      <Badge>{consumerTitle(id)}</Badge>
                    {/if}
                  {/each}
                </span>
              </td>
              <td class="tnum fg-2 nowrap">{datetime(secret.updatedAt)}</td>
              <td>
                <div class="row-actions">
                  <button class="btn ghost" type="button" disabled={!configured} onclick={() => (editing = { secret })}>替换</button>
                  <button class="btn ghost danger" type="button" disabled={!configured} onclick={() => removeSecret(secret)}>删除</button>
                </div>
              </td>
            </tr>
          {:else}
            <tr>
              <td class="empty-cell" colspan="4">
                <Empty icon="lock" title="还没有凭据" hint="例如 GitHub 只读 Token。保存后，只有授权的任务模板和插件在运行时能读取它。">
                  {#snippet action()}
                    {#if configured}<button class="btn" type="button" onclick={() => (editing = { secret: null })}><Icon name="plus" size={14} />添加凭据</button>{/if}
                  {/snippet}
                </Empty>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </Section>

  <Section title="运行模块" description="修改立即生效，重启后保持。">
    {#if !plugins}
      <div class="card"><Empty title="当前运行模式不支持模块管理" /></div>
    {:else}
      <div class="card settings">
        {#if telegram}
          <Setting title="Telegram 消息接收" description={telegram.error ?? "连接 Telegram Bot API，收发消息并执行后台维护。"}>
            {#snippet heading()}<span class="dot {telegram.active ? 'ok' : 'off'}"></span>Telegram 消息接收<Badge mono>channel-telegram</Badge>{/snippet}
            <Switch checked={telegram.enabled} label="Telegram 消息接收" onchange={(v) => togglePlugin("channel-telegram", v)} />
          </Setting>
          <Setting title="接收新消息" description="长轮询拉取新消息。关闭后机器人不再回应。" nested>
            <Switch checked={telegram.config?.polling !== false} disabled={!telegram.enabled} label="接收新消息" onchange={(v) => setTelegram("polling", v)} />
          </Setting>
          <Setting title="定时清理与心跳" description="清理过期数据、写入心跳文件、执行周期维护。" nested>
            <Switch checked={telegram.config?.runner !== false} disabled={!telegram.enabled} label="定时清理与心跳" onchange={(v) => setTelegram("runner", v)} />
          </Setting>
        {/if}
        {#if admin}
          <Setting title="管理后台" description="关闭后这个页面会立即断开。">
            {#snippet heading()}<span class="dot ok"></span>管理后台<Badge mono>web-admin</Badge>{/snippet}
            <button class="btn danger sm" type="button" onclick={disableAdmin}>关闭</button>
          </Setting>
        {/if}
      </div>
    {/if}
  </Section>

  {#if plugins}
    <Section title="扩展插件" description="和程序一起编译的扩展，默认关闭。开启后，它提供的工具、任务模板和后台任务才会生效。">
      <div class="card settings">
        {#each extensions as p (p.id)}
          <Setting title={p.name} description={p.description ?? ""}>
            {#snippet heading()}
              <span class="dot {p.active ? 'ok' : p.error ? 'danger' : 'off'}"></span>{p.name}<Badge mono>{p.id}</Badge>
              {#if p.version}<Badge mono outline>v{p.version}</Badge>{/if}
            {/snippet}
            {#snippet extra()}
              {#if p.error}<span class="setting-desc danger-fg">{p.error}</span>
              {:else if contributionText(p)}<span class="setting-desc">{contributionText(p)}</span>{/if}
            {/snippet}
            <button class="btn sm" type="button" onclick={() => (configuring = p)}>配置</button>
            <Switch checked={p.enabled} label={p.name} onchange={(v) => togglePlugin(p.id, v)} />
          </Setting>
        {:else}
          <Empty icon="box" title="还没有扩展插件" hint="把插件放进 plugins/ 目录并在 plugins/index.ts 里登记，重新编译后会出现在这里。" />
        {/each}
      </div>
    </Section>
  {/if}
{/if}

{#if editing}
  <SecretDrawer secret={editing.secret} {playbooks} plugins={extensions} onclose={() => (editing = null)} onsaved={() => { editing = null; load(); }} />
{/if}
{#if configuring}
  <PluginConfigDrawer plugin={configuring} onclose={() => (configuring = null)} onsaved={(next) => { configuring = null; replacePlugin(next); }} />
{/if}
