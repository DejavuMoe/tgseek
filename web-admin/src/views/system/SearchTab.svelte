<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import SecretBinder from "../../components/SecretBinder.svelte";
  import Section from "../../components/Section.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import Select from "../../components/Select.svelte";
  import Setting from "../../components/Setting.svelte";
  import Switch from "../../components/Switch.svelte";
  import { api, ApiError, errorText } from "../../lib/api";
  import { dataOf, fail, idle, loading as pending, settle, type AsyncState } from "../../lib/async-state";
  import { ms, sentences } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { latest } from "../../lib/request-guard";
  import { createSecret, draftValid, releaseSecret, type SecretDraft } from "../../lib/secrets";
  import type {
    NativeSearchPolicy, PluginSearchProvider, ProvidersResponse, RuntimeSettingsValues, SearchBackend, SearchDetection, SearchMode, SearchSettings, SearchStatus, SearchTestResult, Secret,
  } from "../../lib/types";
  import { markUnsaved, navigateSafely, toast } from "../../lib/ui.svelte";
  import { searchProblemLabel, searchProviderLabel } from "../labels";
  import type { TestState } from "./test-state";

  /** The vault consumer a search API key is released to (`SEARCH_TOOL_NAME` in src/web/search/index.ts). */
  const CONSUMER = "tool:web_search";
  /** Same rules as `searchSettingsSchema` in src/settings.ts. */
  const BASE_URL_RE = /^https?:\/\/[^\s]+$/i;
  const BASE_URL_MAX = 2048;
  const MAX_RESULTS = { min: 1, max: 10, default: 5 } as const;
  const QUERY_MAX = 200;

  /** The search settings as the form edits them: empty strings stand for null. */
  interface Form {
    mode: SearchMode; backend: SearchBackend | ""; baseUrl: string; allowPrivateNetwork: boolean;
    secret: string; plugin: string; maxResults: number | null; access: SearchSettings["access"];
  }

  let saved = $state<SearchSettings | null>(null);
  type Policies = RuntimeSettingsValues["nativeSearchProviders"];
  let savedPolicies = $state<Policies>({});
  let policies = $state<Policies>({});
  let providers = $state<string[]>([]);
  let providerError = $state("");
  let form = $state<Form | null>(null);
  let secretDraft = $state<SecretDraft | null>(null);
  let previous = $state("");
  let secretSeq = 0;
  let vault = $state<AsyncState<{ configured: boolean; secrets: Secret[] }>>(idle);
  const secrets = $derived(dataOf(vault)?.secrets ?? []);
  const vaultReady = $derived(dataOf(vault)?.configured ?? false);
  let loadError = $state("");
  let loading = $state(false);
  let busy = $state(false);
  let error = $state("");

  let status = $state<SearchStatus | null>(null);
  /** Search providers running plugins offer (backend "A plugin"). */
  let pluginProviders = $state<PluginSearchProvider[]>([]);
  let statusError = $state("");
  /** The service has no search (503, or an older build without the routes). */
  let unavailable = $state(false);
  let checking = $state(false);
  /** Only the newest status request may update the card (the first load and a save can overlap). */
  const statusGuard = latest();
  $effect(() => () => statusGuard.cancel());

  let query = $state("");
  let generation = 0;
  let test = $state<TestState<SearchTestResult>>({ s: "idle" });
  const testing = $derived(test.s === "running");
  const result = $derived(test.s === "done" ? test.result : null);

  const DEFAULTS: SearchSettings = { mode: "off", backend: null, baseUrl: null, allowPrivateNetwork: false, secret: null, plugin: null, maxResults: MAX_RESULTS.default, access: "all" };

  function formOf(values: SearchSettings): Form {
    return {
      mode: values.mode, backend: values.backend ?? "", baseUrl: values.baseUrl ?? "", allowPrivateNetwork: values.allowPrivateNetwork,
      secret: values.secret ?? "", plugin: values.plugin ?? "", maxResults: values.maxResults, access: values.access,
    };
  }

  function apply(values: SearchSettings | undefined, native: Policies = {}) {
    savedPolicies = native;
    policies = { ...native };
    saved = { ...DEFAULTS, ...values };
    form = formOf(saved);
    previous = "";
    secretDraft = null;
  }

  const urlValid = (url: string) => url.length <= BASE_URL_MAX && BASE_URL_RE.test(url);

  /**
   * The whole object the service stores. An address that is not valid while its field is hidden (another backend
   * is chosen) goes back as it was saved, so it cannot block a save the operator cannot see the reason for.
   */
  function settingsOf(f: Form): SearchSettings {
    const url = f.baseUrl.trim();
    return {
      mode: f.mode, backend: f.backend || null,
      baseUrl: url === "" ? null : urlValid(url) || !saved ? url : saved.baseUrl,
      allowPrivateNetwork: f.allowPrivateNetwork,
      secret: (secretDraft ? previous : f.secret.trim()) || null,
      plugin: f.plugin || null,
      maxResults: f.maxResults ?? MAX_RESULTS.default,
      access: f.access,
    };
  }

  const next = $derived(form ? settingsOf(form) : null);
  const searchDirty = $derived(!!saved && !!next && (JSON.stringify(next) !== JSON.stringify(saved) || secretDraft !== null));
  const policyOf = (map: Policies, id: string) => Object.hasOwn(map, id) ? map[id]! : "auto";
  const policiesDirty = $derived(providers.some((id) => policyOf(policies, id) !== policyOf(savedPolicies, id)));
  const dirty = $derived(searchDirty || policiesDirty);
  const policyOptions = $derived<Array<{ value: NativeSearchPolicy; label: string }>>([
    { value: "auto", label: t("srch.mode.auto") },
    { value: "on", label: t("common.on") },
    { value: "off", label: t("common.off") },
  ]);
  /** Backend fields matter in these modes. */
  const usesBackend = $derived(form?.mode === "auto" || form?.mode === "backend");

  const backendError = $derived(form?.mode === "backend" && !form.backend ? t("srch.backendRequired") : "");
  const urlError = $derived.by(() => {
    if (!form || !usesBackend || form.backend !== "searxng") return "";
    const url = form.baseUrl.trim();
    return url === "" ? t("srch.baseUrlRequired") : urlValid(url) ? "" : t("srch.baseUrlInvalid");
  });
  /** A plugin backend needs one of the plugins that offer search. */
  const usesPlugin = $derived(usesBackend && form?.backend === "plugin");
  const pluginError = $derived(usesPlugin && form && !form.plugin ? t("srch.pluginRequired") : "");
  const secretError = $derived.by(() => {
    if (!form || !usesBackend || !form.backend || form.backend === "plugin") return "";
    if (vault.status !== "ready") return "";
    if (secretDraft) return draftValid(secretDraft) ? "" : t("secret.draftIncomplete", { field: t("srch.secret") });
    const name = form.secret.trim();
    if (!name) return form.backend === "searxng" ? "" : t("srch.secretRequired", { service: searchProviderLabel(form.backend) });
    return vaultReady && !secrets.some((secret) => secret.name === name) ? t("srch.secretMissing", { name }) : "";
  });
  const maxError = $derived.by(() => {
    const value = form?.maxResults;
    return typeof value === "number" && Number.isInteger(value) && value >= MAX_RESULTS.min && value <= MAX_RESULTS.max ? "" : t("srch.maxResultsInvalid");
  });
  const needsVault = $derived(usesBackend && !!form?.backend && !usesPlugin && (form.backend !== "searxng" || !!form.secret || !!secretDraft));
  const blocked = $derived((needsVault && (vault.status !== "ready" || !vaultReady)) || Boolean(backendError || urlError || secretError || maxError || pluginError));

  $effect(() => {
    markUnsaved("system-search", dirty);
    return () => markUnsaved("system-search", false);
  });
  // The notice goes once the edits are saved or reverted.
  $effect(() => { if (!dirty && test.s === "blocked") test = { s: "idle" }; });

  const modeLabel = (mode: string) => t(mode === "auto" ? "srch.mode.auto" : mode === "native" ? "srch.mode.native" : mode === "backend" ? "srch.mode.backend" : "srch.mode.off");
  const modeOptions = $derived<Array<{ value: SearchMode; label: string; hint: string }>>([
    { value: "off", label: modeLabel("off"), hint: t("srch.mode.offHint") },
    { value: "auto", label: modeLabel("auto"), hint: t("srch.mode.autoHint") },
    { value: "native", label: modeLabel("native"), hint: t("srch.mode.nativeHint") },
    { value: "backend", label: modeLabel("backend"), hint: t("srch.mode.backendHint") },
  ]);
  const backendOptions = $derived<Array<{ value: SearchBackend | ""; label: string; hint: string }>>([
    { value: "", label: t("srch.backend.none"), hint: t("srch.backend.noneHint") },
    { value: "searxng", label: searchProviderLabel("searxng"), hint: t("srch.backend.searxngHint") },
    { value: "brave", label: searchProviderLabel("brave"), hint: t("srch.backend.braveHint") },
    { value: "tavily", label: searchProviderLabel("tavily"), hint: t("srch.backend.tavilyHint") },
    { value: "plugin", label: t("srch.backend.plugin"), hint: t("srch.backend.pluginHint") },
  ]);
  /** The providers on offer, plus the saved choice while its plugin is not running. */
  const pluginOptions = $derived.by(() => {
    const options = pluginProviders.map((provider) => ({ value: provider.pluginId, label: provider.name, hint: provider.pluginId }));
    const chosen = form?.plugin;
    if (chosen && !pluginProviders.some((provider) => provider.pluginId === chosen)) options.push({ value: chosen, label: chosen, hint: t("srch.pluginStopped") });
    return options;
  });
  const accessOptions = $derived<Array<{ value: SearchSettings["access"]; label: string; hint: string }>>([
    { value: "all", label: t("srch.access.all"), hint: t("srch.access.allHint") },
    { value: "owner", label: t("srch.access.owner"), hint: t("srch.access.ownerHint") },
  ]);

  async function loadSecrets() {
    const gen = ++secretSeq;
    vault = pending(vault, gen);
    try {
      const data = await api<{ configured: boolean; secrets: Secret[] }>("secrets");
      vault = settle(vault, gen, data, Date.now());
    } catch (err) {
      vault = fail(vault, gen, errorText(err));
    }
  }

  async function load() {
    loading = true;
    loadError = "";
    try {
      const { settings } = await api<{ settings: RuntimeSettingsValues }>("settings");
      apply(settings.search, settings.nativeSearchProviders);
    } catch (err) {
      loadError = errorText(err);
    } finally {
      loading = false;
    }
  }

  async function loadProviders() {
    providerError = "";
    try {
      providers = (await api<ProvidersResponse>("providers")).providers.map((p) => p.id);
    } catch (err) {
      providerError = errorText(err);
    }
  }

  async function check() {
    const ticket = statusGuard.begin();
    checking = true;
    try {
      const data = await api<{ status: SearchStatus; pluginProviders?: PluginSearchProvider[] }>("search/status", "GET", undefined, ticket.signal);
      if (!ticket.current()) return;
      status = data.status;
      pluginProviders = data.pluginProviders ?? [];
      statusError = "";
      unavailable = false;
    } catch (err) {
      if (!ticket.current()) return;
      if (err instanceof ApiError && (err.status === 503 || err.status === 404)) unavailable = true;
      else statusError = errorText(err);
    } finally {
      if (ticket.current()) checking = false;
    }
  }

  /** Finds out, with one real search, whether the chat model searches by itself; the service keeps what it found. */
  let detecting = $state(false);
  let detection = $state<SearchDetection | null>(null);
  async function detect() {
    if (detecting || busy) return;
    detecting = true;
    detection = null;
    try {
      const found = await api<SearchDetection>("search/detect", "POST");
      statusGuard.cancel();
      checking = false;
      unavailable = false;
      statusError = "";
      status = found.status;
      detection = found;
      if (found.result === "works") toast(found.dialect ? t("srch.detect.worksVia", { dialect: found.dialect }) : t("srch.detect.works"));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      detecting = false;
    }
  }

  void load();
  void loadProviders();
  void loadSecrets();
  void check();

  /** Releases the key to web search before the settings point at it, so the next search can read it. */
  async function grant(name: string | null) {
    if (secretDraft && draftValid(secretDraft)) {
      const draft = secretDraft;
      // A name that exists already is reused as it is ("secret.nameTaken"): its value and other consumers stay.
      const existing = secrets.find((secret) => secret.name === draft.name);
      if (existing) await releaseSecret(existing, CONSUMER);
      else await createSecret(draft, CONSUMER);
      // Written: if the save below fails, saving again picks this secret instead of creating it twice.
      secretDraft = null;
      previous = "";
      if (form) form.secret = draft.name;
      await loadSecrets();
      return;
    }
    const secret = name ? secrets.find((item) => item.name === name) : undefined;
    if (secret) await releaseSecret(secret, CONSUMER);
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!form || !next || busy || detecting || !dirty || blocked) return;
    generation++;
    test = { s: "idle" };
    busy = true;
    error = "";
    try {
      // The key matters only where a backend is used; elsewhere it is stored but nothing is released.
      if (searchDirty && usesBackend && form.backend && form.backend !== "plugin") await grant(next.secret);
      const data = await api<{ settings: RuntimeSettingsValues }>("settings", "PUT", {
        ...(searchDirty ? { search: settingsOf(form) } : {}),
        ...(policiesDirty ? { nativeSearchProviders: Object.fromEntries(Object.entries(policies).filter(([, value]) => value !== "auto")) } : {}),
      });
      apply(data.settings.search, data.settings.nativeSearchProviders);
      detection = null;
      toast(t("srch.saved"));
      void check();
      void loadSecrets();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }

  /** Searches with the saved settings; with unsaved edits it would test something other than the form shows. */
  async function runTest(event: SubmitEvent) {
    event.preventDefault();
    const text = query.trim();
    if (testing || busy || !saved || !text || unavailable) return;
    if (dirty) {
      test = { s: "blocked" };
      return;
    }
    const gen = generation;
    test = { s: "running", gen };
    try {
      const result = await api<SearchTestResult>("search/test", "POST", { query: text.slice(0, QUERY_MAX) });
      if (gen === generation) test = { s: "done", gen, result };
    } catch (err) {
      if (gen !== generation) return;
      if (err instanceof ApiError && (err.status === 503 || err.status === 404)) unavailable = true;
      test = { s: "failed", gen, message: errorText(err) };
    }
  }
