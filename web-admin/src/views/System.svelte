<script lang="ts">
  import Badge from "../components/Badge.svelte";
  import Empty from "../components/Empty.svelte";
  import Icon from "../components/Icon.svelte";
  import Notice from "../components/Notice.svelte";
  import PageHeader from "../components/PageHeader.svelte";
  import Section from "../components/Section.svelte";
  import { api, loadTemplates, enc, errorText } from "../lib/api";
  import { datetime, secretKindLabel } from "../lib/format";
  import type { Playbook, Secret, SecretConsumers } from "../lib/types";
  import { confirmAction, toast } from "../lib/ui.svelte";
  import Account from "./system/Account.svelte";
  import Owners from "./system/Owners.svelte";
  import RuntimeSettings from "./system/RuntimeSettings.svelte";
  import SecretDrawer from "./system/SecretDrawer.svelte";

  let configured = $state(true);
  let secrets = $state<Secret[]>([]);
  let playbooks = $state<Playbook[]>([]);
  let catalog = $state<SecretConsumers | null>(null);
  let loaded = $state(false);
  let error = $state("");
  let editing = $state<{ secret: Secret | null } | null>(null);

  async function load() {
    try {
      const [s, p, c] = await Promise.all([
        api<{ configured: boolean; secrets: Secret[] }>("secrets"),
        loadTemplates<Playbook>().catch(() => [] as Playbook[]),
        api<SecretConsumers>("secrets/consumers").catch(() => null),
      ]);
      configured = s.configured;
      secrets = s.secrets;
      playbooks = p;
      catalog = c;
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  load();

  const CONSUMER_ICONS: Record<string, string> = { template: "layers", plugin: "box", tool: "zap", mcp: "plug", channel: "radio" };
  const CONSUMER_TYPES: Record<string, string> = { template: "任务模板", plugin: "扩展插件", tool: "插件工具", mcp: "MCP 服务", channel: "聊天通道" };

  /** Display data of one saved consumer (`<type>:<id>`, or `*` for every template). */
  function consumerView(raw: string) {
    if (raw === "*") return { id: raw, icon: "layers", label: "全部模板", title: "通配：核心注册的全部任务模板", live: true };
    const id = /^(?:template|plugin|tool|mcp|channel):/.test(raw) ? raw : "template:" + raw;
    const type = id.slice(0, id.indexOf(":"));
    const found = catalog?.consumers.find((consumer) => consumer.id === id);
    return {
      id, icon: CONSUMER_ICONS[type] ?? "layers", label: found?.label ?? id.slice(type.length + 1),
      title: (CONSUMER_TYPES[type] ?? type) + " " + id + (found || !catalog ? "" : "：当前没有运行，授权保留"),
      // Without the catalog nothing can be said about what is live.
      live: Boolean(found) || !catalog,
    };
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

</script>

<PageHeader title="系统" description="聊天通道与所有者、运行设置、管理员账户，以及任务模板、插件和工具使用的凭据。" />

{#if error}<Notice tone="danger">{error}</Notice>{/if}

{#if !loaded}
  <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
{:else}
  <Section title="凭据保险箱" description="通用的加密凭据库：GitHub PAT、API Key、Bearer Token、Webhook 密钥等。用 AES-256-GCM 加密保存，只能写入不能读出，明文不会出现在页面、日志或模型上下文里。">
    {#snippet actions()}
      <button class="btn primary" type="button" disabled={!configured} onclick={() => (editing = { secret: null })}><Icon name="plus" size={15} />添加凭据</button>
    {/snippet}
    {#if !configured}
      <Notice tone="warn"><span><strong>保险箱暂时不可用。</strong>主密钥文件 <code>/data/.secret_key</code> 没有加载成功，请查看启动日志。</span></Notice>
    {/if}
    <div class="card table-scroll">
      <table class="table">
        <thead><tr><th>凭据</th><th>可以使用它的</th><th>更新时间</th><th class="right">操作</th></tr></thead>
        <tbody>
          {#each secrets as secret (secret.name)}
            <tr>
              <td>
                <div class="cell">
                  <span class="cell-title"><Icon name="lock" size={14} /><span class="mono">{secret.name}</span></span>
                  <span class="cell-sub">
                    <span title={secret.kind}>{secretKindLabel(secret.kind)}</span>
                    {#if secret.headerHint}<span class="mono" title="请求头提示">{secret.headerHint}</span>{/if}
                    {#if secret.bindings?.length}<span title="只会发往绑定的地址">{secret.bindings.length} 个目的地绑定</span>{/if}
                  </span>
                  {#if secret.description}<span class="cell-sub cell-note" title={secret.description}>{secret.description}</span>{/if}
                </div>
              </td>
              <td>
                <span class="row wrap">
                  {#each secret.allowedConsumers as raw (raw)}
                    {@const consumer = consumerView(raw)}
                    <Badge outline={!consumer.live} title={consumer.title}>
                      <Icon name={consumer.icon} size={12} />{consumer.label}{#if !consumer.live}<span class="fg-3">未运行</span>{/if}
                    </Badge>
                  {:else}
                    <Badge tone="warn" title="还没有任何模板、插件或工具能读取它">未分配</Badge>
                  {/each}
                </span>
              </td>
              <td class="tnum fg-2 nowrap">{datetime(secret.updatedAt)}</td>
              <td>
                <div class="row-actions">
                  <button class="btn ghost" type="button" disabled={!configured} onclick={() => (editing = { secret })}>编辑</button>
                  <button class="btn ghost danger" type="button" disabled={!configured} onclick={() => removeSecret(secret)}>删除</button>
                </div>
              </td>
            </tr>
          {:else}
            <tr>
              <td class="empty-cell" colspan="4">
                <Empty icon="lock" title="还没有凭据" hint="例如 GitHub 只读 Token 或某个服务的 API Key。保存后，只有授权的任务模板、插件和工具在运行时能读取它。">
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

  <Owners />
  <RuntimeSettings />
  <Account />

  <Section title="更多设置" description="这些内容在各自的页面里管理。">
    <div class="card">
      <div class="stats cols-3 links">
        <a class="stat" href="#/plugins">
          <span class="stat-label"><Icon name="plug" size={14} />插件与模板</span>
          <span class="stat-sub">聊天通道与扩展插件的热启停、热重载与配置</span>
        </a>
        <a class="stat" href="#/permissions">
          <span class="stat-label"><Icon name="shield" size={14} />权限</span>
          <span class="stat-sub">成员、群管理员和所有人在各个会话里的授权与生效权限</span>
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
  <SecretDrawer secret={editing.secret} {playbooks} {catalog} onclose={() => (editing = null)} onsaved={() => { editing = null; load(); }} />
{/if}
