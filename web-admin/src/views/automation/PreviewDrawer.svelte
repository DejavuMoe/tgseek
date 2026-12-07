<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Icon from "../../components/Icon.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import type { Job } from "../../lib/types";

  let { job, onclose }: { job: Job; onclose: () => void } = $props();

  interface Preview { status: string; summary: string; coverageGaps: Array<{ area: string; reason?: string }>; markdown?: string }
  let result = $state<Preview | null>(null);
  let error = $state("");
  let busy = $state(false);

  async function run() {
    busy = true;
    error = "";
    try {
      result = await api<Preview>("jobs/" + enc(job.id) + "/run", "POST", { dryRun: true });
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
  run();

  const STATUS: Record<string, [string, string]> = { success: ["ok", "成功"], failed: ["danger", "失败"], skipped: ["off", "跳过"] };
</script>

<Drawer title="试跑预览" subtitle={job.title + " · 不发送消息、不推进状态基线"} wide {onclose}>
  {#if busy}
    <div class="loading"><span class="spin"><Icon name="loader" /></span><br />正在采集数据，最长 2 分钟…</div>
  {:else if error}
    <div class="notice danger"><Icon name="alert" /><span>{error}</span></div>
  {:else if result}
    {@const s = STATUS[result.status] ?? ["off", result.status]}
    <dl class="kv">
      <dt>状态</dt><dd><span class="dot {s[0]}"></span> {s[1]}</dd>
      <dt>摘要</dt><dd>{result.summary || "—"}</dd>
    </dl>
    {#if result.coverageGaps.length}
      <div class="block-title">覆盖缺口</div>
      <div class="picker-list">
        {#each result.coverageGaps as gap, i (i)}
          <div class="p-item"><span class="mono">{gap.area}</span><span class="muted small grow">{gap.reason ?? ""}</span></div>
        {/each}
      </div>
    {/if}
    <div class="block-title">报告预览</div>
    {#if result.markdown}<pre class="pre">{result.markdown}</pre>{:else}<p class="muted">本次没有需要发送的内容。</p>{/if}
  {/if}
  {#snippet footer()}
    <button class="btn" type="button" disabled={busy} onclick={run}><Icon name="refresh" size={14} />重新试跑</button>
    <button class="btn primary" type="button" onclick={onclose}>关闭</button>
  {/snippet}
</Drawer>
