<script lang="ts">
  import Badge from "../components/Badge.svelte";
  import Empty from "../components/Empty.svelte";
  import Icon from "../components/Icon.svelte";
  import Notice from "../components/Notice.svelte";
  import PageHeader from "../components/PageHeader.svelte";
  import Section from "../components/Section.svelte";
  import Switch from "../components/Switch.svelte";
  import { api, enc, errorText } from "../lib/api";
  import { compact, ms, relative } from "../lib/format";
  import { t } from "../lib/i18n.svelte";
  import type { Overview, Preset, Protocol, Provider, ProviderModel, ProxyRouting, Slot, SlotName } from "../lib/types";
  import { confirmAction, toast } from "../lib/ui.svelte";
  import { isMultimodalSlot, MULTIMODAL_SLOT_ORDER, proxyModeLabel, slotHint, slotLabel, SLOT_ORDER } from "./labels";
  import ModelDrawer from "./models/ModelDrawer.svelte";
  import ProviderDrawer from "./models/ProviderDrawer.svelte";
  import FallbackDrawer from "./models/FallbackDrawer.svelte";
  import SlotDrawer from "./models/SlotDrawer.svelte";
  import UpstreamPicker from "./models/UpstreamPicker.svelte";

  let providers = $state<Provider[]>([]);
  let slots = $state<Slot[]>([]);
  let presets = $state<Preset[]>([]);
  let goUrls = $state<Record<Protocol, string>>({} as Record<Protocol, string>);
  let routing = $state<ProxyRouting | null>(null);
  let overview = $state<Overview | null>(null);
  let loaded = $state(false);
  let error = $state("");
  let now = $state(Date.now());

  type ProbeStep = { name: string; ok: boolean; latencyMs: number; detail?: string };
  type TestState = { busy: boolean; ok?: boolean; latency?: number; steps?: ProbeStep[]; detail?: string };
  let tests = $state<Record<string, TestState>>({});

  let slotEdit = $state<SlotName | null>(null);
  let providerEdit = $state<{ provider: Provider | null } | null>(null);
  let modelEdit = $state<{ provider: Provider; model: ProviderModel | null } | null>(null);
  let picker = $state<Provider | null>(null);
  let fallbackEdit = $state(false);
  let polling = $state(false);

  async function load() {
    try {
      const [p, pre, s, o] = await Promise.all([
        api<{ providers: Provider[]; slots: Slot[] }>("providers"),
        presets.length ? Promise.resolve(null) : api<{ presets: Preset[]; opencodeGoBaseUrls: Record<Protocol, string> }>("presets"),
        api<{ settings: { proxyRouting: ProxyRouting } }>("settings").catch(() => null),
        api<Overview>("overview").catch(() => null),
      ]);
      providers = p.providers;
      slots = p.slots;
      if (pre) { presets = pre.presets; goUrls = pre.opencodeGoBaseUrls; }
      routing = s?.settings.proxyRouting ?? null;
      overview = o;
      now = Date.now();
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  void load();

  const slotRows = $derived([...SLOT_ORDER, ...MULTIMODAL_SLOT_ORDER].map((name) => ({ name, slot: slots.find((s) => s.slot === name) ?? null })));
  const byModel = $derived([...(overview?.usage7d.byModel ?? [])].sort((a, b) => b.calls - a.calls).slice(0, 8));
  const cooling = $derived((overview?.cooldowns ?? []).filter((c) => c.until > now));
  const stepName = (name: string) => (name === "basic_inference" ? t("probe.step.basic_inference") : name === "tool_calling" ? t("probe.step.tool_calling") : name);
  const routeOf = (provider: Provider) => routing?.providers[provider.id] ?? "inherit";

  /** Two-step probe: basic inference, then tool calling. */
  async function runTest(key: string, providerId: string, modelId: string, slot?: SlotName) {
    tests[key] = { busy: true };
    try {
      if (slot && isMultimodalSlot(slot)) {
        const result = await api<{ ok: boolean; latencyMs: number }>("llm/slots/" + enc(slot) + "/test", "POST");
        tests[key] = { busy: false, ok: result.ok, latency: result.latencyMs };
        return;
      }
      const report = await api<{ ok: boolean; steps: ProbeStep[] }>("providers/" + enc(providerId) + "/test", "POST", { modelId });
      const failed = report.steps.find((s) => !s.ok);
      tests[key] = { busy: false, ok: report.ok, steps: report.steps, latency: report.steps.reduce((sum, s) => sum + (s.latencyMs || 0), 0), detail: failed ? (failed.detail ?? stepName(failed.name)) : undefined };
    } catch (err) {
      tests[key] = { busy: false, ok: false, detail: errorText(err) };
    }
  }

  async function toggleProvider(provider: Provider, enabled: boolean) {
    try {
      await api("providers", "POST", { id: provider.id, protocol: provider.protocol, baseUrl: provider.baseUrl, enabled });
      provider.enabled = enabled;
      toast(t(enabled ? "providers.enabledToast" : "providers.disabledToast", { id: provider.id }));
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }

  async function deleteProvider(provider: Provider) {
    if (!(await confirmAction({ title: t("providers.deleteTitle", { id: provider.id }), body: t("providers.deleteBody", { n: provider.models.length }), confirmLabel: t("providers.deleteConfirm"), danger: true }))) return;
    try {
      await api("providers/" + enc(provider.id), "DELETE");
      toast(t("providers.deleted", { id: provider.id }));
      void load();
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }

  async function deleteModel(provider: Provider, model: ProviderModel) {
    if (!(await confirmAction({ title: t("catalog.removeTitle", { id: model.modelId }), body: t("catalog.removeBody"), confirmLabel: t("catalog.removeConfirm"), danger: true }))) return;
    try {
      await api("providers/" + enc(provider.id) + "/models", "DELETE", { modelId: model.modelId });
      toast(t("catalog.removed", { id: model.modelId }));
      void load();
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }

  /** Discovery probes models one by one, so the request returns at once and the console polls until it finishes. */
  async function refreshFallback() {
    try {
      await api("llm/fallback/refresh", "POST", {});
      toast(t("fb.refreshStarted"));
      if (polling) return;
      polling = true;
      for (let i = 0; i < 40; i++) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        const o = await api<Overview>("overview").catch(() => null);
        if (o) overview = o;
        if (o && !o.fallback?.refreshing) break;
      }
      polling = false;
      void load();
    } catch (err) {
      polling = false;
      toast(errorText(err), "danger");
    }
  }

  async function clearCooldowns() {
    try {
      await api("llm/cooldowns/clear", "POST", {});
      toast(t("fb.cooldownCleared"));
      void load();
    } catch (err) {
      toast(errorText(err), "danger");
    }
  }

  const closeAndReload = (close: () => void) => () => { close(); void load(); };
</script>

{#snippet testResult(key: string)}
  {@const r = tests[key]}
  {#if r?.busy}
    <Badge><span class="spin"><Icon name="loader" size={12} /></span>{t("probe.running")}</Badge>
  {:else if r?.ok}
    <Badge tone="ok" dot title={(r.steps ?? []).map((s) => t("probe.stepLine", { name: stepName(s.name), state: t("probe.ok") })).join(" · ")}>{t("probe.pass", { ms: ms(r.latency) })}</Badge>
  {:else if r}
    <Badge tone="danger" dot title={r.detail}>{t("probe.fail")}</Badge>
  {/if}
{/snippet}

{#snippet testError(key: string)}
  {@const r = tests[key]}
  {#if r && !r.busy && !r.ok && r.detail}<span class="cell-error clamp-3" title={r.detail}>{r.detail}</span>{/if}
{/snippet}

<PageHeader title={t("models.title")} description={t("models.desc")}>
  {#snippet actions()}
    <button class="btn primary" type="button" onclick={() => (providerEdit = { provider: null })}><Icon name="plus" size={15} />{t("models.addProvider")}</button>
  {/snippet}
</PageHeader>

{#if error}<Notice tone="danger">{error}</Notice>{/if}

{#if !loaded}
  <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
{:else}
  <Section title={t("slots.title")} description={t("slots.desc")}>
    <div class="card table-scroll">
      <table class="table">
        <thead><tr><th>{t("slots.col.slot")}</th><th>{t("slots.col.model")}</th><th class="cell-nowrap">{t("slots.col.params")}</th><th class="cell-actions">{t("common.actions")}</th></tr></thead>
        <tbody>
          {#each slotRows as row (row.name)}
            {@const s = row.slot}
            {@const multimodal = isMultimodalSlot(row.name)}
            <tr>
              <td class="cell-nowrap"><div class="cell"><span class="cell-title">{slotLabel(row.name)}</span><span class="cell-sub">{slotHint(row.name)}</span></div></td>
              {#if s}
                <td class="cell-primary">
                  <div class="cell">
                    <span class="model-name"><span class="provider">{s.providerId}</span><span class="cell-title">{s.modelId}</span></span>
                    <span class="cell-sub"><span class="mono">{s.effectiveProtocol || "—"}</span>{#if !multimodal}{s.supportsVision ? t("slots.vision") : t("slots.textOnly")}{/if}</span>
                    {@render testError("slot:" + row.name)}
                  </div>
                </td>
                <td class="cell-nowrap">
                  <div class="cell">
                    {#if !multimodal || row.name === "stt"}
                      <span class="tnum">{t("slots.temp", { v: s.temperature })}</span>
                      <span class="cell-sub tnum">{t("slots.limits", { tokens: compact(s.maxTokens), timeout: ms(s.timeoutMs) })}</span>
                    {:else}
                      <span class="tnum">{t("slots.timeout", { timeout: ms(s.timeoutMs) })}</span>
                    {/if}
                  </div>
                </td>
                <td class="cell-actions">
                  <div class="row-actions">
                    {@render testResult("slot:" + row.name)}
                    <button class="btn ghost" type="button" disabled={tests["slot:" + row.name]?.busy} onclick={() => runTest("slot:" + row.name, s.providerId, s.modelId, row.name)}>{t("probe.test")}</button>
                    <button class="btn ghost" type="button" disabled={tests["slot:" + row.name]?.busy} onclick={() => (slotEdit = row.name)}>{t("slots.change")}</button>
                  </div>
                </td>
              {:else}
                <td colspan="2"><span class="fg-3">{t("slots.unassigned")}</span></td>
                <td class="cell-actions"><div class="row-actions"><button class="btn sm" type="button" onclick={() => (slotEdit = row.name)}>{t("slots.assign")}</button></div></td>
              {/if}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </Section>

  <div class="two-col">
    <Section title={t("fb.title")} description={t("fb.desc")}>
      {#snippet actions()}
        {#if cooling.length > 0}<button class="btn sm" type="button" onclick={clearCooldowns}>{t("fb.clearCooldown")}</button>{/if}
        {#if overview?.fallback?.mode === "auto"}<button class="btn sm" type="button" disabled={overview.fallback.refreshing || polling} onclick={refreshFallback}><Icon name="refresh" size={13} />{t("fb.refresh")}</button>{/if}
        <button class="btn sm" type="button" onclick={() => (fallbackEdit = true)}>{t("fb.configure")}</button>
      {/snippet}
      <div class="card">
        <dl class="kv">
          <dt>{t("fb.mode")}</dt>
          <dd>{#if overview?.fallback}<Badge tone={overview.fallback.mode === "off" ? "neutral" : "accent"}>{t(overview.fallback.mode === "auto" ? "fb.auto" : overview.fallback.mode === "manual" ? "fb.manual" : "fb.off")}</Badge>{:else}<Badge>{t("fb.disabled")}</Badge>{/if}</dd>
          <dt>{t("fb.current")}</dt>
          <dd>{#if overview?.fallback?.modelId}<span class="dot ok"></span><span class="model-name"><span class="provider">{overview.fallback.providerId}</span><span class="break-anywhere">{overview.fallback.modelId}</span></span>{:else}<span class="fg-3">{t("fb.none")}</span>{/if}</dd>
          <dt>{t("fb.backups")}</dt>
          <dd>{#each overview?.fallback?.backups ?? [] as backup (backup.providerId + backup.modelId)}<Badge mono outline title={backup.providerId + "/" + backup.modelId}>{backup.providerId}/{backup.modelId}</Badge>{:else}<span class="fg-3">—</span>{/each}</dd>
          <dt>{t("fb.cooldowns")}</dt>
          <dd>{#each cooling as item (item.target)}<Badge tone="warn" title={t("fb.cooldownLeft", { when: relative(item.until, now) })}>{item.target}</Badge>{:else}<span class="fg-3">{t("fb.noCooldowns")}</span>{/each}</dd>
        </dl>
        {#if overview?.fallback?.checkedAt}<div class="card-footer fg-3">{t("fb.checkedAt", { when: relative(overview.fallback.checkedAt, now) })}</div>{/if}
      </div>
    </Section>

    <Section title={t("usage.title")} description={t("usage.desc")}>
      <div class="card table-scroll">
        <table class="table">
          <thead><tr><th>{t("usage.col.model")}</th><th class="num">{t("usage.col.calls")}</th><th class="num">{t("usage.col.fail")}</th><th class="num">{t("usage.col.in")}/{t("usage.col.out")}</th><th class="num">{t("usage.col.latency")}</th></tr></thead>
          <tbody>
            {#each byModel as row (row.providerId + "/" + row.modelId)}
              <tr>
                <td><span class="model-name"><span class="provider">{row.providerId}</span><span class="cell-title">{row.modelId}</span></span></td>
                <td class="num">{compact(row.calls)}</td>
                <td class="num" class:danger-fg={row.failures > 0}>{row.failures || "—"}</td>
                <td class="num">{compact(row.inputTokens)} / {compact(row.outputTokens)}</td>
                <td class="num">{ms(row.calls ? row.latencyMs / row.calls : 0)}</td>
              </tr>
            {:else}
              <tr><td class="empty-cell" colspan="5"><Empty icon="chart" title={t("usage.empty")} /></td></tr>
            {/each}
          </tbody>
        </table>
      </div>
    </Section>
  </div>

  <Section title={t("providers.title")} description={t("providers.desc")}>
    {#each providers as provider (provider.id)}
      <div class="card">
        <div class="card-header">
          <div class="cell grow">
            <span class="cell-title">
              <span class="dot {provider.enabled ? 'ok' : 'off'}"></span>
              <span class="card-title break-anywhere">{provider.id}</span>
              <Badge mono>{provider.protocol}</Badge>
              {#if !provider.enabled}<Badge>{t("common.disabled")}</Badge>{/if}
              <Badge outline>{t("providers.network", { mode: proxyModeLabel(routeOf(provider)) })}</Badge>
            </span>
            <span class="cell-sub">
              <span class="mono truncate" title={provider.baseUrl}>{provider.baseUrl}</span>
              <span class="nowrap">{t("providers.key")} <span class="mono">{provider.apiKey}</span></span>
              {#if provider.headerNames.length}<span class="nowrap">{t("providers.extraHeaders", { n: provider.headerNames.length })}</span>{/if}
            </span>
          </div>
          <div class="row-actions">
            <Switch checked={provider.enabled} label={t("providers.enableLabel", { id: provider.id })} onchange={(v) => toggleProvider(provider, v)} />
            <button class="btn ghost" type="button" onclick={() => (providerEdit = { provider })}>{t("common.edit")}</button>
            <button class="btn ghost danger-fg" type="button" onclick={() => deleteProvider(provider)}>{t("common.delete")}</button>
          </div>
        </div>
        <div class="card-band">
          <span>{t("catalog.title")} <span class="tnum">{provider.models.length}</span></span>
          <div class="row-actions">
            <button class="btn ghost" type="button" onclick={() => (picker = provider)}><Icon name="download" size={14} />{t("catalog.fetch")}</button>
            <button class="btn ghost" type="button" onclick={() => (modelEdit = { provider, model: null })}><Icon name="plus" size={14} />{t("catalog.custom")}</button>
          </div>
        </div>
        {#if provider.models.length}
          <div class="table-scroll">
            <table class="table">
              <thead><tr><th>{t("catalog.col.model")}</th><th class="cell-nowrap">{t("catalog.col.protocol")}</th><th class="cell-nowrap">{t("catalog.col.cap")}</th><th class="cell-actions">{t("common.actions")}</th></tr></thead>
              <tbody>
                {#each provider.models as model (model.modelId)}
                  {@const key = "m:" + provider.id + "/" + model.modelId}
                  <tr>
                    <td class="cell-primary"><div class="cell"><span class="cell-title break-anywhere">{model.modelId}</span>{#if model.displayName}<span class="cell-sub">{model.displayName}</span>{/if}{@render testError(key)}</div></td>
                    <td class="cell-nowrap"><span class="mono fg-2">{model.effectiveProtocol}</span>{#if model.protocol}<span class="fg-3">{t("catalog.override")}</span>{/if}</td>
                    <td class="cell-nowrap fg-2">{model.effectiveVision ? t("slots.vision") : t("slots.textOnly")}</td>
                    <td class="cell-actions">
                      <div class="row-actions">
                        {@render testResult(key)}
                        <button class="btn ghost" type="button" disabled={tests[key]?.busy} onclick={() => runTest(key, provider.id, model.modelId)}>{t("probe.test")}</button>
                        <button class="btn ghost" type="button" onclick={() => (modelEdit = { provider, model })}>{t("common.edit")}</button>
                        <button class="btn ghost danger-fg" type="button" onclick={() => deleteModel(provider, model)}>{t("common.delete")}</button>
                      </div>
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {:else}
          <Empty title={t("catalog.empty")} hint={t("catalog.emptyHint")} />
        {/if}
      </div>
    {:else}
      <div class="card">
        <Empty icon="cpu" title={t("providers.empty")} hint={t("providers.emptyHint")}>
          {#snippet action()}<button class="btn primary" type="button" onclick={() => (providerEdit = { provider: null })}><Icon name="plus" size={15} />{t("models.addProvider")}</button>{/snippet}
        </Empty>
      </div>
    {/each}
  </Section>
{/if}

{#if fallbackEdit}
  <FallbackDrawer current={overview?.fallback ?? null} {providers} onclose={() => (fallbackEdit = false)} onsaved={closeAndReload(() => (fallbackEdit = false))} />
{/if}
{#if slotEdit}
  <SlotDrawer slot={slotEdit} current={slots.find((s) => s.slot === slotEdit) ?? null} {providers} onclose={() => (slotEdit = null)} onsaved={closeAndReload(() => {
    delete tests["slot:" + slotEdit];
    slotEdit = null;
  })} />
{/if}
{#if providerEdit}
  <ProviderDrawer provider={providerEdit.provider} {presets} {routing} onclose={() => (providerEdit = null)} onsaved={closeAndReload(() => (providerEdit = null))} />
{/if}
{#if modelEdit}
  <ModelDrawer provider={modelEdit.provider} model={modelEdit.model} {goUrls} onclose={() => (modelEdit = null)} onsaved={closeAndReload(() => (modelEdit = null))} />
{/if}
{#if picker}
  <UpstreamPicker provider={picker} onclose={() => { picker = null; void load(); }} />
{/if}
