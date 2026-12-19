<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Checkbox from "../../components/Checkbox.svelte";
  import Empty from "../../components/Empty.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import IdText from "../../components/IdText.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import Select, { type SelectOption } from "../../components/Select.svelte";
  import Setting from "../../components/Setting.svelte";
  import Switch from "../../components/Switch.svelte";
  import Tabs from "../../components/Tabs.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { latest } from "../../lib/request-guard";
  import { chatKind } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { AclRule, ChannelInstance, Chat, ChatAccess, ModLimits } from "../../lib/types";
  import { confirmAction, confirmDiscard, hashParams, markUnsaved, toast } from "../../lib/ui.svelte";
  import { capHint, capLabel, roleLabel, sortCapabilities } from "../labels";
  import EffectivePermissions from "./EffectivePermissions.svelte";
  import ModLimitsDrawer from "./ModLimitsDrawer.svelte";
  import GroupSelfService from "./GroupSelfService.svelte";
  import GroupRules from "./GroupRules.svelte";
  import GroupAccess from "./GroupAccess.svelte";
  import VerifyPoolCard from "./VerifyPoolCard.svelte";
  import { chatName } from "./scopes";

  type Subject = { kind: "role"; role: string } | { kind: "user"; instanceId: string; userId: string };
  type Row = { subject: Subject; caps: string[]; limits?: ModLimits; explicit: boolean };
  /**
   * The four views of the tab: who holds which capability, join verification, a group's rules, and what one
   * person may do in the end. `#/agent/rbac?part=effective` opens one of them.
   */
  type Part = "access" | "verify" | "rules" | "effective";
  const PARTS: Part[] = ["access", "verify", "rules", "effective"];
  const askedPart = hashParams().get("part") ?? "";
  let part = $state<Part>((PARTS as string[]).includes(askedPart) ? (askedPart as Part) : "access");

  const RAW_ID = /^[^\s:]{1,128}$/;
  /** Capabilities that let a member act on other people or run code: granting them to everyone asks first. */
  const SENSITIVE = ["acl", "code"];
  const TIMEOUT = { min: 10, max: 3600, fallback: 120 };
  const instanceOf = (key: string) => (key !== "global" && key.includes(":") ? key.slice(0, key.indexOf(":")) : "");
  const subjectKey = (s: Subject) => (s.kind === "role" ? s.role : s.instanceId + ":" + s.userId);
  const body = (s: Subject) => (s.kind === "role" ? { subjectType: "role", subject: s.role } : { subjectType: "user", subject: s.userId, ...(s.instanceId ? { instanceId: s.instanceId } : {}) });

  let chats = $state<Chat[]>([]);
  let rules = $state<AclRule[]>([]);
  let channels = $state<ChannelInstance[]>([]);
  let grantable = $state<string[]>(["chat", "mod", "task", "acl", "code"]);
  let catalog = $state<Record<string, string[]>>({});
  let limitable = $state<string[]>([]);
  let editing = $state<Row | null>(null);
  /** A group form with unsaved changes (self-service or the group rules) holds the scope picker. */
  let selfLocked = $state(false);
  let rulesLocked = $state(false);
  const locked = $derived(selfLocked || rulesLocked);
  let loaded = $state(false);
  let scopeKey = $state("global");
  let error = $state("");
  let busy = $state(false);
  let newUser = $state("");
  let newInstance = $state("");
  /**
   * Checkboxes flip themselves when clicked; when the change is refused or cancelled, a new version
   * re-creates them from the stored rules.
   */
  let matrixVersion = $state(0);

  /** Only the newest load applies its answer (a save's reload never loses to an older one). */
  const guard = latest();
  async function load() {
    const ticket = guard.begin();
    try {
      // The channel list and the permission directory may fail on their own: the matrix still shows, with a notice
      // instead of a default list presented as if it were the service's answer (SM-45).
      let partFailed = "";
      const [c, ch, dir] = await Promise.all([
        api<{ chats: Chat[]; acl: AclRule[] }>("chats", "GET", undefined, ticket.signal),
        api<{ channels: ChannelInstance[] }>("channels", "GET", undefined, ticket.signal).catch((err: unknown) => { partFailed ||= errorText(err); return null; }),
        api<{ grantableCapabilities: string[]; capabilityTools: Record<string, string[]>; limitable: string[] }>("permissions?directory=users&limit=1", "GET", undefined, ticket.signal)
          .catch((err: unknown) => { partFailed ||= errorText(err); return null; }),
      ]);
      if (!ticket.current()) return;
      chats = c.chats.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
      if (!loaded) {
        const scope = hashParams().get("scope");
        if (scope && chats.some((chat) => chat.scopeKey === scope)) scopeKey = scope;
      }
      rules = c.acl;
      if (ch) channels = ch.channels;
      if (dir) {
        grantable = sortCapabilities(dir.grantableCapabilities);
        catalog = dir.capabilityTools;
        limitable = dir.limitable;
      }
      error = partFailed;
      loaded = true;
    } catch (err) {
      if (!ticket.current()) return;
      error = errorText(err);
      loaded = true;
    }
  }
  $effect(() => () => guard.cancel());
  void load();

  const scopeOptions = $derived<Array<SelectOption<string>>>([
    { value: "global", label: t("rbac.scopeGlobal"), hint: t("rbac.scopeGlobalHint") },
    ...chats.map((chat) => ({ value: chat.scopeKey, label: t("agent.chatWithKind", { name: chatName(chat), kind: chatKind(chat.chatType) }), hint: chat.scopeKey })),
  ]);

  function ruleSubject(rule: AclRule): Subject {
    if (rule.subjectType === "role") return { kind: "role", role: rule.subjectId };
    const cut = rule.scopeKey === "global" ? rule.subjectId.indexOf(":") : -1;
    return cut > 0
      ? { kind: "user", instanceId: rule.subjectId.slice(0, cut), userId: rule.subjectId.slice(cut + 1) }
      : { kind: "user", instanceId: instanceOf(rule.scopeKey), userId: rule.subjectId };
  }

  const isDm = $derived(/^[^:]+:dm:/.test(scopeKey));
  /**
   * Everyone and group admins are rows even without a rule (group admins not in direct chats, where
   * there are none); every user rule of the scope joins them.
   */
  const rows = $derived.by(() => {
    const scoped = rules.filter((rule) => rule.scopeKey === scopeKey);
    const list: Row[] = [];
    for (const role of ["everyone", "chat_admin"]) {
      const rule = scoped.find((item) => item.subjectType === "role" && item.subjectId === role);
      if (role === "chat_admin" && isDm && !rule) continue;
      list.push({ subject: { kind: "role", role }, caps: rule?.capabilities ?? [], limits: rule?.limits?.mod, explicit: Boolean(rule) });
    }
    for (const rule of scoped) if (rule.subjectType === "user") list.push({ subject: ruleSubject(rule), caps: rule.capabilities, limits: rule.limits?.mod, explicit: true });
    return list;
  });

  /** In a chat the rule always belongs to the chat's own channel instance; only global rules pick one. */
  const scopeInstance = $derived(instanceOf(scopeKey));
  const instanceChoice = $derived(scopeInstance || newInstance || channels[0]?.id || "");
  const instanceError = $derived(!scopeInstance && loaded && channels.length === 0 ? t("rbac.noChannels") : "");
  const userError = $derived.by(() => {
    const userId = newUser.trim();
    if (!userId) return "";
    if (!RAW_ID.test(userId)) return t("rbac.invalidUser");
    if (rows.some((row) => row.subject.kind === "user" && row.subject.userId === userId && row.subject.instanceId === instanceChoice)) return t("rbac.userExists");
    return "";
  });
  const canAdd = $derived(!busy && newUser.trim() !== "" && !userError && instanceChoice !== "");

  const who = (s: Subject) => (s.kind === "role" ? roleLabel(s.role) : t("rbac.rowUser", { id: s.userId }));
  const scopeName = $derived(scopeKey === "global" ? t("rbac.scopeGlobal") : (chats.find((chat) => chat.scopeKey === scopeKey)?.title || scopeKey));
  const isGroup = $derived(chats.find((chat) => chat.scopeKey === scopeKey)?.chatType === "group");
  /** Same reading as `chatAccess` in src/auth/chat-access.ts: the widest role whose rule holds `chat`. */
  const groupAccess = $derived.by((): ChatAccess => {
    const holds = (role: string) => rules.some((rule) => (rule.scopeKey === scopeKey || (role === "chat_admin" && rule.scopeKey === "global")) && rule.subjectType === "role" && rule.subjectId === role && rule.capabilities.includes("chat"));
    return holds("everyone") ? "everyone" : holds("chat_admin") ? "chat_admin" : "owner";
  });

  /** Change only the named capability. A stale checkbox must never lift an unrelated limit. */
  async function change(subject: Subject, cap?: string, on = false, limits?: ModLimits): Promise<boolean> {
    busy = true;
    try {
      await api("acl", on ? "PUT" : "DELETE", { scopeKey, ...body(subject),
        ...(cap ? { capabilities: [cap] } : {}), ...(limits ? { limits: { mod: limits } } : {}),
      });
      toast(on ? t("rbac.saved") : t("rbac.revoked"));
      await load();
      return true;
    } catch (err) {
      toast(errorText(err), "danger");
      matrixVersion++;
      return false;
    } finally {
      busy = false;
    }
  }

  async function saveMod(row: Row, limits: ModLimits) {
    if (row.subject.kind === "role" && row.subject.role === "everyone") {
      const sure = await confirmAction({ title: t("rbac.everyoneTitle", { cap: capLabel("mod") }), body: t("rbac.everyoneMod"), confirmLabel: t("rbac.grant"), danger: true });
      if (!sure) return;
    }
    if (await change(row.subject, "mod", true, limits)) editing = null;
  }

  async function toggle(row: Row, cap: string, on: boolean) {
    if (on && cap === "mod") {
      matrixVersion++;
      if (!limitable.includes(cap) || !catalog.mod?.length) toast(t("rbac.unavailable"), "danger");
      else editing = row;
      return;
    }
    if (on && row.subject.kind === "role" && row.subject.role === "everyone" && SENSITIVE.includes(cap)) {
      const sure = await confirmAction({ title: t("rbac.everyoneTitle", { cap: capLabel(cap) }), body: t("rbac.everyoneBody"), confirmLabel: t("rbac.grant"), danger: true });
      if (!sure) { matrixVersion++; return; }
    }
    await change(row.subject, cap, on);
  }

  async function revokeRow(row: Row) {
    if (!(await confirmAction({ title: t("rbac.revokeTitle", { who: who(row.subject), scope: scopeName }), body: t("rbac.revokeBody"), confirmLabel: t("rbac.revoke"), danger: true }))) return;
    await change(row.subject);
  }

  /** A new user starts with "chat"; an existing one is edited in its row instead (blocked above). */
  async function addUser() {
    if (!canAdd) return;
    if (await change({ kind: "user", instanceId: instanceChoice, userId: newUser.trim() }, "chat", true)) newUser = "";
  }

  // ---- Join verification (per group chat) ----
  const groups = $derived(chats.filter((chat) => chat.chatType === "group"));
  /** Unsaved answer times as typed, so an empty or partial entry is shown as it is. */
  let drafts = $state<Record<string, string>>({});
  /** Chats with a verification change on its way; their controls wait. */
  let verifying = $state<Record<string, boolean>>({});

  const storedTimeout = (chat: Chat) => chat.verifyTimeoutSec ?? TIMEOUT.fallback;
  function draftTimeout(chat: Chat): { value: number; error: string; changed: boolean } {
    const raw = drafts[chat.scopeKey];
    if (raw === undefined) return { value: storedTimeout(chat), error: "", changed: false };
    const value = Number(raw.trim());
    const valid = raw.trim() !== "" && Number.isInteger(value) && value >= TIMEOUT.min && value <= TIMEOUT.max;
    return { value, error: valid ? "" : t("ver.timeoutRange", { min: TIMEOUT.min, max: TIMEOUT.max }), changed: !valid || value !== storedTimeout(chat) };
  }

  const spamOptions = $derived<SelectOption<NonNullable<Chat["spamReview"]>>[]>([
    { value: "off", label: t("ver.spam.off") },
    { value: "log", label: t("ver.spam.log") },
    { value: "delete", label: t("ver.spam.delete") },
    { value: "ban", label: t("ver.spam.ban") },
  ]);
  async function saveVerify(chat: Chat, patch: { enabled?: boolean; timeoutSec?: number; profileCheckEnabled?: boolean; spamReview?: Chat["spamReview"] }) {
    if (verifying[chat.scopeKey]) return;
    verifying[chat.scopeKey] = true;
    try {
      const saved = await api<Pick<Chat, "verifyEnabled" | "verifyTimeoutSec" | "profileCheckEnabled" | "spamReview">>("chats/" + enc(chat.scopeKey) + "/verification", "PUT", patch);
      chat.verifyEnabled = saved.verifyEnabled;
      chat.verifyTimeoutSec = saved.verifyTimeoutSec;
      chat.profileCheckEnabled = saved.profileCheckEnabled;
      chat.spamReview = saved.spamReview;
      if (patch.timeoutSec !== undefined) delete drafts[chat.scopeKey];
      toast(t(patch.spamReview ? "ver.spam.saved" : "ver.saved"));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      delete verifying[chat.scopeKey];
    }
  }

  /** Answer times typed and not saved yet: leaving the tab asks first (SM-03). */
  const verifyDirty = $derived(groups.some((chat) => draftTimeout(chat).changed));
  $effect(() => {
    markUnsaved("rbac-verify", verifyDirty);
    return () => markUnsaved("rbac-verify", false);
  });

  function saveTimeout(chat: Chat) {
    const draft = draftTimeout(chat);
    if (draft.changed && !draft.error) void saveVerify(chat, { timeoutSec: draft.value });
  }

  /** Leaving a view drops what was typed there and not saved: the question comes first. */
  async function switchPart(next: Part) {
    if (part === next || !(await confirmDiscard(["rbac-verify", "rbac-self", "rbac-rules"]))) return;
    drafts = {};
    part = next;
  }
  const scopeChat = $derived(chats.find((chat) => chat.scopeKey === scopeKey) ?? null);
