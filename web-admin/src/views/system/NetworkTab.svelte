<script lang="ts">
  import Badge from "../../components/Badge.svelte";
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
  import { toast } from "../../lib/ui.svelte";
  import { PROXY_MODES, proxyModeLabel } from "../labels";

  type Direct = RuntimeSettingsValues["webDirectAccess"];
  type Domain = "webAndPlugins" | "llm" | "channelsDefault";
  const DOMAINS: Domain[] = ["webAndPlugins", "llm", "channelsDefault"];
  const domainLabel = (d: Domain) => t(d === "webAndPlugins" ? "net.route.webAndPlugins" : d === "llm" ? "net.route.llm" : "net.route.channelsDefault");
  const domainHint = (d: Domain) => t(d === "webAndPlugins" ? "net.route.webAndPlugins.hint" : d === "llm" ? "net.route.llm.hint" : "net.route.channelsDefault.hint");

  let saved = $state<RuntimeSettingsValues | null>(null);
  let proxy = $state("");
  let direct = $state<Direct>("owner");
  let routing = $state<ProxyRouting | null>(null);
  let status = $state<ProxyStatus | null>(null);
  let checking = $state(false);
  let error = $state("");
  let busy = $state(false);

  function apply(values: RuntimeSettingsValues) {
    saved = values;
    proxy = values.webProxy ?? "";
    direct = values.webDirectAccess;
    routing = { ...values.proxyRouting, providers: { ...values.proxyRouting.providers } };
  }

  async function check() {
    checking = true;
    try {
      status = (await api<{ proxy: ProxyStatus }>("proxy/status")).proxy;
    } catch (err) {
      error = errorText(err);
    } finally {
      checking = false;
    }
  }

  api<{ settings: RuntimeSettingsValues }>("settings")
    .then((data) => apply(data.settings))
    .catch((err) => { error = errorText(err); });
  void check();

  const directOptions = $derived<Array<{ value: Direct; label: string; hint: string }>>([
    { value: "owner", label: t("net.direct.owner"), hint: t("net.direct.owner.hint") },
    { value: "all", label: t("net.direct.all"), hint: t("net.direct.all.hint") },
    { value: "none", label: t("net.direct.none"), hint: t("net.direct.none.hint") },
  ]);
  const modeOptions = $derived(PROXY_MODES.map((value) => ({ value, label: proxyModeLabel(value) })));

  const dirty = $derived(!!saved && !!routing && (
    (proxy.trim() || null) !== saved.webProxy || direct !== saved.webDirectAccess ||
    DOMAINS.some((d) => routing![d] !== saved!.proxyRouting[d])
  ));
  const providerOverrides = $derived(Object.keys(routing?.providers ?? {}).length);

  function setDomain(domain: Domain, mode: ProxyMode) {
    if (routing) routing[domain] = mode;
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!routing || busy) return;
    busy = true;
    error = "";
    try {
      const data = await api<{ settings: RuntimeSettingsValues }>("settings", "PUT", {
        webProxy: proxy.trim() || null, webDirectAccess: direct, proxyRouting: routing,
      });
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
    <button class="btn sm" type="button" disabled={checking} onclick={check}><span class:spin={checking}><Icon name="refresh" size={14} /></span>{t("net.check")}</button>
  {/snippet}
  {#if status}
    {#if status.broken}<Notice tone="danger"><span><strong>{t("net.broken")}。</strong>{status.error ?? ""} {t("net.brokenHint")}</span></Notice>{/if}
    <div class="card">
      <dl class="kv">
        <dt>{t("common.status")}</dt>
        <dd>
          {#if status.kind === "none"}<Badge dot>{t("net.kind.none")}</Badge>
          {:else if status.broken}<Badge tone="danger" dot>{t("net.broken")}</Badge>
          {:else}<Badge tone="ok" dot>{t("net.healthy")}</Badge>{/if}
          <span class="fg-3">{t(status.kind === "socks5" ? "net.kind.socks5" : status.kind === "socks5h" ? "net.kind.socks5h" : status.kind === "http" ? "net.kind.http" : "net.kind.none")}</span>
        </dd>
        {#if status.endpoint}<dt>{t("net.endpoint")}</dt><dd class="mono">{status.endpoint}</dd>{/if}
        <dt>{t("net.generation")}</dt><dd class="mono">{status.generation}</dd>
      </dl>
    </div>
  {/if}
</Section>

<Section title={t("net.title")} description={t("net.desc")}>
  {#if error}<Notice tone="danger">{error}</Notice>{/if}
  {#if routing}
    <form class="card" onsubmit={save}>
      <div class="card-body form">
        <div class="form-grid">
          <Field label={t("net.proxy")} optional span hint={t("net.proxyHint")}>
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
            <Segmented label={domainLabel(domain)} options={modeOptions} value={routing[domain]} onchange={(mode) => setDomain(domain, mode)} />
          </Setting>
        {/each}
      </div>
      <div class="card-footer">
        <span class="fg-3">{providerOverrides ? t("net.perProvider", { n: providerOverrides }) : proxy.trim() ? "" : t("net.noProxy")}</span>
        <span class="grow"></span>
        <button class="btn" type="button" disabled={busy || !dirty} onclick={() => saved && apply(saved)}>{t("common.reset")}</button>
        <button class="btn primary" type="submit" disabled={busy || !dirty}>{busy ? t("common.saving") : t("common.save")}</button>
      </div>
    </form>
  {:else if !error}
    <div class="card card-body"><div class="skeleton"><span></span><span></span></div></div>
  {/if}
</Section>
