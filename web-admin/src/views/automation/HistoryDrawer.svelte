<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Empty from "../../components/Empty.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { datetime, ms, tokensShort } from "../../lib/format";
  import { spendCost } from "./spend";
  import { t } from "../../lib/i18n.svelte";
  import type { Job, TaskRun } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";

  let { job, onclose }: { job: Job; onclose: () => void } = $props();

  let runs = $state<TaskRun[]>([]);
  let baseline = $state<unknown>(null);
  let loaded = $state(false);
  let error = $state("");

  async function load() {
    try {
      const [r, s] = await Promise.all([
        api<{ runs: TaskRun[] }>("jobs/" + enc(job.id) + "/runs?limit=50"),
        api<{ state: unknown }>("jobs/" + enc(job.id) + "/state"),
      ]);
      runs = r.runs;
      baseline = s.state;
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  load();

  async function reset() {
    const ok = await confirmAction({ title: t("hist.resetTitle"), body: t("hist.resetBody"), confirmLabel: t("hist.reset"), danger: true });
    if (!ok) return;
    try {
      await api("jobs/" + enc(job.id) + "/state", "DELETE");
      toast(t("hist.resetDone"));
      load();
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }

  const TONE: Record<string, "ok" | "danger" | "neutral"> = { success: "ok", failed: "danger", skipped: "neutral" };
  const label = (status: string) => (status === "success" ? t("run.success") : status === "failed" ? t("run.failed") : status === "skipped" ? t("run.skipped") : status);
</script>

<Drawer title={t("hist.title")} subtitle={job.title} wide {onclose}>
  {#if error}<p class="form-error">{error}</p>{/if}
  <dl class="kv plain">
    <dt>{t("hist.id")}</dt><dd class="mono">{job.id}</dd>
    <dt>{t("hist.lastRun")}</dt><dd class="tnum">{datetime(job.lastRunAt)}</dd>
    {#if job.lastError}<dt>{t("hist.lastError")}</dt><dd class="danger-fg"><span class="pre-wrap">{job.lastError}</span></dd>{/if}
    <dt>{t("hist.spend7d")}</dt><dd class="tnum">{job.spend7d.calls ? t("hist.spendLine", { calls: job.spend7d.calls, tokens: tokensShort(job.spend7d.tokens), cost: spendCost(job.spend7d) }) : t("hist.noSpend")}</dd>
    {#if job.jobKind === "agent" && job.instructionPrompt}<dt>{t("hist.instruction")}</dt><dd><span class="pre-wrap break-anywhere">{job.instructionPrompt}</span></dd>{/if}
  </dl>

  <div class="block-title">{t("hist.recent")}</div>
  {#if loaded && runs.length === 0}
    <div class="card"><Empty title={t("hist.empty")} hint={t("hist.emptyHint")} /></div>
  {:else}
    <div class="timeline">
      {#each runs as run (run.id)}
        <div class="timeline-item">
          <span class="dot {run.status === 'success' ? 'ok' : run.status === 'failed' ? 'danger' : 'off'}"></span>
          <div class="stack">
            <div class="list-meta">
              <Badge tone={TONE[run.status] ?? "neutral"}>{label(run.status)}</Badge>
              <span class="tnum">{datetime(run.startedAt)}</span>
              <span class="tnum">{t("hist.took", { time: ms(run.finishedAt - run.startedAt) })}</span>
              {#if run.spend?.calls}<span class="tnum" title={t("hist.spendTip", { calls: run.spend.calls })}>{t("hist.runSpend", { tokens: tokensShort(run.spend.tokens), cost: spendCost(run.spend) })}</span>{/if}
              {#if run.coverageGaps.length}<Badge tone="warn">{t("hist.gaps", { n: run.coverageGaps.length })}</Badge>{/if}
            </div>
            {#if run.summary}<div class="pre-wrap">{run.summary}</div>{/if}
            {#if run.error}<div class="danger-fg pre-wrap">{run.error}</div>{/if}
          </div>
        </div>
      {/each}
    </div>
  {/if}

  <!-- Only a template job keeps what it saw last time. -->
  {#if job.playbookId}
    <div class="block-title">{t("hist.baseline")}</div>
    {#if baseline}<pre class="pre">{JSON.stringify(baseline, null, 2)}</pre>{:else if loaded}<p class="fg-3">{t("hist.noBaseline")}</p>{/if}
  {/if}
  {#snippet footer()}
    {#if job.playbookId}<button class="btn danger start" type="button" disabled={!baseline} onclick={reset}>{t("hist.reset")}</button>{/if}
    <button class="btn primary" type="button" onclick={onclose}>{t("common.close")}</button>
  {/snippet}
</Drawer>
