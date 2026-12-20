<script lang="ts">
  import Badge from "../components/Badge.svelte";
  import Checkbox from "../components/Checkbox.svelte";
  import Empty from "../components/Empty.svelte";
  import Icon from "../components/Icon.svelte";
  import IdText from "../components/IdText.svelte";
  import ModelName from "../components/ModelName.svelte";
  import Notice from "../components/Notice.svelte";
  import PageHeader from "../components/PageHeader.svelte";
  import Section from "../components/Section.svelte";
  import Select from "../components/Select.svelte";
  import Switch from "../components/Switch.svelte";
  import Tabs from "../components/Tabs.svelte";
  import { untrack } from "svelte";
  import { api, ApiError, enc, errorText, peek } from "../lib/api";
  import { compact, datetimeFull, list, ms, percent, relative, splitModelKey, tokensShort } from "../lib/format";
  import { t } from "../lib/i18n.svelte";
  import { none, open as openOverlay, type Overlay } from "../lib/overlay";
  import { createPoller } from "../lib/poller";
  import { latest } from "../lib/request-guard";
  import type {
    BatchProbeResult, CatalogStatus, EndpointView, ModelBatchRemoval, ModelKind, ModelRef, Overview, PluginMediaKind, PluginMediaProviders, Preset, Protocol, Provider, ProviderModel,
    ProvidersResponse, ProxyRouting, RuntimeSettingsValues, Slot, SlotName, TextSlotName,
  } from "../lib/types";
  import { confirmAction, toast } from "../lib/ui.svelte";
  import {
    BASE_MODEL_KINDS, fitsSlot, ISOLATED_MODEL_KINDS, isEndpointSlot, isGenerationSlot, isMultimodalSlot, kindUncertain, MODEL_KINDS, modelKindBadge, modelKindLabel, OPTIONAL_TEXT_SLOTS,
    protocolLabel, proxyModeLabel, servesDecisions, servesGeneration, slotHint, slotLabel, slotModelKind, slotNameLabel, SLOT_ROWS, usageErrorClassLabel,
  } from "./labels";
  import { lastProbe, MODEL_TAGS, modelTags, modelTestMode, protocolOverride, type ModelTag } from "./models/capabilities";
  import EndpointPanel from "./models/EndpointPanel.svelte";
  import { mediaSettingsOf, type MediaSettings } from "./models/media";
  import MediaDrawer from "./models/MediaDrawer.svelte";
  import ModelDrawer from "./models/ModelDrawer.svelte";
  import ProviderDrawer from "./models/ProviderDrawer.svelte";
  import FallbackDrawer from "./models/FallbackDrawer.svelte";
  import SlotDrawer from "./models/SlotDrawer.svelte";
  import UpstreamPicker from "./models/UpstreamPicker.svelte";
  import { exclusive } from "../lib/inflight";
  import { SvelteSet } from "svelte/reactivity";

  let providers = $state<Provider[]>([]);
  let slots = $state<Slot[]>([]);
  /** Which slot answers each text slot right now; missing when the service does not say. */
  let serving = $state<NonNullable<ProvidersResponse["serving"]>>({});
  let presets = $state<Preset[]>([]);
  /** The kinds a model row can state on this service; an older one stores the first five. */
  let modelKinds = $state<readonly ModelKind[]>(BASE_MODEL_KINDS);
  let goUrls = $state<Record<Protocol, string>>({} as Record<Protocol, string>);
  let routing = $state<ProxyRouting | null>(null);
  /** What the settings answer carries for this page: the proxy routes, the plugins chosen for the media slots and the media settings. */
  type SettingsPart = { settings: Partial<RuntimeSettingsValues> & { proxyRouting: ProxyRouting; mediaPlugins?: MediaChoice } };
  type MediaChoice = Record<PluginMediaKind, string | null>;
  const NO_MEDIA_PLUGINS: PluginMediaProviders = { tts: [], stt: [], image: [] };
  /** Running plugins that registered a speech, transcription or image backend; empty when the service does not say. */
  let mediaProviders = $state<PluginMediaProviders>(NO_MEDIA_PLUGINS);
  /** The plugin chosen for each media slot (`mediaPlugins`); null until the settings arrived. */
  let mediaPlugins = $state<MediaChoice | null>(null);
  /** The media slot whose choice is being saved. */
  let mediaSaving = $state<PluginMediaKind | "">("");
  /** Video understanding and the media generation limits (v0.6.25), with the owners' exemption they follow; null until the settings arrived. */
  let media = $state<{ values: MediaSettings; ownersExempt: boolean } | null>(null);
  const mediaOf = (settings: Partial<RuntimeSettingsValues>) => ({ values: mediaSettingsOf(settings), ownersExempt: settings.budgetOwnersExempt ?? true });
  let overview = $state<Overview | null>(null);
  /** Set by the first successful load: until then a failure shows an error with a retry, not empty tables. */
  let loaded = $state(false);
  let error = $state("");
  /** The fallback card and the usage table come from the overview; they say so when it failed. */
  let overviewError = $state("");
  /** Refreshes on their way: a request that a newer one superseded still ends here, so the button never sticks. */
  let inflight = $state(0);
  const refreshing = $derived(inflight > 0);
  let loadedAt = $state(0);
  let now = $state(Date.now());
  /** Provider whose enable switch is being saved. */
  let toggling = $state("");
  /**
   * Every answer the page applies (the refresh, the discovery poll) goes through this guard (SM-24): only the
   * newest request applies its answer, so an older refresh can never put a finished probe back to "running".
   */
  const guard = latest();

  type ProbeStep = { name: string; ok: boolean; latencyMs: number; detail?: string };
  /** `gen` ties a running probe to the request that started it: saving a slot drops the probe of the old model. */
  type ProbeState =
    | { s: "running"; gen: number }
    | { s: "passed"; latency: number; steps?: ProbeStep[] }
    | { s: "failed"; detail: string };
  let probes = $state<Record<string, ProbeState>>({});
  let probeGen = 0;
  const running = (key: string) => probes[key]?.s === "running";

  /** What the page shows on top of itself: one value, so two drawers are never open together. */
  type Overlays = {
    slot: { slot: SlotName };
    provider: { provider: Provider | null };
    model: { provider: Provider; model: ProviderModel | null };
    upstream: { provider: Provider };
    fallback: { readonly _?: never };
    media: { readonly _?: never };
  };
  let overlay = $state<Overlay<Overlays>>(none);
  const closeOverlay = () => { overlay = none; };

  // Stale-while-revalidate: the last answers show at once (a revisit, a prefetch), the first refresh replaces them.
  {
    const p = peek<ProvidersResponse>("providers");
    const pre = peek<{ presets: Preset[]; opencodeGoBaseUrls: Record<Protocol, string> }>("presets");
    const s = peek<SettingsPart>("settings");
    const o = peek<Overview>("overview");
    if (p) {
      providers = p.data.providers; slots = p.data.slots; serving = p.data.serving ?? {};
      mediaProviders = p.data.pluginMediaProviders ?? NO_MEDIA_PLUGINS;
      modelKinds = p.data.modelKinds ?? BASE_MODEL_KINDS;
      if (pre) { presets = pre.data.presets; goUrls = pre.data.opencodeGoBaseUrls; }
      if (s) { routing = s.data.settings.proxyRouting; mediaPlugins = s.data.settings.mediaPlugins ?? null; media = mediaOf(s.data.settings); }
      if (o) overview = o.data;
      loaded = true;
      loadedAt = p.at;
    }
  }

  // The optional catalog endpoint is independent of the discovery poll and provider list.
  const catalogGuard = latest();
  let catalog = $state<CatalogStatus | null>(null);
  let catalogBusy = $state(false);

  async function requestCatalog(method: "GET" | "POST" | "DELETE") {
    if (catalogBusy) return;
    catalogBusy = method !== "GET";
    const ticket = catalogGuard.begin();
    try {
      if (method === "POST") {
        const status = await api<CatalogStatus & { added: number; updated: number }>("models/catalog/refresh", method, undefined, ticket.signal);
        if (!ticket.current()) return;
        catalog = status;
        toast(t("catalog.refreshed", { added: status.added, updated: status.updated }));
      } else {
        const status = await api<CatalogStatus>("models/catalog", method, undefined, ticket.signal);
        if (!ticket.current()) return;
        catalog = status;
        if (method === "GET") return;
        toast(t("catalog.restored"));
      }
      // Effective prices and capabilities on the provider rows may have changed.
      void load();
    } catch (err) {
      if (!ticket.current()) return;
      if (method === "GET" && err instanceof ApiError && err.status === 404) catalog = null;
      else toast(errorText(err), "danger");
    } finally {
      if (ticket.current()) catalogBusy = false;
    }
  }

  async function load() {
    void requestCatalog("GET");
    const ticket = guard.begin();
    inflight++;
    try {
      const [p, pre, s, o] = await Promise.allSettled([
        api<ProvidersResponse>("providers", "GET", undefined, ticket.signal),
        presets.length ? Promise.resolve(null) : api<{ presets: Preset[]; opencodeGoBaseUrls: Record<Protocol, string> }>("presets", "GET", undefined, ticket.signal),
        api<SettingsPart>("settings", "GET", undefined, ticket.signal),
        api<Overview>("overview", "GET", undefined, ticket.signal),
      ]);
      if (!ticket.current()) return;
      if (p.status === "rejected") {
        error = errorText(p.reason);
        return;
      }
      providers = p.value.providers;
      slots = p.value.slots;
      serving = p.value.serving ?? {};
      mediaProviders = p.value.pluginMediaProviders ?? NO_MEDIA_PLUGINS;
      modelKinds = p.value.modelKinds ?? BASE_MODEL_KINDS;
      // Without presets the provider drawer still offers a custom provider; without settings it hides the route.
      if (pre.status === "fulfilled" && pre.value) { presets = pre.value.presets; goUrls = pre.value.opencodeGoBaseUrls; }
      if (s.status === "fulfilled") {
        routing = s.value.settings.proxyRouting;
        // A choice being saved is newer than this answer.
        if (!mediaSaving) mediaPlugins = s.value.settings.mediaPlugins ?? null;
        media = mediaOf(s.value.settings);
      }
      if (o.status === "fulfilled") { overview = o.value; overviewError = ""; } else overviewError = errorText(o.reason);
      error = "";
      loaded = true;
      loadedAt = now = Date.now();
    } finally {
      inflight--;
    }
  }
  void load();
  $effect(() => () => { poller.stop(); guard.cancel(); catalogGuard.cancel(); });

  const slotRows = $derived(SLOT_ROWS.map((name) => ({ name, slot: slots.find((s) => s.slot === name) ?? null })));
  /** A slot that may stay empty: the row says so with a marker instead of a prefix in its hint. */
  const optionalSlot = (name: SlotName) => isEndpointSlot(name) || OPTIONAL_TEXT_SLOTS.includes(name);
  /** The decision slot holds a model of a provider without a Decisions endpoint: nothing asks it, the text slots keep deciding. */
  const decisionIdle = (slot: Slot) => {
    // The protocol the model is asked over: its own when it has one (the service's slot answer), else its provider's.
    const protocol = slot.effectiveProtocol || providers.find((p) => p.id === slot.providerId)?.protocol;
    return slot.slot === "decision" && Boolean(protocol) && !servesDecisions(protocol!);
  };
  /** A music or video slot whose model is not asked over the Gemini protocol: it is saved, and nothing is generated. */
  const generationIdle = (slot: Slot) => isGenerationSlot(slot.slot) && Boolean(slot.effectiveProtocol) && !servesGeneration(slot.effectiveProtocol);
  /**
   * The slot answering for `name` when that is another slot (a stand-in); null when it answers itself, nothing
   * answers, or the service did not say. `undefined` in `serving` means "not reported", `null` "nobody".
   */
  const standIn = (name: SlotName): SlotName | null => {
    const by = (serving as Record<string, SlotName | null | undefined>)[name];
    return by && by !== name ? by : null;
  };
  const unserved = (name: SlotName) => (serving as Partial<Record<TextSlotName, SlotName | null>>)[name as TextSlotName] === null;
  // ---- Plugins for the media slots (`mediaPlugins`) -------------------------------------
  const isMediaKind = (name: SlotName): name is PluginMediaKind => name === "tts" || name === "stt" || name === "image";
  /** The plugin chosen for a media slot, or null: the slot's model serves. */
  const mediaChoice = (kind: PluginMediaKind) => mediaPlugins?.[kind] ?? null;
  /** A chosen plugin that registered no backend of that kind right now: the slot's model, if any, serves meanwhile. */
  const mediaIdle = (kind: PluginMediaKind) => {
    const chosen = mediaChoice(kind);
    return chosen !== null && !mediaProviders[kind].some((item) => item.pluginId === chosen);
  };
  /** The row offers the choice when a plugin can serve the slot, or one is chosen (so it can be handed back). */
  const mediaOffered = (name: SlotName): name is PluginMediaKind =>
    isMediaKind(name) && mediaPlugins !== null && (mediaProviders[name].length > 0 || mediaChoice(name) !== null);
  /** One entry per plugin (a plugin's first backend names it), then a chosen plugin that is not running. */
  function mediaOptions(kind: PluginMediaKind) {
    const seen = new Set<string>();
    const running = mediaProviders[kind].flatMap((item) => {
      if (seen.has(item.pluginId)) return [];
      seen.add(item.pluginId);
      return [{ value: item.pluginId, label: item.name || item.pluginId, hint: item.pluginId }];
    });
    const chosen = mediaChoice(kind);
    return [
      { value: "", label: t("slots.plugin.model") },
      ...running,
      ...(chosen !== null && !seen.has(chosen) ? [{ value: chosen, label: chosen, hint: t("slots.plugin.idle") }] : []),
    ];
  }
  async function chooseMediaPlugin(kind: PluginMediaKind, pluginId: string | null) {
    if (mediaSaving || !mediaPlugins || mediaChoice(kind) === pluginId) return;
    mediaSaving = kind;
    try {
      // The whole choice goes back: the setting is one object, and the other two slots keep what they had.
      const saved = await api<SettingsPart>("settings", "PUT", { mediaPlugins: { ...mediaPlugins, [kind]: pluginId } });
      mediaPlugins = saved.settings.mediaPlugins ?? { ...mediaPlugins, [kind]: pluginId };
      toast(pluginId === null ? t("slots.plugin.resetDone", { slot: slotLabel(kind) }) : t("slots.plugin.saved", { slot: slotLabel(kind) }));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      mediaSaving = "";
    }
  }

  /** The busiest models open the usage table; the rest are one click away and counted on the button (OPS-01). */
  const USAGE_TOP = 8;
  let allUsage = $state(false);
  const usageRows = $derived([...(overview?.usage7d.byModel ?? [])].sort((a, b) => b.calls - a.calls));
  const byModel = $derived(allUsage ? usageRows : usageRows.slice(0, USAGE_TOP));
  const cooling = $derived((overview?.cooldowns ?? []).filter((c) => c.until > now));
  const coolingOf = (providerId: string, modelId: string) => cooling.find((c) => c.target === providerId + "/" + modelId) ?? null;
  /** What the last discovery run tried and what each candidate answered. */
  const candidates = $derived(overview?.fallback?.candidates ?? []);
  /** Providers with an API key that is resting after a refusal or a rate limit (the others of that provider still work). */
  const restingKeys = $derived((overview?.keyCooldowns ?? []).filter((c) => c.until > now));
  const restingOf = (providerId: string) => restingKeys.find((c) => c.providerId === providerId) ?? null;
  const hasCooling = $derived(cooling.length > 0 || restingKeys.length > 0);
  const probing = $derived(Boolean(overview?.fallback?.refreshing));
  const stepName = (name: string) => (name === "basic_inference" ? t("probe.step.basic_inference") : name === "tool_calling" ? t("probe.step.tool_calling") : isEndpointSlot(name as SlotName) ? slotLabel(name as SlotName) : name);
  const routeOf = (provider: Provider) => routing?.providers[provider.id] ?? "inherit";
  const slotsUsing = (providerId: string) => slots
    .filter((slot) => slot.providerId === providerId || (slot.fallbacks ?? []).some((f) => f.providerId === providerId))
    .map((slot) => slotLabel(slot.slot));
  const providerOff = (providerId: string) => providers.find((p) => p.id === providerId)?.enabled === false;
  /** DU-98: the kind of the model a slot holds when it is not the slot's own (a listed model only; an unlisted one is not judged here). */
  const slotKindProblem = (slot: string, providerId: string, modelId: string) => {
    const model = providers.find((p) => p.id === providerId)?.models.find((m) => m.modelId === modelId);
    return model && !fitsSlot(model, slot) ? model.effective.kind : null;
  };
  /** OPS-02: a speech, image or embedding slot whose listed model has no known kind. */
  const slotKindUnknown = (slot: string, providerId: string, modelId: string) => {
    const model = providers.find((p) => p.id === providerId)?.models.find((m) => m.modelId === modelId);
    return Boolean(model && kindUncertain(model, slot));
  };
  /**
   * OPS-01: who answers while a slot's model rests. The slot's own backups come first, in their order; a text slot
   * then falls back to the shared chain. Null when nothing is left to ask.
   */
  const backupNow = (slot: Slot): ModelRef | null => {
    const free = (ref: ModelRef) => !coolingOf(ref.providerId, ref.modelId) && !providerOff(ref.providerId);
    const own = (slot.fallbacks ?? []).find(free);
    const shared = overview?.fallback;
    if (own || isEndpointSlot(slot.slot) || !shared || shared.mode === "off") return own ?? null;
    const chain = [...(shared.providerId && shared.modelId ? [{ providerId: shared.providerId, modelId: shared.modelId }] : []), ...shared.backups];
    return chain.find(free) ?? null;
  };

  // Cooldowns end on their own: keep the list current while one is shown.
  $effect(() => {
    if (!hasCooling) return;
    const timer = setInterval(() => (now = Date.now()), 5_000);
    return () => clearInterval(timer);
  });

  // Discovery probes the candidates one by one in the background (it can take minutes): poll the overview
  // while it runs, whoever started it (the button, or switching to auto-discovery in the drawer). The poll asks
  // through `guard` like every refresh: an older refresh that lands later is dropped, so `probing` never goes back
  // to true after the poll saw it end, and the "done" toast comes once.
  const poller = createPoller({
    every: 3_000, immediate: false,
    visible: () => !document.hidden,
    onVisibility: (listener) => {
      document.addEventListener("visibilitychange", listener);
      return () => document.removeEventListener("visibilitychange", listener);
    },
    async run() {
      const ticket = guard.begin();
      const next = await api<Overview>("overview", "GET", undefined, ticket.signal);
      if (!ticket.current()) return;
      const wasProbing = Boolean(overview?.fallback?.refreshing);
      overview = next;
      overviewError = "";
      if (wasProbing && !next.fallback?.refreshing) toast(t("fb.refreshDone"));
    },
    // The next tick tries again; leaving the page aborts the request.
    onError: () => {},
  });
  $effect(() => {
    if (!probing) return;
    untrack(() => poller.start());
    return () => poller.stop();
  });

  /** Two-step probe: basic inference, then tool calling. */
  async function runTest(key: string, providerId: string, modelId: string, slot?: SlotName) {
    const gen = ++probeGen;
    probes[key] = { s: "running", gen };
    // The probe still counts when its own state is still the running one of this request (a slot save drops it).
    const mine = () => { const state = probes[key]; return state?.s === "running" && state.gen === gen; };
    try {
      if (slot && isMultimodalSlot(slot)) {
        const result = await api<{ ok: boolean; latencyMs: number }>("llm/slots/" + enc(slot) + "/test", "POST");
        if (!mine()) return;
        probes[key] = result.ok ? { s: "passed", latency: result.latencyMs } : { s: "failed", detail: "" };
        return;
      }
      const report = await api<{ ok: boolean; steps: ProbeStep[] }>("providers/" + enc(providerId) + "/test", "POST", { modelId });
      if (!mine()) return;
      const failed = report.steps.find((s) => !s.ok);
      probes[key] = report.ok
        ? { s: "passed", latency: report.steps.reduce((sum, s) => sum + (s.latencyMs || 0), 0), steps: report.steps }
        : { s: "failed", detail: failed ? (failed.detail ?? stepName(failed.name)) : "" };
    } catch (err) {
      if (mine()) probes[key] = { s: "failed", detail: errorText(err) };
    }
    // The service keeps the outcome of a saved model's live test: its row shows the new mark.
    if (!slot) void load();
  }

  /** The dictionary key of each tag a model row may carry. */
  const MODEL_TAG_LABELS = Object.fromEntries(MODEL_TAGS.map((tag) => [tag.key, tag.label])) as Record<ModelTag, (typeof MODEL_TAGS)[number]["label"]>;

  /** Providers whose sub-endpoint panel is open. */
  let endpointsOpen = $state<Record<string, boolean>>({});
  /** A manual answer or a probe changed a provider's sub-endpoints: whatever object stands for it now takes them. */
  function setEndpoints(providerId: string, view: EndpointView) {
    providers = providers.map((item) => (item.id === providerId ? { ...item, ...view } : item));
  }

  async function toggleProvider(provider: Provider, enabled: boolean) {
    if (toggling) return;
    // Name affected slots before switching off a primary or fallback provider.
    const users = enabled ? [] : slotsUsing(provider.id);
    if (users.length && !(await confirmAction({ title: t("providers.disableTitle", { id: provider.id }), body: t("providers.disableBody", { slots: list(users) }), confirmLabel: t("providers.disableConfirm"), danger: true }))) return;
    toggling = provider.id;
    try {
      await api("providers", "POST", { id: provider.id, protocol: provider.protocol, baseUrl: provider.baseUrl, enabled });
      // A refresh may have replaced the list while the request ran: update whatever object stands for it now.
      providers = providers.map((item) => (item.id === provider.id ? { ...item, enabled } : item));
      toast(t(enabled ? "providers.enabledToast" : "providers.disabledToast", { id: provider.id }));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      toggling = "";
    }
  }

  /**
   * v0.6.37: deletes on their way, by key, held until the list without the row is back: a second click on the same
   * row never sends a second DELETE that answers "not found".
   */
  const deleting = new SvelteSet<string>();
  const providerKey = (provider: Provider) => "provider:" + provider.id;
  const modelKey = (provider: Provider, model: ProviderModel) => "model:" + provider.id + "/" + model.modelId;

  async function deleteProvider(provider: Provider) {
    const key = providerKey(provider);
    if (deleting.has(key)) return;
    // The service refuses to delete a provider a slot still uses; say so before asking to confirm.
    const users = slotsUsing(provider.id);
    if (users.length) { toast(t("providers.inUse", { id: provider.id, slots: list(users) }), "danger"); return; }
    const body = provider.models.length ? t("providers.deleteBody", { n: provider.models.length }) : t("providers.deleteBodyEmpty");
    // The key is held from the question on: a second click never opens a second dialog; a "no" gives it back.
    await exclusive(deleting, key, async () => {
      if (!(await confirmAction({ title: t("providers.deleteTitle", { id: provider.id }), body, confirmLabel: t("providers.deleteConfirm"), danger: true }))) return;
      try {
        await api("providers/" + enc(provider.id), "DELETE");
        toast(t("providers.deleted", { id: provider.id }));
      } catch (err) {
        toast(errorText(err), "danger");
        return;
      }
      await load();
    });
  }

  async function deleteModel(provider: Provider, model: ProviderModel) {
    const key = modelKey(provider, model);
    if (deleting.has(key)) return;
    await exclusive(deleting, key, async () => {
      if (!(await confirmAction({ title: t("catalog.removeTitle", { id: model.modelId }), body: t("catalog.removeBody"), confirmLabel: t("catalog.removeConfirm"), danger: true }))) return;
      try {
        await api("providers/" + enc(provider.id) + "/models", "DELETE", { modelId: model.modelId });
        toast(t("catalog.removed", { id: model.modelId }));
      } catch (err) {
        toast(errorText(err), "danger");
        return;
      }
      await load();
    });
  }

  // ---- A provider's saved models: search, kind filter, selection, batch removal and the batch health check ----
  /** Above this many saved models a provider's card offers a search, a kind filter and a selection. */
  const MANY_MODELS = 8;
  type CatalogView = { query: string; kind: string; selected: string[] };
  const NO_VIEW: CatalogView = { query: "", kind: "all", selected: [] };
  let catalogViews = $state<Record<string, CatalogView>>({});
  const viewOf = (providerId: string): CatalogView => catalogViews[providerId] ?? NO_VIEW;
  const setView = (providerId: string, patch: Partial<CatalogView>) => { catalogViews[providerId] = { ...viewOf(providerId), ...patch }; };
  const manyModels = (provider: Provider) => provider.models.length > MANY_MODELS;
  /** What the search leaves; the kind filter counts and narrows these. A short catalog is never filtered. */
  function searchedModels(provider: Provider): ProviderModel[] {
    const needle = viewOf(provider.id).query.trim().toLowerCase();
    if (!manyModels(provider) || !needle) return provider.models;
    return provider.models.filter((m) => m.modelId.toLowerCase().includes(needle) || m.displayName.toLowerCase().includes(needle));
  }
  function shownModels(provider: Provider): ProviderModel[] {
    const { kind } = viewOf(provider.id);
    const found = searchedModels(provider);
    return !manyModels(provider) || kind === "all" ? found : found.filter((m) => m.effective.kind === kind);
  }
  /** "All" and every kind the provider has a model of; the kind in use stays while a search empties it. */
  function kindTabs(provider: Provider) {
    const found = searchedModels(provider);
    const counts = new Map<string, number>();
    for (const m of found) counts.set(m.effective.kind, (counts.get(m.effective.kind) ?? 0) + 1);
    const { kind } = viewOf(provider.id);
    return [
      { value: "all", label: t("upstream.kindAll"), count: found.length },
      ...[...new Set<string>([...MODEL_KINDS, ...counts.keys()])]
        .filter((value) => (counts.get(value) ?? 0) > 0 || value === kind)
        .map((value) => ({ value, label: modelKindBadge(value), count: counts.get(value) ?? 0, title: modelKindLabel(value) })),
    ];
  }
  /** The chosen models that are still saved. */
  const chosen = (provider: Provider) => (manyModels(provider) ? viewOf(provider.id).selected.filter((id) => provider.models.some((m) => m.modelId === id)) : []);
  function choose(provider: Provider, ids: string[], on: boolean) {
    const rest = viewOf(provider.id).selected.filter((id) => !ids.includes(id));
    setView(provider.id, { selected: on ? [...rest, ...ids] : rest });
  }
  const allShownChosen = (provider: Provider) => {
    const shown = shownModels(provider);
    return shown.length > 0 && shown.every((m) => viewOf(provider.id).selected.includes(m.modelId));
  };
  /** The provider whose chosen models are being removed. */
  let removing = $state("");
  /** Models one removal names (the service's limit). */
  const REMOVE_BATCH = 200;
  async function deleteChosen(provider: Provider) {
    const ids = chosen(provider);
    if (!ids.length || removing) return;
    if (!(await confirmAction({ title: t("upstream.removeManyTitle", { n: ids.length }), body: t("catalog.removeBody"), confirmLabel: t("catalog.removeConfirm"), danger: true }))) return;
    removing = provider.id;
    try {
      const kept: ModelBatchRemoval["skippedInUse"] = [];
      let gone = 0;
      for (let at = 0; at < ids.length; at += REMOVE_BATCH) {
        const result = await api<ModelBatchRemoval>("providers/" + enc(provider.id) + "/models/batch", "DELETE", { modelIds: ids.slice(at, at + REMOVE_BATCH) });
        gone += result.deleted.length;
        kept.push(...result.skippedInUse);
      }
      // What a slot still holds stays chosen, so the operator sees which ones were kept.
      setView(provider.id, { selected: kept.map((item) => item.modelId) });
      if (gone) toast(t("upstream.removedMany", { n: gone }));
      if (kept.length === 1) toast(t("upstream.inUse", { id: kept[0]!.modelId, slots: list(kept[0]!.slots.map(slotNameLabel)) }), "danger");
      else if (kept.length) toast(t("upstream.inUseMany", { n: kept.length }), "danger");
      void load();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      removing = "";
    }
  }

  /**
   * The batch health check of one provider (decision 2A): a text or embedding model gets a real request; a model
   * whose test would generate or read media is only checked for presence unless the box is ticked.
   */
  type Health = { open: boolean; expensive: boolean; running: boolean; done: number; total: number; results: Record<string, BatchProbeResult>; error: string };
  const NO_HEALTH: Health = { open: false, expensive: false, running: false, done: 0, total: 0, results: {}, error: "" };
  let health = $state<Record<string, Health>>({});
  const healthOf = (providerId: string): Health => health[providerId] ?? NO_HEALTH;
  const setHealth = (providerId: string, patch: Partial<Health>) => { health[providerId] = { ...healthOf(providerId), ...patch }; };
  /** What a check runs on: the chosen models, else every model the filters show. */
  const healthTargets = (provider: Provider) => {
    const ids = chosen(provider);
    return ids.length ? ids : shownModels(provider).map((m) => m.modelId);
  };
  /** Models one check names (the service's limit). */
  const PROBE_BATCH = 30;
  async function runHealth(provider: Provider) {
    const ids = healthTargets(provider);
    if (!ids.length || healthOf(provider.id).running) return;
    const includeExpensive = healthOf(provider.id).expensive;
    setHealth(provider.id, { running: true, done: 0, total: ids.length, results: {}, error: "" });
    try {
      for (let at = 0; at < ids.length; at += PROBE_BATCH) {
        const { results } = await api<{ results: BatchProbeResult[] }>("providers/" + enc(provider.id) + "/models/probe-batch", "POST", { modelIds: ids.slice(at, at + PROBE_BATCH), includeExpensive });
        const before = healthOf(provider.id);
        setHealth(provider.id, { done: before.done + results.length, results: { ...before.results, ...Object.fromEntries(results.map((result) => [result.modelId, result])) } });
      }
    } catch (err) {
      setHealth(provider.id, { error: errorText(err) });
    } finally {
      setHealth(provider.id, { running: false });
    }
    // A live check is kept as the model's last test.
    void load();
  }
  function healthSummary(state: Health): string {
    const all = Object.values(state.results);
    if (!all.length || state.running) return "";
    return t("mhealth.summary", {
      ok: all.filter((r) => r.ok && r.mode === "live").length,
      presence: all.filter((r) => r.ok && r.mode === "presence").length,
      failed: all.filter((r) => !r.ok && r.mode !== "unsupported").length,
    });
  }
  function healthReason(result: BatchProbeResult): string {
    switch (result.reason) {
      case "provider_disabled": return t("mhealth.reason.provider_disabled");
      case "not_listed": return t("mhealth.reason.not_listed");
      case "listing_failed": return t("mhealth.reason.listing_failed");
      case "unverified": return t("mhealth.reason.unverified");
      case "no_live_probe": return t("mhealth.reason.no_live_probe");
      case "unsupported_kind": return t("mhealth.reason.unsupported_kind");
      case "timeout": return t("mhealth.reason.timeout");
      default: return "";
    }
  }
  /** Why a check failed, or what a passed one did not verify: the service's reason, then the provider's own answer. */
  const healthFacts = (result: BatchProbeResult) => [healthReason(result), result.detail ?? ""].filter(Boolean);
  const healthText = (result: BatchProbeResult) => healthFacts(result).join("\n");

  /** Discovery probes models one by one: the request returns at once and the poll above runs until it ends. */
  async function refreshFallback() {
    try {
      const { fallback } = await api<{ fallback: NonNullable<Overview["fallback"]> }>("llm/fallback/refresh", "POST", {});
      // The answer is newer than any refresh on its way: those are dropped, so they cannot undo it.
      guard.begin();
      if (overview) overview = { ...overview, fallback };
      toast(t("fb.refreshStarted"), "info");
    } catch (err) {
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

  const closeAndReload = () => { closeOverlay(); void load(); };
</script>

{#snippet testResult(key: string)}
  {@const r = probes[key]}
  {#if r?.s === "running"}
    <Badge><span class="spin"><Icon name="loader" size={12} /></span>{t("probe.running")}</Badge>
  {:else if r?.s === "passed"}
    <Badge tone="ok" dot title={(r.steps ?? []).map((s) => t("probe.stepLine", { name: stepName(s.name), state: t("probe.ok") })).join("\n")}>{t("probe.pass", { ms: ms(r.latency) })}</Badge>
  {:else if r?.s === "failed"}
    <Badge tone="danger" dot title={r.detail}>{t("probe.fail")}</Badge>
  {/if}
{/snippet}

{#snippet testError(key: string)}
  {@const r = probes[key]}
  {#if r?.s === "failed" && r.detail}<span class="cell-error clamp-3" title={r.detail}>{r.detail}</span>{/if}
{/snippet}

<!-- A saved model's last live test (v0.6.25): a small mark beside its name; when it ran is in the tooltip. -->
{#snippet probeMark(model: ProviderModel)}
  {@const last = lastProbe(model)}
  {#if last}
    {@const text = t(last.ok ? "probe.lastOk" : "probe.lastFail", { when: relative(last.at, now) })}
    <span class="probe-mark" class:ok={last.ok} class:bad={!last.ok} role="img" aria-label={text} title={text + "\n" + datetimeFull(last.at)}><Icon name={last.ok ? "check" : "x"} size={12} /></span>
  {/if}
{/snippet}

<!-- One model's answer in the batch health check: its latency, "listed, not tested", or why it failed. -->
{#snippet healthResult(providerId: string, modelId: string)}
  {@const r = healthOf(providerId).results[modelId]}
  {#if r}
    <span class="row wrap health-result">
      {#if r.mode === "unsupported"}
        <Badge title={healthText(r)}>{t("mhealth.unsupported")}</Badge>
      {:else if !r.ok}
        <Badge tone="danger" dot>{t("probe.fail")}</Badge>
        {#each healthFacts(r) as fact (fact)}<span class="cell-error clamp-3" title={fact}>{fact}</span>{/each}
      {:else if r.mode === "presence"}
        <Badge tone="accent" dot title={[t("mhealth.presenceTip"), healthText(r)].filter(Boolean).join("\n")}>{t("mhealth.presence")}</Badge>
      {:else}
        <Badge tone="ok" dot><span class="tnum">{t("probe.pass", { ms: ms(r.latencyMs) })}</span></Badge>
      {/if}
    </span>
  {/if}
{/snippet}

<PageHeader title={t("models.title")}>
  {#snippet actions()}
    <button class="btn icon" type="button" onclick={load} disabled={refreshing} title={loadedAt ? t("common.updatedAt", { when: datetimeFull(loadedAt) }) : t("common.refresh")} aria-label={t("common.refresh")}>
      <span class:spin={refreshing}><Icon name="refresh" size={16} /></span>
    </button>
    <button class="btn primary" type="button" onclick={() => (overlay = openOverlay("provider", { provider: null }))}><Icon name="plus" size={16} />{t("models.addProvider")}</button>
  {/snippet}
</PageHeader>

{#snippet retry(tone: "warn" | "danger", text: string)}
  <Notice {tone}>
    <div class="notice-row">
      <span class="grow">{text}</span>
      <button class="btn sm" type="button" onclick={load} disabled={refreshing}>{t("common.retry")}</button>
    </div>
  </Notice>
{/snippet}

<!-- Who serves a media slot: its model, or a plugin that registered a backend of that kind. Saved at once. -->
{#snippet mediaPicker(kind: PluginMediaKind)}
  <span class="slot-plugin">
    <span class="cell-sub nowrap">{t("slots.plugin.label")}</span>
    <Select size="sm" class="slot-plugin-pick" label={t("slots.plugin.pick", { slot: slotLabel(kind) })} options={mediaOptions(kind)}
      value={mediaChoice(kind) ?? ""} disabled={mediaSaving !== ""} onchange={(next) => chooseMediaPlugin(kind, next || null)} />
    {#if mediaChoice(kind) !== null}
      {#if mediaIdle(kind)}<Badge tone="warn" dot title={t("slots.plugin.idleHint")}>{t("slots.plugin.idle")}</Badge>{:else}<Badge tone="accent" dot>{t("slots.plugin.active")}</Badge>{/if}
      <button class="btn ghost sm" type="button" disabled={mediaSaving !== ""} aria-label={t("slots.plugin.resetNamed", { slot: slotLabel(kind) })}
        onclick={() => chooseMediaPlugin(kind, null)}>{t("slots.plugin.reset")}</button>
    {/if}
  </span>
{/snippet}

{#if error && !loaded}
  {@render retry("danger", t("common.loadFailedWith", { error }))}
{:else if !loaded}
  <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
{:else}
  {#if error}{@render retry("warn", t("common.loadFailedWith", { error }))}{/if}

  <Section title={t("slots.title")} description={t("slots.desc")}>
    {#snippet actions()}
      <!-- The drawer starts from the saved settings: without them it would show defaults as if they were saved. -->
      <button class="btn sm" type="button" disabled={!media} onclick={() => (overlay = openOverlay("media", {}))}><Icon name="settings" size={14} />{t("media.open")}</button>
    {/snippet}
    <div class="card table-scroll">
      <table class="table">
        <thead><tr><th>{t("slots.col.slot")}</th><th>{t("slots.col.model")}</th><th class="cell-nowrap">{t("slots.col.params")}</th><th class="cell-actions">{t("common.actions")}</th></tr></thead>
        <tbody>
          {#each slotRows as row (row.name)}
            {@const s = row.slot}
            {@const ownEndpoint = isEndpointSlot(row.name)}
            <tr>
              <td class="cell-nowrap"><div class="cell"><span class="cell-title">{slotLabel(row.name)}{#if optionalSlot(row.name)}<Badge outline>{t("common.optional")}</Badge>{/if}</span><span class="cell-sub">{slotHint(row.name)}</span></div></td>
              {#if s}
                <td class="cell-primary">
                  <div class="cell">
                    <ModelName provider={s.providerId} model={s.modelId} strong />
                    <span class="cell-sub">
                      <span title={s.effectiveProtocol}>{s.effectiveProtocol ? protocolLabel(s.effectiveProtocol, ownEndpoint) : "—"}</span>
                      {#if !ownEndpoint}<span>{s.supportsVision ? t("slots.vision") : t("slots.textOnly")}</span>{/if}
                    </span>
                    {#if providerOff(s.providerId)}<span><Badge tone="warn" dot>{t("slots.providerOff")}</Badge></span>{/if}
                    {#if decisionIdle(s)}<span><Badge tone="warn" dot title={t("sdrawer.decisionProtocol", { id: s.providerId })}>{t("slots.decisionIdle")}</Badge></span>{/if}
                    {#if generationIdle(s)}<span><Badge tone="warn" dot title={t("sdrawer.generationProtocol", { id: s.providerId })}>{t("slots.decisionIdle")}</Badge></span>{/if}
                    {#if slotKindProblem(row.name, s.providerId, s.modelId)}{@const kind = slotKindProblem(row.name, s.providerId, s.modelId)!}
                      <span><Badge tone="warn" dot title={t("slots.wrongKindTip", { wanted: modelKindLabel(slotModelKind(row.name)) })}>{t("slots.wrongKind", { kind: modelKindLabel(kind) })}</Badge></span>
                    {/if}
                    {#if slotKindUnknown(row.name, s.providerId, s.modelId)}
                      <span><Badge tone="warn" dot title={t("slots.kindUnknownTip", { wanted: modelKindLabel(slotModelKind(row.name)) })}>{t("slots.kindUnknown")}</Badge></span>
                    {/if}
                    {#if coolingOf(s.providerId, s.modelId)}{@const rest = coolingOf(s.providerId, s.modelId)!}{@const backup = backupNow(s)}
                      <span class="row wrap rest" title={datetimeFull(rest.until)}>
                        <Badge tone="warn" dot>{t("slots.cooling", { when: relative(rest.until, now) })}</Badge>
                        {#if rest.reason}<span class="fg-2 nowrap">{usageErrorClassLabel(rest.reason)}</span>{/if}
                      </span>
                      {#if backup}
                        <span class="cell-sub slot-backup"><span class="nowrap">{t("slots.backupNow")}</span><ModelName provider={backup.providerId} model={backup.modelId} /></span>
                      {:else}
                        <span class="cell-sub">{t("slots.noBackupNow")}</span>
                      {/if}
                    {/if}
                    {#if standIn(row.name)}{@const by = standIn(row.name)!}<span class="cell-sub">{t("slots.servedByNow", { slot: slotLabel(by) })}</span>{/if}
                    {#if mediaOffered(row.name)}{@render mediaPicker(row.name)}{/if}
                    {@render testError("slot:" + row.name)}
                  </div>
                </td>
                <td class="cell-nowrap">
                  <div class="cell">
                    {#if !ownEndpoint || row.name === "stt"}
                      <span class="tnum">{t("slots.temp", { v: s.temperature })}</span>
                      <span class="cell-sub tnum">{t("slots.limits", { tokens: compact(s.maxTokens), timeout: ms(s.timeoutMs) })}</span>
                    {:else}
                      <span class="tnum">{t("slots.timeout", { timeout: ms(s.timeoutMs) })}</span>
                    {/if}
                  </div>
                </td>
                <td class="cell-actions">
                  <div class="row-actions">
                    <!-- A music or video slot has no test: one would generate a whole track or clip for real. -->
                    {#if !isGenerationSlot(row.name)}
                      {@render testResult("slot:" + row.name)}
                      <button class="btn ghost sm" type="button" disabled={running("slot:" + row.name)} aria-label={t("probe.testNamed", { name: slotLabel(row.name) })} onclick={() => runTest("slot:" + row.name, s.providerId, s.modelId, row.name)}>{t("probe.test")}</button>
                    {/if}
                    <button class="btn ghost sm" type="button" disabled={running("slot:" + row.name)} onclick={() => (overlay = openOverlay("slot", { slot: row.name }))}>{t("slots.change")}</button>
                  </div>
                </td>
              {:else}
                <td colspan="2">
                  <div class="cell">
                    {#if standIn(row.name)}
                      {@const by = standIn(row.name)!}
                      {@const model = slots.find((item) => item.slot === by)}
                      <span class="fg-2">{t("slots.servedBy", { slot: slotLabel(by) })}</span>
                      {#if model}<span class="cell-sub"><ModelName provider={model.providerId} model={model.modelId} /></span>{/if}
                    {:else if row.name === "decision"}
                      <span class="fg-2">{t("slots.decisionStandIn")}</span>
                    {:else if unserved(row.name)}
                      <span class="fg-2">{t("slots.notSet")}</span>
                    {:else}
                      <span class="fg-2">{t("slots.unassigned")}</span>
                    {/if}
                    {#if row.name === "chat"}<span><Badge tone="warn" dot>{t("slots.chatRequired")}</Badge></span>{/if}
                    {#if mediaOffered(row.name)}{@render mediaPicker(row.name)}{/if}
                  </div>
                </td>
                <td class="cell-actions"><div class="row-actions"><button class="btn ghost sm" type="button" onclick={() => (overlay = openOverlay("slot", { slot: row.name }))}>{t("slots.assign")}</button></div></td>
              {/if}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </Section>

  {#if overviewError}{@render retry("warn", t("fb.overviewFailed", { error: overviewError }))}{/if}

  <!-- One below the other: the usage table needs the full width for model names. -->
  <Section title={t("fb.title")} description={t("fb.desc")}>
    {#snippet actions()}
      {#if cooling.length > 0}<button class="btn sm" type="button" onclick={clearCooldowns}>{t("fb.clearCooldown")}</button>{/if}
      {#if overview?.fallback?.mode === "auto"}
        <button class="btn sm" type="button" disabled={probing} onclick={refreshFallback}>
          <span class:spin={probing}><Icon name={probing ? "loader" : "refresh"} size={14} /></span>{probing ? t("fb.probing") : t("fb.refresh")}
        </button>
      {/if}
      <!-- The drawer starts from the current setting: without the overview it would show defaults as if they were saved. -->
      <button class="btn sm" type="button" disabled={!overview} onclick={() => (overlay = openOverlay("fallback", {}))}>{t("fb.configure")}</button>
    {/snippet}
    <div class="card">
      {#if overview}
        <dl class="kv">
          <dt>{t("fb.mode")}</dt>
          <dd>{#if overview.fallback}<Badge tone={overview.fallback.mode === "off" ? "neutral" : "accent"}>{t(overview.fallback.mode === "auto" ? "fb.auto" : overview.fallback.mode === "manual" ? "fb.manual" : "fb.off")}</Badge>{:else}<Badge>{t("fb.disabled")}</Badge>{/if}</dd>
          <dt>{t("fb.current")}</dt>
          <dd>{#if overview.fallback?.modelId}<span class="row"><span class="dot ok"></span><ModelName provider={overview.fallback.providerId ?? ""} model={overview.fallback.modelId} /></span>{:else}<span class="fg-2">{t("fb.none")}</span>{/if}</dd>
          <dt>{t("fb.backups")}</dt>
          <dd>
            {#if overview.fallback?.backups.length}
              <!-- The order requests try them in. -->
              <ol class="model-chain">
                {#each overview.fallback.backups as backup, index (backup.providerId + "/" + backup.modelId)}
                  <li><span class="chain-index">{index + 1}</span><ModelName provider={backup.providerId} model={backup.modelId} /></li>
                {/each}
              </ol>
            {:else}<span class="fg-2">{t("fb.none")}</span>{/if}
          </dd>
          <dt>{t("fb.cooldowns")}</dt>
          <dd>
            {#each cooling as item (item.target)}
              {@const target = splitModelKey(item.target)}
              <span class="row wrap rest" title={datetimeFull(item.until)}>
                <ModelName provider={target.provider} model={target.model} />
                {#if item.reason}<span class="fg-2 nowrap">{usageErrorClassLabel(item.reason)}</span>{/if}
                <Badge tone="warn">{t("fb.cooldownEnds", { when: relative(item.until, now) })}</Badge>
              </span>
            {:else}<span class="fg-2">{t("fb.noCooldowns")}</span>{/each}
          </dd>
          {#if restingKeys.length}
            <dt>{t("keys.resting")}</dt>
            <dd>
              {#each restingKeys as item (item.providerId)}
                <span class="row wrap rest" title={datetimeFull(item.until)}>
                  <span class="mono">{item.providerId}</span>
                  {#each Object.entries(item.reasons ?? {}) as [reason, count]}
                    <span class="fg-2 nowrap tnum">{t("keys.restingWhy", { reason: usageErrorClassLabel(reason), n: count })}</span>
                  {/each}
                  <Badge tone="warn">{t("keys.restingOf", { n: item.resting, total: item.keys, when: relative(item.until, now) })}</Badge>
                </span>
              {/each}
            </dd>
          {/if}
        </dl>
        {#if candidates.length}
          <div class="card-body fb-candidates">
            <details class="manual">
              <summary>{t("fb.candidates", { n: candidates.length })}</summary>
              <div class="manual-body">
                <p class="field-hint">{t("fb.candidatesHint")}</p>
                <ul class="fb-candidate-list">
                  {#each candidates as item (item.providerId + "/" + item.modelId)}
                    <li>
                      <span class="row wrap">
                        <ModelName provider={item.providerId} model={item.modelId} />
                        {#if item.training === true}<Badge tone="warn">{t("fb.candidateTrains")}</Badge>{:else if item.training === null}<Badge outline>{t("fb.candidateTrainingUnknown")}</Badge>{/if}
                      </span>
                      <span class="fg-2 break-anywhere">{item.result}</span>
                    </li>
                  {/each}
                </ul>
              </div>
            </details>
          </div>
        {/if}
        <!-- Only auto-discovery checks on its own: a pinned or disabled chain keeps no "last checked" worth showing. -->
        {#if overview.fallback?.mode === "auto" && overview.fallback.checkedAt}<div class="card-footer fg-2" title={datetimeFull(overview.fallback.checkedAt)}>{t("fb.checkedAt", { when: relative(overview.fallback.checkedAt, now) })}</div>{/if}
      {:else}
        <Empty icon="alert" title={t("common.loadFailed")} />
      {/if}
    </div>
  </Section>

  <Section title={t("usage.title")}>
    <div class="card">
      {#if overview}
        <div class="table-scroll">
        <table class="table">
          <thead><tr><th>{t("usage.col.model")}</th><th class="num">{t("usage.col.calls")}</th><th class="num">{t("usage.col.fail")}</th><th class="num">{t("usage.col.in")}</th><th class="num">{t("usage.col.out")}</th><th class="num">{t("usage.col.latency")}</th></tr></thead>
          <tbody>
            {#each byModel as row (row.providerId + "/" + row.modelId)}
              <tr>
                <td><ModelName provider={row.providerId} model={row.modelId} strong /></td>
                <td class="num tnum">{compact(row.calls)}</td>
                <td class="num tnum" class:danger-fg={row.failures > 0}>{row.failures ? compact(row.failures) : "—"}</td>
                <td class="num tnum">{compact(row.inputTokens)}</td>
                <td class="num tnum">{compact(row.outputTokens)}</td>
                <!-- The service already averages the latency per model. -->
                <td class="num tnum">{ms(row.latencyMs)}</td>
              </tr>
            {:else}
              <tr><td class="empty-cell" colspan="6"><Empty icon="chart" title={t("usage.empty")} /></td></tr>
            {/each}
          </tbody>
        </table>
        </div>
        {#if usageRows.length > USAGE_TOP}
          <div class="card-footer">
            <button class="btn sm" type="button" aria-expanded={allUsage} onclick={() => (allUsage = !allUsage)}>
              {allUsage ? t("usage.showTop", { n: USAGE_TOP }) : t("usage.showAll", { n: usageRows.length })}
            </button>
          </div>
        {/if}
      {:else}
        <Empty icon="alert" title={t("common.loadFailed")} />
      {/if}
    </div>
  </Section>

  <!-- The catalog the prices and capabilities come from, and its two actions; the pair wraps as one, never a button alone. -->
  {#snippet catalogActions()}
    {#if catalog}
      <span class="updated tnum">{t("catalog.active", { date: catalog.overlayDate ?? catalog.bundledDate })}</span>
      <span class="row">
        <button class="btn sm" type="button" disabled={catalogBusy} onclick={() => requestCatalog("POST")}>
          <span class:spin={catalogBusy}><Icon name="refresh" size={14} /></span>{t("catalog.refresh")}
        </button>
        {#if catalog.overlayDate}
          <button class="btn sm" type="button" disabled={catalogBusy} onclick={() => requestCatalog("DELETE")}>{t("catalog.reset")}</button>
        {/if}
      </span>
    {/if}
  {/snippet}
  <Section title={t("providers.title")} description={t("providers.desc")} actions={catalog ? catalogActions : undefined}>
    {#each providers as provider (provider.id)}
      <div class="card">
        <div class="card-header">
          <div class="cell grow">
            <span class="cell-title">
              <span class="dot {provider.enabled ? 'ok' : 'off'}"></span>
              <span class="card-title break-anywhere">{provider.id}</span>
              <Badge title={provider.protocol}>{protocolLabel(provider.protocol)}</Badge>
              {#if !provider.enabled}<Badge>{t("common.disabled")}</Badge>{/if}
              {#if restingOf(provider.id)}{@const rest = restingOf(provider.id)!}<Badge tone="warn" dot title={t("providers.restingTip", { when: relative(rest.until, now) })}>{t("providers.resting", { n: rest.resting, total: rest.keys })}</Badge>{/if}
              {#if routing}<Badge outline>{t("providers.network", { mode: proxyModeLabel(routeOf(provider)) })}</Badge>{/if}
            </span>
            <span class="cell-sub">
              <span class="mono truncate" title={provider.baseUrl}>{provider.baseUrl}</span>
              <span class="nowrap">{t("providers.key")} <span class="mono">{provider.apiKey}</span>{#if provider.apiKeys.length}<span class="fg-2"> {t("providers.moreKeys", { n: provider.apiKeys.length })}</span>{/if}</span>
              {#if provider.headerNames.length}<span class="nowrap">{t("providers.extraHeaders", { n: provider.headerNames.length })}</span>{/if}
            </span>
          </div>
          <div class="row-actions">
            <Switch checked={provider.enabled} disabled={toggling === provider.id} label={t("providers.enableLabel", { id: provider.id })} onchange={(v) => toggleProvider(provider, v)} />
            <button class="btn ghost sm" type="button" aria-label={t("common.editNamed", { name: provider.id })} onclick={() => (overlay = openOverlay("provider", { provider }))}>{t("common.edit")}</button>
            <button class="btn ghost sm danger" type="button" aria-label={t("common.deleteNamed", { name: provider.id })} disabled={deleting.has(providerKey(provider))} onclick={() => deleteProvider(provider)}>{t("common.delete")}</button>
          </div>
        </div>
        <div class="card-band">
          <span>{t("catalog.title")} <span class="tnum">{provider.models.length}</span></span>
          <div class="row-actions catalog-actions">
            <button class="btn ghost sm" type="button" aria-expanded={endpointsOpen[provider.id] === true} onclick={() => (endpointsOpen[provider.id] = !endpointsOpen[provider.id])}><Icon name="hub" size={14} />{t("ep.toggle")}</button>
            {#if provider.models.length}
              <button class="btn ghost sm" type="button" aria-expanded={healthOf(provider.id).open} onclick={() => setHealth(provider.id, { open: !healthOf(provider.id).open })}><Icon name="activity" size={14} />{t("mhealth.check")}</button>
            {/if}
            <button class="btn ghost sm" type="button" onclick={() => (overlay = openOverlay("upstream", { provider }))}><Icon name="download" size={14} />{t("catalog.fetch")}</button>
            <button class="btn ghost sm" type="button" onclick={() => (overlay = openOverlay("model", { provider, model: null }))}><Icon name="plus" size={14} />{t("catalog.custom")}</button>
          </div>
        </div>
        {#if endpointsOpen[provider.id]}
          <div class="catalog-tools">
            <EndpointPanel {provider} onchange={(view) => setEndpoints(provider.id, view)} />
          </div>
        {/if}
        {#if provider.models.length && healthOf(provider.id).open}
          {@const state = healthOf(provider.id)}
          <div class="catalog-tools health-bar">
            <Checkbox checked={state.expensive} disabled={state.running} label={t("mhealth.expensive")} description={t("mhealth.expensiveHint")} onchange={(on) => setHealth(provider.id, { expensive: on })} />
            <div class="row wrap">
              <button class="btn sm" type="button" disabled={state.running || !healthTargets(provider).length} onclick={() => runHealth(provider)}>
                {#if state.running}<span class="spin"><Icon name="loader" size={14} /></span><span class="tnum">{t("mhealth.running", { done: state.done, total: state.total })}</span>{:else}<Icon name="play" size={14} />{t("mhealth.run", { n: healthTargets(provider).length })}{/if}
              </button>
              {#if healthSummary(state)}<span class="fg-2 tnum" role="status">{healthSummary(state)}</span>{/if}
              {#if state.error}<span class="field-error" role="alert">{state.error}</span>{/if}
            </div>
          </div>
        {/if}
        {#if manyModels(provider)}
          {@const view = viewOf(provider.id)}
          <div class="catalog-tools">
            <div class="toolbar">
              <div class="search grow"><Icon name="search" size={14} /><input class="input sm" type="search" placeholder={t("catalog.search")} aria-label={t("catalog.search")} value={view.query} oninput={(event) => setView(provider.id, { query: event.currentTarget.value })} /></div>
              {#if chosen(provider).length}
                <span class="fg-2 tnum nowrap">{t("upstream.selected", { n: chosen(provider).length })}</span>
                <button class="btn sm danger" type="button" disabled={removing === provider.id} onclick={() => deleteChosen(provider)}><Icon name="trash" size={14} />{t("upstream.removeSelected", { n: chosen(provider).length })}</button>
                <button class="btn ghost sm" type="button" onclick={() => setView(provider.id, { selected: [] })}>{t("upstream.clearSelection")}</button>
              {/if}
            </div>
            <Tabs pills label={t("upstream.kindFilter")} options={kindTabs(provider)} value={view.kind} onchange={(value) => setView(provider.id, { kind: value })} />
          </div>
        {/if}
        {#if provider.models.length}
          <div class="table-scroll">
            <table class="table">
              <thead><tr>
                {#if manyModels(provider)}<th class="cell-check"><Checkbox hideLabel label={t("catalog.selectShown")} checked={allShownChosen(provider)} disabled={!shownModels(provider).length} onchange={(on) => choose(provider, shownModels(provider).map((m) => m.modelId), on)} /></th>{/if}
                <th>{t("catalog.col.model")}</th><th class="cell-nowrap">{t("catalog.col.protocol")}</th><th class="cell-nowrap">{t("catalog.col.cap")}</th><th class="num">{t("catalog.col.cache")}</th><th class="cell-actions">{t("common.actions")}</th>
              </tr></thead>
              <tbody>
                {#each shownModels(provider) as model (model.modelId)}
                  {@const key = "m:" + provider.id + "/" + model.modelId}
                  <tr>
                    {#if manyModels(provider)}<td class="cell-check"><Checkbox hideLabel label={t("upstream.selectNamed", { id: model.modelId })} checked={viewOf(provider.id).selected.includes(model.modelId)} onchange={(on) => choose(provider, [model.modelId], on)} /></td>{/if}
                    <td class="cell-primary">
                      <div class="cell">
                        <span class="cell-title model-line"><IdText text={model.modelId} mono={false} />{@render probeMark(model)}</span>
                        {#if model.displayName}<span class="cell-sub">{model.displayName}</span>{/if}
                        {@render healthResult(provider.id, model.modelId)}
                        {#if coolingOf(provider.id, model.modelId)}{@const rest = coolingOf(provider.id, model.modelId)!}
                          <span><Badge tone="warn" dot title={datetimeFull(rest.until)}>{t("slots.cooling", { when: relative(rest.until, now) })}</Badge></span>
                        {/if}
                        {@render testError(key)}
                      </div>
                    </td>
                    <td class="cell-nowrap">
                      <div class="cell">
                        <span class="fg-2" title={model.effectiveProtocol}>{protocolLabel(model.effectiveProtocol, model.effective.kind !== "chat")}</span>
                        {#if protocolOverride(model, provider.protocol).protocol === "pinned"}<span class="cell-sub" title={t("catalog.overridePinnedTip")}>{t("catalog.overridePinned")}</span>
                        {:else if protocolOverride(model, provider.protocol).protocol === "own"}<span class="cell-sub">{t("catalog.override")}</span>{/if}
                        {#if protocolOverride(model, provider.protocol).endpoint}<span class="cell-sub" title={t("catalog.customEndpointTip")}>{t("catalog.customEndpoint")}</span>{/if}
                      </div>
                    </td>
                    <td class="cell-nowrap fg-2">
                      <div class="cell">
                        <!-- A speech, image or embedding model says what it is for; vision and the window concern chat models. -->
                        <span>{model.effective.kind !== "chat" ? modelKindLabel(model.effective.kind) : model.effectiveVision ? t("slots.vision") : t("slots.textOnly")}</span>
                        {#if ISOLATED_MODEL_KINDS.includes(model.effective.kind)}<span class="cell-sub">{t("catalog.isolated")}</span>{/if}
                        {#if modelTags(model).length}
                          <span class="model-tags">
                            {#each modelTags(model) as tag (tag)}
                              <Badge tone="neutral">{t(MODEL_TAG_LABELS[tag])}</Badge>
                            {/each}
                          </span>
                        {/if}
                        {#if model.effective.kind === "chat" || model.contextWindow !== null}
                          <span class="cell-sub"><span class="meta"><span>{model.contextWindow !== null ? t("catalog.window", { n: tokensShort(model.contextWindow) }) : t("catalog.windowDefault")}</span>{#if model.maxOutputTokens !== null && model.effective.kind === "chat"}<span>{t("catalog.maxOut", { n: tokensShort(model.maxOutputTokens) })}</span>{/if}</span></span>
                        {/if}
                        {#if model.tokenRatio !== null}<span class="cell-sub" title={t("catalog.ratioHint")}>{t("catalog.ratio", { ratio: model.tokenRatio.toFixed(2) })}</span>{/if}
                      </div>
                    </td>
                    <td class="num tnum">{model.usage7d?.calls && model.usage7d.cacheRate != null ? percent(model.usage7d.cacheRate, 1) : "—"}</td>
                    <td class="cell-actions">
                      <div class="row-actions">
                        {@render testResult(key)}
                        <!-- Only a model a live test reaches gets the button: music and video are only checked in the listing, the others have no test. -->
                        {#if modelTestMode(model) === "live"}
                          <button class="btn ghost sm" type="button" disabled={running(key)} aria-label={t("probe.testNamed", { name: model.modelId })} onclick={() => runTest(key, provider.id, model.modelId)}>{t("probe.test")}</button>
                        {/if}
                        <button class="btn ghost sm" type="button" aria-label={t("common.editNamed", { name: model.modelId })} onclick={() => (overlay = openOverlay("model", { provider, model }))}>{t("common.edit")}</button>
                        <button class="btn ghost sm danger" type="button" aria-label={t("common.deleteNamed", { name: model.modelId })} disabled={deleting.has(modelKey(provider, model))} onclick={() => deleteModel(provider, model)}>{t("common.delete")}</button>
                      </div>
                    </td>
                  </tr>
                {:else}
                  <tr><td class="empty-cell" colspan="6">
                    <Empty title={t("upstream.noMatch")} hint={t("upstream.tryOther")}>
                      {#snippet action()}<button class="btn sm" type="button" onclick={() => setView(provider.id, { query: "", kind: "all" })}>{t("common.clearFilters")}</button>{/snippet}
                    </Empty>
                  </td></tr>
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
          {#snippet action()}<button class="btn" type="button" onclick={() => (overlay = openOverlay("provider", { provider: null }))}><Icon name="plus" size={16} />{t("models.addProvider")}</button>{/snippet}
        </Empty>
      </div>
    {/each}
  </Section>
{/if}

{#if overlay.kind === "fallback"}
  <FallbackDrawer current={overview?.fallback ?? null} {providers} onclose={closeOverlay} onsaved={closeAndReload} />
{:else if overlay.kind === "slot"}
  {@const slotName = overlay.slot}
  <SlotDrawer slot={slotName} current={slots.find((s) => s.slot === slotName) ?? null} {providers} onclose={closeOverlay} onchanged={() => void load()} onsaved={() => {
    // A probe still running for the model the slot held is dropped: its answer is about the old model.
    delete probes["slot:" + slotName];
    closeAndReload();
  }} />
{:else if overlay.kind === "provider"}
  <ProviderDrawer provider={overlay.provider} existing={providers.map((p) => p.id)} {presets} {routing} onclose={closeOverlay} onsaved={closeAndReload} />
{:else if overlay.kind === "model"}
  <ModelDrawer provider={overlay.provider} model={overlay.model} {goUrls} kinds={modelKinds} onclose={closeOverlay} onsaved={closeAndReload} />
{:else if overlay.kind === "upstream"}
  <UpstreamPicker provider={overlay.provider} onclose={closeAndReload} />
{:else if overlay.kind === "media" && media}
  <MediaDrawer current={media.values} ownersExempt={media.ownersExempt} onclose={closeOverlay} onsaved={(settings) => { media = mediaOf(settings); closeOverlay(); }} />
{/if}

<style>
  /* "Answered by" and the model on one line; the model clips first. */
  .slot-backup { display: flex; align-items: center; gap: 6px; min-width: 0; }
  /* The plugin choice of a media slot: one wrapping row under the model, the picker never wider than the cell. */
  .slot-plugin { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; min-width: 0; }
  .slot-plugin :global(.slot-plugin-pick) { width: 200px; max-width: 100%; }
  .fb-candidates { border-top: var(--hairline) solid var(--border); padding-block: 12px; }
  /* The tools above a provider's model table: the health check, then the search and the kind filter. */
  .catalog-tools { display: grid; gap: 8px; min-width: 0; padding: 10px 20px; border-bottom: var(--hairline) solid var(--border); }
  .catalog-tools .search { flex-basis: 200px; }
  /* Three actions do not fit one line of a phone: they wrap inside the band instead of leaving the card. */
  .card-band > .catalog-actions { flex-shrink: 1; flex-wrap: wrap; min-width: 0; }
  .health-bar { background: var(--bg-subtle); }
  /* The last live test of a saved model: a small round mark that stays on the line of the model's name. */
  .model-line { flex-wrap: nowrap; }
  .model-tags { display: flex; flex-wrap: wrap; gap: 4px; }
  .probe-mark { display: inline-grid; place-items: center; flex-shrink: 0; width: 16px; height: 16px; border-radius: var(--r-full); }
  .probe-mark.ok { background: var(--ok-soft); color: var(--ok-fg); }
  .probe-mark.bad { background: var(--danger-soft); color: var(--danger-fg); }
  .cell-check { width: 1%; padding-right: 0; }
  @media (max-width: 860px) {
    .catalog-tools { padding-inline: 16px; }
  }
  /* On a phone the actions take a line of their own and start under the caption (a ghost button's label is inset by its padding). */
  @media (max-width: 560px) {
    .card-band > .catalog-actions { justify-content: flex-start; width: 100%; margin-left: -10px; }
  }
  .fb-candidate-list { display: grid; gap: 10px; margin: 0; padding: 0; list-style: none; }
  .fb-candidate-list li { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; min-width: 0; font-size: var(--text-sm); line-height: var(--lh-sm); }
</style>
