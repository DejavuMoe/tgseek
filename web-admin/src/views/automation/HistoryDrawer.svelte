<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Empty from "../../components/Empty.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { datetime, ms } from "../../lib/format";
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
    const ok = await confirmAction({
      title: "重置状态基线？",
      body: "下次运行会把所有内容当作新增，可能会重新推送一次完整报告。",
      confirmLabel: "重置基线", danger: true,
    });
    if (!ok) return;
    try {
      await api("jobs/" + enc(job.id) + "/state", "DELETE");
      toast("状态基线已重置");
      load();
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }

  const TONE: Record<string, "ok" | "danger" | "neutral"> = { success: "ok", failed: "danger", skipped: "neutral" };
  const LABEL: Record<string, string> = { success: "成功", failed: "失败", skipped: "跳过" };
</script>

<Drawer title="运行记录" subtitle={job.title} wide {onclose}>
  {#if error}<p class="form-error">{error}</p>{/if}
  <dl class="kv plain">
    <dt>任务 ID</dt><dd class="mono">{job.id}</dd>
    <dt>上次运行</dt><dd class="tnum">{datetime(job.lastRunAt)}</dd>
    {#if job.lastError}<dt>上次错误</dt><dd class="danger-fg">{job.lastError}</dd>{/if}
  </dl>

  <div class="block-title">最近 50 次运行</div>
  {#if loaded && runs.length === 0}
    <div class="card"><Empty title="还没有运行记录" hint="任务第一次运行后，结果会出现在这里。" /></div>
  {:else}
    <div class="timeline">
      {#each runs as run (run.id)}
        <div class="timeline-item">
          <span class="dot {run.status === 'success' ? 'ok' : run.status === 'failed' ? 'danger' : 'off'}"></span>
          <div class="stack">
            <div class="list-meta">
              <Badge tone={TONE[run.status] ?? "neutral"}>{LABEL[run.status] ?? run.status}</Badge>
              <span class="tnum">{datetime(run.startedAt)}</span>
              <span class="tnum">耗时 {ms(run.finishedAt - run.startedAt)}</span>
              {#if run.coverageGaps.length}<Badge tone="warn">{run.coverageGaps.length} 处没查到</Badge>{/if}
            </div>
            {#if run.summary}<div>{run.summary}</div>{/if}
            {#if run.error}<div class="danger-fg">{run.error}</div>{/if}
          </div>
        </div>
      {/each}
    </div>
  {/if}

  <div class="block-title">状态基线</div>
  {#if baseline}<pre class="pre">{JSON.stringify(baseline, null, 2)}</pre>{:else if loaded}<p class="fg-3">还没有状态基线，第一次成功运行后生成。</p>{/if}
  {#snippet footer()}
    <button class="btn danger start" type="button" disabled={!baseline} onclick={reset}>重置状态基线</button>
    <button class="btn primary" type="button" onclick={onclose}>关闭</button>
  {/snippet}
</Drawer>
