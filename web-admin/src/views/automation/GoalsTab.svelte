<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import HoldButton from "../../components/HoldButton.svelte";
  import Notice from "../../components/Notice.svelte";
  import Tabs from "../../components/Tabs.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { datetime, minutes, relative } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Chat, Goal } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import { GOAL_STATUS_TONE, goalRunLabel, goalRunTone, goalStatusLabel, goalTriggerLabel } from "../labels";
  import GoalDrawer from "./GoalDrawer.svelte";
  import { whileVisible } from "./poll";

  const REFRESH_MS = 4000;

  let goals = $state<Goal[]>([]);
  let chats = $state<Chat[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let busy = $state<Record<string, boolean>>({});
  let editing = $state<Goal | null>(null);
  let creating = $state(false);

  // Keeps "in 5 min" current while the page is visible.
  let now = $state(Date.now());
  $effect(() => whileVisible(() => (now = Date.now()), 30_000));

  async function load() {
    try {
      const [g, c] = await Promise.all([
        api<{ goals: Goal[] }>("goals"),
        chats.length ? Promise.resolve({ chats }) : api<{ chats: Chat[] }>("chats").catch(() => ({ chats: [] as Chat[] })),
      ]);
      goals = g.goals;
      chats = c.chats;
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  load();

  // A manual run finishes in the background: poll while any goal is running and the page is visible.
  const anyRunning = $derived(goals.some((g) => g.running));
  $effect(() => {
    if (!anyRunning) return;
    return whileVisible(() => void load(), REFRESH_MS);
  });

  const chatTitle = (scopeKey: string) => chats.find((c) => c.scopeKey === scopeKey)?.title || scopeKey;
  const finished = (goal: Goal) => goal.status === "completed" || goal.status === "cancelled";

  /** One line for how a goal wakes up: heartbeat interval plus the event triggers it listens to. */
  function wakeSummary(goal: Goal): string[] {
    const parts: string[] = [];
    if (goal.cadenceMin > 0) parts.push(t("goal.every", { every: minutes(goal.cadenceMin) }));
    // Without a heartbeat, a pending wake-up is a one-shot follow-up the goal scheduled for itself.
    else if (goal.nextWakeAt) parts.push(t("goal.sumFollowup"));
    const trigger = goal.eventTrigger;
    if (trigger.keywords?.length) parts.push(t("goal.sumKeywords", { list: trigger.keywords.join(", ") }));
    if (trigger.onMemberJoin) parts.push(t("goal.sumJoin"));
    if (trigger.webhookTag) parts.push(t("goal.sumWebhook", { tag: trigger.webhookTag }));
    return parts;
  }

  async function act(goal: Goal, fn: () => Promise<unknown>, okMessage: string) {
    busy[goal.id] = true;
    try {
      await fn();
      toast(okMessage);
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy[goal.id] = false;
    }
    load();
  }

  const runNow = (goal: Goal) => act(goal, () => api("goals/" + enc(goal.id) + "/run", "POST"), t("goal.started", { title: goal.title }));
  const toggle = (goal: Goal) => goal.status === "paused"
    ? act(goal, () => api("goals/" + enc(goal.id), "PATCH", { status: "active" }), t("goal.resumed", { title: goal.title }))
    : act(goal, () => api("goals/" + enc(goal.id), "PATCH", { status: "paused" }), t("goal.paused", { title: goal.title }));


  // Completed and cancelled goals stay out of the default list (DU-95): under Ended for a week, then under Archived.
  type Filter = "current" | "ended" | "archived";
  let filter = $state<Filter>("current");
  const groups = $derived({
    current: goals.filter((g) => !finished(g)),
    ended: goals.filter((g) => finished(g) && !g.archived),
    archived: goals.filter((g) => g.archived),
  });
  const visible = $derived(groups[filter]);
  // The last ended goal deleted: back to the current ones, whose tab is then the only one.
  $effect(() => { if (filter !== "current" && groups[filter].length === 0) filter = "current"; });
  const counts = $derived({ active: goals.filter((g) => g.status === "active").length, total: groups.current.length });
</script>

{#if error}
  <Notice tone="danger">
    <span>{t("common.loadFailedWith", { error })}</span>
    <span><button class="btn sm" type="button" onclick={() => void load()}>{t("common.retry")}</button></span>
  </Notice>
{/if}

<div class="tab-panel">
  <div class="tab-toolbar">
    <span class="fg-3">{t("goal.hint")}</span>
    {#if loaded}<Badge tone="ok" dot>{t("goal.activeCount", { n: counts.active, total: counts.total })}</Badge>{/if}
    <button class="btn primary sm" type="button" disabled={!chats.length} onclick={() => (creating = true)}><Icon name="plus" size={14} />{t("goal.create")}</button>
  </div>
  {#if loaded && (groups.ended.length || groups.archived.length)}
    <div class="tab-subtabs"><Tabs pills label={t("goal.filterTabs")} value={filter} onchange={(v) => (filter = v)} options={[
      { value: "current", label: t("goal.filter.current"), count: groups.current.length },
      { value: "ended", label: t("goal.filter.ended"), count: groups.ended.length },
      ...(groups.archived.length ? [{ value: "archived" as const, label: t("goal.filter.archived"), count: groups.archived.length }] : []),
    ]} /></div>
  {/if}
  {#if !loaded}
    <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
  {:else}
    <div class="card table-scroll">
      <table class="table">
        <!-- Fixed widths for the short columns, so switching the filter or holding a button never moves the columns. -->
        <colgroup>
          <col /><col class="col-status" /><col class="col-target" /><col class="col-wake" /><col class="col-next" /><col class="col-latest" /><col />
        </colgroup>
        <thead>
          <tr>
            <th>{t("goal.col.goal")}</th><th class="cell-nowrap">{t("goal.col.status")}</th><th>{t("goal.col.scope")}</th><th>{t("goal.col.wake")}</th>
            <th class="cell-nowrap">{t("goal.col.next")}</th><th>{t("goal.col.latest")}</th><th class="cell-actions">{t("goal.col.actions")}</th>
          </tr>
        </thead>
        <tbody>
          {#each visible as goal (goal.id)}
            {@const wake = wakeSummary(goal)}
            <tr class:row-muted={goal.status !== "active"}>
              <td class="cell-primary">
                <div class="cell">
                  <span class="cell-title"><span class="clamp-2" title={goal.title}>{goal.title}</span>{#if goal.running}<Badge tone="accent" dot>{t("goal.running")}</Badge>{/if}</span>
                  <span class="cell-sub"><span class="cell-text clamp-2" title={goal.objective}>{goal.objective}</span></span>
                </div>
              </td>
              <td class="cell-nowrap"><Badge tone={GOAL_STATUS_TONE[goal.status]} dot>{goalStatusLabel(goal.status)}</Badge></td>
              <td><span class="truncate job-target" title={goal.scopeKey}>{chatTitle(goal.scopeKey)}</span></td>
              <td class="cell-nowrap">
                {#if wake.length}
                  <div class="stack">{#each wake as part (part)}<span class="truncate job-target" title={part}>{part}</span>{/each}</div>
                {:else}<span class="fg-3">{t("goal.noWake")}</span>{/if}
              </td>
              <td class="cell-nowrap tnum">
                {#if goal.endedAt !== null}<span class="fg-3" title={datetime(goal.endedAt)}>{t("goal.endedAt", { when: relative(goal.endedAt, now) })}</span>
                {:else if goal.status === "active" && goal.nextWakeAt}<span title={datetime(goal.nextWakeAt)}>{relative(goal.nextWakeAt, now)}</span>
                {:else}<span class="fg-3">—</span>{/if}
              </td>
              <td>
                {#if goal.latestRun}
                  <div class="cell">
                    <span class="cell-title"><Badge tone={goalRunTone(goal.latestRun.status)}>{goalRunLabel(goal.latestRun.status)}</Badge></span>
                    <span class="cell-sub tnum nowrap" title={goal.latestRun.summary}>{goalTriggerLabel(goal.latestRun.trigger)} · {relative(goal.latestRun.startedAt, now)}</span>
                  </div>
                {:else}<span class="fg-3">{t("goal.neverRun")}</span>{/if}
              </td>
              <td class="cell-actions">
                <div class="row-actions">
                  <button class="btn ghost" type="button" disabled={finished(goal) || goal.running || busy[goal.id]} title={t("goal.runTip")} onclick={() => runNow(goal)}>{t("goal.run")}</button>
                  {#if !finished(goal)}
                    <button class="btn ghost" type="button" disabled={busy[goal.id]} onclick={() => toggle(goal)}>{goal.status === "paused" ? t("goal.resume") : t("goal.pause")}</button>
                  {/if}
                  <button class="btn ghost" type="button" onclick={() => (editing = goal)}>{t("goal.inspect")}</button>
                  <HoldButton label={t("common.delete")} name={t("common.deleteNamed", { name: goal.title })} hint={t("goal.deleteBody", { title: goal.title })} disabled={busy[goal.id]}
                    action={() => api("goals/" + enc(goal.id), "DELETE")} ondone={load} />
                </div>
              </td>
            </tr>
          {:else}
            <tr>
              <td class="empty-cell" colspan="7">
                {#if filter === "current"}<Empty icon="clock" title={t("goal.emptyTitle")} hint={t("goal.emptyHint")} />{:else}<Empty icon="clock" title={t("goal.emptyFiltered")} />{/if}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</div>

{#if creating}<GoalDrawer {chats} onclose={() => (creating = false)} onsaved={() => { creating = false; load(); }} />{/if}
{#if editing}<GoalDrawer goal={editing} {chats} onclose={() => (editing = null)} onsaved={() => { editing = null; load(); }} />{/if}
