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
  import { createPoller } from "../../lib/poller";
  import { latest } from "../../lib/request-guard";
  import type { SandboxJob, SandboxRun, SandboxRunKind, SandboxRunStatus } from "../../lib/types";
  import { confirmAction, documentVisibility, toast } from "../../lib/ui.svelte";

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
  // Two filters side by side: each default names what it filters, so neither reads as a bare "All".
  const kindOptions = $derived([{ value: "" as const, label: t("sact.allKinds") }, ...KINDS.map((k) => ({ value: k, label: t(`sact.kind.${k}`) }))]);
  const statusOptions = $derived([{ value: "" as const, label: t("sact.allStatuses") }, ...STATUSES.map((s) => ({ value: s, label: t(`sact.status.${s}`) }))]);
  /** A command that two lines cannot show whole (UI-02): the cell keeps two lines and the rest opens on request. */
  const longCommand = (command: string) => command.length > 140 || command.includes("\n");

  function query(before?: number, limit = PAGE): string {
    const params = new URLSearchParams({ limit: String(limit) });
    if (kind) params.set("kind", kind);
    if (status) params.set("status", status);
    if (before) params.set("before", String(before));
    return `sandbox/runs?${params}`;
  }

  const requests = latest();
  const filter = $derived(kind + "|" + status);
  let fetching = $state(false);
  const poller = createPoller({ every: REFRESH_MS, ...documentVisibility(), run: () => load() });

  async function load(append = false) {
    const before = append ? runs.at(-1)?.id : undefined;
    if (fetching || (append && (!more || !before))) return;
    const key = filter;
    const ticket = requests.begin();
    const current = () => ticket.current() && filter === key;
    fetching = true;
    error = "";
    const limit = append ? PAGE : Math.min(MAX_ROWS, Math.max(PAGE, runs.length));
    try {
      const [{ runs: fresh }, active] = await Promise.all([
        api<{ runs: SandboxRun[] }>(query(before, limit), "GET", undefined, ticket.signal),
        append ? null : api<{ jobs: SandboxJob[] }>("sandbox/jobs", "GET", undefined, ticket.signal),
      ]);
      if (!current()) return;
      if (active) jobs = active.jobs;
      if (append) {
        runs = [...runs, ...fresh];
        more = fresh.length === PAGE;
      } else {
        // Keep the tail only when the two windows overlap. Otherwise page from the new window.
        const floor = fresh.at(-1)?.id;
        if (fresh.length === limit && floor !== undefined && runs.length && runs[0]!.id >= floor) {
          runs = [...fresh, ...runs.filter((run) => run.id < floor)];
        } else {
          runs = fresh;
          more = fresh.length === limit;
        }
      }
      loaded = true;
    } catch (err) {
      if (current()) error = errorText(err);
    } finally {
      if (current()) fetching = false;
    }
  }

  async function stop(job: SandboxJob) {
    const ok = await confirmAction({ title: t("sact.stopTitle", { title: job.title }), body: t("sact.stopBody"), confirmLabel: t("sact.stop"), danger: true });
    if (!ok) return;
    stopping[job.id] = true;
    try {
      await api(`sandbox/jobs/${encodeURIComponent(job.id)}/stop`, "POST");
      toast(t("sact.stopped"));
      await poller.poke();
    } catch (err) {
      error = errorText(err);
    } finally {
      stopping[job.id] = false;
    }
  }

  const where = (r: { scopeKey: string; scopeTitle: string | null }) => r.scopeTitle || r.scopeKey;
  const who = (r: SandboxRun) => r.callerIsOwner ? t("common.paren", { a: r.callerId ?? "—", b: t("sact.owner") }) : r.callerId ?? "—";
  const hasOutput = (r: SandboxRun) => OUTPUT_PARTS.some((part) => r[part]);

  $effect(() => {
    filter;
    runs = [];
    loaded = false;
    more = false;
    fetching = false;
    error = "";
    untrack(() => poller.start());
    return () => {
      poller.stop();
      requests.cancel();
    };
  });
