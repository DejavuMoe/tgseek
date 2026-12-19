<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Icon from "../../components/Icon.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { EndpointProbeReport, EndpointView, Provider } from "../../lib/types";
  import {
    applicableEndpoints, endpointPin, endpointPinValue, endpointProbeProblem, endpointSource, endpointState, PANEL_ENDPOINTS, resetPinsPatch,
    type EndpointPin, type PanelEndpoint,
  } from "./capabilities";

  /**
   * A provider's sub-endpoints (v0.6.25): what applies to each now, a manual answer for it, and the probe that
   * asks the provider which routes exist. Everything here is saved at once, like the provider's own switch.
   * Only the sub-endpoints of the provider's protocol are listed (v0.6.27): no Interactions on an OpenAI gateway, no
   * Responses or Decisions on Gemini. The pin (Auto / On / Off) is the operator's own answer, apart from what applies.
   */
  let { provider, onchange }: {
    provider: Provider;
    /** The stored and the effective answers after a manual change or a probe. */
    onchange: (view: EndpointView) => void;
  } = $props();

  const pinOf = (key: PanelEndpoint) => endpointPin(provider.endpointCaps, key);
  const rows = $derived(PANEL_ENDPOINTS.filter((item) => applicableEndpoints(provider).includes(item.key)));
  /** Some answer is pinned: one button hands them all back to the service. */
  const resetPatch = $derived(resetPinsPatch(provider.endpointCaps));
  const pins = $derived<Array<{ value: EndpointPin; label: string }>>([
    { value: "auto", label: t("ep.pin.auto") }, { value: "on", label: t("ep.pin.on") }, { value: "off", label: t("ep.pin.off") },
  ]);

  /** The endpoint whose manual answer is being saved. */
  let saving = $state<PanelEndpoint | "all" | "">("");
  let probing = $state(false);
  /** What the last probe left undecided, by endpoint; null until a probe has answered. */
  let undecided = $state<Partial<Record<PanelEndpoint, string>> | null>(null);
  /** A save or a whole probe that failed. */
  let failure = $state("");
  const undecidedCount = $derived(undecided ? rows.filter((item) => undecided![item.key]).length : 0);

  /** The reason in the console's language. Only a status code is taken from the service's sentence. */
  function reasonText(reason: string): string {
    const problem = endpointProbeProblem(reason);
    switch (problem.kind) {
      case "auth": return t("ep.err.auth", { status: problem.status });
      case "http": return t("ep.err.http", { status: problem.status });
      case "network": return t("ep.err.network");
      case "aborted": return t("ep.err.aborted");
      default: return t("ep.err.unknown");
    }
  }

  async function pin(key: PanelEndpoint, choice: EndpointPin) {
    if (saving || probing || choice === pinOf(key)) return;
    saving = key;
    failure = "";
    try {
      // Only this answer goes back: the service keeps the others, the key and the address as they are.
      const saved = await api<Provider>("providers/" + enc(provider.id), "PUT", { endpointCaps: { [key]: endpointPinValue(choice) } });
      // A reason from the last probe no longer describes an answer the operator has just set.
      if (undecided?.[key]) {
        const rest = { ...undecided };
        delete rest[key];
        undecided = rest;
      }
      onchange(viewOf(saved));
    } catch (err) {
      failure = errorText(err);
    } finally {
      saving = "";
    }
  }

  /**
   * The endpoint fields of an answer, under the names the service uses now; an older service's probe answer named
   * the pins `caps` and what applies `effective`. A field the answer leaves out is not taken from it.
   */
  function viewOf(answer: EndpointView & { caps?: EndpointView["endpointCaps"]; effective?: EndpointView["effectiveEndpointCaps"] }): EndpointView {
    const view: EndpointView = {
      endpointCaps: answer.endpointCaps ?? answer.caps ?? {},
      effectiveEndpointCaps: answer.effectiveEndpointCaps ?? answer.effective ?? {},
    };
    if (answer.detectedEndpointCaps) view.detectedEndpointCaps = answer.detectedEndpointCaps;
    if (answer.applicableEndpointCaps) view.applicableEndpointCaps = answer.applicableEndpointCaps;
    if (answer.probeableEndpointCaps) view.probeableEndpointCaps = answer.probeableEndpointCaps;
    return view;
  }

  /** Every pinned answer back to Auto in one save: null for each pinned key, nothing else. */
  async function resetPins() {
    const patch = resetPatch;
    if (!patch || saving || probing) return;
    saving = "all";
    failure = "";
    try {
      const saved = await api<Provider>("providers/" + enc(provider.id), "PUT", patch);
      onchange(viewOf(saved));
    } catch (err) {
      failure = errorText(err);
    } finally {
      saving = "";
    }
  }

  async function probe() {
    if (saving || probing) return;
    probing = true;
    failure = "";
    undecided = null;
    try {
      const report = await api<EndpointProbeReport>("providers/" + enc(provider.id) + "/probe-endpoints", "POST");
      undecided = report.errors ?? {};
      // Pins stay as they were (Auto stays Auto); what the probe saw shows at once, marked as detected.
      onchange(viewOf(report));
    } catch (err) {
      failure = errorText(err);
    } finally {
      probing = false;
    }
  }