</script>

{#if error}
  <Notice tone="danger">
    <div class="notice-row">
      <span class="grow">{t("common.loadFailedWith", { error })}</span>
      <button class="btn sm" type="button" onclick={load}>{t("common.retry")}</button>
    </div>
  </Notice>
{/if}

<div class="tab-subtabs rbac-parts">
  <Tabs pills label={t("rbac.parts")} value={part} onchange={switchPart} options={[
    { value: "access", label: t("rbac.part.access") },
    { value: "verify", label: t("rbac.part.verify") },
    { value: "rules", label: t("rbac.part.rules") },
    { value: "effective", label: t("rbac.part.effective") },
  ]} />
  <!-- Verification lists every group; the other views look at one scope. -->
  {#if part !== "verify"}
    <div class="rbac-scope">
      <span class="rbac-scope-label" aria-hidden="true">{t("rbac.scope")}</span>
      <div class="scope-select"><Select size="sm" label={t("rbac.scope")} disabled={busy || locked || !!editing} value={scopeKey} onchange={(next) => (scopeKey = next)} options={scopeOptions} /></div>
    </div>
  {/if}
</div>

<div class="tab-panel">
{#if part === "access"}
<Section title={t("rbac.title")} description={t("rbac.desc")}>
  <div class="card">
    <details class="card-body">
      <summary>{t("rbac.includes")}</summary>
      <p class="field-hint">{t("rbac.catalogHint")}</p>
      <dl class="kv plain">
        {#each grantable as cap (cap)}
          <dt>{capLabel(cap)}</dt><dd class="break-anywhere">{capHint(cap)}<div class="mono fg-2">{catalog[cap]?.join(", ") || "—"}</div></dd>
        {/each}
      </dl>
    </details>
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
            {#each grantable as cap (cap)}<td class="center"><span class="ok-fg"><Icon name="check" size={14} /></span><span class="sr-only">{t("rbac.ownerHas", { cap: capLabel(cap) })}</span></td>{/each}
            <td></td>
          </tr>
          {#key matrixVersion}
            {#each rows as row (subjectKey(row.subject))}
              <tr>
                <td>
                  <span class="cell-title">{who(row.subject)}</span>
                  {#if row.subject.kind === "user"}<span class="cell-sub"><IdText text={(row.subject.instanceId ? row.subject.instanceId + ":" : "") + row.subject.userId} /></span>{/if}
                </td>
                {#each grantable as cap (cap)}
                  {@const cell = t("rbac.cell", { cap: capLabel(cap), who: who(row.subject) })}
                  <td class="center">
                    <Checkbox checked={row.caps.includes(cap)} disabled={busy || (cap === "mod" && !row.caps.includes(cap) && (isDm || (!isGroup && scopeKey !== "global")))} hideLabel label={cell} title={cell} onchange={(on) => toggle(row, cap, on)} />
                    {#if cap === "mod" && row.caps.includes(cap) && limitable.includes(cap)}
                      <button class="btn ghost sm" type="button" disabled={busy} onclick={() => (editing = row)}>{t(row.limits ? "rbac.limited" : "rbac.edit")}</button>
                    {/if}
                  </td>
                {/each}
                <td class="cell-actions">{#if row.explicit}<button class="btn ghost sm danger" type="button" disabled={busy} onclick={() => revokeRow(row)}>{t("rbac.revoke")}</button>{/if}</td>
              </tr>
            {/each}
          {/key}
        </tbody>
      </table>
    </div>
    <div class="card-footer">
      <span class="fg-2 grow">{t("rbac.modNote")}</span>
    </div>
    <div class="card-body form">
      <span class="form-section-title">{t("rbac.addUser")}</span>
      <div class="form-grid three">
        {#if scopeInstance}
          <Field label={t("rbac.userInstance")} hint={t("rbac.instanceFromChat")}>
            <input class="input mono" value={scopeInstance} readonly />
          </Field>
        {:else}
          <Field label={t("rbac.userInstance")} group error={instanceError}>
            <Select label={t("rbac.userInstance")} value={instanceChoice} disabled={channels.length === 0} onchange={(next) => (newInstance = next)}
              options={channels.map((channel) => ({ value: channel.id, label: channel.name, hint: channel.id }))} />
          </Field>
        {/if}
        <Field label={t("rbac.userId")} error={userError}>
          <input class="input mono" bind:value={newUser} autocomplete="off" spellcheck="false" readonly={busy}
            onkeydown={(event) => { if (event.key === "Enter") { event.preventDefault(); void addUser(); } }} />
        </Field>
        <div class="field end"><button class="btn" type="button" disabled={!canAdd} onclick={addUser}><Icon name="plus" size={14} />{t("rbac.addRule")}</button></div>
      </div>
    </div>
  </div>
  {#if isGroup}
    {@const group = groups.find((chat) => chat.scopeKey === scopeKey)}
    <div class="card settings">
      <Setting title={t("gacc.label")} description={t("gacc.rbacDesc")}>
        <GroupAccess {scopeKey} access={groupAccess} name={scopeName} onsaved={() => void load().then(() => matrixVersion++)} />
      </Setting>
      {#if group}
        <Setting title={t("ver.spam")} description={t("ver.spam.hint")}>
          <Select label={t("ver.spam")} options={spamOptions} value={group.spamReview ?? "off"}
            disabled={verifying[scopeKey]} controlled onchange={(spamReview) => { void saveVerify(group, { spamReview }); return false; }} />
        </Setting>
      {/if}
    </div>
    {#key scopeKey}<GroupSelfService {scopeKey} bind:locked={selfLocked} />{/key}
  {/if}
</Section>

{#if editing}
  {@const row = editing}
  <ModLimitsDrawer subject={t("common.paren", { a: who(row.subject), b: scopeName })} tools={catalog.mod ?? []} initial={row.limits} {busy}
    onclose={() => (editing = null)} onsave={(limits) => saveMod(row, limits)} />
{/if}
{:else if part === "rules"}
  <!-- The rules card carries its own heading; a scope that is not a group has no rules to show. -->
  {#if isGroup}
    {#key scopeKey}<GroupRules {scopeKey} bind:locked={rulesLocked} />{/key}
  {:else}
    <div class="card"><Empty icon="shield" title={t("rbac.rulesPick")} hint={t("rbac.rulesPickHint")} /></div>
  {/if}
{:else if part === "effective"}
<Section title={t("eff.title")} description={t("eff.desc")}>
  <EffectivePermissions chat={scopeChat} />
</Section>
{:else}
<Section title={t("ver.title")} description={t("ver.desc")}>
  <div class="card">
    {#if groups.length === 0}
      {#if loaded}<Empty icon="shield" title={t("ver.empty")} />{:else}<p class="card-body fg-2" role="status">{t("common.loading")}</p>{/if}
    {:else}
      <div class="table-scroll">
        <table class="table">
          <thead><tr><th>{t("ver.col.chat")}</th><th class="cell-nowrap">{t("ver.col.enabled")}</th><th class="cell-nowrap">{t("ver.col.timeout")}</th><th class="cell-nowrap">{t("ver.col.profile")}</th><th class="cell-actions"></th></tr></thead>
          <tbody>
            {#each groups as chat (chat.scopeKey)}
              {@const name = chatName(chat)}
              {@const draft = draftTimeout(chat)}
              {@const pending = verifying[chat.scopeKey] === true}
              <tr>
                <td class="cell-primary"><span class="cell-title"><span class="break-anywhere">{name}</span>{#if !chat.isMember}<Badge tone="warn">{t("mem.left")}</Badge>{/if}</span><span class="cell-sub"><IdText text={chat.scopeKey} /></span></td>
                <td><Switch checked={chat.verifyEnabled !== false} disabled={pending} label={t("ver.enabledLabel", { name })} onchange={(on) => saveVerify(chat, { enabled: on })} /></td>
                <td>
                  <input class="input sm tnum timeout" type="number" min={TIMEOUT.min} max={TIMEOUT.max} step="1" inputmode="numeric" readonly={pending}
                    aria-label={t("ver.timeoutLabel", { name })} aria-invalid={draft.error ? "true" : undefined} title={draft.error || undefined}
                    value={drafts[chat.scopeKey] ?? String(storedTimeout(chat))} oninput={(event) => (drafts[chat.scopeKey] = event.currentTarget.value)}
                    onkeydown={(event) => { if (event.key === "Enter") { event.preventDefault(); saveTimeout(chat); } }} />
                  {#if draft.error}<span class="field-error" role="alert">{draft.error}</span>{/if}
                </td>
                <td><Switch checked={chat.profileCheckEnabled === true} disabled={pending} label={t("ver.profileLabel", { name })} onchange={(on) => saveVerify(chat, { profileCheckEnabled: on })} /></td>
                <td class="cell-actions">{#if draft.changed}<button class="btn primary sm" type="button" disabled={pending || !!draft.error} onclick={() => saveTimeout(chat)}>{t("ver.save")}</button>{/if}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      <div class="card-footer">
        <span class="fg-2 grow">{t("ver.profileNote")}</span>
      </div>
    {/if}
  </div>
  <VerifyPoolCard />
</Section>
{/if}
</div>

<style>
  .card.settings { overflow: visible; }
  /* The views on the left, the scope they look at on the right; stacked where the row is too narrow for both. */
  .rbac-parts { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px 16px; min-width: 0; margin-top: 28px; }
  :global(.notice) + .rbac-parts { margin-top: 16px; }
  /* A view's heading follows the row of views directly. */
  .tab-panel > :global(.section:first-child) { margin-top: 0; }
  /* The scope picker is the matrix's main control, so it carries a visible label. */
  .rbac-scope { display: flex; align-items: center; gap: 8px; min-width: 0; max-width: 100%; }
  .rbac-scope-label { font-size: var(--text); font-weight: 500; color: var(--fg-2); white-space: nowrap; }
  td > .field-error { display: block; max-width: 160px; margin-top: 4px; }
  @media (max-width: 860px) {
    .rbac-scope { flex-wrap: wrap; }
  }
</style>
