<script lang="ts">
  import Badge from "../components/Badge.svelte";
  import Checkbox from "../components/Checkbox.svelte";
  import Empty from "../components/Empty.svelte";
  import Icon from "../components/Icon.svelte";
  import Notice from "../components/Notice.svelte";
  import PageHeader from "../components/PageHeader.svelte";
  import Segmented from "../components/Segmented.svelte";
  import Select, { type SelectOption } from "../components/Select.svelte";
  import { api, enc, errorText } from "../lib/api";
  import { CAPABILITY_HINTS, CAPABILITY_LABELS, chatKind, datetime, ROLE_LABELS, sortCapabilities } from "../lib/format";
  import type {
    AclRule, ChannelInstance, Chat, KnownUser, PermissionDirectory, PermissionInspection, PermissionPreset, PermissionSubject, RoleSubject,
  } from "../lib/types";
  import { confirmAction, hashParams, toast } from "../lib/ui.svelte";

  type Directory = "users" | "chats";

  const PAGE = 50;
  const PRESETS: Array<{ id: PermissionPreset; label: string; hint: string }> = [
    { id: "viewer", label: "只聊", hint: "只能和机器人对话" },
    { id: "moderator", label: "群管", hint: "对话，加上群管理" },
    { id: "automation", label: "任务管理", hint: "对话，加上定时任务" },
    { id: "admin", label: "全权管理", hint: "对话、管理、任务和授权" },
  ];
  const ROLES: Array<{ id: RoleSubject; icon: string }> = [{ id: "everyone", icon: "users" }, { id: "chat_admin", icon: "shield" }];
  const EVERYONE: PermissionSubject = { kind: "role", role: "everyone" };
  /** Platform ids are opaque: anything without whitespace or a colon. */
  const RAW_ID = /^[^\s:]{1,128}$/;

  /** Channel instance a scope key belongs to; empty for `global`. */
  const instanceOf = (key: string | null) => (key && key !== "global" && key.includes(":") ? key.slice(0, key.indexOf(":")) : "");
  /** One string per subject: the role name, or `<instanceId>:<userId>` (also how global user rules are stored). */
  const subjectKey = (s: PermissionSubject) => (s.kind === "role" ? s.role : s.instanceId + ":" + s.userId);

  /** A role name, a bare user id (the instance then comes from the scope), or `<instanceId>:<userId>`. */
  function parseSubject(raw: string | null, scope: string): PermissionSubject | null {
    if (!raw) return null;
    if (raw === "everyone" || raw === "chat_admin") return { kind: "role", role: raw };
    const cut = raw.indexOf(":");
    const instanceId = cut > 0 ? raw.slice(0, cut) : instanceOf(scope);
    const userId = cut > 0 ? raw.slice(cut + 1) : raw;
    return RAW_ID.test(userId) && (instanceId === "" || RAW_ID.test(instanceId)) ? { kind: "user", instanceId, userId } : null;
  }

  // `#/permissions?scope=<scopeKey>&subject=everyone` preselects both sides (the link from 会话与记忆).
  const params = hashParams();

  let directory = $state<Directory>("users");
  let query = $state("");
  let users = $state<KnownUser[]>([]);
  let chatItems = $state<Chat[]>([]);
  let total = $state(0);
  let dirLoading = $state(true);
  let dirError = $state("");

  let presets = $state<Record<PermissionPreset, string[]>>({
    viewer: ["chat"], moderator: ["chat", "mod"], automation: ["chat", "task"], admin: ["chat", "mod", "task", "acl"],
  });
  let grantable = $state<string[]>(["chat", "mod", "task", "acl"]);

  let chats = $state<Chat[]>([]);
  let rules = $state<AclRule[]>([]);
  let scopeKey = $state(params.get("scope") || "global");
  let subject = $state<PermissionSubject>(parseSubject(params.get("subject"), params.get("scope") || "global") ?? EVERYONE);
  /** Directory rows already seen (by subject key), so a picked user keeps its name after the list changes. */
  let seen = $state<Record<string, KnownUser>>({});
  let channels = $state<ChannelInstance[]>([]);

  /** The channel instance a known user belongs to: where they were last seen, else the first one of their platform. */
  const instanceFor = (user: KnownUser) =>
    instanceOf(user.lastSeenScope) || (channels.find((c) => c.platform === user.platform)?.id ?? "");
  const userSubject = (user: KnownUser): PermissionSubject => ({ kind: "user", instanceId: instanceFor(user), userId: user.userId });
  const remember = (user: KnownUser) => { seen[subjectKey(userSubject(user))] = user; };

  let inspection = $state<PermissionInspection | null>(null);
  let inspecting = $state(true);
  let inspectError = $state("");
  let draft = $state<string[]>([]);
  let busy = $state(false);

  // ---- Left column: directory -------------------------------------------------

  let dirSeq = 0;
  async function loadDirectory(more = false) {
    const seq = ++dirSeq;
    const which = directory;
    const offset = more ? (which === "users" ? users.length : chatItems.length) : 0;
    dirLoading = true;
    try {
      const data = await api<PermissionDirectory<KnownUser | Chat>>(
        "permissions?directory=" + which + "&q=" + enc(query.trim()) + "&limit=" + PAGE + "&offset=" + offset,
      );
      if (seq !== dirSeq) return;
      if (which === "users") {
        const page = data.items as KnownUser[];
        users = more ? [...users, ...page] : page;
        for (const user of page) remember(user);
      } else {
        const page = data.items as Chat[];
        chatItems = more ? [...chatItems, ...page] : page;
      }
      total = data.total;
      presets = data.presets;
      grantable = sortCapabilities(data.grantableCapabilities);
      dirError = "";
    } catch (err) {
      if (seq === dirSeq) dirError = errorText(err);
    } finally {
      if (seq === dirSeq) dirLoading = false;
    }
  }

  $effect(() => {
    void directory;
    const timer = setTimeout(() => loadDirectory(), query.trim() ? 220 : 0);
    return () => clearTimeout(timer);
  });

  const shown = $derived(directory === "users" ? users.length : chatItems.length);
  /** A search that matches nobody can still be used as a user id of the scope's (or the first) channel instance. */
  const manualSubject = $derived.by((): PermissionSubject | null => {
    const id = query.trim();
    if (directory !== "users" || id.length < 4 || !RAW_ID.test(id) || users.some((user) => user.userId === id)) return null;
    return { kind: "user", instanceId: instanceOf(scopeKey) || (channels[0]?.id ?? ""), userId: id };
  });

  // ---- Right column: scope + inspection --------------------------------------

  async function loadChats() {
    try {
      const data = await api<{ chats: Chat[]; acl: AclRule[] }>("chats");
      chats = data.chats.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
      rules = data.acl;
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }
  loadChats();
  api<{ channels: ChannelInstance[] }>("channels").then((data) => { channels = data.channels; }).catch(() => {});

  // A subject id from the link has no name yet: look it up once.
  if (subject.kind === "user") {
    const id = subject.userId;
    api<PermissionDirectory<KnownUser>>("permissions?directory=users&q=" + enc(id) + "&limit=10")
      .then((data) => { for (const user of data.items) if (user.userId === id) remember(user); })
      .catch(() => {});
  }

  /** How the API takes a subject: the role or user id, plus the channel instance for a user in the `global` scope. */
  const subjectBody = (s: PermissionSubject) =>
    s.kind === "role" ? { subject: s.role } : { subject: s.userId, ...(s.instanceId ? { instanceId: s.instanceId } : {}) };

  let inspectSeq = 0;
  async function inspect() {
    const seq = ++inspectSeq;
    inspecting = true;
    try {
      const body = subjectBody(subject);
      const data = await api<PermissionInspection>(
        "permissions?scopeKey=" + enc(scopeKey) + "&subject=" + enc(body.subject) + ("instanceId" in body ? "&instanceId=" + enc(body.instanceId) : ""),
      );
      if (seq !== inspectSeq) return;
      inspection = data;
      draft = sortCapabilities(data.explicitRule?.capabilities ?? []);
      inspectError = "";
    } catch (err) {
      if (seq !== inspectSeq) return;
      inspection = null;
      inspectError = errorText(err);
    } finally {
      if (seq === inspectSeq) inspecting = false;
    }
  }
  $effect(() => { void scopeKey; void subject; inspect(); });

  /** Group moderation only counts in group scopes (`<instanceId>:chat:…`). */
  const modApplies = $derived(/^[^:]+:chat:/.test(scopeKey));
  const scopeName = (key: string) =>
    key === "global" ? "全局" : (chats.find((chat) => chat.scopeKey === key)?.title || key);

  const scopeOptions = $derived.by(() => {
    const list: Array<SelectOption<string>> = [{ value: "global", label: "全局", hint: "对所有会话生效 · global" }];
    for (const chat of chats) {
      list.push({
        value: chat.scopeKey,
        label: chat.title || chat.chatId,
        hint: chatKind(chat.chatType) + " · " + chat.scopeKey + (chat.isMember ? "" : " · 机器人已离开"),
      });
    }
    const dm = subject.kind === "user" && subject.instanceId ? subject.instanceId + ":dm:" + subject.userId : "";
    if (dm && !list.some((option) => option.value === dm)) list.push({ value: dm, label: "与这位用户的私聊", hint: dm });
    if (!list.some((option) => option.value === scopeKey)) list.push({ value: scopeKey, label: scopeKey, hint: "机器人还不认识这个会话" });
    return list;
  });

  const subjectUser = $derived(subject.kind === "user" ? (seen[subjectKey(subject)] ?? null) : null);
  const subjectTitle = $derived(
    subject.kind === "user" ? (subjectUser?.displayName || "用户 " + subject.userId) : (ROLE_LABELS[subject.role] ?? subject.role),
  );

  const explicit = $derived(sortCapabilities(inspection?.explicitRule?.capabilities ?? []));
  const effective = $derived(sortCapabilities(inspection?.effective ?? []));
  const isOwner = $derived(inspection?.sources.some((source) => source.kind === "owner") ?? false);
  const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((cap) => b.includes(cap));
  const activePreset = $derived(explicit.length ? (PRESETS.find((preset) => same(presets[preset.id] ?? [], explicit))?.id ?? null) : null);
  const draftDirty = $derived(!same(draft, explicit));
  /** Granted here but not in force (管理 only counts in group chats). */
  const dormant = $derived(explicit.filter((cap) => !effective.includes(cap)));
  const scopeRules = $derived(rules.filter((rule) => rule.scopeKey === scopeKey));

  function ruleSubject(rule: AclRule): PermissionSubject {
    if (rule.subjectType === "role") return { kind: "role", role: rule.subjectId as RoleSubject };
    // A user rule in `global` is stored as `<instanceId>:<userId>`; elsewhere the scope names the instance.
    const cut = rule.scopeKey === "global" ? rule.subjectId.indexOf(":") : -1;
    return cut > 0
      ? { kind: "user", instanceId: rule.subjectId.slice(0, cut), userId: rule.subjectId.slice(cut + 1) }
      : { kind: "user", instanceId: instanceOf(rule.scopeKey), userId: rule.subjectId };
  }
  function ruleWho(rule: AclRule) {
    const who = ruleSubject(rule);
    return who.kind === "role" ? (ROLE_LABELS[who.role] ?? who.role) : (seen[subjectKey(who)]?.displayName || "用户 " + who.userId);
  }
  /** In a conversation scope the instance always comes from the scope, so only the user id has to match. */
  const isSubject = (who: PermissionSubject) =>
    who.kind === "user" && subject.kind === "user" && scopeKey !== "global" ? who.userId === subject.userId : subjectKey(who) === subjectKey(subject);
  const isExplicit = (rule: AclRule) => rule.scopeKey === scopeKey && isSubject(ruleSubject(rule));

  function pickSubject(next: PermissionSubject) {
    // A private-chat scope belongs to one user; it does not follow to the next subject.
    const ownDm = next.kind === "user" ? next.instanceId + ":dm:" + next.userId : "";
    if (/^[^:]+:dm:/.test(scopeKey) && scopeKey !== ownDm && !chats.some((chat) => chat.scopeKey === scopeKey)) scopeKey = "global";
    subject = next;
  }

  function toggleCap(cap: string, on: boolean) {
    draft = sortCapabilities(on ? [...draft, cap] : draft.filter((item) => item !== cap));
  }

  async function change(action: () => Promise<unknown>, done: string) {
    busy = true;
    try {
      await action();
      toast(done);
      await Promise.all([inspect(), loadChats()]);
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = false;
    }
  }

  const applyPreset = (preset: (typeof PRESETS)[number]) =>
    change(() => api("permissions/grant", "PUT", { scopeKey, ...subjectBody(subject), preset: preset.id }), "已设为“" + preset.label + "”");

  const saveCustom = () =>
    change(() => api("permissions/grant", "PUT", { scopeKey, ...subjectBody(subject), capabilities: draft }), "已保存自定义权限");

  async function revoke() {
    const ok = await confirmAction({
      title: "撤销 " + subjectTitle + " 的显式规则？",
      body: "只删除在“" + scopeName(scopeKey) + "”里单独授予的权限。来自其他规则的权限不受影响。",
      confirmLabel: "撤销显式规则", danger: true,
    });
    if (ok) await change(() => api("permissions/revoke", "DELETE", { scopeKey, ...subjectBody(subject) }), "已撤销显式规则");
  }

  function chatIcon(type: string) {
    return type === "channel" ? "radio" : type === "private" ? "user" : "users";
  }
</script>

<PageHeader title="权限" description="谁可以在哪里对机器人做什么。先选对象和范围，右侧同时显示单独授予的规则和实际生效的权限。" />

<div class="split">
  <nav class="rail" aria-label="授权对象">
    <div class="rail-group">
      <div class="rail-switch">
        <Segmented label="目录" value={directory} onchange={(value) => (directory = value)} options={[
          { value: "users", label: "已知用户" },
          { value: "chats", label: "会话" },
        ]} />
      </div>
      <div class="search">
        <Icon name="search" size={14} />
        <input class="input sm" type="search" placeholder={directory === "users" ? "姓名、@用户名或用户 ID" : "名称、@用户名或会话 ID"} bind:value={query} aria-label="搜索" />
      </div>
    </div>
    <div class="rail-group">
      <div class="rail-heading"><span>快捷对象</span></div>
      {#each ROLES as role (role.id)}
        <button class="rail-item" type="button" aria-current={subject.kind === "role" && subject.role === role.id} onclick={() => pickSubject({ kind: "role", role: role.id })}>
          <Icon name={role.icon} /><span class="truncate grow">{ROLE_LABELS[role.id]}</span><span class="meta mono">{role.id}</span>
        </button>
      {/each}
    </div>
    <div class="rail-group rail-group-head">
      <div class="rail-heading"><span>{directory === "users" ? "选择用户作为对象" : "选择会话作为范围"}</span><span class="tnum">{total}</span></div>
    </div>
    <div class="rail-list">
      {#if dirError}<p class="rail-note danger-fg">{dirError}</p>{/if}
      {#if manualSubject}
        {@const manual = manualSubject}
        <button class="rail-item" type="button" aria-current={subjectKey(subject) === subjectKey(manual)} onclick={() => pickSubject(manual)}>
          <Icon name="plus" /><span class="truncate grow">使用用户 ID</span><span class="meta mono">{manual.kind === "user" ? manual.userId : ""}</span>
        </button>
      {/if}
      {#if directory === "users"}
        {#each users as user (user.platform + ":" + user.userId)}
          <button class="rail-item" type="button" aria-current={subjectKey(subject) === subjectKey(userSubject(user))} onclick={() => pickSubject(userSubject(user))} title={user.displayName + " · " + user.platform + " · " + user.userId}>
            <Icon name="user" />
            <span class="truncate grow">{user.displayName || user.userId}</span>
            <span class="meta truncate">{user.isBot ? "机器人" : user.username ? "@" + user.username : user.userId}</span>
          </button>
        {:else}
          {#if !dirLoading && !manualSubject}<p class="rail-note">{query.trim() ? "没有匹配的用户。可以直接输入完整的用户 ID。" : "还没有见过任何用户"}</p>{/if}
        {/each}
      {:else}
        {#each chatItems as chat (chat.scopeKey)}
          <button class="rail-item" type="button" aria-current={scopeKey === chat.scopeKey}
            onclick={() => { scopeKey = chat.scopeKey; }} title={chat.title + " · " + chat.scopeKey}>
            <Icon name={chatIcon(chat.chatType)} />
            <span class="truncate grow">{chat.title || chat.chatId}</span>
            <span class="meta">{chat.isMember ? chatKind(chat.chatType) : "已离开"}</span>
          </button>
        {:else}
          {#if !dirLoading}<p class="rail-note">{query.trim() ? "没有匹配的会话" : "机器人还没有加入任何会话"}</p>{/if}
        {/each}
      {/if}
      {#if shown < total}
        <button class="btn ghost sm rail-more" type="button" disabled={dirLoading} onclick={() => loadDirectory(true)}>{dirLoading ? "加载中…" : "加载更多（还有 " + (total - shown) + " 个）"}</button>
      {/if}
    </div>
  </nav>

  <section class="workspace">
    <div class="workspace-header">
      <div class="stack grow">
        <h2 class="truncate">{subjectTitle}</h2>
        <span class="cell-sub">
          {#if subject.kind === "user"}
            <Badge>用户</Badge><span class="mono">{subject.userId}</span>
            {#if subject.instanceId}<span class="mono">{subject.instanceId}</span>{/if}
            {#if subjectUser?.username}<span class="mono">@{subjectUser.username}</span>{/if}
            {#if subjectUser?.isBot}<Badge tone="warn">机器人账号</Badge>{/if}
          {:else}
            <Badge>角色</Badge><span class="mono">{subject.role}</span>
            <span>{subject.role === "everyone" ? "范围内的每一位成员" : "群聊里的管理员"}</span>
          {/if}
        </span>
      </div>
      <div class="perm-scope">
        <span class="field-label">作用范围</span>
        <Select label="作用范围" options={scopeOptions} bind:value={scopeKey} />
      </div>
    </div>

    <div class="workspace-body">
      {#if inspectError}<Notice tone="danger">{inspectError}</Notice>{/if}
      {#if isOwner}
        <Notice>这是主人账号，始终拥有全部权限（包括只属于主人的“系统”权限），不需要也不受显式规则影响。</Notice>
      {/if}
      {#if inspection?.previewStatus === "partial"}
        <Notice tone="warn">暂时无法向聊天平台确认这位用户是不是群管理员，下面的生效权限没有计入“群管理员”规则，实际可能更多。</Notice>
      {/if}

      <div class="perm-grid">
        <div class="card">
          <div class="card-header">
            <span class="card-title grow">显式授权规则</span>
            {#if inspection?.explicitRule}<Badge tone="accent">已单独授权</Badge>{:else if !inspecting}<Badge>无</Badge>{/if}
          </div>
          <div class="card-body perm-block">
            {#if inspection?.explicitRule}
              <span class="perm-caps">{#each explicit as cap (cap)}<Badge>{CAPABILITY_LABELS[cap] ?? cap}</Badge>{/each}</span>
              <span class="fg-3 perm-note">在“{scopeName(scopeKey)}”里单独授予，{datetime(inspection.explicitRule.createdAt)} 创建。</span>
              {#if dormant.length}
                <span class="warn-fg perm-note">{dormant.map((cap) => "“" + (CAPABILITY_LABELS[cap] ?? cap) + "”").join("、")}在这个范围里不生效：群管理只对群聊有效。</span>
              {/if}
            {:else if inspecting && !inspection}
              <div class="skeleton"><span></span><span></span></div>
            {:else}
              <span class="fg-3 perm-note">没有在“{scopeName(scopeKey)}”里为这个对象单独授权。用下面的角色预设一键授予。</span>
            {/if}
          </div>
        </div>

        <div class="card">
          <div class="card-header">
            <span class="card-title grow">实际生效权限</span>
            <Badge tone={effective.length ? "ok" : "neutral"} dot>{effective.length ? effective.length + " 项生效" : "无权限"}</Badge>
          </div>
          <div class="card-body perm-block">
            {#if inspecting && !inspection}
              <div class="skeleton"><span></span><span></span></div>
            {:else}
              {#if effective.length}
                <span class="perm-caps">{#each effective as cap (cap)}<Badge tone="ok">{CAPABILITY_LABELS[cap] ?? cap}</Badge>{/each}</span>
              {:else}
                <span class="fg-3 perm-note">这个对象在这里不能使用机器人。</span>
              {/if}
              {#if inspection?.sources.length}
                <div class="perm-sources">
                  <span class="perm-sources-title">来源</span>
                  {#each inspection.sources as source, index (index)}
                    <div class="perm-source">
                      {#if source.kind === "owner"}
                        <Icon name="key" size={14} />
                        <span class="grow">主人账号</span>
                        <Badge outline>全部权限</Badge>
                      {:else}
                        <Icon name={source.rule.subjectType === "role" ? "users" : "user"} size={14} />
                        <span class="grow perm-source-text">
                          <span>{scopeName(source.rule.scopeKey)} · {ruleWho(source.rule)}</span>
                          <span class="fg-3">{isExplicit(source.rule) ? "上面的显式规则" : source.rule.subjectType === "role" ? "角色规则" : source.rule.scopeKey === "global" ? "全局用户规则" : "用户规则"}</span>
                        </span>
                        <span class="perm-caps">{#each sortCapabilities(source.rule.capabilities) as cap (cap)}<Badge outline>{CAPABILITY_LABELS[cap] ?? cap}</Badge>{/each}</span>
                      {/if}
                    </div>
                  {/each}
                </div>
              {/if}
            {/if}
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div class="stack grow">
            <span class="card-title">调整授权</span>
            <span class="cell-sub">为“{subjectTitle}”设置在“{scopeName(scopeKey)}”里的显式规则，立即生效。</span>
          </div>
        </div>
        <div class="card-body form">
          <div class="field" role="group" aria-label="角色预设">
            <span class="field-label">角色预设</span>
            <div class="preset-grid">
              {#each PRESETS as preset (preset.id)}
                <button class="preset" type="button" aria-pressed={activePreset === preset.id} disabled={busy || inspecting} onclick={() => applyPreset(preset)}>
                  <span class="preset-title">{preset.label}{#if activePreset === preset.id}<Icon name="check" size={14} />{/if}</span>
                  <span class="preset-hint">{preset.hint}</span>
                  <span class="preset-caps">{(presets[preset.id] ?? []).map((cap) => CAPABILITY_LABELS[cap] ?? cap).join(" · ")}</span>
                </button>
              {/each}
            </div>
            <span class="field-hint">点一下就把显式规则替换成这组权限。</span>
          </div>
          <div class="field" role="group" aria-label="自定义权限">
            <span class="field-label">自定义权限</span>
            <div class="check-list">
              {#each grantable as cap (cap)}
                <Checkbox checked={draft.includes(cap)} disabled={busy} onchange={(on) => toggleCap(cap, on)}
                  label={CAPABILITY_LABELS[cap] ?? cap} description={CAPABILITY_HINTS[cap] ?? ""} meta={cap} metaMono />
              {/each}
            </div>
            {#if !modApplies}<span class="field-hint">“管理”只在群聊范围里生效，在当前范围里授予也不会起作用。</span>{/if}
          </div>
        </div>
        <div class="card-footer">
          <button class="btn danger" type="button" disabled={busy || !inspection?.explicitRule} onclick={revoke}>撤销显式规则</button>
          <span class="grow"></span>
          {#if draftDirty && !draft.length}<span>要清空全部权限，请用“撤销显式规则”。</span>{/if}
          <button class="btn" type="button" disabled={busy || !draftDirty} onclick={() => (draft = explicit)}>还原</button>
          <button class="btn primary" type="button" disabled={busy || !draftDirty || !draft.length} onclick={saveCustom}>{busy ? "保存中…" : "保存自定义权限"}</button>
        </div>
      </div>

      <div class="card table-scroll">
        <div class="card-band"><span class="band-title">“{scopeName(scopeKey)}”里的全部显式规则</span><span class="tnum">{scopeRules.length} 条</span></div>
        <table class="table">
          <thead><tr><th>对象</th><th>权限</th><th>授权时间</th><th class="right">操作</th></tr></thead>
          <tbody>
            {#each scopeRules as rule (rule.subjectType + rule.subjectId)}
              <tr>
                <td>
                  <div class="cell">
                    <span class="cell-title">{ruleWho(rule)}</span>
                    <span class="cell-sub"><span class="mono">{rule.subjectId}</span>{rule.subjectType === "role" ? "角色" : "用户"}</span>
                  </div>
                </td>
                <td><span class="perm-caps">{#each sortCapabilities(rule.capabilities) as cap (cap)}<Badge>{CAPABILITY_LABELS[cap] ?? cap}</Badge>{/each}</span></td>
                <td class="tnum fg-2 nowrap">{datetime(rule.createdAt)}</td>
                <td>
                  <div class="row-actions">
                    {#if isExplicit(rule)}<Badge tone="accent">正在查看</Badge>
                    {:else}<button class="btn ghost" type="button" onclick={() => pickSubject(ruleSubject(rule))}>查看</button>{/if}
                  </div>
                </td>
              </tr>
            {:else}
              <tr><td class="empty-cell" colspan="4"><Empty icon="shield" title="这个范围里没有显式规则" hint="默认只有主人能使用和管理机器人。" /></td></tr>
            {/each}
          </tbody>
        </table>
      </div>
    </div>
  </section>
</div>
