<script lang="ts">
  import Empty from "../components/Empty.svelte";
  import Icon from "../components/Icon.svelte";
  import Switch from "../components/Switch.svelte";
  import { api, enc, errorText } from "../lib/api";
  import { datetime } from "../lib/format";
  import type { Playbook, PluginView, Secret } from "../lib/types";
  import { confirmAction, toast } from "../lib/ui.svelte";
  import SecretDrawer from "./system/SecretDrawer.svelte";

  let configured = $state(true);
  let secrets = $state<Secret[]>([]);
  let playbooks = $state<Playbook[]>([]);
  let plugins = $state<PluginView[] | null>(null);
  let loaded = $state(false);
  let error = $state("");
  let editing = $state<{ secret: Secret | null } | null>(null);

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
  const pbTitle = (id: string) => playbooks.find((p) => p.id === id)?.title ?? id;

  async function removeSecret(secret: Secret) {
    if (!(await confirmAction({ title: "删除凭据 " + secret.name + "？", body: "引用它的任务模板将无法再访问对应服务。", confirmLabel: "删除", danger: true }))) return;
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
      toast(enabled ? "已启用" : "已关闭");
    } catch (err) {
      toast(errorText(err), "danger");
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
      title: "关闭管理后台服务？",
      body: "关闭后当前页面会立即断开。之后需要在 Telegram 中或通过重启服务重新开启。",
      confirmLabel: "关闭管理后台", danger: true,
    });
    if (!ok) return;
    try {
      await api("plugins/web-admin/toggle", "POST", { enabled: false, confirmSelfDisable: true });
    } catch { /* connection drops by design */ }
    toast("管理后台已关闭", "info");
  }
</script>

<header class="page-head">
  <div>
    <h1>系统</h1>
    <p>只读巡检使用的凭据，以及各运行模块的开关。</p>
  </div>
</header>

{#if error}<div class="notice danger"><Icon name="alert" /><span>{error}</span></div>{/if}

{#if !loaded}
  <div class="loading">正在加载…</div>
{:else}
  <section class="section">
    <div class="section-head">
      <div><h2>凭据保险箱</h2><p class="desc">AES-256-GCM 加密，只写不读。明文不会出现在页面、日志或模型上下文中。</p></div>
      <button class="btn primary sm" type="button" disabled={!configured} onclick={() => (editing = { secret: null })}><Icon name="plus" size={14} />添加凭据</button>
    </div>
    {#if !configured}
      <div class="notice warn"><Icon name="alert" /><span><strong>保险箱未配置。</strong>在 <code>.env</code> 中设置 <code>SECRET_ENCRYPTION_KEY</code> 并重启服务后才能保存凭据。</span></div>
    {/if}
    <div class="panel table-wrap">
      <table class="table">
        <thead><tr><th>凭据名称</th><th>类型</th><th>授权模板</th><th>更新时间</th><th class="right">操作</th></tr></thead>
        <tbody>
          {#each secrets as secret (secret.name)}
            <tr>
              <td class="mono">{secret.name}</td>
              <td class="mono secondary">{secret.kind}</td>
              <td class="secondary">{secret.allowedPlaybooks.map(pbTitle).join("、")}</td>
              <td class="num secondary">{datetime(secret.updatedAt)}</td>
              <td>
                <div class="actions">
                  <button class="link" type="button" disabled={!configured} onclick={() => (editing = { secret })}>更新</button>
                  <button class="link danger" type="button" disabled={!configured} onclick={() => removeSecret(secret)}>删除</button>
                </div>
              </td>
            </tr>
          {:else}
            <tr><td colspan="5"><Empty title="还没有凭据" hint="例如 GitHub 只读 Token，供安全巡检模板使用。" /></td></tr>
          {/each}
        </tbody>
      </table>
    </div>
  </section>

  <section class="section">
    <div class="section-head"><div><h2>运行开关</h2><p class="desc">修改会立即生效并持久保存。</p></div></div>
    {#if !plugins}
      <div class="panel"><Empty title="当前运行模式不支持模块管理" /></div>
    {:else}
      <div class="panel rows">
        {#if telegram}
          <div class="row">
            <div class="row-text">
              <span class="row-title"><span class="dot {telegram.active ? 'ok' : 'off'}"></span>Telegram 消息接收 <span class="muted mono small">channel-telegram</span></span>
              <span class="row-desc">{telegram.error ?? "连接 Telegram Bot API，收发消息并执行后台维护。"}</span>
            </div>
            <Switch checked={telegram.enabled} label="Telegram 消息接收" onchange={(v) => togglePlugin("channel-telegram", v)} />
          </div>
          <div class="row sub">
            <div class="row-text"><span class="row-title">接收 Telegram 消息</span><span class="row-desc">长轮询拉取新消息。关闭后机器人不再响应。</span></div>
            <Switch checked={telegram.config?.polling !== false} disabled={!telegram.enabled} label="接收 Telegram 消息" onchange={(v) => setTelegram("polling", v)} />
          </div>
          <div class="row sub">
            <div class="row-text"><span class="row-title">定时清理与心跳维护</span><span class="row-desc">过期数据清理、心跳文件与周期性维护任务。</span></div>
            <Switch checked={telegram.config?.runner !== false} disabled={!telegram.enabled} label="定时清理与心跳维护" onchange={(v) => setTelegram("runner", v)} />
          </div>
        {/if}
        {#if admin}
          <div class="row">
            <div class="row-text">
              <span class="row-title"><span class="dot ok"></span>管理后台服务 <span class="muted mono small">web-admin</span></span>
              <span class="row-desc">关闭后当前页面会立即断开。</span>
            </div>
            <button class="btn sm danger" type="button" onclick={disableAdmin}>关闭</button>
          </div>
        {/if}
      </div>
    {/if}
  </section>
{/if}

{#if editing}
  <SecretDrawer secret={editing.secret} {playbooks} onclose={() => (editing = null)} onsaved={() => { editing = null; load(); }} />
{/if}
