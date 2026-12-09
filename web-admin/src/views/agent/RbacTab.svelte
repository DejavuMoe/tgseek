<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Checkbox from "../../components/Checkbox.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import Select, { type SelectOption } from "../../components/Select.svelte";
  import Switch from "../../components/Switch.svelte";
  import { api, errorText } from "../../lib/api";
  import { chatKind } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { AclRule, ChannelInstance, Chat } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import { capHint, capLabel, roleLabel, sortCapabilities } from "../labels";

  type Subject = { kind: "role"; role: string } | { kind: "user"; instanceId: string; userId: string };

  const RAW_ID = /^[^\s:]{1,128}$/;
  const instanceOf = (key: string) => (key !== "global" && key.includes(":") ? key.slice(0, key.indexOf(":")) : "");
  const subjectKey = (s: Subject) => (s.kind === "role" ? s.role : s.instanceId + ":" + s.userId);
  const body = (s: Subject) => (s.kind === "role" ? { subject: s.role } : { subject: s.userId, ...(s.instanceId ? { instanceId: s.instanceId } : {}) });

  let chats = $state<Chat[]>([]);
  let rules = $state<AclRule[]>([]);
  let channels = $state<ChannelInstance[]>([]);
  let grantable = $state<string[]>(["chat", "mod", "task", "acl", "code"]);
  let scopeKey = $state("global");
  let error = $state("");
  let busy = $state(false);
  let newUser = $state("");
  let newInstance = $state("");
  let userError = $state("");

  async function load() {
    try {
      const [c, ch, dir] = await Promise.all([
        api<{ chats: Chat[]; acl: AclRule[] }>("chats"),
        api<{ channels: ChannelInstance[] }>("channels").catch(() => ({ channels: [] as ChannelInstance[] })),
        api<{ grantableCapabilities: string[] }>("permissions?directory=users&limit=1").catch(() => null),
      ]);
      chats = c.chats.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
      rules = c.acl;
      channels = ch.channels;
      if (dir) grantable = sortCapabilities(dir.grantableCapabilities);
      error = "";
    } catch (err) {
      error = errorText(err);
    }
  }
  void load();

  const scopeOptions = $derived<Array<SelectOption<string>>>([
    { value: "global", label: t("rbac.scopeGlobal"), hint: t("rbac.scopeGlobalHint") },
    ...chats.map((chat) => ({ value: chat.scopeKey, label: chat.title || chat.chatId, hint: chatKind(chat.chatType) + " · " + chat.scopeKey })),
  ]);

  function ruleSubject(rule: AclRule): Subject {
    if (rule.subjectType === "role") return { kind: "role", role: rule.subjectId };
    const cut = rule.scopeKey === "global" ? rule.subjectId.indexOf(":") : -1;
    return cut > 0
      ? { kind: "user", instanceId: rule.subjectId.slice(0, cut), userId: rule.subjectId.slice(cut + 1) }
      : { kind: "user", instanceId: instanceOf(rule.scopeKey), userId: rule.subjectId };
  }

  /** Everyone and group admins are always rows; every user rule of the scope joins them. */
  const rows = $derived.by(() => {
    const scoped = rules.filter((rule) => rule.scopeKey === scopeKey);
    const list: Array<{ subject: Subject; caps: string[] }> = (["everyone", "chat_admin"] as const).map((role) => ({
      subject: { kind: "role", role }, caps: scoped.find((rule) => rule.subjectType === "role" && rule.subjectId === role)?.capabilities ?? [],
    }));
    for (const rule of scoped) if (rule.subjectType === "user") list.push({ subject: ruleSubject(rule), caps: rule.capabilities });
    return list;
  });
  const instanceChoice = $derived(newInstance || instanceOf(scopeKey) || channels[0]?.id || "");
  const who = (s: Subject) => (s.kind === "role" ? roleLabel(s.role) : t("rbac.rowUser", { id: s.userId }));
  const scopeName = $derived(scopeKey === "global" ? t("rbac.scopeGlobal") : (chats.find((chat) => chat.scopeKey === scopeKey)?.title || scopeKey));

  async function setCaps(subject: Subject, caps: string[]) {
    busy = true;
    try {
      if (caps.length) await api("permissions/grant", "PUT", { scopeKey, ...body(subject), capabilities: sortCapabilities(caps) });
      else await api("permissions/revoke", "DELETE", { scopeKey, ...body(subject) });
      toast(caps.length ? t("rbac.saved") : t("rbac.revoked"));
      await load();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = false;
    }
  }

  const toggle = (row: { subject: Subject; caps: string[] }, cap: string, on: boolean) => setCaps(row.subject, on ? [...row.caps, cap] : row.caps.filter((item) => item !== cap));

  async function revokeRow(row: { subject: Subject; caps: string[] }) {
    if (!(await confirmAction({ title: t("rbac.revokeTitle", { who: who(row.subject), scope: scopeName }), body: t("rbac.revokeBody"), confirmLabel: t("rbac.revoke"), danger: true }))) return;
    await setCaps(row.subject, []);
  }

  async function addUser() {
    userError = "";
    const userId = newUser.trim();
    if (!RAW_ID.test(userId)) { userError = t("rbac.invalidUser"); return; }
    await setCaps({ kind: "user", instanceId: instanceChoice, userId }, ["chat"]);
    newUser = "";
  }

  // ---- Join verification (per group chat) ----
  const groups = $derived(chats.filter((chat) => chat.chatType === "group"));
  let drafts = $state<Record<string, number>>({});

  async function saveVerify(chat: Chat, patch: { enabled?: boolean; timeoutSec?: number; profileCheckEnabled?: boolean }) {
    try {
      const saved = await api<{ verifyEnabled: boolean; verifyTimeoutSec: number; profileCheckEnabled: boolean }>("chats/" + encodeURIComponent(chat.scopeKey) + "/verification", "PUT", patch);
      chat.verifyEnabled = saved.verifyEnabled;
      chat.verifyTimeoutSec = saved.verifyTimeoutSec;
      chat.profileCheckEnabled = saved.profileCheckEnabled;
      delete drafts[chat.scopeKey];
      toast(t("ver.saved"));
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }
</script>

{#if error}<Notice tone="danger">{error}</Notice>{/if}

<Section title={t("rbac.title")} description={t("rbac.desc")}>
  {#snippet actions()}
    <div class="scope-select"><Select size="sm" label={t("rbac.scope")} value={scopeKey} onchange={(next) => (scopeKey = next)} options={scopeOptions} /></div>
  {/snippet}
  <div class="card">
    <div class="table-scroll">
      <table class="table matrix">
        <thead>
          <tr>
            <th>{t("rbac.subject")}</th>
            {#each grantable as cap (cap)}<th class="center" title={capHint(cap)}>{capLabel(cap)}</th>{/each}
            <th></th>
          </tr>
        </thead>
        <tbody>
          <tr class="row-muted">
            <td><span class="cell-title">{t("rbac.owner")}</span><span class="cell-sub">{t("rbac.ownerNote")}</span></td>
            {#each grantable as cap (cap)}<td class="center"><span class="ok-fg"><Icon name="check" size={15} /></span></td>{/each}
            <td></td>
          </tr>
          {#each rows as row (subjectKey(row.subject))}
            <tr>
              <td>
                <span class="cell-title">{who(row.subject)}</span>
                {#if row.subject.kind === "user"}<span class="cell-sub mono break-anywhere">{row.subject.instanceId ? row.subject.instanceId + ":" : ""}{row.subject.userId}</span>{/if}
              </td>
              {#each grantable as cap (cap)}
                <td class="center">
                  <Checkbox checked={row.caps.includes(cap)} disabled={busy} hideLabel label={capLabel(cap) + " · " + who(row.subject)} title={capLabel(cap) + " · " + who(row.subject)} onchange={(on) => toggle(row, cap, on)} />
                </td>
              {/each}
              <td class="cell-actions">{#if row.caps.length}<button class="btn ghost sm danger-fg" type="button" disabled={busy} onclick={() => revokeRow(row)}>{t("rbac.revoke")}</button>{/if}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
    <div class="card-footer">
      <span class="fg-3 grow">{t("rbac.modNote")}</span>
    </div>
    <div class="card-body form">
      <span class="form-section-title">{t("rbac.addUser")}</span>
      <div class="form-grid three">
        <label class="field"><span class="field-label">{t("rbac.userInstance")}</span>
          <Select label={t("rbac.userInstance")} value={instanceChoice} onchange={(next) => (newInstance = next)}
            options={channels.map((channel) => ({ value: channel.id, label: channel.name, hint: channel.id }))} />
        </label>
        <label class="field"><span class="field-label">{t("rbac.userId")}</span>
          <input class="input mono" bind:value={newUser} autocomplete="off" spellcheck="false" onkeydown={(event) => { if (event.key === "Enter") void addUser(); }} />
        </label>
        <div class="field end"><button class="btn" type="button" disabled={busy || !newUser.trim()} onclick={addUser}><Icon name="plus" size={14} />{t("rbac.addRule")}</button></div>
      </div>
      {#if userError}<p class="form-error" role="alert">{userError}</p>{/if}
    </div>
  </div>
</Section>

<Section title={t("ver.title")} description={t("ver.desc")}>
  <div class="card">
    {#if groups.length === 0}
      <Empty icon="shield" title={t("ver.empty")} hint={t("ver.emptyHint")} />
    {:else}
      <div class="table-scroll">
        <table class="table">
          <thead><tr><th>{t("ver.col.chat")}</th><th class="cell-nowrap">{t("ver.col.enabled")}</th><th class="cell-nowrap">{t("ver.col.timeout")}</th><th class="cell-nowrap">{t("ver.col.profile")}</th><th class="cell-actions"></th></tr></thead>
          <tbody>
            {#each groups as chat (chat.scopeKey)}
              <tr>
                <td class="cell-primary"><span class="cell-title"><span class="break-anywhere">{chat.title || chat.chatId}</span>{#if !chat.isMember}<Badge tone="warn">{t("mem.left")}</Badge>{/if}</span><span class="cell-sub mono break-anywhere">{chat.scopeKey}</span></td>
                <td><Switch checked={chat.verifyEnabled !== false} label={t("ver.enabledLabel", { name: chat.title || chat.chatId })} onchange={(on) => saveVerify(chat, { enabled: on })} /></td>
                <td><input class="input sm tnum timeout" type="number" min="10" max="3600" step="1" aria-label={t("ver.col.timeout")} value={drafts[chat.scopeKey] ?? chat.verifyTimeoutSec ?? 120} oninput={(event) => (drafts[chat.scopeKey] = Number(event.currentTarget.value))} /></td>
                <td><Switch checked={chat.profileCheckEnabled === true} label={t("ver.profileLabel", { name: chat.title || chat.chatId })} onchange={(on) => saveVerify(chat, { profileCheckEnabled: on })} /></td>
                <td class="cell-actions">{#if drafts[chat.scopeKey] !== undefined && drafts[chat.scopeKey] !== chat.verifyTimeoutSec}<button class="btn primary sm" type="button" onclick={() => saveVerify(chat, { timeoutSec: drafts[chat.scopeKey] })}>{t("ver.save")}</button>{/if}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      <div class="card-footer">
        <span class="fg-3 grow">{t("ver.profileNote")}</span>
      </div>
    {/if}
  </div>
</Section>
