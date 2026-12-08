<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, ApiError, enc, errorText } from "../../lib/api";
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
      // 409: the plugin providing this template was switched off.
      error = err instanceof ApiError && err.status === 409
        ? errorText(err) + "对应插件已停用，在“插件与模板”里重新启用后即可试跑。"
        : errorText(err);
    } finally {
      busy = false;
    }
  }
  run();

  const STATUS: Record<string, ["ok" | "danger" | "neutral", string]> = { success: ["ok", "成功"], failed: ["danger", "失败"], skipped: ["neutral", "没有新内容"] };
</script>

<Drawer title="试跑" subtitle={job.title + "：不发送消息，也不改动状态基线"} wide {onclose}>
  {#if busy}
    <div class="loading"><span class="spin"><Icon name="loader" /></span>正在采集数据，最长需要 2 分钟…</div>
  {:else if error}
    <Notice tone="danger">{error}</Notice>
  {:else if result}
    {@const s = STATUS[result.status] ?? ["neutral", result.status]}
    <dl class="kv plain">
      <dt>结果</dt><dd><Badge tone={s[0]} dot>{s[1]}</Badge></dd>
      <dt>摘要</dt><dd>{result.summary || "—"}</dd>
    </dl>
    {#if result.coverageGaps.length}
      <div class="block-title">没查到的部分</div>
      <div class="picker">
        {#each result.coverageGaps as gap, i (i)}
          <div class="picker-item"><span class="mono">{gap.area}</span><span class="fg-3 grow">{gap.reason ?? ""}</span></div>
        {/each}
      </div>
    {/if}
    <div class="block-title">报告预览</div>
    {#if result.markdown}<pre class="pre">{result.markdown}</pre>{:else}<p class="fg-3">这次没有需要发送的内容。</p>{/if}
  {/if}
  {#snippet footer()}
    <button class="btn start" type="button" disabled={busy} onclick={run}><Icon name="refresh" size={14} />重新试跑</button>
    <button class="btn primary" type="button" onclick={onclose}>关闭</button>
  {/snippet}
</Drawer>
