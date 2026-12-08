<script lang="ts">
  import Badge from "../components/Badge.svelte";
  import Icon from "../components/Icon.svelte";
  import Notice from "../components/Notice.svelte";
  import PageHeader from "../components/PageHeader.svelte";
  import Tabs from "../components/Tabs.svelte";
  import { api, errorText } from "../lib/api";
  import { chatKind, relative } from "../lib/format";
  import type { AclRule, Chat, PurgeResult } from "../lib/types";
  import { toast } from "../lib/ui.svelte";
  import AclPanel from "./memory/AclPanel.svelte";
  import MemoryPanel from "./memory/MemoryPanel.svelte";
  import PersonaEditor from "./memory/PersonaEditor.svelte";
  import PurgeChatDrawer from "./memory/PurgeChatDrawer.svelte";
  import SummaryPanel from "./memory/SummaryPanel.svelte";

  type Selection = { kind: "global" } | { kind: "persona" } | { kind: "chat"; chatId: number };
  type Tab = "memory" | "summary" | "acl";

  let chats = $state<Chat[]>([]);
  let acl = $state<AclRule[]>([]);
  let error = $state("");
  let query = $state("");
  let selection = $state<Selection>({ kind: "global" });
  let tab = $state<Tab>("memory");
  let purging = $state<Chat | null>(null);
  /** Bumped after a purge so the open panels reload what is left. */
  let revision = $state(0);

  async function loadChats() {
    try {
      const data = await api<{ chats: Chat[]; acl: AclRule[] }>("chats");
      chats = data.chats.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
      acl = data.acl;
      error = "";
    } catch (err) {
      error = errorText(err);
    }
  }
  loadChats();

  const filtered = $derived.by(() => {
    const q = query.trim().toLowerCase();
    if (!q) return chats;
    return chats.filter((c) => c.title.toLowerCase().includes(q) || String(c.chatId).includes(q) || (c.username ?? "").toLowerCase().includes(q));
  });
  const chat = $derived(selection.kind === "chat" ? chats.find((c) => c.chatId === (selection as { chatId: number }).chatId) ?? null : null);
  const chatRules = $derived(chat ? acl.filter((r) => r.scopeKey === chat.scopeKey) : []);

  function select(next: Selection) {
    selection = next;
    tab = "memory";
  }

  async function purged(result: PurgeResult) {
    purging = null;
    if (result.deleted.chatRemoved) selection = { kind: "global" };
    revision++;
    await loadChats();
    toast(result.deleted.chatRemoved ? "会话已清理并移除" : "会话数据已清理");
  }

  function chatIcon(type: string) {
    return type === "channel" ? "radio" : type === "private" ? "user" : "users";
  }
</script>

<PageHeader title="会话与记忆" description="全局人设与规则，以及每个会话各自的长期记忆、滚动摘要和权限概览。" />

{#if error}<Notice tone="danger">{error}</Notice>{/if}

<div class="split">
  <nav class="rail" aria-label="会话">
    <div class="rail-group">
      <button class="rail-item" type="button" aria-current={selection.kind === "global"} onclick={() => select({ kind: "global" })}>
        <Icon name="globe" />全局规则
      </button>
      <button class="rail-item" type="button" aria-current={selection.kind === "persona"} onclick={() => select({ kind: "persona" })}>
        <Icon name="user" />全局人设
      </button>
    </div>
    <div class="rail-group">
      <div class="rail-heading"><span>会话</span><span class="tnum">{chats.length}</span></div>
      <div class="search"><Icon name="search" size={14} /><input class="input sm" type="search" placeholder="名称、ID 或 @用户名" bind:value={query} /></div>
    </div>
    <div class="rail-list">
      {#each filtered as c (c.chatId)}
        <button class="rail-item" type="button" aria-current={selection.kind === "chat" && chat?.chatId === c.chatId} onclick={() => select({ kind: "chat", chatId: c.chatId })} title={c.title}>
          <Icon name={chatIcon(c.chatType)} />
          <span class="truncate grow">{c.title || c.chatId}</span>
          <span class="meta">{c.isMember ? chatKind(c.chatType) : "已离开"}</span>
        </button>
      {:else}
        <p class="rail-note">{query ? "没有匹配的会话" : "机器人还没有加入任何会话"}</p>
      {/each}
    </div>
  </nav>

  <section class="workspace">
    {#if selection.kind === "persona"}
      <PersonaEditor />
    {:else if selection.kind === "global"}
      <div class="workspace-header">
        <div class="stack">
          <h2>全局规则</h2>
          <span class="cell-sub">所有会话共享，只有主人能修改，最多 10 条置顶规则生效。</span>
        </div>
      </div>
      <div class="workspace-body">
        {#key "global"}<MemoryPanel scope="global" />{/key}
      </div>
    {:else if chat}
      <div class="workspace-header">
        <div class="stack grow">
          <h2 class="truncate">{chat.title || chat.chatId}</h2>
          <span class="cell-sub">
            <Badge>{chatKind(chat.chatType)}</Badge>
            <span class="mono">{chat.chatId}</span>
            {#if chat.username}<span class="mono">@{chat.username}</span>{/if}
            {#if chat.lastMessageAt}<span>最近消息 {relative(chat.lastMessageAt)}</span>{/if}
            {#if !chat.isMember}<Badge tone="warn">机器人已不在这个会话</Badge>{/if}
          </span>
        </div>
      </div>
      {#if !chat.isMember}
        <div class="workspace-alert">
          <Notice tone="warn">
            <div class="notice-row">
              <span class="grow"><strong>机器人已不在这个会话。</strong>它留下的记忆、摘要、聊天记录和权限规则还保存在数据库里，可以按需清理。</span>
              <button class="btn danger-solid" type="button" onclick={() => (purging = chat)}><Icon name="trash" size={14} />清理历史与记忆</button>
            </div>
          </Notice>
        </div>
      {/if}
      <Tabs label="会话数据" value={tab} onchange={(v) => (tab = v)} options={[
        { value: "memory", label: "长期记忆" },
        { value: "summary", label: "滚动摘要" },
        { value: "acl", label: "权限", count: chatRules.length },
      ]} />
      <div class="workspace-body">
        {#if !chat.scopeKey}
          <p class="fg-3">这种会话类型没有独立记忆。</p>
        {:else}
          {#key chat.chatId + tab + revision}
            {#if tab === "memory"}<MemoryPanel scope={chat.scopeKey} />
            {:else if tab === "summary"}<SummaryPanel chatId={chat.chatId} />
            {:else}<AclPanel scopeKey={chat.scopeKey} rules={chatRules} />{/if}
          {/key}
        {/if}
      </div>
    {/if}
  </section>
</div>

{#if purging}
  <PurgeChatDrawer chat={purging} rules={acl.filter((rule) => rule.scopeKey === purging?.scopeKey)} onclose={() => (purging = null)} onpurged={purged} />
{/if}
