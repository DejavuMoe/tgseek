<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import { datetime } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { BackgroundTask, BackgroundTaskStatus } from "../../lib/types";

  let { task, tone, statusLabel, elapsed, chatTitle, live, cancellable, cancelling = false, oncancel, onclose }: {
    task: BackgroundTask;
    tone: "ok" | "neutral" | "warn" | "danger" | "accent";
    statusLabel: (status: BackgroundTaskStatus) => string;
    elapsed: string;
    chatTitle: string;
    live: boolean;
    /** Whether the Cancel button shows; defaults to `live`. */
    cancellable?: boolean;
    cancelling?: boolean;
    oncancel: () => void;
    onclose: () => void;
  } = $props();

  /** Earlier steps are done; the last one is in progress, or carries how the task ended. */
  function stepDot(index: number): string {
    if (index < task.steps.length - 1) return "ok";
    if (live) return "accent";
    return task.status === "failed" ? "danger" : task.status === "cancelled" ? "warn" : "ok";
  }
</script>

<Drawer title={task.title} subtitle={task.id} wide busy={cancelling} {onclose}>
  <dl class="kv plain">
    <dt>{t("bg.col.status")}</dt><dd><Badge {tone} dot>{statusLabel(task.status)}</Badge><span class="tnum fg-2">{elapsed}</span></dd>
    <dt>{t("bg.col.scope")}</dt><dd><span>{chatTitle}</span>{#if chatTitle !== task.scopeKey}<span class="mono fg-2">{task.scopeKey}</span>{/if}</dd>
    <dt>{t("bg.startedAt")}</dt><dd class="tnum">{datetime(task.startedAt)}</dd>
    <dt>{t("bg.finishedAt")}</dt><dd class="tnum">{datetime(task.finishedAt)}</dd>
    <dt>{t("bg.taskId")}</dt><dd class="mono">{task.id}</dd>
  </dl>

  <div class="block-title">{t("bg.prompt")}</div>
  <div class="text-block">{task.prompt}</div>

  {#if task.error}
    <div class="block-title">{t("bg.error")}</div>
    <div class="text-block danger">{task.error}</div>
  {/if}

  <div class="block-title">{t("bg.result")}</div>
  {#if task.resultSummary}
    <div class="text-block">{task.resultSummary}</div>
  {:else}
    <p class="fg-2">{t("bg.noResult")}</p>
  {/if}

  <div class="block-title">{t("bg.progress")} <span class="fg-2 tnum">({task.steps.length})</span></div>
  {#if task.steps.length}
    <div class="timeline">
      {#each task.steps as step, index (index)}
        <div class="timeline-item">
          <span class="dot {stepDot(index)}"></span>
          <div class="pre-wrap">{step}</div>
        </div>
      {/each}
    </div>
  {:else}
    <p class="fg-2">{t("bg.noSteps")}</p>
  {/if}

  {#snippet footer()}
    {#if cancellable ?? live}
      <button class="btn danger start" type="button" disabled={cancelling} onclick={oncancel}>{cancelling ? t("bg.stopping") : t("bg.cancel")}</button>
    {/if}
    <button class="btn primary" type="button" onclick={onclose}>{t("common.close")}</button>
  {/snippet}
</Drawer>
