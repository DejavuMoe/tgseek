<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { datetime } from "../../lib/format";
  import type { ChannelInstance, OwnerIdentity } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";

  /**
   * Chat channels and the platform accounts that own this installation on them.
   * An account becomes an owner by sending a one-time pairing code to the bot
   * in a direct message; the code is created here and shown once.
   */
  let channels = $state<ChannelInstance[]>([]);
  let owners = $state<OwnerIdentity[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let pairing = $state<{ code: string; expiresAt: number } | null>(null);
  let busy = $state(false);
  let now = $state(Date.now());

  async function load() {
    try {
      const data = await api<{ channels: ChannelInstance[]; owners: OwnerIdentity[] }>("channels");
      channels = data.channels;
      owners = data.owners;
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  load();

  $effect(() => {
    if (!pairing) return;
    const timer = setInterval(() => {
      now = Date.now();
      if (pairing && now >= pairing.expiresAt) { pairing = null; load(); }
    }, 1000);
    return () => clearInterval(timer);
  });
  const remaining = $derived(pairing ? Math.max(0, Math.ceil((pairing.expiresAt - now) / 1000)) : 0);

  async function issue() {
    busy = true;
    try {
      pairing = await api<{ code: string; expiresAt: number }>("owners/pairing-code", "POST");
      now = Date.now();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = false;
    }
  }

  async function remove(owner: OwnerIdentity) {
    const ok = await confirmAction({
      title: "移除所有者 " + (owner.displayName || owner.platformUserId) + "？",
      body: "这个账号在通道 " + owner.channelInstanceId + " 上将不再拥有全部权限。需要时可以用新的配对码重新绑定。",
      confirmLabel: "移除所有者", danger: true,
    });
    if (!ok) return;
    try {
      await api("owners/" + enc(owner.channelInstanceId) + "/" + enc(owner.platformUserId), "DELETE");
      toast("已移除");
      load();
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }
</script>

<Section title="通道与所有者" description="每个聊天通道是一个平台账号的连接，由通道插件提供。所有者是你在某个通道上的账号，拥有包括“系统”在内的全部权限。">
  {#snippet actions()}
    <button class="btn" type="button" disabled={busy || channels.length === 0} title={channels.length === 0 ? "先安装并启用一个聊天通道" : ""} onclick={issue}>
      <Icon name="key" size={14} />生成配对码
    </button>
  {/snippet}
  {#if error}<Notice tone="danger">{error}</Notice>{/if}
  {#if pairing}
    <Notice>
      <div class="notice-row">
        <span class="grow">在聊天平台里<strong>私聊机器人</strong>并发送这个配对码，发送的账号会成为所有者。只能使用一次，<span class="tnum">{remaining}</span> 秒后失效。</span>
        <span class="pairing-code">{pairing.code}</span>
      </div>
    </Notice>
  {/if}
  <div class="card table-scroll">
    <table class="table">
      <thead><tr><th>通道</th><th>状态</th><th>所有者</th><th class="right">操作</th></tr></thead>
      <tbody>
        {#each channels as channel (channel.id)}
          {@const mine = owners.filter((owner) => owner.channelInstanceId === channel.id)}
          <tr>
            <td>
              <div class="cell">
                <span class="cell-title"><Icon name="radio" size={14} />{channel.name || channel.id}</span>
                <span class="cell-sub"><span class="mono">{channel.id}</span><span>{channel.platform}</span></span>
              </div>
            </td>
            <td>
              {#if !channel.enabled}<Badge dot>已停用</Badge>
              {:else if channel.health?.running}<Badge tone="ok" dot>在线</Badge>
              {:else}<Badge tone="warn" dot title={channel.health?.lastError ?? "通道插件没有运行"}>未连接</Badge>{/if}
            </td>
            <td>
              <span class="row wrap">
                {#each mine as owner (owner.platformUserId)}
                  <Badge title={owner.platformUserId + " · " + datetime(owner.createdAt)}><Icon name="user" size={12} />{owner.displayName || owner.platformUserId}</Badge>
                {:else}
                  <Badge tone="warn" title="用配对码绑定一个所有者账号">还没有所有者</Badge>
                {/each}
              </span>
            </td>
            <td>
              <div class="row-actions">
                {#each mine as owner (owner.platformUserId)}
                  <button class="btn ghost danger" type="button" onclick={() => remove(owner)}>移除 {owner.displayName || owner.platformUserId}</button>
                {/each}
              </div>
            </td>
          </tr>
        {:else}
          <tr>
            <td class="empty-cell" colspan="4">
              {#if loaded}
                <Empty icon="radio" title="还没有聊天通道" hint="核心不内置任何聊天平台。在“插件与模板”里安装一个通道插件（例如 Telegram），再回到这里绑定所有者。">
                  {#snippet action()}<a class="btn" href="#/plugins"><Icon name="plug" size={14} />打开插件与模板</a>{/snippet}
                </Empty>
              {/if}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
</Section>
