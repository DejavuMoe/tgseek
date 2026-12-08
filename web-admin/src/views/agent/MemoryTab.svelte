<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Tabs from "../../components/Tabs.svelte";
  import { api, errorText } from "../../lib/api";
  import { chatKind, relative } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { AclRule, Chat, PurgeResult } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import MemoryPanel from "./MemoryPanel.svelte";
  import OverrideDrawer from "./OverrideDrawer.svelte";
  import PurgeChatDrawer from "./PurgeChatDrawer.svelte";
  import SummaryPanel from "./SummaryPanel.svelte";

  type Tab = "memory" | "summary";

  let chats = $state<Chat[]>([]);
  let acl = $state<AclRule[]>([]);
  let error = $state("");
  let query = $state("");
  /** `global` or a scope key. */
  let selected = $state("global");
  let tab = $state<Tab>("memory");
  let purging = $state<Chat | null>(null);
  let overriding = $state(false);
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
  void loadChats();

  const filtered = $derived.by(() => {
    const q = query.trim().toLowerCase();
    return q ? chats.filter((c) => c.title.toLowerCase().includes(q) || c.chatId.includes(q) || c.platform.toLowerCase().includes(q) || (c.username ?? "").toLowerCase().includes(q)) : chats;
  });
  const chat = $derived(selected === "global" ? null : (chats.find((c) => c.scopeKey === selected) ?? null));
  const chatIcon = (type: string) => (type === "channel" ? "radio" : type === "private" ? "user" : "users");

  function select(next: string) {
    selected = next;
    tab = "memory";
  }

  async function purged(result: PurgeResult) {
    purging = null;
    if (result.deleted.chatRemoved) selected = "global";
    revision++;
    await loadChats();
    toast(result.deleted.chatRemoved ? t("mem.purgedRemoved") : t("mem.purged"));
  }
</script>

{#if error}<Notice tone="danger">{error}</Notice>{/if}

<div class="split">
  <nav class="rail" aria-label={t("mem.rail")}>
    <div class="rail-group">
      <button class="rail-item" type="button" aria-current={selected === "global"} onclick={() => select("global")}><Icon name="globe" />{t("mem.global")}</button>
    </div>
    <div class="rail-group">
      <div class="rail-heading"><span>{t("mem.rail")}</span><span class="tnum">{chats.length}</span></div>
      <div class="search"><Icon name="search" size={14} /><input class="input sm" type="search" placeholder={t("mem.search")} aria-label={t("mem.search")} bind:value={query} /></div>
    </div>
    <div class="rail-list">
      {#each filtered as c (c.scopeKey)}
        <button class="rail-item" type="button" aria-current={selected === c.scopeKey} onclick={() => select(c.scopeKey)} title={c.title + " · " + c.scopeKey}>
          <Icon name={chatIcon(c.chatType)} />
          <span class="truncate grow">{c.title || c.chatId}</span>
          <span class="meta">{c.isMember ? chatKind(c.chatType) : t("mem.left")}</span>
        </button>
      {:else}
        <p class="rail-note">{query ? t("mem.noMatch") : t("mem.noChats")}</p>
      {/each}
    </div>
  </nav>

  <section class="workspace">
    {#if selected === "global"}
      <div class="workspace-header"><div class="stack"><h2>{t("mem.global")}</h2><span class="cell-sub">{t("mem.globalDesc")}</span></div></div>
      <div class="workspace-body">{#key "global"}<MemoryPanel scope="global" />{/key}</div>
    {:else if chat}
      <div class="workspace-header">
        <div class="stack grow">
          <h2 class="truncate">{chat.title || chat.chatId}</h2>
          <span class="cell-sub">
            <Badge>{chatKind(chat.chatType)}</Badge>
            <span class="mono">{chat.scopeKey}</span>
            {#if chat.username}<span class="mono">@{chat.username}</span>{/if}
            {#if chat.lastMessageAt}<span>{t("mem.lastMsg", { when: relative(chat.lastMessageAt) })}</span>{/if}
          </span>
        </div>
        <button class="btn sm" type="button" onclick={() => (overriding = true)}><Icon name="bot" size={13} />{t("mem.tab.persona")}</button>
      </div>
      {#if !chat.isMember}
        <div class="workspace-alert">
          <Notice tone="warn">
            <div class="notice-row">
              <span class="grow"><strong>{t("mem.notMember")}</strong> {t("mem.notMemberBody")}</span>
              <button class="btn danger-solid" type="button" onclick={() => (purging = chat)}><Icon name="trash" size={14} />{t("mem.purge")}</button>
            </div>
          </Notice>
        </div>
      {/if}
      <Tabs label={t("mem.tabs")} value={tab} onchange={(v) => (tab = v)} options={[{ value: "memory", label: t("mem.tab.memory") }, { value: "summary", label: t("mem.tab.summary") }]} />
      <div class="workspace-body">
        {#key chat.scopeKey + tab + revision}
          {#if tab === "memory"}<MemoryPanel scope={chat.scopeKey} />{:else}<SummaryPanel scopeKey={chat.scopeKey} />{/if}
        {/key}
      </div>
    {/if}
  </section>
</div>

{#if purging}<PurgeChatDrawer chat={purging} rules={acl.filter((rule) => rule.scopeKey === purging?.scopeKey)} onclose={() => (purging = null)} onpurged={purged} />{/if}
{#if overriding && chat}<OverrideDrawer scopeKey={chat.scopeKey} {chats} onclose={() => (overriding = false)} onsaved={() => (overriding = false)} />{/if}