</script>

<Section title={t("sact.title")} description={t("sact.desc")}>
  {#if error}<Notice tone="danger">{error}</Notice>{/if}
  <div class="card">
    <div class="card-body form">
      <span class="field-label">{t("sact.jobs")}</span>
      {#if !loaded && !running.length}
        <span class="muted">{error ? "—" : t("common.loading")}</span>
      {:else if running.length === 0}
        <span class="muted">{t("sact.noJobs")}</span>
      {:else}
        <div class="table-scroll">
          <table class="table">
            <tbody>
              {#each running as job (job.id)}
                <tr>
                  <td class="cell-title">{job.title}<span class="muted mono"> {job.id}</span></td>
                  <td>{where(job)}</td>
                  <td class="cell-nowrap tnum">{job.startedAt ? relative(job.startedAt) : "—"}</td>
                  <td><span class="mono clamp-2 break-anywhere">{job.command}</span></td>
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
        <Select class="w-category" label={t("sact.filter.kind")} size="sm" options={kindOptions} bind:value={kind} />
        <Select class="w-status" label={t("sact.filter.status")} size="sm" options={statusOptions} bind:value={status} />
        <span class="grow"></span>
        <button class="btn sm" type="button" disabled={fetching} onclick={() => void poller.poke()}>{t("sact.refresh")}</button>
      </div>
    </div>
    {#if loaded && runs.length === 0}
      <Empty title={t("sact.empty")} hint={t("sact.emptyHint")} />
    {:else if runs.length}
      <div class="table-scroll">
        <table class="table sact-table">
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
                <td class="cell-nowrap tnum" title={datetime(run.createdAt)}>{relative(run.createdAt)}</td>
                <td class="cell-nowrap mono">{who(run)}</td>
                <td>{where(run)}</td>
                <td class="cell-nowrap"><Badge outline>{t(`sact.origin.${run.runOrigin}`)}</Badge></td>
                <td class="cell-nowrap">{t(`sact.kind.${run.kind}`)}</td>
                <td class="cell-nowrap">
                  <Badge tone={TONE[statusOf(run.status)]} dot>{t(`sact.status.${statusOf(run.status)}`)}</Badge>
                  {#if run.exitCode !== null}<span class="muted tnum"> {t("sact.exit", { code: run.exitCode })}</span>{/if}
                  {#if run.limitExceeded}<span class="fg-2"> {run.limitExceeded}</span>{/if}
                </td>
                <td class="num tnum cell-nowrap">{run.durationMs ? ms(run.durationMs) : "—"}</td>
                <td class="sact-command">
                  {#if run.artifactPath}
                    <span class="mono break-anywhere">{t("sact.file", { path: run.artifactPath, size: size(run.artifactBytes ?? 0) })}</span>
                  {:else}
                    <span class="mono clamp-2 break-anywhere">{run.command}</span>
                    {#if longCommand(run.command)}
                      <details class="manual">
                        <summary>{t("sact.fullCommand")}</summary>
                        <div class="manual-body"><pre class="pre">{run.command}</pre></div>
                      </details>
                    {/if}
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
                        <pre class="pre">{run.changes.files.map((file) => `${t(`sact.changes.${file.change}`)}\t${file.path} (${size(file.bytes)})`).join("\n")}</pre>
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
        <div class="card-body"><button class="btn" type="button" disabled={fetching} onclick={() => void load(true)}>{t("sact.more")}</button></div>
      {/if}
    {:else if !error}
      <div class="card-body"><span class="muted">{t("common.loading")}</span></div>
    {/if}
  </div>
</Section>

<style>
  /* Rows of unequal height: a short cell stays level with the first line of a long command, not with its middle. */
  .sact-table td { vertical-align: top; }
  /* The cell holds the row's height on its own: a badge or a time beside it sits on the first line. */
  .sact-table td:not(.sact-command) { padding-top: 14px; }
  .sact-command { min-width: 260px; }
</style>
