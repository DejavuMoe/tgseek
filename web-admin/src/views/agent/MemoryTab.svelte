<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Checkbox from "../../components/Checkbox.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import type { IconName } from "../../components/icons.generated";
  import Notice from "../../components/Notice.svelte";
  import Tabs from "../../components/Tabs.svelte";
  import { api, errorText } from "../../lib/api";
  import { chatKind, count, relative } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { AclRule, ChannelInstance, Chat, EpisodeScope, PurgeResult, ScopeStats, SessionScope } from "../../lib/types";
  import { confirmDiscard, toast } from "../../lib/ui.svelte";
  import ContextBudgetDrawer from "./ContextBudgetDrawer.svelte";
  import ConversationDrawer from "./ConversationDrawer.svelte";
  import EpisodesPanel from "./EpisodesPanel.svelte";
  import KbAnswerPanel from "./KbAnswerPanel.svelte";
  import KbSearchPanel from "./KbSearchPanel.svelte";
  import KbSharingPanel from "./KbSharingPanel.svelte";
  import KbSourcesPanel from "./KbSourcesPanel.svelte";
  import KnowledgePanel from "./KnowledgePanel.svelte";
  import LearningChatDrawer from "./LearningChatDrawer.svelte";
  import MemoryPanel from "./MemoryPanel.svelte";
  import OverrideDrawer from "./OverrideDrawer.svelte";
  import PeoplePanel from "./PeoplePanel.svelte";
  import PurgeChatDrawer from "./PurgeChatDrawer.svelte";
  import RecallTester from "./RecallTester.svelte";
  import ReplyDiagnostics from "./ReplyDiagnostics.svelte";
  import { none, open, type Overlay } from "../../lib/overlay";
  import { chatName, workspaceEditors } from "./scopes";
  import SessionsPanel from "./SessionsPanel.svelte";
  import SummaryPanel from "./SummaryPanel.svelte";

  type Tab = "memory" | "summary" | "recall";
  type Mode = "structured" | "markdown" | "sessions";
  type KbTab = "docs" | "search" | "sharing" | "answer" | "sources";
  type SessTab = "turns" | "episodes";

  let chats = $state<Chat[]>([]);
  let acl = $state<AclRule[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let query = $state("");
  /** `global`, `people` (structured memories only) or a scope key. */
  let selected = $state("global");
  let tab = $state<Tab>("memory");
  let mode = $state<Mode>("structured");
  let kbTab = $state<KbTab>("docs");
  let sessTab = $state<SessTab>("turns");
  /** How many people have a profile; null until known. */
  let peopleCount = $state<number | null>(null);
  /**
   * SM-49: one drawer at a time, bound to the conversation it was opened for (never to whatever is selected later,
   * so a drawer never reopens for another chat).
   */
  type ChatDrawer = { scopeKey: string; scopeLabel: string };
  type Drawers = { purge: { chat: Chat }; conversation: ChatDrawer; budget: ChatDrawer; learning: ChatDrawer; override: { scopeKey: string } };
  let drawer = $state<Overlay<Drawers>>(none);
  const closeDrawer = () => (drawer = none);
  /** Bumped after a purge so the open panels reload what is left. */
  let revision = $state(0);
  let workspace = $state<HTMLElement>();

  async function loadChats() {
    try {
      const data = await api<{ chats: Chat[]; acl: AclRule[] }>("chats");
      chats = data.chats.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
      acl = data.acl;
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  void loadChats();

  // What the list may fold away: conversations the bot left, or whose channel instance is gone, that hold no memory.
  // Both facts come from requests of their own; while either is unknown nothing is hidden.
  let instanceIds = $state<Set<string> | null>(null);
  let memoryCounts = $state<Map<string, number> | null>(null);
  async function loadHideFacts() {
    const [channels, scopes] = await Promise.all([
      api<{ channels: ChannelInstance[] }>("channels").catch(() => null),
      api<{ scopes: ScopeStats[] }>("memories/scopes").catch(() => null),
    ]);
    instanceIds = channels ? new Set(channels.channels.map((channel) => channel.id)) : null;
    memoryCounts = scopes ? new Map(scopes.scopes.map((scope) => [scope.scopeKey, scope.active + scope.expired])) : null;
  }
  void loadHideFacts();
  const hideable = (c: Chat) => {
    if (!instanceIds || !memoryCounts || (memoryCounts.get(c.scopeKey) ?? 0) > 0) return false;
    return (c.chatType !== "private" && !c.isMember) || !instanceIds.has(c.instanceId);
  };
  const hideableCount = $derived(chats.filter(hideable).length);
  /** The operator's own choice once made; until then the list hides them whenever there are any. */
  let hideChoice = $state<boolean | null>(null);
  const hiding = $derived(hideChoice ?? hideableCount > 0);
  /** The conversation that is open stays in the list, whatever it is. */
  const listed = $derived(hiding ? chats.filter((c) => c.scopeKey === selected || !hideable(c)) : chats);

  async function loadPeopleCount() {
    try {
      peopleCount = (await api<{ people: unknown[] }>("memories/people")).people.length;
    } catch {
      peopleCount = null;
    }
  }
  void loadPeopleCount();

  // Session records: the conversations that have any, with how many turns or work records each holds.
  let turnScopes = $state<SessionScope[]>([]);
  let episodeScopes = $state<EpisodeScope[]>([]);
  let recordsLoaded = $state(false);
  let recordsError = $state("");
  /** The conversation whose records are shown. */
  let recordScope = $state("");
  async function loadRecordScopes() {
    try {
      const [turns, episodes] = await Promise.all([api<{ scopes: SessionScope[] }>("sessions"), api<{ scopes: EpisodeScope[] }>("episodes/scopes")]);
      turnScopes = turns.scopes;
      episodeScopes = episodes.scopes;
      recordsError = "";
    } catch (err) {
      recordsError = errorText(err);
    } finally {
      recordsLoaded = true;
    }
  }
  const recordRail = $derived.by(() => {
    const titles = new Map(turnScopes.map((s) => [s.scopeKey, s.title]));
    const rows = sessTab === "turns"
      ? turnScopes.map((s) => ({ scopeKey: s.scopeKey, n: s.turns, lastAt: s.lastAt }))
      : episodeScopes.map((s) => ({ scopeKey: s.scopeKey, n: s.episodes, lastAt: s.lastAt }));
    return rows.map((row) => {
      const known = chats.find((c) => c.scopeKey === row.scopeKey);
      return { ...row, chat: known, name: known ? chatName(known) : titles.get(row.scopeKey) || row.scopeKey };
    });
  });
  // The conversation shown is always one of the list: the first when the chosen one has no record of this kind.
  $effect(() => {
    if (mode !== "sessions" || !recordsLoaded) return;
    if (!recordRail.some((row) => row.scopeKey === recordScope)) recordScope = recordRail[0]?.scopeKey ?? "";
  });
  const recordChat = $derived(recordRail.find((row) => row.scopeKey === recordScope) ?? null);

  const filtered = $derived.by(() => {
    const q = query.trim().toLowerCase();
    return q ? listed.filter((c) => c.title.toLowerCase().includes(q) || c.chatId.toLowerCase().includes(q) || c.platform.toLowerCase().includes(q) || (c.username ?? "").toLowerCase().includes(q)) : listed;
  });
  const chat = $derived(selected === "global" || selected === "people" ? null : (chats.find((c) => c.scopeKey === selected) ?? null));
  const chatIcon = (type: string): IconName => (type === "channel" ? "radio" : type === "private" ? "user" : "users");
  /** Sharing exists only for the global knowledge base, the answer mode only for a conversation. */
  const kbTabs = $derived<Array<{ value: KbTab; label: string }>>([
    { value: "docs", label: t("kb.tab.docs") },
    { value: "search", label: t("kb.tab.search") },
    selected === "global" ? { value: "sharing", label: t("kb.tab.sharing") } : { value: "answer", label: t("kb.tab.answer") },
    { value: "sources", label: t("kb.tab.sources") },
  ]);

  /**
   * Every switch below asks first when an editor of the workspace (a note, the answer mode, a summary) holds unsaved
   * edits; only those editors are dropped (SM-03). Drawers are modal and hold their own.
   */
  const discardWorkspace = () => confirmDiscard(workspaceEditors(selected));

  async function select(next: string) {
    if (next === selected || !(await discardWorkspace())) return;
    selected = next;
    tab = "memory";
    if (kbTab === "sharing" || kbTab === "answer") kbTab = "docs";
    if (next === "people") void loadPeopleCount();
    reveal();
  }

  /**
   * After a switch the new content starts at its top. Side by side the workspace scrolls inside the frame, so its own
   * scroll goes back to the start; stacked (≤ 860px) it sits below the list and is brought into view, as it is in a
   * window so short that the page scrolls and its top was scrolled away.
   */
  function reveal() {
    if (!workspace) return;
    workspace.querySelector(".workspace-body")?.scrollTo({ top: 0 });
    if (window.matchMedia("(max-width: 860px)").matches || workspace.getBoundingClientRect().top < 0) workspace.scrollIntoView({ block: "start" });
  }

  async function switchMode(next: Mode) {
    if (mode === next || !(await discardWorkspace())) return;
    mode = next;
    if (next === "sessions") void loadRecordScopes();
    // People have no knowledge base of their own: the knowledge view opens on the global one.
    if (next !== "structured" && selected === "people") selected = "global";
  }

  async function switchTab(next: Tab) {
    if (tab === next || !(await discardWorkspace())) return;
    tab = next;
  }

  async function switchKbTab(next: KbTab) {
    if (kbTab === next || !(await discardWorkspace())) return;
    kbTab = next;
  }

  async function switchSessTab(next: SessTab) {
    if (sessTab === next || !(await discardWorkspace())) return;
    sessTab = next;
  }

  function pickRecordScope(next: string) {
    recordScope = next;
    reveal();
  }

  async function purged(result: PurgeResult) {
    drawer = none;
    if (result.deleted.chatRemoved) selected = "global";
    revision++;
    await loadChats();
    void loadHideFacts();
    toast(result.deleted.chatRemoved ? t("mem.purgedRemoved") : t("mem.purged"));
  }
</script>

{#snippet chatHeader(c: Chat)}
  <div class="stack grow">
    <h2 class="truncate">{chatName(c)}</h2>
    <span class="cell-sub">
      <Badge>{chatKind(c.chatType)}</Badge>
      <span class="mono">{c.scopeKey}</span>
      {#if c.username}<span class="mono">@{c.username}</span>{/if}
      {#if c.lastMessageAt}<span>{t("mem.lastMsg", { when: relative(c.lastMessageAt) })}</span>{/if}
    </span>
  </div>
{/snippet}

<div class="memory-tab">
  {#if error}
    <Notice tone="danger">
      <div class="notice-row">
        <span class="grow">{t("common.loadFailedWith", { error })}</span>
        <button class="btn sm" type="button" onclick={loadChats}>{t("common.retry")}</button>
      </div>
    </Notice>
  {/if}

  <div class="split">
    <nav class="rail" aria-label={t(mode === "markdown" ? "kb.scope" : "mem.rail")}>
      <div class="rail-group">
        <div class="rail-switch">
          <Tabs pills label={t("kb.mode")} value={mode} onchange={switchMode} options={[
            { value: "structured", label: t("kb.structured"), title: t("kb.structuredTip") },
            { value: "markdown", label: t("kb.markdown"), title: t("kb.markdownTip") },
            { value: "sessions", label: t("sess.mode"), title: t("sess.modeTip") },
          ]} />
        </div>
        {#if mode !== "sessions"}<button class="rail-item" type="button" aria-current={selected === "global"} onclick={() => select("global")}><Icon name="globe" />{t(mode === "markdown" ? "kb.global" : "mem.global")}</button>{/if}
        {#if mode === "structured"}
          <button class="rail-item" type="button" aria-current={selected === "people"} onclick={() => select("people")}>
            <Icon name="user" /><span class="truncate grow">{t("mem.people")}</span>{#if peopleCount !== null}<span class="meta tnum">{peopleCount}</span>{/if}
          </button>
        {/if}
      </div>
      {#if mode === "sessions"}
        <div class="rail-group">
          <div class="rail-heading"><span>{t("sess.rail")}</span><span class="tnum">{recordRail.length}</span></div>
        </div>
        <div class="rail-list">
          {#each recordRail as row (row.scopeKey)}
            <button class="rail-item" type="button" aria-current={recordScope === row.scopeKey} onclick={() => pickRecordScope(row.scopeKey)} title={row.scopeKey}>
              <Icon name={chatIcon(row.chat?.chatType ?? "group")} />
              <span class="truncate grow">{row.name}</span>
              <span class="meta tnum">{count(row.n)}</span>
            </button>
          {:else}
            {#if !recordsLoaded}<p class="rail-note" role="status">{t("common.loading")}</p>
            {:else if recordsError}<p class="rail-note">{t("common.loadFailedWith", { error: recordsError })}</p>
            {:else}<p class="rail-note">{t(sessTab === "turns" ? "sess.empty" : "ep.empty")}</p>{/if}
          {/each}
        </div>
      {:else}
      <div class="rail-group">
        <div class="rail-heading"><span>{t("mem.rail")}</span><span class="tnum">{filtered.length < chats.length ? t("mem.railCount", { shown: filtered.length, total: chats.length }) : chats.length}</span></div>
        <div class="search"><Icon name="search" size={14} /><input class="input sm" type="search" placeholder={t("mem.search")} aria-label={t("mem.search")} bind:value={query} /></div>
        {#if hideableCount > 0}
          <div class="rail-filter"><Checkbox checked={hiding} onchange={(next) => (hideChoice = next)} label={t("mem.hideLeft", { n: hideableCount })} title={t("mem.hideLeftHint")} /></div>
        {/if}
      </div>
      <div class="rail-list">
        {#each filtered as c (c.scopeKey)}
          <button class="rail-item" type="button" aria-current={selected === c.scopeKey} onclick={() => select(c.scopeKey)} title={c.scopeKey}>
            <Icon name={chatIcon(c.chatType)} />
            <span class="truncate grow">{chatName(c)}</span>
            <span class="meta">{c.isMember ? chatKind(c.chatType) : t("mem.left")}</span>
          </button>
        {:else}
          {#if !loaded}<p class="rail-note" role="status">{t("common.loading")}</p>
          {:else if error}<p class="rail-note">{t("mem.chatsUnavailable")}</p>
          {:else}<p class="rail-note">{query.trim() ? t("mem.noMatch") : t("mem.noChats")}</p>{/if}
        {/each}
      </div>
      {/if}
    </nav>

    <section class="workspace" bind:this={workspace}>
      {#if mode === "sessions"}
        <div class="workspace-header">
          {#if recordChat?.chat}{@render chatHeader(recordChat.chat)}
          {:else}<div class="stack"><h2 class="truncate">{recordChat?.name ?? t("sess.mode")}</h2>{#if recordChat}<span class="cell-sub"><span class="mono">{recordChat.scopeKey}</span></span>{/if}</div>{/if}
        </div>
        <Tabs label={t("sess.tabs")} value={sessTab} onchange={switchSessTab} options={[{ value: "turns", label: t("sess.tab.turns") }, { value: "episodes", label: t("sess.tab.episodes") }]} />
        <div class="workspace-body">
          {#key recordScope + "|" + sessTab + "|" + revision}
            {#if sessTab === "episodes"}<EpisodesPanel scope={recordScope} onchanged={() => void loadRecordScopes()} />
            {:else if recordScope}<SessionsPanel scope={recordScope} />
            {:else if recordsLoaded}<div class="card"><Empty icon="inbox" title={t("sess.empty")} hint={t("sess.emptyHint")} /></div>{/if}
          {/key}
        </div>
      {:else if mode === "markdown"}
        <div class="workspace-header">
          {#if chat}{@render chatHeader(chat)}{:else}<h2>{t("kb.global")}</h2>{/if}
        </div>
        <Tabs label={t("kb.tabs")} value={kbTab} onchange={switchKbTab} options={kbTabs} />
        <div class="workspace-body">
          {#key selected + "|" + kbTab}
            {#if kbTab === "search"}<KbSearchPanel scope={selected} />
            {:else if kbTab === "sharing"}<KbSharingPanel {chats} />
            {:else if kbTab === "answer"}<KbAnswerPanel scope={selected} />
            {:else if kbTab === "sources"}<KbSourcesPanel scope={selected} {chats} />
            {:else}<KnowledgePanel scope={selected} scopeLabel={chat ? chatName(chat) : t("kb.global")} />{/if}
          {/key}
        </div>
      {:else if selected === "people"}
        <div class="workspace-header"><div class="stack"><h2>{t("ppl.title")}</h2><span class="cell-sub">{t("ppl.desc")}</span></div></div>
        <div class="workspace-body"><PeoplePanel /></div>
      {:else if selected === "global"}
        <div class="workspace-header"><div class="stack"><h2>{t("mem.global")}</h2><span class="cell-sub">{t("mem.globalDesc")}</span></div></div>
        <Tabs label={t("mem.tabs")} value={tab === "recall" ? "recall" : "memory"} onchange={switchTab} options={[{ value: "memory", label: t("mem.tab.memory") }, { value: "recall", label: t("mem.tab.recall") }]} />
        <div class="workspace-body">
          {#if tab === "recall"}<RecallTester scope="global" />{:else}<MemoryPanel scope="global" scopeLabel={t("mem.global")} />{/if}
        </div>
      {:else if chat}
        <div class="workspace-header">
          {@render chatHeader(chat)}
          <button class="btn sm" type="button" onclick={() => (drawer = open<Drawers, "conversation">("conversation", { scopeKey: chat.scopeKey, scopeLabel: chatName(chat) }))}><Icon name="message" size={14} />{t("conv.button")}</button>
          <button class="btn sm" type="button" onclick={() => (drawer = open<Drawers, "budget">("budget", { scopeKey: chat.scopeKey, scopeLabel: chatName(chat) }))}><Icon name="settings" size={14} />{t("ctxb.button")}</button>
          <button class="btn sm" type="button" onclick={() => (drawer = open<Drawers, "learning">("learning", { scopeKey: chat.scopeKey, scopeLabel: chatName(chat) }))}><Icon name="sparkles" size={14} />{t("lchat.button")}</button>
          <button class="btn sm" type="button" onclick={() => (drawer = open<Drawers, "override">("override", { scopeKey: chat.scopeKey }))}><Icon name="bot" size={14} />{t("mem.tab.persona")}</button>
        </div>
        {#if !chat.isMember}
          <div class="workspace-alert">
            <Notice tone="warn">
              <div class="notice-row">
                <span class="grow"><strong>{t("mem.notMember")}</strong> {t("mem.notMemberBody")}</span>
                <button class="btn danger-solid" type="button" onclick={() => (drawer = open<Drawers, "purge">("purge", { chat }))}><Icon name="trash" size={14} />{t("mem.purge")}</button>
              </div>
            </Notice>
          </div>
        {/if}
        <Tabs label={t("mem.tabs")} value={tab} onchange={switchTab} options={[
          { value: "memory", label: t("mem.tab.memory") }, { value: "summary", label: t("mem.tab.summary") }, { value: "recall", label: t("mem.tab.recall") },
        ]} />
        <div class="workspace-body">
          <!-- Asked for when it is opened; it belongs to the conversation, not to one of its views. -->
          {#key chat.scopeKey + "|" + revision}<ReplyDiagnostics scopeKey={chat.scopeKey} />{/key}
          {#key chat.scopeKey + "|" + tab + "|" + revision}
            {#if tab === "memory"}<MemoryPanel scope={chat.scopeKey} scopeLabel={chatName(chat)} />
            {:else if tab === "recall"}<RecallTester scope={chat.scopeKey} />
            {:else}<SummaryPanel scopeKey={chat.scopeKey} />{/if}
          {/key}
        </div>
      {/if}
    </section>
  </div>
</div>

{#if drawer.kind === "purge"}
  {@const target = drawer.chat}
  <PurgeChatDrawer chat={target} rules={acl.filter((rule) => rule.scopeKey === target.scopeKey)} onclose={closeDrawer} onpurged={purged} />
{:else if drawer.kind === "conversation"}<ConversationDrawer scopeKey={drawer.scopeKey} scopeLabel={drawer.scopeLabel} onclose={closeDrawer} onsaved={closeDrawer} />
{:else if drawer.kind === "budget"}<ContextBudgetDrawer scopeKey={drawer.scopeKey} scopeLabel={drawer.scopeLabel} onclose={closeDrawer} onsaved={closeDrawer} />
{:else if drawer.kind === "learning"}<LearningChatDrawer scopeKey={drawer.scopeKey} scopeLabel={drawer.scopeLabel} onclose={closeDrawer} onsaved={closeDrawer} />
{:else if drawer.kind === "override"}<OverrideDrawer scopeKey={drawer.scopeKey} {chats} onclose={closeDrawer} onsaved={closeDrawer} />{/if}

<style>
  /*
   * A column whose last item, the split, takes the height the window leaves (styles.css: `.main:has(.split)`): the
   * chat list and the workspace scroll inside the frame and the page does not, with the log dock open or closed.
   * At 860px and below the shared rules stack the two and the page scrolls.
   */
  .memory-tab { display: flex; flex-direction: column; flex: 1 1 auto; gap: 12px; min-width: 0; min-height: 0; margin-top: 20px; }
  .memory-tab > :global(.notice) { flex-shrink: 0; margin: 0; }
  .rail-filter { margin-top: 8px; font-size: var(--text-sm); color: var(--fg-2); }
</style>
