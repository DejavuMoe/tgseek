<script lang="ts">
  import { onDestroy } from "svelte";
  import Badge from "../../components/Badge.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import { isLoading, errorOf, dataOf, fail, idle, loading, settle, type AsyncState } from "../../lib/async-state";
  import { api, ApiError, enc, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { Job } from "../../lib/types";

  let { job, onclose }: { job: Job; onclose: () => void } = $props();

  interface Preview { status: string; summary: string; coverageGaps: Array<{ area?: string; reason?: string }>; markdown?: string }
  let preview = $state<AsyncState<Preview>>(idle);
  const result = $derived(dataOf(preview));
  const error = $derived(errorOf(preview));
  const busy = $derived(isLoading(preview));
  let generation = 0;
  /** The trial run in flight; closing the drawer aborts it, and the service stops collecting. */
  let controller: AbortController | null = null;

  async function run() {
    controller?.abort();
    const own = new AbortController();
    controller = own;
    const gen = ++generation;
    preview = loading(preview, gen);
    try {
      const data = await api<Preview>("jobs/" + enc(job.id) + "/run", "POST", { dryRun: true }, own.signal);
      if (controller === own && !own.signal.aborted) preview = settle(preview, gen, data, Date.now());
    } catch (err) {
      if (own.signal.aborted) return;
      // 409 on a trial run: the plugin providing this template was switched off.
      const message = err instanceof ApiError && err.status === 409 ? errorText(err) + " " + t("prev.blockedHint") : errorText(err);
      preview = fail(preview, gen, message);
    }
  }
  run();
  onDestroy(() => controller?.abort());

  const TONE: Record<string, "ok" | "danger" | "neutral"> = { success: "ok", failed: "danger", skipped: "neutral" };
  const label = (status: string) => (status === "success" ? t("prev.status.success") : status === "failed" ? t("prev.status.failed") : status === "skipped" ? t("prev.status.skipped") : status);
</script>

<Drawer title={t("prev.title")} subtitle={t("prev.sub", { title: job.title })} wide {onclose}>
  {#if busy}
    <div class="loading"><span class="spin"><Icon name="loader" /></span>{t("prev.busy")}</div>
  {:else if error}
    <Notice tone="danger">{error}</Notice>
  {:else if result}
    <dl class="kv plain">
      <dt>{t("prev.result")}</dt><dd><Badge tone={TONE[result.status] ?? "neutral"} dot>{label(result.status)}</Badge></dd>
      <dt>{t("prev.summary")}</dt><dd><span class="pre-wrap">{result.summary || "—"}</span></dd>
    </dl>
    {#if result.coverageGaps.length}
      <div class="block-title">{t("prev.gaps")}</div>
      <div class="picker">
        {#each result.coverageGaps as gap, i (i)}
          <div class="picker-item"><span class="mono">{gap.area ?? ""}</span><span class="fg-2 grow break-anywhere">{gap.reason ?? ""}</span></div>
        {/each}
      </div>
    {/if}
    <div class="block-title">{t("prev.report")}</div>
    {#if result.markdown}<pre class="pre">{result.markdown}</pre>{:else}<p class="fg-2">{t("prev.noReport")}</p>{/if}
  {/if}
  {#snippet footer()}
    <button class="btn start" type="button" disabled={busy} onclick={run}><Icon name="refresh" size={14} />{t("prev.again")}</button>
    <button class="btn primary" type="button" onclick={onclose}>{t("common.close")}</button>
  {/snippet}
</Drawer>
