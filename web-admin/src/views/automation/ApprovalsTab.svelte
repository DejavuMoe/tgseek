<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import IdText from "../../components/IdText.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, ApiError, enc, errorText } from "../../lib/api";
  import { datetime, stopwatch } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Chat, PendingApproval } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import { scopeLabel } from "./jobLabels";
  import { tick } from "./refresh";

  /**
   * Automation → Approvals: what waits in a chat for an Approve or Decline button (a call of an MCP tool that asks
   * before running, a member's request to a group's moderators). The console only lists them and may close one;
   * deciding stays with the people in the chat.
   */
  let { items, loaded, error, chats, refresh }: {
    items: PendingApproval[];
    loaded: boolean;
    /** Why the list could not be read; the last list read stays on screen. */
    error: string;
    chats: Chat[];
    refresh: () => Promise<void> | void;
  } = $props();

  /** What became of a request the operator acted on here: said in its row until the page is left. */
  type Outcome = { s: "cancelling" } | { s: "cancelled" } | { s: "gone" } | { s: "failed"; message: string };
  let outcome = $state<Record<string, Outcome>>({});
  /** Requests closed from here, kept on screen once the service stops listing them. */
  let closed = $state<PendingApproval[]>([]);

  const rows = $derived([...items, ...closed.filter((item) => !items.some((open) => open.approvalId === item.approvalId))]
    .sort((a, b) => a.expiresAt - b.expiresAt || a.approvalId.localeCompare(b.approvalId)));
  const ended = (item: PendingApproval) => outcome[item.approvalId]?.s === "cancelled" || outcome[item.approvalId]?.s === "gone";
  const waiting = $derived(rows.filter((item) => !ended(item)).length);

  // The time left counts down by the second while something waits.
  let now = $state(Date.now());
  $effect(() => {
    if (waiting) return tick(1000, (time) => (now = time));
  });

  const kindLabel = (kind: string) => (kind === "mcp_tool" ? t("appr.kind.mcp_tool") : kind === "mod_action" ? t("appr.kind.mod_action") : kind);
  const kindTone = (kind: string) => (kind === "mcp_tool" ? "accent" : "neutral");

  async function cancel(item: PendingApproval) {
    const ok = await confirmAction({ title: t("appr.cancelTitle"), body: t("appr.cancelBody"), confirmLabel: t("appr.cancel"), danger: true });
    if (!ok) return;
    const id = item.approvalId;
    outcome[id] = { s: "cancelling" };
    try {
      await api("approvals/" + enc(id) + "/cancel", "POST");
      outcome[id] = { s: "cancelled" };
      closed = [...closed.filter((kept) => kept.approvalId !== id), item];
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        // Decided in the chat, or lapsed, a moment ago.
        outcome[id] = { s: "gone" };
        closed = [...closed.filter((kept) => kept.approvalId !== id), item];
      } else {
        const message = err instanceof ApiError && err.status === 409 ? t("appr.busy") : errorText(err);
        outcome[id] = { s: "failed", message };
        // The row says it too, but on a narrow screen its first column is scrolled away from the button.
        toast(message, "danger");
      }
    }
    await refresh();
  }
</script>

{#if error}<Notice tone="danger">{t("common.loadFailedWith", { error })}</Notice>{/if}

<div class="tab-panel">
  <div class="tab-toolbar">
    <span class="fg-2">{t("appr.hint")}</span>
    {#if waiting}<Badge tone="accent" dot>{t("appr.waiting", { n: waiting })}</Badge>{/if}
    <button class="btn sm" type="button" onclick={() => void refresh()}><Icon name="refresh" size={14} />{t("common.refresh")}</button>
  </div>
  {#if !loaded}
    <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
  {:else if rows.length === 0}
    <div class="card"><Empty icon="shield" title={t("appr.emptyTitle")} hint={t("appr.emptyHint")} /></div>
  {:else}
    <div class="card table-scroll">
      <table class="table automation-table approvals">
        <colgroup>
          <col class="col-name" /><col class="col-target" /><col class="col-who" /><col class="col-left" /><col class="col-actions" />
        </colgroup>
        <thead>
          <tr>
            <th>{t("appr.col.request")}</th>
            <th>{t("appr.col.scope")}</th>
            <th>{t("appr.col.requester")}</th>
            <th>{t("appr.col.left")}</th>
            <th class="cell-actions">{t("auto.col.actions")}</th>
          </tr>
        </thead>
        <tbody>
          {#each rows as item (item.approvalId)}
            {@const state = outcome[item.approvalId]}
            {@const left = item.expiresAt - now}
            <tr class:row-muted={ended(item)}>
              <td class="cell-primary">
                <div class="cell">
                  <div><Badge tone={kindTone(item.kind)}>{kindLabel(item.kind)}</Badge></div>
                  <span class="cell-text"><span class="clamp-3 appr-summary" title={item.summary}>{item.summary || "—"}</span></span>
                  {#if state?.s === "failed"}<span class="cell-error" role="alert">{state.message}</span>{/if}
                </div>
              </td>
              <td><span class="truncate job-target" title={item.scopeKey}>{scopeLabel(item.scopeKey, chats)}</span></td>
              <td>
                <div class="cell">
                  <span class="truncate" title={item.requesterName}>{item.requesterName || "—"}</span>
                  <span class="cell-sub"><IdText text={item.requesterId} /></span>
                </div>
              </td>
              <td class="tnum" title={datetime(item.expiresAt)}>
                {#if state?.s === "cancelled"}<Badge tone="neutral">{t("appr.cancelled")}</Badge>
                {:else if state?.s === "gone"}<Badge tone="neutral" title={t("appr.goneTip")}>{t("appr.gone")}</Badge>
                {:else if left <= 0}<span class="fg-2">{t("appr.lapsed")}</span>
                {:else}{stopwatch(left / 1000)}{/if}
              </td>
              <td class="cell-actions">
                <div class="row-actions">
                  {#if !ended(item)}
                    <button class="btn ghost danger" type="button" disabled={state?.s === "cancelling" || left <= 0} onclick={() => cancel(item)}>
                      {state?.s === "cancelling" ? t("appr.cancelling") : t("appr.cancel")}
                    </button>
                  {/if}
                </div>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</div>

<style>
  .automation-table.approvals { min-width: 860px; }
  .automation-table.approvals .col-who { width: 176px; }
  .automation-table.approvals .col-left { width: 112px; }
  .automation-table.approvals .col-actions { width: 132px; }
  /* The card's text as the gate wrote it: lines kept, long words broken. */
  .appr-summary { white-space: pre-line; overflow-wrap: anywhere; }
</style>
