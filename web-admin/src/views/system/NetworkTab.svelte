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
  import { t } from "../../lib/i18n.svelte";
  import type { ProxyMode, ProxyRouting, ProxyStatus, RuntimeSettingsValues } from "../../lib/types";
  import { markUnsaved, navigateSafely, toast } from "../../lib/ui.svelte";
  import { PROXY_MODES, proxyModeLabel } from "../labels";

  type Direct = RuntimeSettingsValues["webDirectAccess"];
  type Domain = "webAndPlugins" | "llm" | "channelsDefault";
  const DOMAINS: Domain[] = ["webAndPlugins", "llm", "channelsDefault"];
  const domainLabel = (d: Domain) => t(d === "webAndPlugins" ? "net.route.webAndPlugins" : d === "llm" ? "net.route.llm" : "net.route.channelsDefault");
  const domainHint = (d: Domain) => t(d === "webAndPlugins" ? "net.route.webAndPlugins.hint" : d === "llm" ? "net.route.llm.hint" : "net.route.channelsDefault.hint");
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

  function apply(values: RuntimeSettingsValues) {
    saved = values;
    proxy = values.webProxy ?? "";
    direct = values.webDirectAccess;
    routing = { ...values.proxyRouting, providers: { ...values.proxyRouting.providers } };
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

  const directOptions = $derived<Array<{ value: Direct; label: string; hint: string }>>([
    { value: "owner", label: t("net.direct.owner"), hint: t("net.direct.owner.hint") },
    { value: "all", label: t("net.direct.all"), hint: t("net.direct.all.hint") },
    { value: "none", label: t("net.direct.none"), hint: t("net.direct.none.hint") },
  ]);
  const modeOptions = $derived(PROXY_MODES.map((value) => ({ value, label: proxyModeLabel(value) })));

  const proxyChanged = $derived(!!saved && (proxy.trim() || null) !== saved.webProxy);
  /** The address was edited but still holds the masked password: saving it would store "***" as the password. */
  const maskedPassword = $derived(proxyChanged && MASKED_PASSWORD.test(proxy.trim()));
  const routingChanged = $derived(!!saved && !!routing && DOMAINS.some((d) => routing![d] !== saved!.proxyRouting[d]));
  const dirty = $derived(!!saved && (proxyChanged || direct !== saved.webDirectAccess || routingChanged));
  const providerOverrides = $derived(Object.keys(routing?.providers ?? {}).length);

  $effect(() => {
    markUnsaved("system-network", dirty);
    return () => markUnsaved("system-network", false);
  });

  function setDomain(domain: Domain, mode: ProxyMode) {
    if (routing) routing[domain] = mode;
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!saved || !routing || busy || !dirty || maskedPassword) return;
    // Only what changed. The proxy is sent only when the operator edited it, so the masked form never travels back.
    const patch: Partial<RuntimeSettingsValues> = {};
    if (proxyChanged) patch.webProxy = proxy.trim() || null;
    if (direct !== saved.webDirectAccess) patch.webDirectAccess = direct;
    // Per-provider overrides are edited under Models; they go back as the service last sent them.
    if (routingChanged) {
      patch.proxyRouting = { webAndPlugins: routing.webAndPlugins, llm: routing.llm, channelsDefault: routing.channelsDefault, providers: { ...saved.proxyRouting.providers } };
    }
    busy = true;
    error = "";
    try {
      const data = await api<{ settings: RuntimeSettingsValues }>("settings", "PUT", patch);
      apply(data.settings);
      toast(t("net.saved"));
      void check();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Section title={t("net.status")} description={t("net.statusDesc")}>
  {#snippet actions()}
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
            <span class="fg-3">{kindLabel(status.kind)}</span>
          {/if}
        </dd>
        {#if status.endpoint}<dt>{t("net.endpoint")}</dt><dd class="mono">{status.endpoint}</dd>{/if}
        <!-- Demoted: only useful to see that a save was applied (the number goes up). -->
        <dt>{t("net.generation")}</dt><dd class="mono fg-3">{status.generation}</dd>
      </dl>
    </div>
  {:else if !statusError}
    <div class="card card-body"><div class="skeleton"><span></span></div></div>
  {/if}
</Section>

<Section title={t("net.title")} description={t("net.desc")}>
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
            {/snippet}
            <Segmented label={domainLabel(domain)} options={modeOptions} value={routing[domain]} onchange={(mode) => setDomain(domain, mode)} />
          </Setting>
        {/each}
      </div>
      <div class="card-footer">
        {#if providerOverrides}
          <button class="btn ghost sm" type="button" onclick={() => void navigateSafely("models")}>{t("net.perProvider", { n: providerOverrides })}</button>
        {:else if !proxy.trim()}
          <span class="fg-3">{t("net.noProxy")}</span>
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
