<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import Select from "../../components/Select.svelte";
  import Setting from "../../components/Setting.svelte";
  import { api, errorText } from "../../lib/api";
  import { datetimeFull, list, ms, relative } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { EgressProbe, EgressTestResult, ProxyMode, ProxyRouting, ProxyStatus, RuntimeSettingsValues, SandboxEnvironment } from "../../lib/types";
  import { markUnsaved, navigateSafely, toast } from "../../lib/ui.svelte";
  import { PROXY_MODES, proxyModeLabel } from "../labels";
  import type { TestState } from "./test-state";

  type Direct = RuntimeSettingsValues["webDirectAccess"];
  type Domain = "webAndPlugins" | "llm" | "channelsDefault" | "sandbox";
  const DOMAINS: Domain[] = ["webAndPlugins", "llm", "channelsDefault", "sandbox"];
  const DOMAIN_KEYS = {
    webAndPlugins: ["net.route.webAndPlugins", "net.route.webAndPlugins.hint"],
    llm: ["net.route.llm", "net.route.llm.hint"],
    channelsDefault: ["net.route.channelsDefault", "net.route.channelsDefault.hint"],
    sandbox: ["net.route.sandbox", "net.route.sandbox.hint"],
  } as const;
  const domainLabel = (d: Domain) => t(DOMAIN_KEYS[d][0]);
  const domainHint = (d: Domain) => t(DOMAIN_KEYS[d][1]);
  /** A service before v0.6.6 has no sandbox route; it behaves as `inherit`. */
  const routeOf = (r: ProxyRouting, d: Domain): ProxyMode => r[d] ?? "inherit";
  const kindLabel = (kind: ProxyStatus["kind"]) => t(kind === "socks5" ? "net.kind.socks5" : kind === "socks5h" ? "net.kind.socks5h" : kind === "http" ? "net.kind.http" : "net.kind.none");
  /** How the service shows a stored proxy password (`scheme://user:***@host`). */
  const MASKED_PASSWORD = /^[a-z][a-z0-9+.-]*:\/\/[^:@/]*:\*\*\*@/i;

  let saved = $state<RuntimeSettingsValues | null>(null);
  let proxy = $state("");
  let direct = $state<Direct>("owner");
  let routing = $state<ProxyRouting | null>(null);
  let loadError = $state("");
  let loading = $state(false);
  let error = $state("");
  let busy = $state(false);
  let status = $state<ProxyStatus | null>(null);
  let statusError = $state("");
  let checking = $state(false);
  /** Only the newest status request may update the card (the first load and a save can overlap). */
  let checkSeq = 0;
  let generation = 0;
  let test = $state<TestState<EgressTestResult>>({ s: "idle" });
  const testing = $derived(test.s === "running");
  const testResult = $derived(test.s === "done" ? test.result : null);
  /** What the kernel enforces for the sandbox route (null until known, or from an older service). */
  let sandboxEnv = $state<SandboxEnvironment | null>(null);
  /** The service gives each probe this long (`EGRESS_TEST_TIMEOUT_MS`). */
  const TEST_TIMEOUT_SEC = 10;
  /** The fixed target of every probe (`PROXY_PROBE_URL`); the console never chooses one. */
  const PROBE_HOST = "www.cloudflare.com";

  function apply(values: RuntimeSettingsValues) {
    saved = values;
    proxy = values.webProxy ?? "";
    direct = values.webDirectAccess;
    routing = { ...values.proxyRouting, sandbox: routeOf(values.proxyRouting, "sandbox"), providers: { ...values.proxyRouting.providers } };
  }

  async function loadSandbox() {
    try {
      sandboxEnv = (await api<{ sandbox: SandboxEnvironment | null }>("sandbox/status")).sandbox;
    } catch {
      sandboxEnv = null;
    }
  }

  async function check() {
    const seq = ++checkSeq;
    checking = true;
    try {
      const next = (await api<{ proxy: ProxyStatus }>("proxy/status")).proxy;
      if (seq !== checkSeq) return;
      status = next;
      statusError = "";
    } catch (err) {
      if (seq === checkSeq) statusError = errorText(err);
    } finally {
      if (seq === checkSeq) checking = false;
    }
  }

  async function load() {
    loading = true;
    loadError = "";
    try {
      apply((await api<{ settings: RuntimeSettingsValues }>("settings")).settings);
    } catch (err) {
      loadError = errorText(err);
    } finally {
      loading = false;
    }
  }
  void load();
  void check();
  void loadSandbox();

  const directOptions = $derived<Array<{ value: Direct; label: string; hint: string }>>([
    { value: "owner", label: t("net.direct.owner"), hint: t("net.direct.owner.hint") },
    { value: "all", label: t("net.direct.all"), hint: t("net.direct.all.hint") },
    { value: "none", label: t("net.direct.none"), hint: t("net.direct.none.hint") },
  ]);
  const modeOptions = $derived(PROXY_MODES.map((value) => ({ value, label: proxyModeLabel(value) })));

  const proxyChanged = $derived(!!saved && (proxy.trim() || null) !== saved.webProxy);
  /** The address was edited but still holds the masked password: saving it would store "***" as the password. */
  const maskedPassword = $derived(proxyChanged && MASKED_PASSWORD.test(proxy.trim()));
  const sandboxRouteEdited = $derived(!!saved && !!routing && routeOf(routing, "sandbox") !== routeOf(saved.proxyRouting, "sandbox"));
  const routeChanges = $derived.by(() => {
    const changes: Partial<Record<Domain, ProxyMode>> = {};
    if (routing && saved) {
      for (const domain of DOMAINS) {
        const mode = routeOf(routing, domain);
        if (mode !== routeOf(saved.proxyRouting, domain)) changes[domain] = mode;
      }
    }
    return changes;
  });
  const dirty = $derived(!!saved && (proxyChanged || direct !== saved.webDirectAccess || Object.keys(routeChanges).length > 0));
  const providerOverrides = $derived(Object.keys(routing?.providers ?? {}).length);

  $effect(() => {
    markUnsaved("system-network", dirty);
    return () => markUnsaved("system-network", false);
  });

  function setDomain(domain: Domain, mode: ProxyMode) {
    if (routing) routing[domain] = mode;
  }

  /** Measures the saved routes; with unsaved edits it would test something other than the form shows. */
  async function runTest() {
    if (testing || busy || !saved) return;
    if (dirty) {
      test = { s: "blocked" };
      return;
    }
    const gen = generation;
    test = { s: "running", gen };
    try {
      const result = (await api<{ test: EgressTestResult }>("proxy/test", "POST", {})).test;
      if (gen === generation) test = { s: "done", gen, result };
    } catch (err) {
      if (gen !== generation) return;
      test = { s: "failed", gen, message: errorText(err) };
    }
  }
  // The notice goes once the edits are saved or reverted.
  $effect(() => { if (!dirty && test.s === "blocked") test = { s: "idle" }; });

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!saved || !routing || busy || !dirty || maskedPassword) return;
    // Only what changed. The proxy is sent only when the operator edited it, so the masked form never travels back.
    const patch: Partial<RuntimeSettingsValues> = {};
    if (proxyChanged) patch.webProxy = proxy.trim() || null;
    if (direct !== saved.webDirectAccess) patch.webDirectAccess = direct;
    const changes = routeChanges;
    generation++;
    test = { s: "idle" };
    busy = true;
    error = "";
    try {
      // A signal bypasses shared reads. The service replaces the whole object, including Models overrides.
      if (Object.keys(changes).length) {
        const fresh = await api<{ settings: RuntimeSettingsValues }>("settings", "GET", undefined, new AbortController().signal);
        patch.proxyRouting = { ...fresh.settings.proxyRouting, ...changes };
      }
      const data = await api<{ settings: RuntimeSettingsValues }>("settings", "PUT", patch);
      apply(data.settings);
      toast(t("net.saved"));
      void check();
      void loadSandbox();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

{#snippet probe(result: EgressProbe, isDirect: boolean)}
  {#if result.status === "ok"}
    <Badge tone="ok" dot mono><span class="tnum">{ms(Math.max(1, result.ms))}</span></Badge>
    {#if result.colo}<span class="fg-2">{t("net.test.colo", { colo: result.colo })}</span>{/if}
    {#if result.warp && !isDirect}<span class="fg-2">{t("net.test.warp", { warp: result.warp })}</span>{/if}
    {#if result.ownIp}<Badge tone="warn" title={t("net.test.ownIpTip")}>{t("net.test.ownIp")}</Badge>{/if}
  {:else if result.status === "failed"}
    <Badge tone="danger" dot>{result.reason === "unavailable" ? t("net.test.unavailable") : result.reason === "timeout" ? t("net.test.timeout", { sec: TEST_TIMEOUT_SEC }) : t("net.test.failed")}</Badge>
    {#if result.detail}<span class="mono break-anywhere fg-2">{result.detail}</span>{/if}
  {:else}
    <span class="fg-2">{result.reason === "notConfigured" ? t("net.test.notConfigured") : t("net.test.notAllowed")}</span>
  {/if}
{/snippet}

<Section title={t("net.status")}>
  {#snippet actions()}
    <button class="btn sm" type="button" disabled={testing || busy ||  !saved} onclick={() => void runTest()}>
      <span class:spin={testing}><Icon name={testing ? "loader" : "activity"} size={14} /></span>{testing ? t("net.testing") : t("net.test")}
    </button>
    <button class="btn sm" type="button" disabled={checking} onclick={() => void check()}><span class:spin={checking}><Icon name="refresh" size={14} /></span>{t("net.check")}</button>
  {/snippet}
  {#if statusError}<Notice tone="danger">{t("common.loadFailedWith", { error: statusError })}</Notice>{/if}
  {#if status}
    {#if status.broken}
      <Notice tone="danger"><strong>{t("net.brokenHint")}</strong>{#if status.error}<span class="mono break-anywhere">{status.error}</span>{/if}</Notice>
    {/if}
    <div class="card">
      <dl class="kv">
        <dt>{t("common.status")}</dt>
        <dd>
          {#if status.kind === "none"}<Badge dot>{t("net.kind.none")}</Badge>
          {:else}
            {#if status.broken}<Badge tone="danger" dot>{t("net.broken")}</Badge>{:else}<Badge tone="ok" dot>{t("net.healthy")}</Badge>{/if}
            <span class="fg-2">{kindLabel(status.kind)}</span>
          {/if}
        </dd>
        {#if status.endpoint}<dt>{t("net.endpoint")}</dt><dd class="mono">{status.endpoint}</dd>{/if}
        <!-- Demoted: only useful to see that a save was applied (the number goes up). -->
        <dt>{t("net.generation")}</dt><dd class="mono fg-2">{status.generation}</dd>
      </dl>
    </div>
  {:else if !statusError}
    <div class="card card-body"><div class="skeleton"><span></span></div></div>
  {/if}
  {#if test.s === "blocked"}<Notice tone="warn">{t("net.testUnsaved")}</Notice>{/if}
  {#if test.s === "failed"}<Notice tone="danger">{t("net.testFailed", { error: test.message })}</Notice>{/if}
  {#if testResult}
    <div class="card" aria-live="polite">
      <dl class="kv">
        <dt>{t("net.test.proxy")}</dt>
        <dd>{@render probe(testResult.proxy, false)}</dd>
        <dt>{t("net.test.direct")}</dt>
        <dd>
          {@render probe(testResult.direct, true)}
          {#if testResult.directDomains.length}<span class="fg-2">{t("net.test.directFor", { list: list(testResult.directDomains.map(domainLabel)) })}</span>{/if}
        </dd>
      </dl>
      <div class="card-footer" title={datetimeFull(testResult.testedAt)}>{t("net.test.footer", { host: PROBE_HOST, when: relative(testResult.testedAt) })}</div>
    </div>
  {/if}
</Section>

<Section title={t("net.title")}>
  {#if error}<Notice tone="danger">{error}</Notice>{/if}
  {#if loadError && !routing}
    <div class="card">
      <Empty icon="alert" title={t("common.loadFailed")} hint={loadError}>
        {#snippet action()}<button class="btn" type="button" disabled={loading} onclick={() => void load()}><Icon name="refresh" size={14} />{t("common.retry")}</button>{/snippet}
      </Empty>
    </div>
  {:else if routing}
    <form class="card" onsubmit={save}>
      <div class="card-body form">
        <div class="form-grid">
          <Field label={t("net.proxy")} optional span hint={t("net.proxyHint")} error={maskedPassword ? t("net.proxyRetypePassword") : ""}>
            <input class="input mono" type="text" autocomplete="off" spellcheck="false" placeholder="socks5h://user:pass@host:1080" bind:value={proxy} />
          </Field>
          <Field label={t("net.direct")}>
            <Select label={t("net.direct")} options={directOptions} value={direct} onchange={(v) => (direct = v)} />
          </Field>
        </div>
        <span class="form-section-title">{t("net.routing")}</span>
        <span class="field-hint">{t("net.routingDesc")}</span>
      </div>
      <div class="settings">
        {#each DOMAINS as domain (domain)}
          <Setting title={domainLabel(domain)} description={domainHint(domain)}>
            {#snippet extra()}
              {#if routing?.[domain] === "proxy" && !proxy.trim()}<span class="setting-desc warn-fg">{t("net.route.needsProxy")}</span>{/if}
              <!-- The route in effect (saved settings); hidden while the selector holds an unsaved change. -->
              {#if domain === "sandbox" && sandboxEnv && !sandboxRouteEdited}
                {#if sandboxEnv.network === "proxy"}
                  <span class="setting-desc fg-2">{t("net.route.sandbox.viaProxy")}</span>
                  {#if sandboxEnv.available}
                    {#if sandboxEnv.proxyKernelEnforced}
                      <span class="setting-desc fg-2">{t("net.route.sandbox.enforced", { abi: sandboxEnv.landlockAbi })}</span>
                    {:else}
                      <span class="setting-desc warn-fg">{t("net.route.sandbox.notEnforced", { abi: sandboxEnv.landlockAbi })}</span>
                    {/if}
                  {/if}
                {:else if sandboxEnv.network === "blocked"}
                  <span class="setting-desc warn-fg">{t("net.route.sandbox.blocked")}</span>
                {:else}
                  <span class="setting-desc fg-2">{t("net.route.sandbox.direct")}</span>
                {/if}
              {/if}
            {/snippet}
            <Segmented label={domainLabel(domain)} options={modeOptions} value={routeOf(routing, domain)} onchange={(mode) => setDomain(domain, mode)} />
          </Setting>
        {/each}
      </div>
      <div class="card-footer">
        {#if providerOverrides}
          <button class="btn ghost sm" type="button" onclick={() => void navigateSafely("models")}>{t("net.perProvider", { n: providerOverrides })}<Icon name="arrow-right" size={14} /></button>
        {:else if !proxy.trim()}
          <span class="fg-2">{t("net.noProxy")}</span>
        {/if}
        <span class="grow"></span>
        <button class="btn" type="button" disabled={busy || !dirty} onclick={() => saved && apply(saved)}>{t("common.revert")}</button>
        <button class="btn primary" type="submit" disabled={busy || !dirty || maskedPassword}>{busy ? t("common.saving") : t("common.save")}</button>
      </div>
    </form>
  {:else}
    <div class="card card-body"><div class="skeleton"><span></span><span></span></div></div>
  {/if}
</Section>
