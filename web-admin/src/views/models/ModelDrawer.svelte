<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Select from "../../components/Select.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { Protocol, Provider, ProviderModel } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { PROTOCOL_OPTIONS } from "../labels";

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
  let error = $state("");

  const goHint = $derived(provider.id === "opencode-go" && protocol ? goUrls[protocol as Protocol] : "");
  const inherited = $derived(goHint || provider.baseUrl);

  async function save(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    error = "";
    try {
      await api("providers/" + enc(provider.id) + "/models", "POST", {
        modelId: modelId.trim(), displayName: displayName.trim(), protocol: protocol || null,
        baseUrl: baseUrl.trim() || null, supportsVision: vision === "auto" ? null : vision === "yes",
      });
      toast(t(editing ? "mdrawer.savedToast" : "mdrawer.addedToast", { id: modelId.trim() }));
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={editing ? t("mdrawer.editTitle") : t("mdrawer.createTitle")} subtitle={t("mdrawer.sub", { id: provider.id, protocol: provider.protocol })} {onclose}>
  <form id="model-form" class="form" onsubmit={save}>
    <div class="form-grid">
      <Field label={t("mdrawer.modelId")}><input class="input mono" bind:value={modelId} readonly={editing} placeholder="minimax-m2.5" required /></Field>
      <Field label={t("mdrawer.alias")} optional><input class="input" bind:value={displayName} maxlength="128" placeholder="MiniMax M2.5" /></Field>
      <Field label={t("mdrawer.protocol")} hint={t("mdrawer.protocolHint")}>
        <Select label={t("mdrawer.protocol")} bind:value={protocol}
          options={[{ value: "", label: t("mdrawer.followProvider", { protocol: provider.protocol }) }, ...PROTOCOL_OPTIONS.map((p) => ({ value: p as string, label: p as string }))]} />
      </Field>
      <Field label={t("mdrawer.vision")}>
        <Select label={t("mdrawer.vision")} bind:value={vision}
          options={[{ value: "auto", label: t("mdrawer.visionAuto") }, { value: "yes", label: t("mdrawer.visionYes") }, { value: "no", label: t("mdrawer.visionNo") }]} />
      </Field>
      <Field label={t("mdrawer.baseUrl")} optional span hint={t("mdrawer.baseUrlHint", { url: inherited }) + (goHint ? t("mdrawer.goHint") : "")}>
        <input class="input mono" type="url" bind:value={baseUrl} placeholder={inherited} />
      </Field>
    </div>
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="model-form" disabled={busy}>{busy ? t("common.saving") : editing ? t("common.save") : t("mdrawer.add")}</button>
  {/snippet}
</Drawer>
