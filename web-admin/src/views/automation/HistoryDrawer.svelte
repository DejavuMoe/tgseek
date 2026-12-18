<script lang="ts">
  import Icon from "../../components/Icon.svelte";
  import Badge from "../../components/Badge.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Empty from "../../components/Empty.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { datetime, ms, tokensShort } from "../../lib/format";
  import { spendCost } from "./spend";
  import { t } from "../../lib/i18n.svelte";
  import type { Chat, Job, TaskRun } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import { deliveryLabel, noticeLabel, outcomeLabel, runStatusLabel, runStatusTone, scopeLabel } from "./jobLabels";
  import ToolAuditView from "./ToolAuditView.svelte";

  let { job, chats = [], onclose }: { job: Job; chats?: Chat[]; onclose: () => void } = $props();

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

  let resetState = $state<{ s: "idle" } | { s: "resetting" }>({ s: "idle" });
  const resetting = $derived(resetState.s === "resetting");

  async function reset() {
    if (resetting || !baseline) return;
    resetState = { s: "resetting" };
    try {
      const ok = await confirmAction({ title: t("hist.resetTitle"), body: t("hist.resetBody"), confirmLabel: t("hist.reset"), danger: true });
      if (!ok) return;
      await api("jobs/" + enc(job.id) + "/state", "DELETE");
      toast(t("hist.resetDone"));
      baseline = null;
      await load();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      resetState = { s: "idle" };
    }
  }

</script>

<Drawer title={t("hist.title")} subtitle={job.title} wide busy={resetting} {onclose}>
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
          <span class="dot {run.status === 'success' ? 'ok' : run.status === 'failed' ? 'danger' : run.status === 'uncertain' ? 'warn' : 'off'}"></span>
          <div class="stack">
            <div class="list-meta">
              <Badge tone={runStatusTone(run.status)}>{runStatusLabel(run.status)}</Badge>
              <span class="tnum">{datetime(run.startedAt)}</span>
              <span class="tnum">{t("hist.took", { time: ms(run.finishedAt - run.startedAt) })}</span>
              {#if run.spend?.calls}<span class="tnum" title={t("hist.spendTip", { calls: run.spend.calls })}>{t("hist.runSpend", { tokens: tokensShort(run.spend.tokens), cost: spendCost(run.spend) })}</span>{/if}
              {#if run.coverageGaps.length}<Badge tone="warn">{t("hist.gaps", { n: run.coverageGaps.length })}</Badge>{/if}
            </div>
            {#if run.outcome}<div><strong>{outcomeLabel(run.outcome)}</strong></div>{/if}
            {#if run.summary}<div class="pre-wrap">{run.summary}</div>{/if}
            {#if run.error}<div class="danger-fg pre-wrap">{run.error}</div>{/if}
            {#if run.detail}
              {@const d = run.detail}
              {#if d.executionScopeKey}<div class="fg-2">{t("hist.runsIn", { run: scopeLabel(d.executionScopeKey, chats), target: scopeLabel(d.deliveryScopeKey ?? d.executionScopeKey, chats) })}</div>{/if}
              <dl class="kv compact">
                {#if d.delivery}<dt>{t("hist.delivery")}</dt><dd>{deliveryLabel(d.delivery)}</dd>{/if}
                {#if d.notice && d.notice !== "none"}<dt>{t("hist.notice")}</dt><dd><span class="meta"><span>{noticeLabel(d.notice)}</span>{#if d.noticeScopeKey}<span>{scopeLabel(d.noticeScopeKey, chats)}</span>{/if}</span></dd>{/if}
                {#if d.requirements?.length}
                  <dt>{t("hist.requirements")}</dt>
                  <dd>
                    <span class="chips">
                      {#each d.requirements as req, i (i)}
                        {@const state = req.met ? t("hist.met") : t("hist.notMet")}
                        <Badge mono tone={req.met ? "ok" : "danger"} title={req.attempted ? state + t("common.sep") + t("hist.attempted") : state}>
                          <Icon name={req.met ? "check" : "x"} size={12} />{req.tool}<span class="sr-only">{state}</span>
                        </Badge>
                      {/each}
                    </span>
                  </dd>
                {/if}
                {#if d.sideEffects?.length}<dt>{t("hist.sideEffects")}</dt><dd><span class="chips">{#each d.sideEffects as name (name)}<Badge mono outline>{name}</Badge>{/each}</span></dd>{/if}
                {#if d.llmCalls !== undefined || d.toolCalls !== undefined}
                  <dt>{t("aud.calls")}</dt>
                  <dd class="tnum">{t("hist.calls", { llm: d.llmCalls ?? 0, tools: d.toolCalls ?? 0, errors: d.toolErrors ?? 0 })}</dd>
                {/if}
                {#if d.modelSaid}<dt>{t("hist.said")}</dt><dd><span class="pre-wrap">{d.modelSaid}</span></dd>{/if}
              </dl>
            {/if}
            {#if run.audit}<ToolAuditView audit={run.audit} />{/if}
          </div>
        </div>
      {/each}
    </div>
  {/if}

  <!-- Only a template job keeps what it saw last time. -->
  {#if job.playbookId}
    <div class="block-title">{t("hist.baseline")}</div>
    {#if baseline}<pre class="pre">{JSON.stringify(baseline, null, 2)}</pre>{:else if loaded}<p class="fg-2">{t("hist.noBaseline")}</p>{/if}
  {/if}
  {#snippet footer()}
    {#if job.playbookId}<button class="btn danger start" type="button" disabled={!baseline || resetting} onclick={reset}>{t("hist.reset")}</button>{/if}
    <button class="btn primary" type="button" disabled={resetting} onclick={onclose}>{t("common.close")}</button>
  {/snippet}
</Drawer>
