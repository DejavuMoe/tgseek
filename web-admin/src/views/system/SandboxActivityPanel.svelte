<script lang="ts">
  import { untrack } from "svelte";
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import Select from "../../components/Select.svelte";
  import { api, errorText } from "../../lib/api";
  import { datetime, ms, relative, size } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { SandboxJob, SandboxRun, SandboxRunKind, SandboxRunStatus } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import { whileVisible } from "../automation/poll";

  /** Sandbox → Activity (SB-8): the records of every command, job and file sent, and the running jobs (SB-7). */
  const PAGE = 50;
  /** The most rows one request returns (the API's cap). */
  const MAX_ROWS = 200;
  const REFRESH_MS = 10_000;
  const KINDS: SandboxRunKind[] = ["command", "job", "artifact"];
  const STATUSES: SandboxRunStatus[] = ["running", "done", "failed", "timeout", "limit", "cancelled", "interrupted"];
  type Tone = "ok" | "neutral" | "warn" | "danger" | "accent";
  const TONE: Record<SandboxRunStatus, Tone> = {
    running: "accent", done: "ok", failed: "danger", timeout: "warn", limit: "warn", cancelled: "neutral", interrupted: "warn",
  };
  const statusOf = (status: string): SandboxRunStatus => ((STATUSES as string[]).includes(status) ? status as SandboxRunStatus : "failed");
  const OUTPUT_PARTS = ["stdoutHead", "stdoutTail", "stderrHead", "stderrTail"] as const;

  let runs = $state<SandboxRun[]>([]);
  let jobs = $state<SandboxJob[]>([]);
  let kind = $state<SandboxRunKind | "">("");
  let status = $state<SandboxRunStatus | "">("");
  let error = $state("");
  let loaded = $state(false);
  let more = $state(false);
  let stopping = $state<Record<string, boolean>>({});

  const running = $derived(jobs.filter((job) => job.status === "running"));
  const kindOptions = $derived([{ value: "" as const, label: t("sact.all") }, ...KINDS.map((k) => ({ value: k, label: t(`sact.kind.${k}`) }))]);
  const statusOptions = $derived([{ value: "" as const, label: t("sact.all") }, ...STATUSES.map((s) => ({ value: s, label: t(`sact.status.${s}`) }))]);

  function query(before?: number, limit = PAGE): string {
    const params = new URLSearchParams({ limit: String(limit) });
    if (kind) params.set("kind", kind);
    if (status) params.set("status", status);
    if (before) params.set("before", String(before));
    return `sandbox/runs?${params}`;
  }

  /**
   * `reset` (new filters): the first page. Otherwise (the refresh, after a stop) the newest rows are read again as
   * many as are loaded (at most `MAX_ROWS`), and older pages already loaded are kept, so a refresh never drops them.
   */
  async function load(reset = false) {
    error = "";
    const want = reset ? PAGE : Math.min(MAX_ROWS, Math.max(PAGE, runs.length));
    try {
      const [r, j] = await Promise.all([api<{ runs: SandboxRun[] }>(query(undefined, want)), api<{ jobs: SandboxJob[] }>("sandbox/jobs")]);
      jobs = j.jobs;
      const fresh = r.runs;
      const full = fresh.length === want;
      if (reset || runs.length <= want || !full) {
        // A full answer may have pushed older rows out of the window: there is more to load then.
        more = full && (reset || more || fresh[0]?.id !== runs[0]?.id);
        runs = fresh;
      } else {
        const floor = fresh.at(-1)!.id;
        runs = [...fresh, ...runs.filter((run) => run.id < floor)];
      }
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }

  async function loadMore() {
    const last = runs.at(-1);
    if (!last) return;
    try {
      const r = await api<{ runs: SandboxRun[] }>(query(last.id));
      runs = [...runs, ...r.runs];
      more = r.runs.length === PAGE;
    } catch (err) {
      error = errorText(err);
    }
  }

  async function stop(job: SandboxJob) {
    const ok = await confirmAction({ title: t("sact.stopTitle", { title: job.title }), body: t("sact.stopBody"), confirmLabel: t("sact.stop"), danger: true });
    if (!ok) return;
    stopping[job.id] = true;
    try {
      await api(`sandbox/jobs/${encodeURIComponent(job.id)}/stop`, "POST");
      toast(t("sact.stopped"));
      await load();
    } catch (err) {
      error = errorText(err);
    } finally {
      stopping[job.id] = false;
    }
  }

  const where = (r: { scopeKey: string; scopeTitle: string | null }) => r.scopeTitle || r.scopeKey;
  const who = (r: SandboxRun) => (r.callerId ?? "—") + (r.callerIsOwner ? ` · ${t("sact.owner")}` : "");
  const hasOutput = (r: SandboxRun) => OUTPUT_PARTS.some((part) => r[part]);

  $effect(() => {
    kind;
    status;
    untrack(() => void load(true));
  });
  $effect(() => whileVisible(() => untrack(() => void load()), REFRESH_MS));
</script>

<Section title={t("sact.title")} description={t("sact.desc")}>
  {#if error}<Notice tone="danger">{error}</Notice>{/if}
  <div class="card">
    <div class="card-body form">
      <span class="field-label">{t("sact.jobs")}</span>
      {#if running.length === 0}
        <span class="muted">{t("sact.noJobs")}</span>
      {:else}
        <div class="table-scroll">
          <table class="table">
            <tbody>
              {#each running as job (job.id)}
                <tr>
                  <td class="cell-title">{job.title}<span class="muted mono"> {job.id}</span></td>
                  <td>{where(job)}</td>
                  <td class="cell-nowrap">{job.startedAt ? relative(job.startedAt) : "—"}</td>
                  <td class="mono">{job.command}</td>
                  <td class="cell-nowrap"><button class="btn danger" type="button" disabled={stopping[job.id]} onclick={() => stop(job)}>{t("sact.stop")}</button></td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </div>
    <div class="card-body">
      <div class="row wrap">
        <Select label={t("sact.filter.kind")} size="sm" options={kindOptions} bind:value={kind} />
        <Select label={t("sact.filter.status")} size="sm" options={statusOptions} bind:value={status} />
        <span class="grow"></span>
        <button class="btn" type="button" onclick={() => void load()}>{t("sact.refresh")}</button>
      </div>
    </div>
    {#if loaded && runs.length === 0}
      <Empty title={t("sact.empty")} hint={t("sact.emptyHint")} />
    {:else if runs.length}
      <div class="table-scroll">
        <table class="table">
          <thead>
            <tr>
              <th>{t("sact.col.time")}</th>
              <th>{t("sact.col.who")}</th>
              <th>{t("sact.col.where")}</th>
              <th>{t("sact.col.origin")}</th>
              <th>{t("sact.col.kind")}</th>
              <th>{t("sact.col.status")}</th>
              <th class="num">{t("sact.col.duration")}</th>
              <th>{t("sact.col.command")}</th>
            </tr>
          </thead>
          <tbody>
            {#each runs as run (run.id)}
              <tr>
                <td class="cell-nowrap" title={datetime(run.createdAt)}>{relative(run.createdAt)}</td>
                <td class="cell-nowrap mono">{who(run)}</td>
                <td>{where(run)}</td>
                <td class="cell-nowrap"><Badge outline>{t(`sact.origin.${run.runOrigin}`)}</Badge></td>
                <td class="cell-nowrap">{t(`sact.kind.${run.kind}`)}</td>
                <td class="cell-nowrap">
                  <Badge tone={TONE[statusOf(run.status)]} dot>{t(`sact.status.${statusOf(run.status)}`)}</Badge>
                  {#if run.exitCode !== null}<span class="muted tnum"> {t("sact.exit", { code: run.exitCode })}</span>{/if}
                  {#if run.limitExceeded}<span class="muted"> · {run.limitExceeded}</span>{/if}
                </td>
                <td class="num tnum cell-nowrap">{run.durationMs ? ms(run.durationMs) : "—"}</td>
                <td>
                  {#if run.artifactPath}
                    <span class="mono">{t("sact.file", { path: run.artifactPath, size: size(run.artifactBytes ?? 0) })}</span>
                  {:else}
                    <span class="mono">{run.command}</span>
                  {/if}
                  {#if hasOutput(run)}
                    <details class="manual">
                      <summary>{t("sact.output")}</summary>
                      <div class="manual-body">
                        {#each OUTPUT_PARTS as part (part)}
                          {#if run[part]}
                            <span class="field-hint">{t(`sact.${part}`)}</span>
                            <pre class="pre">{run[part]}</pre>
                          {/if}
                        {/each}
                      </div>
                    </details>
                  {:else if run.kind !== "artifact" && run.status !== "running"}
                    <span class="field-hint">{t("sact.noOutput")}</span>
                  {/if}
                  {#if run.changes?.files.length}
                    <details class="manual">
                      <summary>{t("sact.changes", { n: run.changes.files.length + run.changes.more })}</summary>
                      <div class="manual-body">
                        <pre class="pre">{run.changes.files.map((file) => `${t("sact.file", { path: file.path, size: size(file.bytes) })} · ${t(`sact.changes.${file.change}`)}`).join("\n")}</pre>
                        {#if run.changes.more > 0}<span class="field-hint">{t("sact.changes.more", { n: run.changes.more })}</span>{/if}
                      </div>
                    </details>
                  {:else if run.changes?.unknown}
                    <span class="field-hint">{t("sact.changes.unknown")}</span>
                  {/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
      {#if more}
        <div class="card-body"><button class="btn" type="button" onclick={loadMore}>{t("sact.more")}</button></div>
      {/if}
    {:else if !error}
      <div class="card-body"><span class="muted">{t("common.loading")}</span></div>
    {/if}
  </div>
</Section>