</script>

<Section title={t("srch.status")}>
  {#snippet actions()}
    <button class="btn sm" type="button" disabled={checking} onclick={() => void check()}><span class:spin={checking}><Icon name="refresh" size={14} /></span>{t("common.refresh")}</button>
  {/snippet}
  {#if unavailable}
    <Notice><span>{t("srch.unavailable")}</span></Notice>
  {:else if statusError}
    <Notice tone="danger">{t("common.loadFailedWith", { error: statusError })}</Notice>
  {:else if status}
    <div class="card search-status">
      <dl class="kv">
        <dt>{t("common.status")}</dt>
        <dd>
          {#if status.mode === "off"}<Badge dot>{t("srch.off")}</Badge>
          {:else if status.provider}<Badge tone="ok" dot>{t("srch.ready")}</Badge>
          {:else}<Badge tone="warn" dot>{t("srch.cannotRun")}</Badge>{/if}
        </dd>
        <dt>{t("srch.mode")}</dt>
        <dd>{modeLabel(status.mode)}</dd>
        {#if status.provider}<dt>{t("srch.provider")}</dt><dd>{searchProviderLabel(status.provider)}</dd>{/if}
        {#if status.mode === "auto" && status.provider === "native" && (status.fallbackReason || status.backendProblem)}
          <dt>{t("srch.why")}</dt>
          <!-- The row is labelled "Reason": why comes first, what the service did about it second. -->
          <dd class:warn-fg={status.fallbackReason === "backend_unavailable"}>
            {sentences(status.backendProblem ? searchProblemLabel(status.backendProblem) : status.fallbackReason === "backend_unconfigured" ? t("srch.problem.no_backend") : t("srch.backendUnavailable"), t("srch.fallback"))}
          </dd>
        {/if}
        {#if status.problem}<dt>{t("srch.why")}</dt><dd class="warn-fg">{status.problem === "nothing_available" && !status.detectable ? t("srch.problem.nothing_usable") : searchProblemLabel(status.problem)}</dd>{/if}
      </dl>
      {#if status.detectable}
        <div class="card-footer detect">
          <div class="stack grow">
            <span class="setting-title">{t("srch.detect.title")}</span>
            <span class="cell-sub">{t("srch.detect.desc")}</span>
          </div>
          <button class="btn primary" type="button" disabled={detecting || busy} onclick={() => void detect()}>
            {#if detecting}<span class="spin"><Icon name="loader" size={14} /></span>{t("srch.detect.running")}{:else}<Icon name="search" size={14} />{t("srch.detect.run")}{/if}
          </button>
        </div>
      {/if}
    </div>
    {#if detection && detection.result !== "works"}
      <Notice tone="warn">
        <div class="stack">
          <span>{detection.result === "unsupported" ? t("srch.detect.unsupported") : t("srch.detect.unclear")}{#if detection.httpStatus} (HTTP {detection.httpStatus}){/if}</span>
          {#if detection.answer}<span class="cell-sub detect-answer">{detection.answer}</span>{/if}
        </div>
      </Notice>
    {/if}
  {:else}
    <div class="card card-body"><div class="skeleton"><span></span></div></div>
  {/if}
</Section>

<Section title={t("srch.title")}>
  {#if error}<Notice tone="danger">{error}</Notice>{/if}
  {#if loadError && !form}
    <div class="card">
      <Empty icon="alert" title={t("common.loadFailed")} hint={loadError}>
        {#snippet action()}<button class="btn" type="button" disabled={loading} onclick={() => void load()}><Icon name="refresh" size={14} />{t("common.retry")}</button>{/snippet}
      </Empty>
    </div>
  {:else if form}
    <form class="card" onsubmit={save} novalidate>
      <div class="card-body form">
        <div class="form-grid">
          <Field label={t("srch.mode")}>
            <Select label={t("srch.mode")} options={modeOptions} bind:value={form.mode} disabled={busy} />
          </Field>
          <Field label={t("srch.access")}>
            <Select label={t("srch.access")} options={accessOptions} bind:value={form.access} disabled={busy} />
          </Field>
          {#if form.mode !== "off"}
            <Field label={t("srch.maxResults")} hint={t("srch.maxResultsHint")} error={maxError}>
              <input class="input tnum" type="number" min={MAX_RESULTS.min} max={MAX_RESULTS.max} step="1" inputmode="numeric" readonly={busy}
                bind:value={form.maxResults} aria-invalid={Boolean(maxError)} required />
            </Field>
          {/if}
        </div>
      </div>
      {#if form.mode === "native" || form.mode === "auto"}
        <!-- One row per provider: a three-way choice is read at a glance, a dropdown hides two of its three values. -->
        <div class="card-body form-section">
          <h3 class="form-section-title">{t("srch.nativeProviders")}</h3>
          <span class="field-hint">{t("srch.nativeNote")}</span>
          {#if providerError}
            <Notice tone="danger">
              <div class="notice-row">
                <span class="grow">{providerError}</span>
                <button class="btn sm" type="button" onclick={loadProviders}>{t("common.retry")}</button>
              </div>
            </Notice>
          {/if}
        </div>
        {#if providers.length}
          <div class="settings native-rows" aria-busy={busy}>
            {#each providers as id (id)}
              <Setting title={id}>
                {#snippet heading()}<span class="break-anywhere">{id}</span>{/snippet}
                <Segmented label={t("srch.nativeOf", { id })} options={policyOptions} value={policyOf(policies, id)} onchange={(value) => (policies[id] = value)} />
              </Setting>
            {/each}
          </div>
        {/if}
      {/if}
      {#if usesBackend}
        <div class="card-body form-section">
          <div class="form-grid">
            <Field label={t("srch.backend")} error={backendError}>
              <Select label={t("srch.backend")} options={backendOptions} bind:value={form.backend} disabled={busy} />
            </Field>
            {#if form.backend === "searxng"}
              <Field label={t("srch.baseUrl")} hint={t("srch.baseUrlHint")} error={urlError}>
                <input class="input mono" type="url" autocomplete="off" spellcheck="false" maxlength={BASE_URL_MAX} placeholder="https://search.example.org"
                  readonly={busy} bind:value={form.baseUrl} aria-invalid={Boolean(urlError)} />
              </Field>
            {/if}
          </div>
          {#if form.backend === "plugin"}
            {#if pluginOptions.length}
              <div class="form-grid">
                <Field label={t("srch.plugin")} hint={t("srch.pluginHint")} error={pluginError}>
                  <Select label={t("srch.plugin")} options={pluginOptions} bind:value={form.plugin} placeholder={t("srch.pluginPick")} disabled={busy} />
                </Field>
              </div>
            {:else}
              <Notice>
                <div class="notice-row">
                  <span class="grow">{t("srch.pluginNone")}</span>
                  <button class="btn sm" type="button" onclick={() => void navigateSafely("extensions", "market")}><Icon name="store" size={14} />{t("srch.pluginBrowse")}</button>
                </div>
              </Notice>
            {/if}
          {:else if form.backend}
            {#if vault.status === "error"}
              <Notice tone="danger">
                <div class="notice-row">
                  <span class="grow">{vault.message}</span>
                  <button class="btn sm" type="button" onclick={loadSecrets}>{t("common.retry")}</button>
                </div>
              </Notice>
            {:else if vault.status !== "ready"}
              <span class="fg-2">{t("common.loading")}</span>
            {:else}
              <SecretBinder label={t("srch.secret")} hint={t("srch.secretHint")} bind:name={form.secret} bind:draft={secretDraft} bind:previous {secrets}
                consumer={CONSUMER} configured={vaultReady} suggestedKind="api_key" required={form.backend !== "searxng"} />
            {/if}
            {#if secretError}<p class="form-error" role="alert">{secretError}</p>{/if}
            <div><button class="btn ghost sm" type="button" onclick={() => void navigateSafely("system", "vault")}><Icon name="lock" size={14} />{t("srch.vaultLink")}</button></div>
          {/if}
        </div>
      {/if}
      {#if usesBackend && form.backend === "searxng"}
        <div class="settings">
          <Setting title={t("srch.private")} description={t("srch.privateDesc")}>
            <Switch checked={form.allowPrivateNetwork} disabled={busy} label={t("srch.private")} onchange={(v) => { if (form) form.allowPrivateNetwork = v; }} />
          </Setting>
        </div>
      {/if}
      <div class="card-footer">
        <span class="grow"></span>
        <button class="btn" type="button" disabled={busy || !dirty} onclick={() => { if (saved) apply(saved, savedPolicies); }}>{t("common.revert")}</button>
        <button class="btn primary" type="submit" disabled={busy || detecting || !dirty || blocked}>{busy ? t("common.saving") : t("common.save")}</button>
      </div>
    </form>
  {:else}
    <div class="card card-body"><div class="skeleton"><span></span><span></span></div></div>
  {/if}
</Section>

<Section title={t("srch.test")} description={t("srch.testDesc")}>
  <form class="card card-body form" onsubmit={runTest}>
    <Field label={t("srch.query")} group>
      <div class="search-row">
        <input class="input" type="search" bind:value={query} placeholder={t("srch.queryPlaceholder")} maxlength={QUERY_MAX} autocomplete="off" aria-label={t("srch.query")} />
        <button class="btn primary" type="submit" disabled={testing || busy || !saved ||  !query.trim() || unavailable}>
          <span class:spin={testing}><Icon name={testing ? "loader" : "search"} size={14} /></span>{testing ? t("srch.running") : t("srch.run")}
        </button>
      </div>
    </Field>
  </form>
  {#if test.s === "blocked"}<Notice tone="warn">{t("srch.testUnsaved")}</Notice>{/if}
  {#if test.s === "failed"}<Notice tone="danger"><span>{test.message}</span></Notice>{/if}
  {#if result}
    {#if result.ok}
      <div class="card search-result" aria-live="polite">
        <div class="card-band"><span>{t("srch.resultHead", { source: searchProviderLabel(result.source), n: result.results.length, latency: ms(Math.max(1, result.latencyMs)) })}</span></div>
        {#if result.answer}
          <div class="card-body stack">
            <span class="form-section-title">{t("srch.answer")}</span>
            <div class="list-text">{result.answer}</div>
          </div>
        {/if}
        {#if result.results.length}
          <div class="list">
            {#each result.results as hit, index (index)}
              <div class="list-item">
                <div class="list-body">
                  <span class="cell-title"><span class="break-anywhere">{hit.title}</span></span>
                  <span class="mono fg-2 break-anywhere">{hit.url}</span>
                  {#if hit.snippet}<div class="list-text clamp-3" title={hit.snippet}>{hit.snippet}</div>{/if}
                  {#if hit.publishedAt}<div class="list-meta"><span>{t("srch.published", { when: hit.publishedAt })}</span></div>{/if}
                </div>
              </div>
            {/each}
          </div>
        {:else}
          <Empty icon="search" title={t("srch.noResults")} />
        {/if}
      </div>
    {:else}
      <Notice tone="danger">
        <strong>{t("srch.testFailed", { latency: ms(Math.max(1, result.latencyMs)) })}</strong>
        <span class="mono break-anywhere">{result.error}</span>
        {#if result.status}<span>{t("srch.httpStatus", { status: result.status })}</span>{/if}
      </Notice>
    {/if}
  {/if}
</Section>

<style>
  .search-row { display: flex; flex-wrap: wrap; gap: 8px; }
  .search-row > .input { flex: 1 1 240px; min-width: 0; }
  .search-row > .btn { flex-shrink: 0; }
  .search-result .card-body + .list { border-top: var(--hairline) solid var(--border); }
  /* Rows that name only a provider are lower than rows with a description. */
  .native-rows :global(.setting) { min-height: 56px; padding-block: 12px; }
  .native-rows[aria-busy="true"] { opacity: 0.7; pointer-events: none; }
  .detect { flex-wrap: nowrap; gap: 16px; color: var(--fg); }
  .detect > .btn { flex-shrink: 0; }
  .detect-answer { white-space: pre-wrap; overflow-wrap: anywhere; }
  @media (max-width: 560px) { .detect { flex-wrap: wrap; } }
</style>
