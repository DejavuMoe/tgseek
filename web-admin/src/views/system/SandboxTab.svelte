<script lang="ts">
  import { untrack } from "svelte";
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import Select from "../../components/Select.svelte";
  import Setting from "../../components/Setting.svelte";
  import Stats, { type StatItem } from "../../components/Stats.svelte";
  import Switch from "../../components/Switch.svelte";
  import Tabs from "../../components/Tabs.svelte";
  import { api, errorText } from "../../lib/api";
  import { dataOf, fail, idle, loading as pending, settle, type AsyncState } from "../../lib/async-state";
  import { count, size } from "../../lib/format";
  import { t, type Key } from "../../lib/i18n.svelte";
  import { createPoller } from "../../lib/poller";
  import { latest } from "../../lib/request-guard";
  import type { RuntimeSettingsValues, SandboxEnvironment, SandboxJob, SandboxMode, ToolboxSnapshot } from "../../lib/types";
  import { confirmAction, documentVisibility, markUnsaved, replaceQuery, route, toast } from "../../lib/ui.svelte";
  import SandboxActivityPanel from "./SandboxActivityPanel.svelte";
  import SandboxFilesPanel from "./SandboxFilesPanel.svelte";
  import SnapshotsPanel from "./SnapshotsPanel.svelte";
  import ToolboxPanel from "./ToolboxPanel.svelte";

  /**
   * System → Sandbox: the assistant sandbox as one workbench. A summary of what is in effect stays on top; the
   * settings, the records, the files, the toolbox and the snapshots each have a view of their own below it.
   */
  type Settings = RuntimeSettingsValues;
  type Part = "config" | "activity" | "files" | "toolbox" | "snapshots";
  const PARTS: Part[] = ["config", "activity", "files", "toolbox", "snapshots"];
  // `#/system/sandbox?part=activity` opens that view: when the page opens, and when a link is followed while it is open.
  // A view picked by hand is written to the address too (`showPart`, in place: no history entry): the address always
  // names the view on screen, so the same link followed again after switching away is a real change and opens it.
  function askedPart(query: string): Part | null {
    const asked = new URLSearchParams(query).get("part") ?? "";
    return (PARTS as string[]).includes(asked) ? (asked as Part) : null;
  }
  let part = $state<Part>(askedPart(route.query) ?? "config");
  $effect(() => {
    const asked = askedPart(route.query);
    if (asked) untrack(() => { part = asked; });
  });
  function showPart(next: Part) {
    part = next;
    replaceQuery("part=" + next);
  }

  let toolboxRevision = $state(0);
  let workspaceRevision = $state(0);

  /** What the service last answered; the form below compares itself with it. */
  const requests = latest({ abortPrevious: false });
  let settings = $state<{ gen: number; values: Settings } | null>(null);
  const saved = $derived(settings?.values ?? null);
  let loadError = $state("");
  let loading = $state(false);

  interface SandboxForm {
    mode: SandboxMode; timeoutSec: number; mountEnabled: boolean;
    /** Size cap of the shared toolbox in GiB; a cleared number input binds null. */
    toolboxMaxGiB: number | null;
    /** Days a file stays in the managed tmp/ (0: never cleaned up); a cleared number input binds null. */
    tmpRetentionDays: number | null;
    codeTimeoutSec: number; codeOutputKib: number; codeAllowNetwork: boolean;
    /** Per-command limits; a cleared number input binds null (the field then shows its error). */
    maxProcs: number | null; maxCpuSec: number | null; maxMemMiB: number | null;
    codeMaxProcs: number | null; codeMaxCpuSec: number | null; codeMaxMemMiB: number | null;
    /** Member workspace quotas. */
    codeDiskMiB: number | null; codeExecPerMin: number | null;
    /** `sandboxEnv` as `NAME=value` lines. */
    env: string;
    /** `sandboxCodeAllowedHosts` as lines (commas also separate). */
    codeHosts: string;
  }
  /** Same bounds and defaults as src/settings.ts. */
  const SBX_LIMITS = {
    maxProcs: { min: 16, max: 4096, default: 512 },
    maxCpuSec: { min: 10, max: 14_400, default: 1200 },
    maxMemMiB: { min: 256, max: 32_768, default: 2048 },
    codeMaxProcs: { min: 8, max: 512, default: 64 },
    codeMaxCpuSec: { min: 5, max: 600, default: 60 },
    codeMaxMemMiB: { min: 256, max: 4096, default: 512 },
    codeDiskMiB: { min: 10, max: 1024, default: 50 },
    codeExecPerMin: { min: 1, max: 120, default: 12 },
  } as const;
  type SandboxLimitKey = keyof typeof SBX_LIMITS;
  /** Same bounds and default as `sandboxToolboxMaxGiB` in src/settings.ts. */
  const TOOLBOX_GIB = { min: 0.5, max: 500, default: 10 } as const;
  /** Same bounds and default as `sandboxTmpRetentionDays` in src/settings.ts. */
  const TMP_DAYS = { min: 0, max: 365, default: 7 } as const;
  const OWNER_LIMITS = [
    { key: "maxProcs", label: "sbx.maxProcs" }, { key: "maxCpuSec", label: "sbx.maxCpu" }, { key: "maxMemMiB", label: "sbx.maxMem" },
  ] as const;
  const CODE_LIMITS = [
    { key: "codeMaxProcs", label: "sbx.maxProcs" }, { key: "codeMaxCpuSec", label: "sbx.maxCpu" }, { key: "codeMaxMemMiB", label: "sbx.maxMem" },
    { key: "codeDiskMiB", label: "sbx.codeDisk" }, { key: "codeExecPerMin", label: "sbx.codeExecPerMin" },
  ] as const;
  /** Same rules as `sandboxEnv` in src/settings.ts: the service checks again, and refuses a value that carries a secret. */
  const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
  const ENV_RESERVED = new Set(["PATH", "LD_PRELOAD", "LD_AUDIT", "LD_LIBRARY_PATH", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "HOME", "TMPDIR"]);
  const ENV_MAX = 50;
  const ENV_VALUE_MAX = 2048;
  /** Same shape as `sandboxCodeAllowedHosts` in src/settings.ts; the service also refuses internal names. */
  const HOSTS_MAX = 100;
  const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

  let sandbox = $state<SandboxForm | null>(null);
  let busy = $state(false);
  let error = $state("");
  /** What the kernel enforces (`GET /api/sandbox/status`); null until known or from an older service. */
  const statusRequests = latest();
  let environment = $state<AsyncState<SandboxEnvironment | null>>(idle);
  const kernel = $derived(dataOf(environment));

  const MODE_LABEL: Record<SandboxMode, Key> = { off: "sbx.mode.off", owner_dm: "sbx.mode.ownerDm", owner_anywhere: "sbx.mode.ownerAnywhere" };
  const NETWORK_LABEL: Record<SandboxEnvironment["network"], Key> = { direct: "sbw.net.direct", proxy: "sbw.net.proxy", blocked: "sbw.net.blocked" };
  const modes = $derived<Array<{ value: SandboxMode; label: string; hint?: string }>>([
    { value: "off", label: t("sbx.mode.off"), hint: t("sbx.mode.offHint") },
    { value: "owner_dm", label: t("sbx.mode.ownerDm"), hint: t("sbx.mode.ownerDmHint") },
    { value: "owner_anywhere", label: t("sbx.mode.ownerAnywhere"), hint: t("sbx.mode.ownerAnywhereHint") },
  ]);

  function sandboxOf(values: Settings): SandboxForm {
    // A service from before v0.6.6 has no limits and no variables: the defaults stand in.
    return {
      mode: values.sandboxMode, timeoutSec: values.sandboxTimeoutSec, mountEnabled: values.sandboxMountEnabled,
      toolboxMaxGiB: values.sandboxToolboxMaxGiB ?? TOOLBOX_GIB.default,
      tmpRetentionDays: values.sandboxTmpRetentionDays ?? TMP_DAYS.default,
      codeTimeoutSec: values.sandboxCodeTimeoutSec, codeOutputKib: Math.round(values.sandboxCodeMaxOutputBytes / 1024),
      codeAllowNetwork: values.sandboxCodeAllowNetwork,
      maxProcs: values.sandboxMaxProcs ?? SBX_LIMITS.maxProcs.default,
      maxCpuSec: values.sandboxMaxCpuSec ?? SBX_LIMITS.maxCpuSec.default,
      maxMemMiB: values.sandboxMaxMemMiB ?? SBX_LIMITS.maxMemMiB.default,
      codeMaxProcs: values.sandboxCodeMaxProcs ?? SBX_LIMITS.codeMaxProcs.default,
      codeMaxCpuSec: values.sandboxCodeMaxCpuSec ?? SBX_LIMITS.codeMaxCpuSec.default,
      codeMaxMemMiB: values.sandboxCodeMaxMemMiB ?? SBX_LIMITS.codeMaxMemMiB.default,
      codeDiskMiB: values.sandboxCodeDiskMiB ?? SBX_LIMITS.codeDiskMiB.default,
      codeExecPerMin: values.sandboxCodeExecPerMin ?? SBX_LIMITS.codeExecPerMin.default,
      env: Object.entries(values.sandboxEnv ?? {}).map(([key, value]) => `${key}=${value}`).join("\n"),
      codeHosts: (values.sandboxCodeAllowedHosts ?? []).join("\n"),
    };
  }

  /** Host names or `*.example.org`, one per line or comma-separated, lower-cased and without repeats; or the first problem. */
  function parseHosts(text: string): { hosts: string[]; error: string } {
    const hosts: string[] = [];
    for (const raw of text.split(/[\s,]+/)) {
      const host = raw.trim().toLowerCase();
      if (!host) continue;
      const name = host.startsWith("*.") ? host.slice(2) : host;
      const labels = name.split(".");
      if (name.length > 253 || !labels.every((label) => HOST_LABEL.test(label)) || /^(?:[0-9]+|0x[0-9a-f]*)$/.test(labels.at(-1)!)) {
        return { hosts, error: t("sbx.codeHosts.bad", { host: host.slice(0, 60) }) };
      }
      if (!hosts.includes(host)) hosts.push(host);
    }
    if (hosts.length > HOSTS_MAX) return { hosts, error: t("sbx.codeHosts.tooMany", { max: HOSTS_MAX }) };
    return { hosts, error: "" };
  }

  /** `NAME=value` lines (blank lines and `#` comments skipped), or the first problem found. */
  function parseEnv(text: string): { env: Record<string, string>; error: string } {
    const env: Record<string, string> = {};
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      const key = eq > 0 ? line.slice(0, eq).trim() : "";
      if (!ENV_KEY.test(key)) return { env, error: t("sbx.env.badLine", { line: line.slice(0, 40) }) };
      const upper = key.toUpperCase();
      if (ENV_RESERVED.has(upper) || upper.startsWith("LD_") || upper.startsWith("TGSEEK_")) return { env, error: t("sbx.env.reserved", { key }) };
      const value = line.slice(eq + 1);
      if (value.length > ENV_VALUE_MAX) return { env, error: t("sbx.env.tooLong", { key, max: ENV_VALUE_MAX }) };
      env[key] = value;
    }
    if (Object.keys(env).length > ENV_MAX) return { env, error: t("sbx.env.tooMany", { max: ENV_MAX }) };
    return { env, error: "" };
  }

  /** The form in the service's field names and units. */
  function sandboxSettings(form: SandboxForm): Partial<Settings> {
    return {
      sandboxMode: form.mode, sandboxTimeoutSec: form.timeoutSec, sandboxMountEnabled: form.mountEnabled,
      sandboxToolboxMaxGiB: form.toolboxMaxGiB ?? undefined,
      sandboxTmpRetentionDays: form.tmpRetentionDays ?? undefined,
      sandboxCodeTimeoutSec: form.codeTimeoutSec, sandboxCodeMaxOutputBytes: Math.round(form.codeOutputKib * 1024),
      sandboxCodeAllowNetwork: form.codeAllowNetwork,
      sandboxMaxProcs: form.maxProcs ?? undefined, sandboxMaxCpuSec: form.maxCpuSec ?? undefined, sandboxMaxMemMiB: form.maxMemMiB ?? undefined,
      sandboxCodeMaxProcs: form.codeMaxProcs ?? undefined, sandboxCodeMaxCpuSec: form.codeMaxCpuSec ?? undefined,
      sandboxCodeMaxMemMiB: form.codeMaxMemMiB ?? undefined,
      sandboxCodeDiskMiB: form.codeDiskMiB ?? undefined, sandboxCodeExecPerMin: form.codeExecPerMin ?? undefined,
      sandboxEnv: parseEnv(form.env).env,
      sandboxCodeAllowedHosts: parseHosts(form.codeHosts).hosts,
    };
  }

  function limitError(key: SandboxLimitKey): string {
    const value = sandbox?.[key];
    const { min, max } = SBX_LIMITS[key];
    return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? "" : t("sbx.limitInvalid", { min, max });
  }

  const toolboxCapError = $derived.by(() => {
    const value = sandbox?.toolboxMaxGiB;
    return typeof value === "number" && Number.isFinite(value) && value >= TOOLBOX_GIB.min && value <= TOOLBOX_GIB.max ? "" : t("sbx.toolboxCapInvalid");
  });

  const tmpDaysError = $derived.by(() => {
    const value = sandbox?.tmpRetentionDays;
    return typeof value === "number" && Number.isInteger(value) && value >= TMP_DAYS.min && value <= TMP_DAYS.max ? "" : t("sbx.limitInvalid", { min: TMP_DAYS.min, max: TMP_DAYS.max });
  });

  /**
   * Only the fields the operator changed. A save then never writes back values that changed elsewhere in the
   * meantime (another tab, or System → General).
   */
  function changed<T extends object>(next: T, base: T): Partial<T> {
    const patch: Partial<T> = {};
    for (const key of Object.keys(next) as Array<keyof T>) {
      if (JSON.stringify(next[key]) !== JSON.stringify(base[key])) patch[key] = next[key];
    }
    return patch;
  }

  // Comparing the converted values means an untouched KiB field is never rounded and sent back.
  const patch = $derived<Partial<Settings>>(saved && sandbox ? changed(sandboxSettings(sandbox), sandboxSettings(sandboxOf(saved))) : {});
  const dirty = $derived(Object.keys(patch).length > 0);
  const envError = $derived(sandbox ? parseEnv(sandbox.env).error : "");
  const hostsError = $derived(sandbox ? parseHosts(sandbox.codeHosts).error : "");
  const hostsListed = $derived(sandbox ? parseHosts(sandbox.codeHosts).hosts.length > 0 : false);
  // A line that cannot be read is in no patch, yet it is an edit: it can be reverted and is asked about before leaving.
  const touched = $derived(dirty || (!!saved && !!sandbox && (sandbox.env !== sandboxOf(saved).env || sandbox.codeHosts !== sandboxOf(saved).codeHosts)));
  const invalid = $derived(Boolean(envError) || Boolean(hostsError) || Boolean(toolboxCapError) || Boolean(tmpDaysError) || (Object.keys(SBX_LIMITS) as SandboxLimitKey[]).some((key) => limitError(key)));

  // The draft lives here, not in the settings view: it survives a look at the records or the files.
  $effect(() => {
    markUnsaved("system-sandbox", touched);
    return () => markUnsaved("system-sandbox", false);
  });

  function rebase(gen: number, values: Settings) {
    if (settings && gen < settings.gen) return;
    settings = { gen, values };
    sandbox = sandboxOf(values);
  }

  async function load() {
    loading = true;
    loadError = "";
    try {
      rebase(requests.begin().gen, (await api<{ settings: Settings }>("settings")).settings);
    } catch (err) {
      loadError = errorText(err);
    } finally {
      loading = false;
    }
  }
  void load();

  async function loadStatus() {
    const { gen, signal } = statusRequests.begin();
    environment = pending(environment, gen);
    try {
      const data = await api<{ sandbox: SandboxEnvironment | null }>("sandbox/status", "GET", undefined, signal);
      environment = settle(environment, gen, data.sandbox, Date.now());
    } catch (err) {
      environment = fail(environment, gen, errorText(err));
    }
  }
  void loadStatus();

  // ---- Summary: the running jobs (polled) and the toolbox's use -------------------------

  const JOBS_MS = 10_000;
  let jobs = $state<SandboxJob[]>([]);
  let jobsReady = $state(false);
  const runningJobs = $derived(jobs.filter((job) => job.status === "running"));
  const jobsPoller = createPoller({
    every: JOBS_MS, ...documentVisibility(),
    run: async (ticket) => {
      const data = await api<{ jobs: SandboxJob[] }>("sandbox/jobs", "GET", undefined, ticket.signal);
      if (!ticket.current()) return;
      jobs = data.jobs;
      jobsReady = true;
    },
    // The summary shows a dash until an answer comes; the records view reports its own errors.
    onError: () => {},
  });
  $effect(() => {
    untrack(() => jobsPoller.start());
    return () => jobsPoller.stop();
  });

  const usageRequests = latest();
  let usage = $state<Pick<ToolboxSnapshot, "totalBytes" | "maxBytes" | "over"> | null>(null);
  const toolboxOn = $derived(!!saved && saved.sandboxMode !== "off");
  const toolboxKey = $derived(`${saved?.sandboxToolboxMaxGiB ?? 0}:${toolboxRevision}`);
  $effect(() => {
    void toolboxKey;
    if (!toolboxOn) { usage = null; return; }
    const ticket = usageRequests.begin();
    void api<{ toolbox: ToolboxSnapshot }>("sandbox/toolbox", "GET", undefined, ticket.signal)
      .then((data) => { if (ticket.current()) usage = data.toolbox; })
      .catch(() => {});
    return () => usageRequests.cancel();
  });

  const summary = $derived.by((): StatItem[] => {
    const mode = saved?.sandboxMode;
    const percent = usage && usage.maxBytes > 0 ? Math.min(100, Math.round((usage.totalBytes / usage.maxBytes) * 100)) : 0;
    return [
      { label: t("sbw.sum.mode"), value: mode ? t(MODE_LABEL[mode]) : "—", dot: mode ? (mode === "off" ? "off" : "ok") : undefined },
      {
        label: t("sbw.sum.kernel"),
        value: kernel ? (kernel.available ? t("sbw.sum.abi", { abi: kernel.landlockAbi }) : t("sbw.sum.noKernel")) : "—",
        sub: kernel?.available ? t(NETWORK_LABEL[kernel.network]) : undefined,
        dot: kernel ? (kernel.available ? (kernel.network === "blocked" ? "warn" : "ok") : "warn") : undefined,
      },
      {
        label: t("sbw.sum.toolbox"),
        value: usage ? size(usage.totalBytes) : "—",
        sub: usage ? t("sbw.sum.toolboxOf", { cap: size(usage.maxBytes), percent }) : mode === "off" ? t("sbw.sum.toolboxOff") : undefined,
        dot: usage?.over ? "warn" : undefined,
      },
      { label: t("sbw.sum.jobs"), value: jobsReady ? count(runningJobs.length) : "—", dot: runningJobs.length > 0 ? "ok" : undefined },
    ];
  });

  /** Changes that widen what the bot may do are confirmed before they are sent. */
  function confirmRisks(risks: string[]): Promise<boolean> {
    if (!risks.length) return Promise.resolve(true);
    return confirmAction({ title: t("gen.riskyTitle"), body: risks.join(" "), confirmLabel: t("gen.riskyConfirm"), danger: true });
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!sandbox || busy || !dirty || invalid) return;
    const sent = { ...patch };
    const before = saved?.sandboxCodeAllowedHosts ?? [];
    const added = (sent.sandboxCodeAllowedHosts ?? []).filter((host) => !before.includes(host));
    const risks = [
      ...(sent.sandboxMode === "owner_anywhere" ? [t("sbx.risk.anywhere")] : []),
      ...(sent.sandboxCodeAllowNetwork === true ? [t("sbx.risk.network")] : []),
      ...(added.length > 0 ? [t("sbx.risk.hosts", { hosts: added.slice(0, 5).join(", ") + (added.length > 5 ? ", …" : "") })] : []),
    ];
    if (!(await confirmRisks(risks))) return;
    busy = true;
    error = "";
    try {
      const { gen } = requests.begin();
      const data = await api<{ settings: Settings }>("settings", "PUT", sent);
      rebase(gen, data.settings);
      toast(t("gen.saved"));
      void loadStatus();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }

  async function resetWorkspace() {
    if (!(await confirmAction({ title: t("sbx.resetTitle"), body: t("sbx.resetBody"), confirmLabel: t("sbx.reset"), danger: true }))) return;
    busy = true;
    error = "";
    try {
      await api("sandbox/reset", "POST");
      workspaceRevision++;
      toast(t("sbx.resetDone"));
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Section title={t("sbx.title")} description={t("sbx.desc")}>
  <div class="card"><Stats items={summary} /></div>
</Section>

<div class="tab-subtabs sbw-parts">
  <Tabs pills label={t("sbw.parts")} value={part} onchange={showPart} options={[
    { value: "config", label: t("sbw.part.config"), title: touched ? t("sbw.unsaved") : undefined },
    { value: "activity", label: t("sbw.part.activity"), count: runningJobs.length > 0 ? runningJobs.length : undefined },
    { value: "files", label: t("sbw.part.files") },
    { value: "toolbox", label: t("sbw.part.toolbox") },
    { value: "snapshots", label: t("sbw.part.snapshots") },
  ]} />
  {#if touched && part !== "config"}<Badge tone="warn" dot>{t("sbw.unsaved")}</Badge>{/if}
</div>

<!-- The settings are what every view but the records and the files waits for: a failed load says so, with a retry. -->
{#snippet settingsPending()}
  {#if loadError}
    <div class="card">
      <Empty icon="alert" title={t("common.loadFailed")} hint={loadError}>
        {#snippet action()}<button class="btn" type="button" disabled={loading} onclick={() => void load()}><Icon name="refresh" size={14} />{t("common.retry")}</button>{/snippet}
      </Empty>
    </div>
  {:else}
    <div class="card card-body"><div class="skeleton"><span></span><span></span></div></div>
  {/if}
{/snippet}

<div class="tab-panel">
  {#if part === "config"}
    {#if !saved || !sandbox}
      {@render settingsPending()}
    {:else}
      <Notice tone="warn"><span><strong>{t("sbx.warnTitle")}</strong> {t("sbx.warnBody")}</span></Notice>
      {#if environment.status === "error"}
        <Notice tone="danger">{environment.message} <button class="btn sm" type="button" onclick={loadStatus}>{t("common.retry")}</button></Notice>
      {:else if kernel?.available}
        <Notice tone="info">
          <span>
            {t("sbx.kernel", { abi: kernel.landlockAbi })}
            {kernel.procVisible ? t("sbx.kernel.procOn") : t("sbx.kernel.procOff")}
            {kernel.signalScope ? "" : t("sbx.kernel.noSignals")}
            {kernel.network === "proxy" ? t("sbx.kernel.netProxy") : kernel.network === "blocked" ? t("sbx.kernel.netBlocked") : t("sbx.kernel.netDirect")}
          </span>
        </Notice>
      {/if}
      {#if error}<Notice tone="danger">{error}</Notice>{/if}
      <form class="card" class:changed={touched} onsubmit={save}>
        <div class="card-body form">
          <span class="form-section-title">{t("sbx.ownerTitle")}</span>
          <div class="form-grid">
            <Field label={t("sbx.mode")}>
              <Select label={t("sbx.mode")} options={modes} bind:value={sandbox.mode} />
            </Field>
            <Field label={t("sbx.timeout")} hint={t("sbx.timeoutHint")}>
              <input class="input" type="number" min="5" max="600" step="1" inputmode="numeric" bind:value={sandbox.timeoutSec} required />
            </Field>
          </div>
          <span class="form-section-title">{t("sbx.limitsTitle")}</span>
          <div class="form-grid">
            {#each OWNER_LIMITS as item (item.key)}
              <Field label={t(item.label)} hint={t("sbx.limitRange", { min: SBX_LIMITS[item.key].min, max: SBX_LIMITS[item.key].max })} error={limitError(item.key)}>
                <input class="input tnum" type="number" min={SBX_LIMITS[item.key].min} max={SBX_LIMITS[item.key].max} step="1" inputmode="numeric"
                  bind:value={sandbox[item.key]} aria-invalid={Boolean(limitError(item.key))} required />
              </Field>
            {/each}
            <Field label={t("sbx.toolboxCap")} hint={t("sbx.toolboxCapHint")} error={toolboxCapError}>
              <input class="input tnum" type="number" min={TOOLBOX_GIB.min} max={TOOLBOX_GIB.max} step="0.5" inputmode="decimal"
                bind:value={sandbox.toolboxMaxGiB} aria-invalid={Boolean(toolboxCapError)} required />
            </Field>
            <Field label={t("sbx.tmpRetention")} hint={t("sbx.tmpRetentionHint")} error={tmpDaysError}>
              <input class="input tnum" type="number" min={TMP_DAYS.min} max={TMP_DAYS.max} step="1" inputmode="numeric"
                bind:value={sandbox.tmpRetentionDays} aria-invalid={Boolean(tmpDaysError)} required />
            </Field>
          </div>
          <Field label={t("sbx.env")} optional hint={t("sbx.envHint")} error={envError}>
            <textarea class="textarea mono" rows="3" spellcheck="false" placeholder="PIP_DEFAULT_TIMEOUT=60" bind:value={sandbox.env} aria-invalid={Boolean(envError)}></textarea>
          </Field>
        </div>
        <div class="settings">
          <Setting title={t("sbx.mount")} description={t("sbx.mountDesc")}>
            <Switch checked={sandbox.mountEnabled} label={t("sbx.mount")} onchange={(v) => { if (sandbox) sandbox.mountEnabled = v; }} />
          </Setting>
          <!-- Acts at once (not part of Save) and only on the owner workspace, so it sits with the owner settings. -->
          <Setting title={t("sbx.reset")} description={t("sbx.resetDesc")}>
            <button class="btn danger" type="button" disabled={busy} onclick={resetWorkspace}>{t("sbx.reset")}</button>
          </Setting>
        </div>
        <div class="card-body form">
          <span class="form-section-title">{t("sbx.codeTitle")}</span>
          <div class="form-grid">
            <Field label={t("sbx.codeTimeout")} hint={t("sbx.codeTimeoutHint")}>
              <input class="input" type="number" min="1" max="60" step="1" inputmode="numeric" bind:value={sandbox.codeTimeoutSec} required />
            </Field>
            <Field label={t("sbx.codeOutput")} hint={t("sbx.codeOutputHint")}>
              <input class="input" type="number" min="1" max="64" step="1" inputmode="numeric" bind:value={sandbox.codeOutputKib} required />
            </Field>
          </div>
          <div class="form-grid">
            {#each CODE_LIMITS as item (item.key)}
              <Field label={t(item.label)} hint={t("sbx.limitRange", { min: SBX_LIMITS[item.key].min, max: SBX_LIMITS[item.key].max })} error={limitError(item.key)}>
                <input class="input tnum" type="number" min={SBX_LIMITS[item.key].min} max={SBX_LIMITS[item.key].max} step="1" inputmode="numeric"
                  bind:value={sandbox[item.key]} aria-invalid={Boolean(limitError(item.key))} required />
              </Field>
            {/each}
          </div>
        </div>
        <div class="settings">
          <Setting title={t("sbx.codeNetwork")} description={t("sbx.codeNetworkDesc")}>
            <Switch checked={sandbox.codeAllowNetwork} label={t("sbx.codeNetwork")} onchange={(v) => { if (sandbox) sandbox.codeAllowNetwork = v; }} />
          </Setting>
        </div>
        <div class="card-body form">
          <Field label={t("sbx.codeHosts")} optional hint={t("sbx.codeHostsHint")} error={hostsError}>
            <textarea class="textarea mono" rows="3" spellcheck="false" placeholder="pypi.org, *.pythonhosted.org" bind:value={sandbox.codeHosts} aria-invalid={Boolean(hostsError)}></textarea>
          </Field>
          {#if hostsListed && sandbox.codeAllowNetwork}
            <Notice tone="info">{t("sbx.codeHosts.unused")}</Notice>
          {:else if hostsListed && kernel && (!kernel.available || kernel.landlockAbi < 4)}
            <Notice tone="warn">{t("sbx.codeHosts.noAbi", { abi: kernel.available ? kernel.landlockAbi : 0 })}</Notice>
          {/if}
        </div>
        <div class="card-footer">
          {#if touched}<span class="warn-fg">{t("sbw.unsaved")}</span>{/if}
          <span class="grow"></span>
          <button class="btn" type="button" disabled={busy || !touched} onclick={() => { if (saved) sandbox = sandboxOf(saved); }}>{t("common.revert")}</button>
          <button class="btn primary" type="submit" disabled={busy || !dirty || invalid}>{busy ? t("common.saving") : t("sbx.save")}</button>
        </div>
      </form>
    {/if}
  {:else if part === "activity"}
    <!-- Records stay readable after the sandbox is turned off. -->
    <SandboxActivityPanel {jobs} {jobsReady} onjobs={() => jobsPoller.poke()} />
  {:else if part === "files"}
    {#key workspaceRevision}<SandboxFilesPanel />{/key}
  {:else if !saved}
    {@render settingsPending()}
  {:else if !toolboxOn}
    <div class="card">
      <Empty icon="terminal" title={t("sbw.offTitle")} hint={t("sbw.offHint")}>
        {#snippet action()}<button class="btn" type="button" onclick={() => showPart("config")}>{t("sbw.openConfig")}</button>{/snippet}
      </Empty>
    </div>
  {:else if part === "toolbox"}
    <ToolboxPanel reloadKey={toolboxKey} onusage={(next) => (usage = next)} />
  {:else}
    <SnapshotsPanel reloadKey={saved.sandboxToolboxMaxGiB} onchange={() => toolboxRevision++} onrestore={() => workspaceRevision++} />
  {/if}
</div>

<style>
  .sbw-parts { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin-top: 20px; }
  form.changed { overflow: clip; }
  .changed .card-footer { position: sticky; bottom: 0; background: var(--bg); z-index: 1; }
</style>
