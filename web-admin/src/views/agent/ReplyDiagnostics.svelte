<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { relative } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { latest } from "../../lib/request-guard";
  import type { ChatDiagnosis } from "../../lib/types";
  import { channelStateLabel } from "../labels";

  /**
   * "Why didn't the bot reply?": the usual reasons, checked for one conversation and worded plainly. Each line is
   * a fact the service reports (membership, the channel, who may talk, how the bot wakes, the model, the budget,
   * the group's rules); nothing a member wrote is read. Asked when the panel is opened, not before.
   */
  let { scopeKey }: { scopeKey: string } = $props();

  type Tone = "ok" | "warn" | "danger";
  interface Check { id: string; tone: Tone; text: string; link?: { href: string; label: string } }

  let opened = $state(false);
  let busy = $state(false);
  let error = $state("");
  let data = $state<ChatDiagnosis | null>(null);
  const requests = latest();
  $effect(() => () => requests.cancel());

  async function load() {
    const ticket = requests.begin();
    busy = true;
    error = "";
    try {
      const next = await api<ChatDiagnosis>("chats/" + enc(scopeKey) + "/diagnose", "GET", undefined, ticket.signal);
      if (ticket.current()) data = next;
    } catch (err) {
      if (ticket.current()) error = errorText(err);
    } finally {
      if (ticket.current()) busy = false;
    }
  }

  function ontoggle(event: Event) {
    opened = (event.currentTarget as HTMLDetailsElement).open;
    if (opened && !data && !busy) void load();
  }

  function channelCheck(d: ChatDiagnosis): Check {
    const link = { href: "#/channels", label: t("diag.openChannels") };
    if (d.channelRunning) return { id: "channel", tone: "ok", text: t("diag.channel.running") };
    if (d.channelState === "missing") return { id: "channel", tone: "danger", text: t("diag.channel.missing") };
    if (d.channelState === "disabled") return { id: "channel", tone: "danger", text: t("diag.channel.disabled"), link };
    if (d.channelState === "error") return { id: "channel", tone: "danger", text: t("diag.channel.error"), link };
    return { id: "channel", tone: "warn", text: t("diag.channel.other", { state: channelStateLabel(d.channelState) }), link };
  }

  const checks = $derived.by((): Check[] => {
    const d = data;
    if (!d) return [];
    const group = d.chatType === "group";
    const list: Check[] = [];
    if (d.chatType !== "private") list.push(d.left ? { id: "member", tone: "danger", text: t("diag.member.left") } : { id: "member", tone: "ok", text: t("diag.member.in") });
    list.push(channelCheck(d));
    if (d.accessMode) {
      const link = { href: "#/agent/rbac?scope=" + enc(d.scopeKey), label: t("diag.openAccess") };
      list.push(d.accessMode === "everyone" ? { id: "access", tone: "ok", text: t("diag.access.everyone") }
        : d.accessMode === "chat_admin" ? { id: "access", tone: "warn", text: t("diag.access.admins"), link }
        : { id: "access", tone: "warn", text: t("diag.access.owner"), link });
    }
    if (group) {
      list.push(d.wakeMode === "strict"
        ? { id: "wake", tone: "warn", text: t("diag.wake.strict", { n: d.wakeKeywordsCount }) }
        : { id: "wake", tone: "ok", text: t("diag.wake.followup", { n: d.wakeKeywordsCount }) });
    }
    const models = { href: "#/models", label: t("diag.openModels") };
    list.push(!d.chatModel ? { id: "model", tone: "danger", text: t("diag.model.none"), link: models }
      : d.chatModelCooling ? { id: "model", tone: "warn", text: t("diag.model.cooling", { model: d.chatModel }), link: models }
      : { id: "model", tone: "ok", text: d.chatModelOverride ? t("diag.model.own", { model: d.chatModel }) : t("diag.model.ok", { model: d.chatModel }) });
    list.push(d.budgetBlocked
      ? { id: "budget", tone: "danger", text: t("diag.budget.blocked"), link: { href: "#/system/general", label: t("diag.openBudget") } }
      : { id: "budget", tone: "ok", text: t("diag.budget.ok") });
    if (group) list.push(d.groupRulesEnabled ? { id: "rules", tone: "warn", text: t("diag.rules.on") } : { id: "rules", tone: "ok", text: t("diag.rules.off") });
    list.push(d.lastInboundAt > 0
      ? { id: "inbound", tone: "ok", text: t("diag.inbound.at", { when: relative(d.lastInboundAt) }) }
      : { id: "inbound", tone: "warn", text: t("diag.inbound.never") });
    return list;
  });

  const problems = $derived(checks.filter((check) => check.tone === "danger").length);
  const cautions = $derived(checks.filter((check) => check.tone === "warn").length);
  const toneLabel = (tone: Tone) => (tone === "ok" ? t("diag.tone.ok") : tone === "warn" ? t("diag.tone.warn") : t("diag.tone.danger"));
</script>

<details class="manual diag" {ontoggle}>
  <summary>
    <span class="grow">{t("diag.title")}</span>
    {#if data}
      {#if problems > 0}<Badge tone="danger" dot>{t("diag.sum.problems", { n: problems })}</Badge>
      {:else if cautions > 0}<Badge tone="warn" dot>{t("diag.sum.cautions", { n: cautions })}</Badge>
      {:else}<Badge tone="ok" dot>{t("diag.sum.clear")}</Badge>{/if}
    {/if}
  </summary>
  {#if opened}
    <div class="manual-body diag-body">
      {#if error}
        <Notice tone="danger">
          <div class="notice-row"><span class="grow">{error}</span><button class="btn sm" type="button" disabled={busy} onclick={() => void load()}>{t("common.retry")}</button></div>
        </Notice>
      {:else if !data}
        <p class="fg-2" role="status">{t("common.loading")}</p>
      {:else}
        <ul class="diag-list">
          {#each checks as check (check.id)}
            <li class="diag-check">
              <span class="diag-pill"><Badge tone={check.tone} dot>{toneLabel(check.tone)}</Badge></span>
              <span class="diag-text">{check.text}{#if check.link}<a class="diag-link" href={check.link.href}>{check.link.label}</a>{/if}</span>
            </li>
          {/each}
        </ul>
        <div class="diag-foot">
          <span class="fg-2 grow">{t("diag.note")}</span>
          <button class="btn sm" type="button" disabled={busy} onclick={() => void load()}><span class:spin={busy}><Icon name={busy ? "loader" : "refresh"} size={14} /></span>{t("diag.recheck")}</button>
        </div>
      {/if}
    </div>
  {/if}
</details>

<style>
  .diag { flex-shrink: 0; margin-bottom: 16px; background: var(--bg); }
  .diag-body { display: grid; gap: 12px; }
  .diag-list { display: grid; gap: 10px; margin: 0; padding: 0; list-style: none; }
  .diag-check { display: grid; grid-template-columns: 72px minmax(0, 1fr); gap: 10px; align-items: baseline; }
  .diag-pill { display: inline-flex; }
  .diag-text { min-width: 0; overflow-wrap: anywhere; line-height: var(--lh); }
  .diag-link { margin-left: 8px; white-space: nowrap; }
  .diag-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; font-size: var(--text-sm); line-height: var(--lh-sm); }
  @media (max-width: 640px) {
    .diag-check { grid-template-columns: minmax(0, 1fr); gap: 4px; }
  }
</style>
