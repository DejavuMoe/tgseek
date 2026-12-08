<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import Select from "../../components/Select.svelte";
  import { api, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { Preset, Protocol, Provider, ProxyMode, ProxyRouting } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { PROTOCOL_OPTIONS, PROXY_MODES, proxyModeLabel } from "../labels";

  let { provider, presets, routing, onclose, onsaved }: {
    provider: Provider | null; presets: Preset[]; routing: ProxyRouting | null; onclose: () => void; onsaved: () => void;
  } = $props();

  const editing = provider !== null;
  let preset = $state(editing ? "" : (presets[0]?.id ?? ""));
  let id = $state(provider?.id ?? presets[0]?.id ?? "");
  let protocol = $state<Protocol>(provider?.protocol ?? presets[0]?.protocol ?? "openai");
  let baseUrl = $state(provider?.baseUrl ?? presets[0]?.baseUrl ?? "");
  let apiKey = $state("");
  let headers = $state("");
  let enabled = $state(provider?.enabled ?? true);
  let proxy = $state<ProxyMode>(routing?.providers[provider?.id ?? ""] ?? "inherit");
  let busy = $state(false);
  let error = $state("");

  const presetInfo = $derived(presets.find((p) => p.id === preset));

  function applyPreset(value: string) {
    preset = value;
    const p = presets.find((item) => item.id === value);
    if (!p) return;
    id = p.id; protocol = p.protocol; baseUrl = p.baseUrl;
  }

  function parseHeaders(): Record<string, string> | undefined | null {
    const lines = headers.split("\n").map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return undefined;
    const out: Record<string, string> = {};
    for (const line of lines) {
      const index = line.indexOf(":");
      if (index <= 0) return null;
      out[line.slice(0, index).trim()] = line.slice(index + 1).trim();
    }
    return out;
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    const extraHeaders = parseHeaders();
    if (extraHeaders === null) { error = t("pdrawer.headerFormat"); return; }
    if (!editing && !apiKey.trim() && presetInfo?.requiresApiKey !== false) { error = t("pdrawer.keyRequired"); return; }
    busy = true;
    error = "";
    const key = id.trim();
    try {
      await api("providers", "POST", {
        id: key, protocol, baseUrl: baseUrl.trim(), enabled,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : !editing ? { apiKey: "none" } : {}),
        ...(extraHeaders ? { extraHeaders } : {}),
      });
      if (routing) {
        const providers = { ...routing.providers };
        if (proxy === "inherit") delete providers[key];
        else providers[key] = proxy;
        if ((routing.providers[key] ?? "inherit") !== proxy) await api("settings", "PUT", { proxyRouting: { ...routing, providers } });
      }
      toast(t(editing ? "pdrawer.savedToast" : "pdrawer.addedToast", { id: key }));
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={editing ? t("pdrawer.editTitle") : t("pdrawer.createTitle")} subtitle={editing ? t("pdrawer.editSub", { id: provider!.id }) : t("pdrawer.createSub")} {onclose}>
  <form id="provider-form" class="form" onsubmit={save}>
    {#if !editing}
      <Field label={t("pdrawer.preset")} hint={presetInfo?.note ?? ""}>
        <Select label={t("pdrawer.preset")} value={preset} onchange={applyPreset} options={[...presets.map((p) => ({ value: p.id, label: p.name })), { value: "", label: t("pdrawer.custom") }]} />
      </Field>
    {/if}
    <div class="form-grid">
      <Field label={t("pdrawer.id")} hint={t("pdrawer.idHint")}><input class="input mono" bind:value={id} readonly={editing} required /></Field>
      <Field label={t("pdrawer.protocol")}><Select label={t("pdrawer.protocol")} bind:value={protocol} options={PROTOCOL_OPTIONS.map((p) => ({ value: p as Protocol, label: p as string }))} /></Field>
      <Field label={t("pdrawer.baseUrl")} span><input class="input mono" type="url" bind:value={baseUrl} placeholder="https://api.example.com/v1" required /></Field>
      <Field label={t("pdrawer.apiKey")} span hint={t("pdrawer.apiKeyHint")}>
        <input class="input mono" type="password" bind:value={apiKey} autocomplete="off"
          placeholder={editing ? t("pdrawer.apiKeyKeep", { mask: provider!.apiKey }) : presetInfo?.requiresApiKey === false ? t("pdrawer.apiKeyOptional") : "sk-…"} />
      </Field>
      <Field label={t("pdrawer.headers")} optional span hint={t("pdrawer.headersHint")}>
        <textarea class="textarea mono" rows="3" bind:value={headers} placeholder={editing && provider!.headerNames.length ? t("pdrawer.headersKeep", { names: provider!.headerNames.join(", ") }) : "HTTP-Referer: https://example.com"}></textarea>
      </Field>
    </div>
    <Field label={t("pdrawer.proxy")} hint={t("pdrawer.proxyHint")} group>
      <Segmented label={t("pdrawer.proxy")} value={proxy} onchange={(next) => (proxy = next)} options={PROXY_MODES.map((mode) => ({ value: mode, label: proxyModeLabel(mode) }))} />
    </Field>
    <Checkbox bind:checked={enabled} label={t("pdrawer.enabled")} description={t("pdrawer.enabledHint")} />
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="provider-form" disabled={busy}>{busy ? t("common.saving") : editing ? t("common.save") : t("pdrawer.add")}</button>
  {/snippet}
</Drawer>
