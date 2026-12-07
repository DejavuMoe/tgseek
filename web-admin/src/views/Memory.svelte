<script lang="ts">
  import Icon from "../components/Icon.svelte";
  import { api, errorText } from "../lib/api";
  import { chatKind } from "../lib/format";
  import type { AclRule, Chat } from "../lib/types";
  import AclPanel from "./memory/AclPanel.svelte";
  import MemoryPanel from "./memory/MemoryPanel.svelte";
  import PersonaEditor from "./memory/PersonaEditor.svelte";
  import SummaryPanel from "./memory/SummaryPanel.svelte";

  type Selection = { kind: "global" } | { kind: "persona" } | { kind: "chat"; chatId: number };

  let chats = $state<Chat[]>([]);
  let acl = $state<AclRule[]>([]);
  let error = $state("");
  let query = $state("");
  let selection = $state<Selection>({ kind: "global" });
  let tab = $state<"memory" | "summary" | "acl">("memory");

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

  function select(next: Selection) {
    selection = next;
    tab = "memory";
  }

  function chatIcon(type: string) {
    return type === "channel" ? "radio" : type === "private" ? "user" : "users";
  }
</script>

<header class="page-head">
  <div>
    <h1>会话与记忆</h1>
    <p>全局人设与规则，以及每个会话独立的长期记忆、滚动摘要和权限。</p>
  </div>
</header>

{#if error}<div class="notice danger"><Icon name="alert" /><span>{error}</span></div>{/if}

<div class="split">
  <nav class="rail" aria-label="会话列表">
    <div class="rail-group">
      <button class="rail-item" type="button" aria-current={selection.kind === "global"} onclick={() => select({ kind: "global" })}>
        <Icon name="globe" />全局规则<span class="kind mono">global</span>
      </button>
      <button class="rail-item" type="button" aria-current={selection.kind === "persona"} onclick={() => select({ kind: "persona" })}>
        <Icon name="user" />全局人设
      </button>
    </div>
    <div class="rail-group rail-fill">
      <div class="rail-label">会话 · {chats.length}</div>
      <input class="input sm" type="search" placeholder="搜索名称、ID 或 @用户名" bind:value={query} />
    </div>
    <div class="rail-list">
      {#each filtered as c (c.chatId)}
        <button class="rail-item" type="button" aria-current={selection.kind === "chat" && chat?.chatId === c.chatId} onclick={() => select({ kind: "chat", chatId: c.chatId })} title={c.title}>
          <Icon name={chatIcon(c.chatType)} />
          <span class="truncate grow">{c.title || c.chatId}</span>
          <span class="kind">{chatKind(c.chatType)}</span>
        </button>
      {:else}
        <p class="muted small rail-label">{query ? "没有匹配的会话" : "机器人还没有加入任何会话"}</p>
      {/each}
    </div>
  </nav>

  <section class="workspace">
    {#if selection.kind === "persona"}
      <PersonaEditor />
    {:else if selection.kind === "global"}
      <div class="ws-head">
        <div>
          <h2>全局规则</h2>
          <div class="sub"><span>所有会话共享，仅所有者可写，最多 10 条置顶生效</span></div>
        </div>
      </div>
      <div class="ws-body">
        {#key "global"}<MemoryPanel scope="global" />{/key}
      </div>
    {:else if chat}
      <div class="ws-head">
        <div class="grow">
          <h2 class="truncate">{chat.title || chat.chatId}</h2>
          <div class="sub">
            <span class="mono">{chat.chatId}</span>
            {#if chat.username}<span class="mono">@{chat.username}</span>{/if}
            <span>{chatKind(chat.chatType)}</span>
            {#if !chat.isMember}<span class="warn-text">机器人已不在此会话</span>{/if}
          </div>
        </div>
      </div>
      <div class="ws-body">
        <div class="tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === "memory"} onclick={() => (tab = "memory")}>长期记忆</button>
          <button type="button" role="tab" aria-selected={tab === "summary"} onclick={() => (tab = "summary")}>会话摘要</button>
          <button type="button" role="tab" aria-selected={tab === "acl"} onclick={() => (tab = "acl")}>权限</button>
        </div>
        {#if !chat.scopeKey}
          <p class="muted">这个会话类型不支持独立记忆。</p>
        {:else}
          {#key chat.chatId + tab}
            {#if tab === "memory"}<MemoryPanel scope={chat.scopeKey} />
            {:else if tab === "summary"}<SummaryPanel chatId={chat.chatId} />
            {:else}<AclPanel scopeKey={chat.scopeKey} rules={acl.filter((r) => r.scopeKey === chat.scopeKey)} onchange={loadChats} />{/if}
          {/key}
        {/if}
      </div>
    {/if}
  </section>
</div>
