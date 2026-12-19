<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Select from "../../components/Select.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { ExtendedCap, ModelKind, Protocol, Provider, ProviderModel } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { BASE_MODEL_KINDS, MODEL_KINDS, modelKindLabel, PROTOCOL_OPTIONS, protocolLabel } from "../labels";
  import { EXTENDED_CAPS, extendedCapsPatch, statedOf, type Stated } from "./capabilities";
  import { endpointProblem, endpointTail, kindFromName, withoutTail } from "./validate";

  let { provider, model, goUrls, kinds = BASE_MODEL_KINDS, onclose, onsaved }: {
    provider: Provider; model: ProviderModel | null; goUrls: Record<Protocol, string>;
    /** The kinds this service stores on a model. */
    kinds?: readonly ModelKind[];
    onclose: () => void; onsaved: () => void;
  } = $props();

  const editing = model !== null;
  let modelId = $state(model?.modelId ?? "");
  let displayName = $state(model?.displayName ?? "");
  let protocol = $state<string>(model?.protocol ?? "");
  let baseUrl = $state(model?.baseUrl ?? "");
  let vision = $state(model?.supportsVision === true ? "yes" : model?.supportsVision === false ? "no" : "auto");
  /** What the model is for; "auto" leaves it to the name (DU-98). */
  let kindChoice = $state<string>(model?.kind ?? "auto");
  let windowText = $state(model?.contextWindow != null ? String(model.contextWindow) : "");
  let outputText = $state(model?.maxOutputTokens != null ? String(model.maxOutputTokens) : "");
  /** A capability the operator can state: "auto" leaves it to the built-in catalog and the model's name. */
  type Tri = "auto" | "yes" | "no";
  const triOf = (value: boolean | null | undefined): Tri => (value === true ? "yes" : value === false ? "no" : "auto");
  const fromTri = (value: Tri): boolean | null => (value === "auto" ? null : value === "yes");
  const CAPS = [
    { key: "supportsTools", eff: "tools", label: "mdrawer.cap.tools", hint: "mdrawer.cap.toolsHint" },
    { key: "supportsStreaming", eff: "streaming", label: "mdrawer.cap.streaming", hint: "mdrawer.cap.streamingHint" },
    { key: "supportsDocuments", eff: "documents", label: "mdrawer.cap.documents", hint: "mdrawer.cap.documentsHint" },
    { key: "supportsReasoning", eff: "reasoning", label: "mdrawer.cap.reasoning", hint: "mdrawer.cap.reasoningHint" },
    { key: "supportsJsonSchema", eff: "jsonSchema", label: "mdrawer.cap.jsonSchema", hint: "mdrawer.cap.jsonSchemaHint" },
    { key: "nativeSearch", eff: "nativeSearch", label: "mdrawer.cap.nativeSearch", hint: "mdrawer.cap.nativeSearchHint" },
  ] as const;
  type CapKey = (typeof CAPS)[number]["key"];
  let caps = $state<Record<CapKey, Tri>>({
    supportsTools: triOf(model?.supportsTools), supportsStreaming: triOf(model?.supportsStreaming), supportsDocuments: triOf(model?.supportsDocuments),
    supportsReasoning: triOf(model?.supportsReasoning), supportsJsonSchema: triOf(model?.supportsJsonSchema), nativeSearch: triOf(model?.nativeSearch),
  });
  /**
   * Multimodal abilities stated for the model (v0.6.25). The service keeps a stated one for good: it can be turned
   * to the other answer, never back to "not stated", so "auto" is offered only while nothing was stated.
   */
  const extStored = (key: ExtendedCap) => statedOf(model?.capabilities?.[key]);
  let ext = $state<Record<ExtendedCap, Stated>>({
    audioIn: extStored("audioIn"), videoIn: extStored("videoIn"), interactions: extStored("interactions"), multiTurnImage: extStored("multiTurnImage"),
  });
  const extOptions = (key: ExtendedCap) => [
    ...(extStored(key) === "auto" ? [{ value: "auto" as Stated, label: t("mdrawer.visionAuto") }] : []),
    { value: "yes" as Stated, label: t("mdrawer.yes") }, { value: "no" as Stated, label: t("mdrawer.no") },
  ];
  /** Prices in US dollars per million tokens; empty = not stated. */
  const PRICES = [
    { key: "priceIn", label: "mdrawer.price.in" },
    { key: "priceOut", label: "mdrawer.price.out" },
    { key: "priceCached", label: "mdrawer.price.cached" },
  ] as const;
  type PriceKey = (typeof PRICES)[number]["key"];
  const textOf = (value: number | null | undefined) => (value != null ? String(value) : "");
  let prices = $state<Record<PriceKey, string>>({ priceIn: textOf(model?.priceIn), priceOut: textOf(model?.priceOut), priceCached: textOf(model?.priceCached) });
  /** US dollars per million characters, for a speech model (DU-91); empty = not stated. */
  let charPrice = $state(textOf(model?.pricePerMChars));
  const PRICE_MAX = 100_000;
  const priceError = (key: PriceKey) => {
    const text = prices[key].trim();
    if (!text) return "";
    const n = Number(text);
    return Number.isFinite(n) && n >= 0 && n <= PRICE_MAX ? "" : t("mdrawer.priceInvalid", { max: PRICE_MAX });
  };
  const priceOrNull = (key: PriceKey) => (prices[key].trim() ? Number(prices[key].trim()) : null);
  /** Where the answer for an empty field comes from. */
  const sourceOf = $derived(model?.defaults.listed ? t("mdrawer.srcCatalog") : t("mdrawer.srcName"));
  const yesNo = (value: boolean) => (value ? t("mdrawer.yes") : t("mdrawer.no"));
  /** "Auto" names what it means now; only a saved model has an answer to name. */
  function capAuto(effKey: (typeof CAPS)[number]["eff"]): string {
    if (!model) return t("mdrawer.visionAuto");
    const value = model.defaults[effKey];
    return value === null ? t("mdrawer.capAutoProtocol") : t("mdrawer.capAutoNow", { v: yesNo(value), src: sourceOf });
  }
  function priceHint(key: PriceKey): string {
    if (!model) return t("mdrawer.priceBlank");
    if (key === "priceCached" && (priceOrNull("priceIn") !== null || model.defaults.priceCached === null)) return t("mdrawer.cacheDefault");
    const value = model.defaults[key];
    return value === null ? t("mdrawer.priceUnknown") : t("mdrawer.priceNow", { v: value, src: sourceOf });
  }
  const hasMeta = $derived(Boolean(model) && (CAPS.some((c) => model![c.key] !== null) || PRICES.some((p) => model![p.key] !== null)));
  const metaSourceLabel = $derived(model ? t(model.metaSource === "provider" ? "mdrawer.meta.provider" : model.metaSource === "preset" ? "mdrawer.meta.preset" : "mdrawer.meta.manual") : "");
  const charPriceError = $derived.by(() => {
    const text = charPrice.trim();
    if (!text) return "";
    const n = Number(text);
    return Number.isFinite(n) && n >= 0 && n <= PRICE_MAX ? "" : t("mdrawer.priceInvalid", { max: PRICE_MAX });
  });
  const priceProblem = $derived(PRICES.some((p) => priceError(p.key)) || Boolean(charPriceError));
  /** The kind in effect: the one chosen, else what the name says (the service's rule). */
  const guessedKind = $derived(model?.defaults.kind ?? kindFromName(modelId.trim()));
  const kind = $derived(kindChoice === "auto" ? guessedKind : kindChoice);
  const kindOptions = $derived([
    { value: "auto", label: t("mdrawer.kindAuto", { kind: modelKindLabel(guessedKind) }) },
    ...MODEL_KINDS.filter((value) => kinds.includes(value) || value === model?.kind).map((value) => ({ value: value as string, label: modelKindLabel(value) })),
  ]);

  /**
   * Where a setting's value comes from: left to the service ("auto"), stated by the operator ("manual"), or stored
   * when the model was imported from the provider's own listing or a preset and not changed since.
   */
  type Origin = "auto" | "manual" | "listed" | "preset";
  function originOf(choice: string, stored: string): Origin {
    if (choice === "auto") return "auto";
    if (!model || model.metaSource === "manual" || choice !== stored) return "manual";
    return model.metaSource === "preset" ? "preset" : "listed";
  }
  /** What "auto" would answer for a capability; only a saved model has an answer to name. */
  function capWould(effKey: (typeof CAPS)[number]["eff"]): string {
    const value = model?.defaults[effKey];
    return value === null || value === undefined ? "" : yesNo(value);
  }

  let busy = $state(false);
  let submitted = $state(false);
  let error = $state("");

  const goHint = $derived(provider.id === "opencode-go" && protocol ? goUrls[protocol as Protocol] : "");
  const inherited = $derived(goHint || provider.baseUrl);
  const key = $derived(modelId.trim());
  // The service saves a model by id, so adding one that is already in the catalog would overwrite its settings.
  const idError = $derived(editing ? "" : !key ? (submitted ? t("mdrawer.idRequired") : "") : provider.models.some((m) => m.modelId === key) ? t("mdrawer.idTaken") : "");
  const baseUrlError = $derived.by(() => {
    const problem = endpointProblem(baseUrl.trim());
    return problem === "invalid" ? t("pdrawer.baseUrlInvalid") : problem === "parts" ? t("pdrawer.baseUrlParts") : "";
  });
  /** An endpoint path pasted at the end (`/audio/speech`): the service leaves it out anyway; the form offers to cut it. */
  const tail = $derived(endpointTail(baseUrl.trim()));
  /** "Auto-detect" names what it detects now; that is only known for a saved model without its own setting. */
  const autoLabel = $derived(model && model.supportsVision === null
    ? t("mdrawer.visionAutoNow", { v: model.effectiveVision ? t("mdrawer.visionYes") : t("mdrawer.visionNo") })
    : t("mdrawer.visionAuto"));

  /** Empty = no setting (null); otherwise a whole number of at least `min`. */
  function limitProblem(raw: string, min: number): string {
    const text = raw.trim();
    if (!text) return "";
    const n = Number(text);
    return Number.isInteger(n) && n >= min ? "" : t("mdrawer.limitMin", { min });
  }
  const windowError = $derived(limitProblem(windowText, 1000));
  const outputError = $derived(limitProblem(outputText, 1));
  const limitOrNull = (raw: string) => (raw.trim() ? Number(raw.trim()) : null);

  const snapshot = () => JSON.stringify([modelId, displayName, protocol, baseUrl, vision, kindChoice, windowText.trim(), outputText.trim(), caps, ext, prices, charPrice.trim()]);
  const baseline = snapshot();
  const dirty = $derived(snapshot() !== baseline);

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    submitted = true;
    if (!key || idError || baseUrlError || windowError || outputError || priceProblem) return;
    busy = true;
    error = "";
    try {
      await api("providers/" + enc(provider.id) + "/models", "POST", {
        modelId: key, displayName: displayName.trim(), protocol: protocol || null,
        baseUrl: baseUrl.trim() || null, supportsVision: vision === "auto" ? null : vision === "yes",
        contextWindow: limitOrNull(windowText), maxOutputTokens: limitOrNull(outputText),
        supportsTools: fromTri(caps.supportsTools), supportsStreaming: fromTri(caps.supportsStreaming), supportsDocuments: fromTri(caps.supportsDocuments),
        supportsReasoning: fromTri(caps.supportsReasoning), supportsJsonSchema: fromTri(caps.supportsJsonSchema), nativeSearch: fromTri(caps.nativeSearch),
        priceIn: priceOrNull("priceIn"), priceOut: priceOrNull("priceOut"), priceCached: priceOrNull("priceCached"),
        kind: kindChoice === "auto" ? null : kindChoice,
        pricePerMChars: charPrice.trim() ? Number(charPrice.trim()) : null,
        // Left out when nothing changed: the stored abilities stay as they are.
        capabilities: extendedCapsPatch(model?.capabilities, ext),
      });
      toast(t(editing ? "mdrawer.savedToast" : "mdrawer.addedToast", { id: key }));
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={editing ? t("mdrawer.editTitle") : t("mdrawer.createTitle")} subtitle={t("mdrawer.sub", { id: provider.id, protocol: protocolLabel(provider.protocol) })} {dirty} {busy} {onclose}>
  <form id="model-form" class="form" onsubmit={save} novalidate>
    <div class="form-grid">
      <Field label={t("mdrawer.modelId")} error={idError}>
        <input class="input mono" bind:value={modelId} readonly={editing} placeholder="minimax-m2.5" required maxlength="128" autocomplete="off" spellcheck="false" aria-invalid={Boolean(idError)} />
      </Field>
      <Field label={t("mdrawer.alias")} optional><input class="input" bind:value={displayName} maxlength="128" placeholder="MiniMax M2.5" /></Field>
      <Field label={t("mdrawer.protocol")} hint={t("mdrawer.protocolHint")}>
        <Select label={t("mdrawer.protocol")} bind:value={protocol}
          options={[{ value: "", label: t("mdrawer.followProvider", { protocol: protocolLabel(provider.protocol) }) }, ...PROTOCOL_OPTIONS.map((p) => ({ value: p as string, label: protocolLabel(p), hint: p }))]} />
      </Field>
      <Field label={t("mdrawer.kind")}>
        <Select label={t("mdrawer.kind")} bind:value={kindChoice} options={kindOptions} />
        {#snippet hintContent()}{@render origin(originOf(kindChoice, model?.kind ?? "auto"), modelKindLabel(guessedKind), t("mdrawer.kindHint"))}{/snippet}
      </Field>
      <Field label={t("mdrawer.vision")}>
        <Select label={t("mdrawer.vision")} bind:value={vision}
          options={[{ value: "auto", label: autoLabel }, { value: "yes", label: t("mdrawer.visionYes") }, { value: "no", label: t("mdrawer.visionNo") }]} />
        {#snippet hintContent()}{@render origin(originOf(vision, triOf(model?.supportsVision)), model ? t(model.defaults.vision ? "mdrawer.visionYes" : "mdrawer.visionNo") : "", "")}{/snippet}
      </Field>
      <Field label={t("mdrawer.window")} optional hint={t("mdrawer.windowHint")} error={windowError}>
        <input class="input tnum" type="number" min="1000" step="1" inputmode="numeric" bind:value={windowText} placeholder="128000" aria-invalid={Boolean(windowError)} />
      </Field>
      <Field label={t("mdrawer.maxOut")} optional hint={t("mdrawer.maxOutHint")} error={outputError}>
        <input class="input tnum" type="number" min="1" step="1" inputmode="numeric" bind:value={outputText} placeholder="8192" aria-invalid={Boolean(outputError)} />
      </Field>
      {#if model && model.tokenRatio !== null}
        <p class="fg-2 span">{t("mdrawer.ratio", { ratio: model.tokenRatio.toFixed(2) })}</p>
      {/if}
      <Field label={t("mdrawer.baseUrl")} optional span hint={t("mdrawer.baseUrlHint", { url: inherited }) + (goHint ? t("mdrawer.goHint") : "")} error={baseUrlError}>
        <input class="input mono" type="url" bind:value={baseUrl} placeholder={inherited} spellcheck="false" aria-invalid={Boolean(baseUrlError)} />
        {#if tail}
          <div class="field-note">
            <span class="grow">{t("pdrawer.tailFound", { tail })}</span>
            <button class="btn sm" type="button" onclick={() => (baseUrl = withoutTail(baseUrl.trim()))}>{t("pdrawer.tailCut", { tail })}</button>
          </div>
        {/if}
      </Field>
    </div>
    <div class="form-section">
      <h3 class="form-section-title">{t("mdrawer.capsTitle")}</h3>
      <p class="field-hint">{t("mdrawer.capsDesc")}</p>
      <div class="form-grid">
        {#each CAPS as cap (cap.key)}
          <Field label={t(cap.label)}>
            <Select label={t(cap.label)} bind:value={caps[cap.key]}
              options={[{ value: "auto", label: capAuto(cap.eff) }, { value: "yes", label: t("mdrawer.yes") }, { value: "no", label: t("mdrawer.no") }]} />
            {#snippet hintContent()}{@render origin(originOf(caps[cap.key], triOf(model?.[cap.key])), capWould(cap.eff), t(cap.hint))}{/snippet}
          </Field>
        {/each}
      </div>
    </div>
    <div class="form-section">
      <h3 class="form-section-title">{t("mdrawer.extTitle")}</h3>
      <p class="field-hint">{t("mdrawer.extDesc")}</p>
      <div class="form-grid">
        {#each EXTENDED_CAPS as cap (cap.key)}
          <Field label={t(cap.label)} hint={t(cap.hint)}>
            <Select label={t(cap.label)} bind:value={ext[cap.key]} options={extOptions(cap.key)} />
          </Field>
        {/each}
      </div>
    </div>
    <div class="form-section">
      <h3 class="form-section-title">{t("mdrawer.pricesTitle")}</h3>
      <p class="field-hint">{t("mdrawer.pricesDesc")}</p>
      <div class="form-grid three">
        {#each PRICES as price (price.key)}
          <Field label={t(price.label)} optional hint={priceHint(price.key)} error={priceError(price.key)}>
            <input class="input tnum" type="text" inputmode="decimal" autocomplete="off" bind:value={prices[price.key]} aria-invalid={Boolean(priceError(price.key))} />
          </Field>
        {/each}
      </div>
      {#if kind === "tts"}
        <div class="form-grid">
          <Field label={t("mdrawer.price.chars")} optional hint={t("mdrawer.price.charsHint")} error={charPriceError}>
            <input class="input tnum" type="text" inputmode="decimal" autocomplete="off" bind:value={charPrice} aria-invalid={Boolean(charPriceError)} />
          </Field>
        </div>
      {/if}
      {#if hasMeta}<p class="fg-2">{t("mdrawer.metaSource", { src: metaSourceLabel })}</p>{/if}
    </div>
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose} disabled={busy}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="model-form" disabled={busy || priceProblem || Boolean(idError || baseUrlError || windowError || outputError)}>{busy ? t("common.saving") : editing ? t("common.save") : t("mdrawer.add")}</button>
  {/snippet}
</Drawer>

<!-- Who decides a setting now, what the service would decide on its own, then what the setting is for. -->
{#snippet origin(from: Origin, would: string, hint: string)}
  <span class="origin" data-origin={from}>
    {#if from === "auto"}<Badge outline>{t("mdrawer.tag.auto")}</Badge>
    {:else if from === "manual"}<Badge tone="warn">{t("mdrawer.tag.manual")}</Badge>
    {:else if from === "preset"}<Badge tone="accent">{t("mdrawer.tag.preset")}</Badge>
    {:else}<Badge tone="accent">{t("mdrawer.tag.listed")}</Badge>{/if}
    {#if from !== "auto" && would}<span>{t("mdrawer.autoWouldBe", { v: would })}</span>{/if}
    {#if hint}<span>{hint}</span>{/if}
  </span>
{/snippet}

<style>
  .origin { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; min-width: 0; }
</style>
