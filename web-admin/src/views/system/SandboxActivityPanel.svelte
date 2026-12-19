<script lang="ts">
  import { untrack } from "svelte";
  import Badge from "../../components/Badge.svelte";
  import CopyButton from "../../components/CopyButton.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import Select from "../../components/Select.svelte";
  import { api, errorText } from "../../lib/api";
  import { count, datetime, ms, relative, size } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { createPoller } from "../../lib/poller";
  import { latest } from "../../lib/request-guard";
  import type { SandboxJob, SandboxRun, SandboxRunKind, SandboxRunOrigin, SandboxRunStatus } from "../../lib/types";
  import { confirmAction, documentVisibility, toast } from "../../lib/ui.svelte";

  /**
   * Sandbox → Activity (SB-8): the records of every command, job and file sent, and the running jobs (SB-7).
   * The running jobs come from the workbench, which also counts them in its summary; `onjobs` asks for them again.
   */
  let { jobs, jobsReady, onjobs }: { jobs: SandboxJob[]; jobsReady: boolean; onjobs: () => unknown } = $props();

  const PAGE = 50;
  /** The most rows one request returns (the API's cap). */
  const MAX_ROWS = 200;
  const REFRESH_MS = 10_000;
  const KINDS: SandboxRunKind[] = ["command", "job", "artifact"];
  const STATUSES: SandboxRunStatus[] = ["running", "done", "failed", "timeout", "limit", "cancelled", "interrupted"];
  const ORIGINS: SandboxRunOrigin[] = ["live", "goal", "job", "bg"];
  type Tone = "ok" | "neutral" | "warn" | "danger" | "accent";
  const TONE: Record<SandboxRunStatus, Tone> = {
    running: "accent", done: "ok", failed: "danger", timeout: "warn", limit: "warn", cancelled: "neutral", interrupted: "warn",
  };
  const statusOf = (status: string): SandboxRunStatus => ((STATUSES as string[]).includes(status) ? status as SandboxRunStatus : "failed");
  const OUTPUT_PARTS = ["stdoutHead", "stdoutTail", "stderrHead", "stderrTail"] as const;

  let runs = $state<SandboxRun[]>([]);
  let kind = $state<SandboxRunKind | "">("");
  let status = $state<SandboxRunStatus | "">("");
  let origin = $state<SandboxRunOrigin | "">("");
  /** Narrows the rows already loaded; the service has no text search over records. */
  let search = $state("");
  let error = $state("");
  let loaded = $state(false);
  let more = $state(false);
  let stopping = $state<Record<string, boolean>>({});
  /** The record whose details are open, by id: a refresh keeps the drawer on the same record. */
  let openId = $state<number | null>(null);

  const running = $derived(jobs.filter((job) => job.status === "running"));
  // Three filters side by side: each default names what it filters, so none reads as a bare "All".
  const kindOptions = $derived([{ value: "" as const, label: t("sact.allKinds") }, ...KINDS.map((k) => ({ value: k, label: t(`sact.kind.${k}`) }))]);
  const statusOptions = $derived([{ value: "" as const, label: t("sact.allStatuses") }, ...STATUSES.map((s) => ({ value: s, label: t(`sact.status.${s}`) }))]);
  const originOptions = $derived([{ value: "" as const, label: t("sact.allOrigins") }, ...ORIGINS.map((o) => ({ value: o, label: t(`sact.origin.${o}`) }))]);

  const where = (r: { scopeKey: string; scopeTitle: string | null }) => r.scopeTitle || r.scopeKey;
  const who = (r: SandboxRun) => r.callerIsOwner ? t("common.paren", { a: r.callerId ?? "—", b: t("sact.owner") }) : r.callerId ?? "—";
  const hasOutput = (r: SandboxRun) => OUTPUT_PARTS.some((part) => r[part]);
  /** What the command column shows: the command, or the file that was sent. */
  const subject = (r: SandboxRun) => r.artifactPath ? t("sact.file", { path: r.artifactPath, size: size(r.artifactBytes ?? 0) }) : r.command;

  const shown = $derived.by(() => {
    const needle = search.trim().toLowerCase();
    if (!needle) return runs;
    return runs.filter((run) => [run.command, run.artifactPath, where(run), run.callerId].some((text) => text?.toLowerCase().includes(needle)));
  });
  const open = $derived(openId === null ? null : runs.find((run) => run.id === openId) ?? null);

  function query(before?: number, limit = PAGE): string {
    const params = new URLSearchParams({ limit: String(limit) });
    if (kind) params.set("kind", kind);
    if (status) params.set("status", status);
    if (origin) params.set("origin", origin);
    if (before) params.set("before", String(before));
    return `sandbox/runs?${params}`;
  }

  const requests = latest();
  const filter = $derived(kind + "|" + status + "|" + origin);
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
      const { runs: fresh } = await api<{ runs: SandboxRun[] }>(query(before, limit), "GET", undefined, ticket.signal);
      if (!current()) return;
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

  function refresh() {
    void onjobs();
    void poller.poke();
  }

  async function stop(job: SandboxJob) {
    const ok = await confirmAction({ title: t("sact.stopTitle", { title: job.title }), body: t("sact.stopBody"), confirmLabel: t("sact.stop"), danger: true });
    if (!ok) return;
    stopping[job.id] = true;
    try {
      await api(`sandbox/jobs/${encodeURIComponent(job.id)}/stop`, "POST");
      toast(t("sact.stopped"));
      refresh();
    } catch (err) {
      error = errorText(err);
    } finally {
      stopping[job.id] = false;
    }
  }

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
    <div class="card-band"><span class="band-title">{t("sact.jobs")}</span>{#if running.length}<Badge tone="accent">{count(running.length)}</Badge>{/if}</div>
    {#if running.length === 0}
      <div class="card-body"><span class="muted">{jobsReady ? t("sact.noJobs") : t("common.loading")}</span></div>
    {:else}
      <div class="table-scroll">
        <table class="table">
          <tbody>
            {#each running as job (job.id)}
              <tr>
                <td class="cell-title">{job.title}<span class="muted mono"> {job.id}</span></td>
                <td><span class="truncate sact-where" title={where(job)}>{where(job)}</span></td>
                <td class="cell-nowrap tnum">{job.startedAt ? relative(job.startedAt) : "—"}</td>
                <td><span class="mono cell-text clamp-2 sact-cmd" title={job.command}>{job.command}</span></td>
                <td class="cell-nowrap"><button class="btn sm danger" type="button" disabled={stopping[job.id]} onclick={() => stop(job)}>{t("sact.stop")}</button></td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </div>

  <!-- One row of filters above the records: three choices, a search over what is loaded, and a refresh. -->
  <div class="toolbar sact-bar">
    <Select label={t("sact.filter.kind")} size="sm" options={kindOptions} bind:value={kind} />
    <Select label={t("sact.filter.status")} size="sm" options={statusOptions} bind:value={status} />
    <Select label={t("sact.filter.origin")} size="sm" options={originOptions} bind:value={origin} />
    <div class="search"><Icon name="search" size={14} /><input class="input sm" type="search" placeholder={t("sact.search")} aria-label={t("sact.search")} bind:value={search} /></div>
    <button class="btn sm" type="button" disabled={fetching} onclick={refresh}><Icon name="refresh" size={14} />{t("sact.refresh")}</button>
  </div>
  <div class="card">
    {#if loaded && runs.length === 0}
      <Empty title={t("sact.empty")} hint={t("sact.emptyHint")} />
    {:else if loaded && shown.length === 0}
      <Empty icon="search" title={t("sact.noMatch")} hint={more ? t("sact.noMatchMore") : undefined} />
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
              <th class="cell-actions"><span class="sr-only">{t("sact.details")}</span></th>
            </tr>
          </thead>
          <tbody>
            {#each shown as run (run.id)}
              <!-- The whole row opens the record for a pointer; the button at its end does the same for a keyboard. -->
              <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
              <tr class="sact-row" onclick={() => (openId = run.id)}>
                <td class="cell-nowrap tnum" title={datetime(run.createdAt)}>{relative(run.createdAt)}</td>
                <td class="cell-nowrap mono">{who(run)}</td>
                <td><span class="truncate sact-where" title={where(run)}>{where(run)}</span></td>
                <td class="cell-nowrap"><Badge outline>{t(`sact.origin.${run.runOrigin}`)}</Badge></td>
                <td class="cell-nowrap">{t(`sact.kind.${run.kind}`)}</td>
                <td class="cell-nowrap">
                  <Badge tone={TONE[statusOf(run.status)]} dot>{t(`sact.status.${statusOf(run.status)}`)}</Badge>
                  {#if run.exitCode !== null && run.exitCode !== 0}<span class="muted tnum"> {t("sact.exit", { code: run.exitCode })}</span>{/if}
                </td>
                <td class="num tnum cell-nowrap">{run.durationMs ? ms(run.durationMs) : "—"}</td>
                <td><span class="mono cell-text clamp-2 sact-cmd">{subject(run)}</span></td>
                <td class="cell-actions">
                  <button class="btn ghost icon sm" type="button" title={t("sact.details")} aria-label={t("sact.details")} onclick={(event) => { event.stopPropagation(); openId = run.id; }}>
                    <Icon name="chevron-right" size={14} />
                  </button>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {:else if !error}
      <div class="card-body"><span class="muted">{t("common.loading")}</span></div>
    {/if}
    {#if more && runs.length}
      <div class="card-footer">
        <button class="btn sm" type="button" disabled={fetching} onclick={() => void load(true)}>{t("sact.more")}</button>
        <span class="fg-2 tnum">{t("sact.loaded", { n: count(runs.length) })}</span>
      </div>
    {/if}
  </div>
</Section>

{#if open}
  {@const run = open}
  <Drawer wide title={t(`sact.kind.${run.kind}`)} subtitle={datetime(run.createdAt)} onclose={() => (openId = null)}>
    <div class="form">
      <dl class="kv compact">
        <dt>{t("sact.col.status")}</dt>
        <dd>
          <Badge tone={TONE[statusOf(run.status)]} dot>{t(`sact.status.${statusOf(run.status)}`)}</Badge>
          {#if run.limitExceeded}<span class="fg-2"> {run.limitExceeded}</span>{/if}
        </dd>
        <dt>{t("sact.exitCode")}</dt>
        <dd class="tnum">{run.exitCode ?? "—"}</dd>
        <dt>{t("sact.col.duration")}</dt>
        <dd class="tnum">{run.durationMs ? ms(run.durationMs) : "—"}</dd>
        <dt>{t("sact.col.who")}</dt>
        <dd class="mono break-anywhere">{who(run)}</dd>
        <dt>{t("sact.col.where")}</dt>
        <dd class="break-anywhere">{where(run)}</dd>
        <dt>{t("sact.col.origin")}</dt>
        <dd>{t(`sact.origin.${run.runOrigin}`)}</dd>
        {#if run.jobId}
          <dt>{t("sact.jobId")}</dt>
          <dd class="mono break-anywhere">{run.jobId}</dd>
        {/if}
      </dl>

      <div class="sact-block">
        <div class="sact-block-head">
          <span class="field-label">{run.artifactPath ? t("sact.sentFile") : t("sact.fullCommand")}</span>
          <CopyButton value={run.artifactPath ?? run.command} />
        </div>
        <pre class="pre">{subject(run)}</pre>
      </div>

      {#if hasOutput(run)}
        {#each OUTPUT_PARTS as part (part)}
          {#if run[part]}
            <div class="sact-block">
              <div class="sact-block-head">
                <span class="field-label">{t(`sact.${part}`)}</span>
                <CopyButton value={run[part]} />
              </div>
              <pre class="pre">{run[part]}</pre>
            </div>
          {/if}
        {/each}
      {:else if run.kind !== "artifact" && run.status !== "running"}
        <span class="field-hint">{t("sact.noOutput")}</span>
      {/if}

      {#if run.changes?.files.length}
        <div class="sact-block">
          <span class="field-label">{t("sact.changes", { n: run.changes.files.length + run.changes.more })}</span>
          <ul class="sact-files">
            {#each run.changes.files as file (file.path)}
              <li>
                <Badge outline>{t(`sact.changes.${file.change}`)}</Badge>
                <span class="mono break-anywhere grow">{file.path}</span>
                <span class="fg-2 tnum">{size(file.bytes)}</span>
              </li>
            {/each}
          </ul>
          {#if run.changes.more > 0}<span class="field-hint">{t("sact.changes.more", { n: run.changes.more })}</span>{/if}
        </div>
      {:else if run.changes?.unknown}
        <span class="field-hint">{t("sact.changes.unknown")}</span>
      {/if}
    </div>
  </Drawer>
{/if}

<style>
  .sact-bar { margin-top: 16px; flex-wrap: nowrap; }
  .sact-bar > .search { flex: 1 1 160px; min-width: 120px; }
  .sact-row { cursor: pointer; }
  /* The free-text columns are capped, so a 1440px window shows every column without scrolling sideways. */
  .table .sact-cmd { min-width: 200px; max-width: 320px; }
  .sact-where { display: block; max-width: 148px; }
  .sact-block { display: grid; gap: 6px; min-width: 0; }
  .sact-block-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: var(--h-sm); }
  .sact-files { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
  .sact-files > li { display: flex; align-items: center; gap: 8px; min-width: 0; }
  @media (max-width: 860px) {
    .sact-bar { flex-wrap: wrap; }
  }
</style>
