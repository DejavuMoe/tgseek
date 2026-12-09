<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { datetime, stopwatch } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { BackgroundTask, BackgroundTaskStatus, Chat } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";

  const TONE: Record<BackgroundTaskStatus, "ok" | "neutral" | "warn" | "danger" | "accent"> = {
    queued: "neutral", running: "accent", done: "ok", failed: "danger", cancelled: "warn",
  };
  const REFRESH_MS = 3000;

  let tasks = $state<BackgroundTask[]>([]);
  let chats = $state<Chat[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let open = $state<Record<string, boolean>>({});
  let cancelling = $state<Record<string, boolean>>({});
  let now = $state(Date.now());

  const live = (task: BackgroundTask) => task.status === "queued" || task.status === "running";
  const liveCount = $derived(tasks.filter(live).length);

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

  // Poll while something is queued or running; the clock ticks every second for the elapsed column.
  $effect(() => {
    if (liveCount === 0) return;
    const poll = setInterval(load, REFRESH_MS);
    const tick = setInterval(() => (now = Date.now()), 1000);
    return () => { clearInterval(poll); clearInterval(tick); };
  });

  const chatTitle = (scopeKey: string) => chats.find((c) => c.scopeKey === scopeKey)?.title || scopeKey;

  function elapsed(task: BackgroundTask): string {
    if (!task.startedAt) return "—";
    return stopwatch(((task.finishedAt ?? now) - task.startedAt) / 1000);
  }

  const STATUS_KEY = {
    queued: "bg.status.queued", running: "bg.status.running", done: "bg.status.done", failed: "bg.status.failed", cancelled: "bg.status.cancelled",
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

{#if error}<Notice tone="danger">{error}</Notice>{/if}

<div class="tab-panel">
  <div class="tab-toolbar">
    <span class="fg-3">{t("bg.hint")}</span>
    {#if liveCount}<Badge tone="accent" dot>{t("bg.live", { n: liveCount })}</Badge>{/if}
    <button class="btn ghost sm" type="button" onclick={load}>{t("common.refresh")}</button>
  </div>
  {#if !loaded}
    <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
  {:else}
    <div class="card table-scroll">
      <table class="table">
        <thead>
          <tr>
            <th>{t("bg.col.task")}</th><th>{t("bg.col.status")}</th><th>{t("bg.col.scope")}</th>
            <th>{t("bg.col.elapsed")}</th><th>{t("bg.col.result")}</th><th class="right">{t("bg.col.actions")}</th>
          </tr>
        </thead>
        <tbody>
          {#each tasks as task (task.id)}
            <tr class:row-muted={!live(task)}>
              <td>
                <div class="cell">
                  <span class="cell-title">{task.title}</span>
                  <span class="cell-sub"><span class="mono">{task.id}</span></span>
                </div>
              </td>
              <td><Badge tone={TONE[task.status]} dot>{statusLabel(task.status)}</Badge></td>
              <td><span class="truncate job-target" title={task.scopeKey}>{chatTitle(task.scopeKey)}</span></td>
              <td class="nowrap tnum" title={task.startedAt ? datetime(task.startedAt) : ""}>{elapsed(task)}</td>
              <td>
                {#if task.error}<span class="danger-fg">{task.error}</span>
                {:else if task.resultSummary}<span>{task.resultSummary}</span>
                {:else if task.steps.length}<span class="fg-3">{task.steps[task.steps.length - 1]}</span>
                {:else}<span class="fg-3">—</span>{/if}
              </td>
              <td>
                <div class="row-actions">
                  <button class="btn ghost" type="button" aria-expanded={!!open[task.id]} onclick={() => (open[task.id] = !open[task.id])}>
                    {open[task.id] ? t("bg.hideSteps") : t("bg.steps", { n: task.steps.length })}
                  </button>
                  {#if live(task)}
                    <button class="btn ghost danger" type="button" disabled={cancelling[task.id]} onclick={() => cancel(task)}>{t("bg.cancel")}</button>
                  {/if}
                </div>
              </td>
            </tr>
            {#if open[task.id]}
              <tr class="detail-row">
                <td colspan="6">
                  <div class="block-title">{t("bg.prompt")}</div>
                  <pre class="pre">{task.prompt}</pre>
                  <div class="block-title">{t("bg.progress")}</div>
                  {#if task.steps.length}
                    <div class="timeline">
                      {#each task.steps as step, index (index)}
                        <div class="timeline-item">
                          <span class="dot {index === task.steps.length - 1 && live(task) ? '' : 'ok'}"></span>
                          <div>{step}</div>
                        </div>
                      {/each}
                    </div>
                  {:else}
                    <p class="fg-3">{t("bg.noSteps")}</p>
                  {/if}
                </td>
              </tr>
            {/if}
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