</script>

<div class="ep" role="group" aria-label={t("ep.title", { id: provider.id })}>
  <div class="ep-head">
    <span class="field-hint">{t("ep.hint")}</span>
    <div class="ep-actions">
      {#if resetPatch}
        <button class="btn ghost sm" type="button" disabled={probing || saving !== ""} title={t("ep.resetTip")} onclick={resetPins}>{t("ep.reset")}</button>
      {/if}
      <button class="btn sm" type="button" disabled={probing || saving !== ""} onclick={probe}>
        {#if probing}<span class="spin"><Icon name="loader" size={14} /></span>{t("ep.probing")}{:else}<Icon name="radio" size={14} />{t("ep.probe")}{/if}
      </button>
    </div>
  </div>
  <ul class="ep-grid">
    {#each rows as item (item.key)}
      {@const state = endpointState(provider.effectiveEndpointCaps, item.key)}
      {@const source = endpointSource(provider, item.key)}
      {@const reason = undecided?.[item.key]}
      <li class="ep-cell" data-endpoint={item.key} data-state={state} data-source={source}>
        <span class="ep-name">{t(item.name)}</span>
        {#if state === "on"}<Badge tone="ok" dot>{t("ep.state.on")}</Badge>
        {:else if state === "off"}<Badge dot>{t("ep.state.off")}</Badge>
        {:else}<Badge outline title={t("ep.state.autoTip")}>{t("ep.state.auto")}</Badge>{/if}
        {#if source === "detected"}<span class="fg-2 ep-source" title={t("ep.source.detectedTip")}>{t("ep.source.detected")}</span>{/if}
        <Segmented label={t("ep.pin", { name: t(item.name) })} options={pins} value={pinOf(item.key)} disabled={probing || saving !== ""} onchange={(choice) => pin(item.key, choice)} />
        {#if reason}<span class="cell-error ep-reason">{reasonText(reason)}</span>{/if}
      </li>
    {/each}
  </ul>
  {#if failure}
    <span class="field-error" role="alert">{failure}</span>
  {:else if undecided}
    <span class="field-hint" role="status">{undecidedCount ? t("ep.doneSome", { n: undecidedCount }) : t("ep.done")}</span>
  {/if}
</div>

<style>
  .ep { display: grid; gap: 10px; min-width: 0; }
  /* The explanation and the probe: side by side, the button under the text where they do not fit. */
  .ep-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; min-width: 0; }
  .ep-head > .field-hint { flex: 1 1 320px; min-width: 0; }
  .ep-actions { display: flex; flex-wrap: wrap; gap: 8px; }
  .ep-source { font-size: var(--text-sm); }
  .ep-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 320px), 1fr)); gap: 6px 32px; margin: 0; padding: 0; list-style: none; }
  /* Name, what applies now, the manual answer. Where the three do not fit one line the answer wraps under the name. */
  .ep-cell { display: flex; flex-wrap: wrap; align-items: center; align-content: flex-start; gap: 4px 8px; min-width: 0; min-height: var(--h-sm); }
  .ep-name { flex: 1 1 auto; min-width: 0; font-weight: 500; overflow-wrap: anywhere; }
  .ep-cell :global(.segmented) { align-self: center; flex-shrink: 0; }
  .ep-reason { flex: 1 1 100%; max-width: none; }
</style>
