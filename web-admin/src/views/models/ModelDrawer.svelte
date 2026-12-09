<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Select from "../../components/Select.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { Protocol, Provider, ProviderModel } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { PROTOCOL_OPTIONS, protocolLabel } from "../labels";
  import { endpointProblem } from "./validate";

  let { provider, model, goUrls, onclose, onsaved }: {
    provider: Provider; model: ProviderModel | null; goUrls: Record<Protocol, string>; onclose: () => void; onsaved: () => void;
  } = $props();

  const editing = model !== null;
  let modelId = $state(model?.modelId ?? "");
  let displayName = $state(model?.displayName ?? "");
  let protocol = $state<string>(model?.protocol ?? "");
  let baseUrl = $state(model?.baseUrl ?? "");
  let vision = $state(model?.supportsVision === true ? "yes" : model?.supportsVision === false ? "no" : "auto");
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
  /** "Auto-detect" names what it detects now; that is only known for a saved model without its own setting. */
  const autoLabel = $derived(model && model.supportsVision === null
    ? t("mdrawer.visionAutoNow", { v: model.effectiveVision ? t("mdrawer.visionYes") : t("mdrawer.visionNo") })
    : t("mdrawer.visionAuto"));

  const snapshot = () => JSON.stringify([modelId, displayName, protocol, baseUrl, vision]);
  const baseline = snapshot();
  const dirty = $derived(snapshot() !== baseline);

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    submitted = true;
    if (!key || idError || baseUrlError) return;
    busy = true;
    error = "";
    try {
      await api("providers/" + enc(provider.id) + "/models", "POST", {
        modelId: key, displayName: displayName.trim(), protocol: protocol || null,
        baseUrl: baseUrl.trim() || null, supportsVision: vision === "auto" ? null : vision === "yes",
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
      <Field label={t("mdrawer.vision")}>
        <Select label={t("mdrawer.vision")} bind:value={vision}
          options={[{ value: "auto", label: autoLabel }, { value: "yes", label: t("mdrawer.visionYes") }, { value: "no", label: t("mdrawer.visionNo") }]} />
      </Field>
      <Field label={t("mdrawer.baseUrl")} optional span hint={t("mdrawer.baseUrlHint", { url: inherited }) + (goHint ? t("mdrawer.goHint") : "")} error={baseUrlError}>
        <input class="input mono" type="url" bind:value={baseUrl} placeholder={inherited} spellcheck="false" aria-invalid={Boolean(baseUrlError)} />
      </Field>
    </div>
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose} disabled={busy}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="model-form" disabled={busy || Boolean(idError || baseUrlError)}>{busy ? t("common.saving") : editing ? t("common.save") : t("mdrawer.add")}</button>
  {/snippet}
</Drawer>
