<script lang="ts">
  import Icon from "../../components/Icon.svelte";
  import Badge from "../../components/Badge.svelte";
  import IdText from "../../components/IdText.svelte";
  import BackgroundTaskDrawer from "./BackgroundTaskDrawer.svelte";
  import Empty from "../../components/Empty.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { datetime, stopwatch } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { BackgroundTask, BackgroundTaskStatus, Chat } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import { whileVisible } from "./poll";

  const TONE: Record<BackgroundTaskStatus, "ok" | "neutral" | "warn" | "danger" | "accent"> = {
    queued: "neutral", running: "accent", done: "ok", failed: "danger", cancelled: "warn", interrupted: "warn",
  };
  const REFRESH_MS = 3000;

  let tasks = $state<BackgroundTask[]>([]);
  let chats = $state<Chat[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let detailId = $state<string | null>(null);
  let cancelling = $state<Record<string, boolean>>({});
  let now = $state(Date.now());

  const live = (task: BackgroundTask) => task.status === "queued" || task.status === "running";
  const liveCount = $derived(tasks.filter(live).length);
  // The drawer follows the polled list, so a running task's steps and result update while it is open.
  const detail = $derived(detailId ? tasks.find((task) => task.id === detailId) ?? null : null);

  async function load() {
    try {
      const [data, c] = await Promise.all([
        api<{ tasks: BackgroundTask[] }>("background-tasks"),
        chats.length ? Promise.resolve({ chats }) : api<{ chats: Chat[] }>("chats").catch(() => ({ chats: [] as Chat[] })),
      ]);
      tasks = data.tasks;
      chats = c.chats;
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  load();

  // Poll only while something is queued or running and the page is visible; the clock ticks every second
  // for the elapsed column. Both stop once the last task finishes.
  $effect(() => {
    if (liveCount === 0) return;
    const stopPoll = whileVisible(() => void load(), REFRESH_MS);
    const stopTick = whileVisible(() => (now = Date.now()), 1000);
    return () => { stopPoll(); stopTick(); };
  });

  const chatTitle = (scopeKey: string) => chats.find((c) => c.scopeKey === scopeKey)?.title || scopeKey;

  function elapsed(task: BackgroundTask): string {
    if (!task.startedAt) return "—";
    return stopwatch(((task.finishedAt ?? now) - task.startedAt) / 1000);
  }

  const STATUS_KEY = {
    queued: "bg.status.queued", running: "bg.status.running", done: "bg.status.done", failed: "bg.status.failed", cancelled: "bg.status.cancelled",
    interrupted: "bg.status.interrupted",
  } as const;
  const statusLabel = (s: BackgroundTaskStatus) => t(STATUS_KEY[s]);

  async function cancel(task: BackgroundTask) {
    const ok = await confirmAction({ title: t("bg.cancelTitle"), body: t("bg.cancelBody", { title: task.title }), confirmLabel: t("bg.cancel"), danger: true });
    if (!ok) return;
    cancelling[task.id] = true;
    try {
      await api("background-tasks/" + enc(task.id) + "/cancel", "POST");
      toast(t("bg.cancelled", { title: task.title }));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      cancelling[task.id] = false;
    }
    load();
  }
</script>

{#if error}<Notice tone="danger">{t("common.loadFailedWith", { error })}</Notice>{/if}

<div class="tab-panel">
  <div class="tab-toolbar">
    <span class="fg-3">{t("bg.hint")}</span>
    {#if liveCount}<Badge tone="accent" dot>{t("bg.live", { n: liveCount })}</Badge>{/if}
    <button class="btn sm" type="button" onclick={() => void load()}><Icon name="refresh" size={14} />{t("common.refresh")}</button>
  </div>
  {#if !loaded}
    <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
  {:else}
    <div class="card table-scroll">
      <table class="table">
        <thead>
          <tr>
            <th>{t("bg.col.task")}</th><th class="cell-nowrap">{t("bg.col.status")}</th><th>{t("bg.col.scope")}</th>
            <th class="cell-nowrap">{t("bg.col.elapsed")}</th><th>{t("bg.col.result")}</th><th class="cell-actions">{t("bg.col.actions")}</th>
          </tr>
        </thead>
        <tbody>
          {#each tasks as task (task.id)}
            {@const latest = task.steps.length ? task.steps[task.steps.length - 1] : ""}
            <tr class:row-muted={!live(task)}>
              <td class="cell-primary">
                <div class="cell">
                  <span class="cell-title"><span class="clamp-2" title={task.title}>{task.title}</span></span>
                  <span class="cell-sub"><IdText text={task.id} /></span>
                </div>
              </td>
              <td class="cell-nowrap"><Badge tone={TONE[task.status]} dot>{statusLabel(task.status)}</Badge></td>
              <td><span class="truncate job-target" title={task.scopeKey}>{chatTitle(task.scopeKey)}</span></td>
              <td class="cell-nowrap tnum" title={task.startedAt ? datetime(task.startedAt) : ""}>{elapsed(task)}</td>
              <td>
                <div class="cell-text">
                  {#if task.error}<span class="danger-fg clamp-2">{task.error}</span>
                  {:else if task.resultSummary}<span class="clamp-2">{task.resultSummary}</span>
                  {:else if latest}<span class="fg-3 clamp-2">{latest}</span>
                  {:else}<span class="fg-3">—</span>{/if}
                </div>
              </td>
              <td class="cell-actions">
                <div class="row-actions">
                  <button class="btn ghost" type="button" title={t("bg.detailsTip")} onclick={() => (detailId = task.id)}>{t("bg.details")}</button>
                  {#if live(task)}
                    <button class="btn ghost danger" type="button" disabled={cancelling[task.id]} onclick={() => cancel(task)}>{cancelling[task.id] ? t("bg.stopping") : t("bg.cancel")}</button>
                  {/if}
                </div>
              </td>
            </tr>
          {:else}
            <tr>
              <td class="empty-cell" colspan="6"><Empty icon="clock" title={t("bg.emptyTitle")} hint={t("bg.emptyHint")} /></td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</div>

{#if detail}
  <BackgroundTaskDrawer task={detail} tone={TONE[detail.status]} {statusLabel} elapsed={elapsed(detail)} chatTitle={chatTitle(detail.scopeKey)}
    live={live(detail)} cancelling={cancelling[detail.id]} oncancel={() => detail && cancel(detail)} onclose={() => (detailId = null)} />
{/if}
