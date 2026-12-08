<script lang="ts">
  import Badge from "../components/Badge.svelte";
  import Empty from "../components/Empty.svelte";
  import Icon from "../components/Icon.svelte";
  import Notice from "../components/Notice.svelte";
  import PageHeader from "../components/PageHeader.svelte";
  import Section from "../components/Section.svelte";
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

  const extensions = $derived(plugins?.filter((p) => p.kind === "extension") ?? []);
  const pluginOf = (consumer: string) =>
    consumer.startsWith("plugin:") ? (plugins?.find((p) => "plugin:" + p.id === consumer) ?? null) : null;
  /** A consumer that no live template or plugin answers to, e.g. a template whose plugin is switched off. */
  const unavailable = (id: string) =>
    id !== "*" && !(id.startsWith("plugin:") ? pluginOf(id)?.enabled : playbooks.some((p) => p.id === id));
  const consumerTitle = (id: string) =>
    id === "*" ? "全部模板" : (pluginOf(id)?.name ?? playbooks.find((p) => p.id === id)?.title ?? id);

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

</script>

<PageHeader title="系统" description="任务模板和插件使用的凭据。插件开关与配置已移到“插件与模板”，模型与供应商在“模型”里管理。" />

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
                    {@const off = unavailable(id)}
                    {#if id.startsWith("plugin:")}
                      <Badge outline title={"扩展插件 " + id.slice(7) + (off ? "（已停用，授权保留）" : "")}><Icon name="box" size={12} />{consumerTitle(id)}{#if off}<span class="fg-3">已停用</span>{/if}</Badge>
                    {:else}
                      <Badge title={off ? "提供这个模板的插件已停用，授权保留" : id}>{consumerTitle(id)}{#if off}<span class="fg-3">已停用</span>{/if}</Badge>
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

  <Section title="更多设置" description="这些内容在各自的页面里管理。">
    <div class="card">
      <div class="stats cols-2 links">
        <a class="stat" href="#/plugins">
          <span class="stat-label"><Icon name="plug" size={14} />插件与模板</span>
          <span class="stat-sub">Telegram 通道、管理后台、模板插件和扩展插件的热启停与配置</span>
        </a>
        <a class="stat" href="#/models">
          <span class="stat-label"><Icon name="cpu" size={14} />模型</span>
          <span class="stat-sub">模型供应商、可用模型和各项工作的模型分工</span>
        </a>
      </div>
    </div>
  </Section>
{/if}

{#if editing}
  <SecretDrawer secret={editing.secret} {playbooks} plugins={extensions} onclose={() => (editing = null)} onsaved={() => { editing = null; load(); }} />
{/if}
