<script lang="ts">
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import Select from "../../components/Select.svelte";
  import { api, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { Preset, Protocol, Provider, ProxyMode, ProxyRouting } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { PROTOCOL_OPTIONS, protocolLabel, PROXY_MODES, proxyModeLabel } from "../labels";
  import { endpointProblem, endpointTail, HEADER_NAME_RE, PROVIDER_ID_RE, withoutTail } from "./validate";

  let { provider, existing, presets, routing, onclose, onsaved }: {
    provider: Provider | null;
    /** Ids already in use: the service saves a provider by id, so adding one with a taken id would replace it. */
    existing: string[];
    presets: Preset[]; routing: ProxyRouting | null; onclose: () => void; onsaved: () => void;
  } = $props();

  const editing = provider !== null;
  let preset = $state(editing ? "" : (presets[0]?.id ?? ""));
  let id = $state(provider?.id ?? presets[0]?.id ?? "");
  let protocol = $state<Protocol>(provider?.protocol ?? presets[0]?.protocol ?? "openai");
  let baseUrl = $state(provider?.baseUrl ?? presets[0]?.baseUrl ?? "");
  let apiKey = $state("");
  /** Further keys of the same account, used in turn when one is refused or rate limited. A saved key is only its masked form. */
  type ExtraKey = { id: number; value: string; saved: boolean; ref?: string };
  /** The service allows this many further keys (`MAX_EXTRA_API_KEYS`). */
  const MAX_EXTRA_KEYS = 7;
  let nextKeyId = 0;
  let extraKeys = $state<ExtraKey[]>((provider?.apiKeys ?? []).map((value, index) => ({ id: nextKeyId++, value, saved: true, ref: provider?.apiKeyRefs?.[index] })));
  let headers = $state("");
  let clearHeaders = $state(false);
  let enabled = $state(provider?.enabled ?? true);
  const initialProxy: ProxyMode = routing?.providers[provider?.id ?? ""] ?? "inherit";
  let proxy = $state<ProxyMode>(initialProxy);
  let busy = $state(false);
  let submitted = $state(false);
  let error = $state("");

  const presetInfo = $derived(presets.find((p) => p.id === preset));
  const key = $derived(id.trim());
  const keyRequired = $derived(!editing && presetInfo?.requiresApiKey !== false);

  const idError = $derived.by(() => {
    if (editing) return "";
    if (!key) return submitted ? t("pdrawer.idRequired") : "";
    if (!PROVIDER_ID_RE.test(key)) return t("pdrawer.idInvalid");
    return existing.includes(key) ? t("pdrawer.idTaken") : "";
  });
  /** An endpoint path pasted at the end (`/chat/completions`, `/audio/speech`): the service leaves it out anyway (DU-98). */
  const tail = $derived(endpointTail(baseUrl.trim()));
  const baseUrlError = $derived.by(() => {
    const value = baseUrl.trim();
    if (!value) return submitted ? t("pdrawer.baseUrlRequired") : "";
    const problem = endpointProblem(value);
    return problem === "invalid" ? t("pdrawer.baseUrlInvalid") : problem === "parts" ? t("pdrawer.baseUrlParts") : "";
  });
  const keyError = $derived(submitted && keyRequired && !apiKey.trim() ? t("pdrawer.keyRequired") : "");
  /** One `Name: value` per line; blank leaves the saved headers as they are. */
  const parsedHeaders = $derived.by((): { value?: Record<string, string>; error: string } => {
    if (clearHeaders) return { error: "" };
    const lines = headers.split("\n").map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return { error: "" };
    const out: Record<string, string> = {};
    for (const line of lines) {
      const index = line.indexOf(":");
      if (index <= 0) return { error: t("pdrawer.headerFormat") };
      const name = line.slice(0, index).trim();
      if (!HEADER_NAME_RE.test(name)) return { error: t("pdrawer.headerName", { name }) };
      out[name] = line.slice(index + 1).trim();
    }
    return { value: out, error: "" };
  });
  const invalid = $derived(Boolean(idError || baseUrlError || keyError || parsedHeaders.error));

  /** The further keys as they are sent: a masked entry keeps its stored key, a typed one is new; blank rows are dropped. */
  const extraKeyValues = () => extraKeys.map((item) => item.value.trim()).filter(Boolean);
  const snapshot = () => JSON.stringify([id, protocol, baseUrl, apiKey, headers, clearHeaders, enabled, proxy, extraKeyValues()]);
  const baseline = snapshot();
  const dirty = $derived(snapshot() !== baseline);

  /** A preset fills in the id, protocol and endpoint; "Custom" empties them so nothing of the last preset stays. */
  function applyPreset(value: string) {
    preset = value;
    const p = presets.find((item) => item.id === value);
    if (p) { id = p.id; protocol = p.protocol; baseUrl = p.baseUrl; }
    else { id = ""; protocol = "openai"; baseUrl = ""; }
  }

  async function saveRoute(): Promise<void> {
    // Read the routing again right before writing it: the System page may have changed it since this page loaded.
    const { settings } = await api<{ settings: { proxyRouting: ProxyRouting } }>("settings");
    const latest = settings.proxyRouting;
    if ((latest.providers[key] ?? "inherit") === proxy) return;
    const providers = { ...latest.providers };
    if (proxy === "inherit") delete providers[key];
    else providers[key] = proxy;
    await api("settings", "PUT", { proxyRouting: { ...latest, providers } });
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    submitted = true;
    if (invalid) { error = ""; return; }
    busy = true;
    error = "";
    try {
      await api("providers", "POST", {
        id: key, protocol, baseUrl: baseUrl.trim(), enabled,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : !editing ? { apiKey: "none" } : {}),
        ...(JSON.stringify(extraKeyValues()) !== JSON.stringify(provider?.apiKeys ?? []) ? {
          apiKeys: extraKeyValues(),
          apiKeyRefs: extraKeys.filter((item) => item.value.trim()).map((item) => item.ref ?? null),
        } : {}),
        ...(clearHeaders ? { extraHeaders: {} } : parsedHeaders.value ? { extraHeaders: parsedHeaders.value } : {}),
      });
    } catch (err) {
      error = errorText(err);
      busy = false;
      return;
    }
    // The provider is saved at this point: a failed route change is reported, not retried as a second save.
    try {
      if (routing && proxy !== initialProxy) await saveRoute();
      toast(t(editing ? "pdrawer.savedToast" : "pdrawer.addedToast", { id: key }));
    } catch (err) {
      toast(t("pdrawer.routeFailed", { id: key, error: errorText(err) }), "danger");
    } finally {
      busy = false;
    }
    onsaved();
  }
</script>

<Drawer title={editing ? t("pdrawer.editTitle") : t("pdrawer.createTitle")} subtitle={editing ? t("pdrawer.editSub", { id: provider!.id }) : t("pdrawer.createSub")} {dirty} {busy} {onclose}>
  <form id="provider-form" class="form" onsubmit={save} novalidate>
    {#if !editing}
      <Field label={t("pdrawer.preset")} hint={presetInfo?.note ?? ""}>
        <Select label={t("pdrawer.preset")} value={preset} onchange={applyPreset} options={[...presets.map((p) => ({ value: p.id, label: p.name })), { value: "", label: t("pdrawer.custom") }]} />
      </Field>
    {/if}
    <div class="form-grid">
      <Field label={t("pdrawer.id")} hint={t("pdrawer.idHint")} error={idError}>
        <input class="input mono" bind:value={id} readonly={editing} required maxlength="32" autocomplete="off" spellcheck="false" placeholder="my-provider" aria-invalid={Boolean(idError)} />
      </Field>
      <Field label={t("pdrawer.protocol")}>
        <Select label={t("pdrawer.protocol")} bind:value={protocol} options={PROTOCOL_OPTIONS.map((p) => ({ value: p as Protocol, label: protocolLabel(p), hint: p }))} />
      </Field>
      <Field label={t("pdrawer.baseUrl")} span error={baseUrlError}>
        <input class="input mono" type="url" bind:value={baseUrl} placeholder="https://api.example.com/v1" required spellcheck="false" aria-invalid={Boolean(baseUrlError)} />
        {#if tail}
          <div class="field-note">
            <span class="grow">{t("pdrawer.tailFound", { tail })}</span>
            <button class="btn sm" type="button" onclick={() => (baseUrl = withoutTail(baseUrl.trim()))}>{t("pdrawer.tailCut", { tail })}</button>
          </div>
        {/if}
      </Field>
      <Field label={t("pdrawer.apiKey")} span hint={t("pdrawer.apiKeyHint")} error={keyError}>
        <!-- new-password: browsers must not offer a saved login password here. -->
        <input class="input mono" type="password" bind:value={apiKey} autocomplete="new-password" spellcheck="false" aria-invalid={Boolean(keyError)}
          placeholder={editing ? t("pdrawer.apiKeyKeep", { mask: provider!.apiKey }) : keyRequired ? "sk-…" : t("pdrawer.apiKeyOptional")} />
      </Field>
      <Field label={t("pdrawer.extraKeys")} optional span hint={t("pdrawer.extraKeysHint", { max: MAX_EXTRA_KEYS })} group>
        {#if extraKeys.length}
          <ul class="key-list">
            {#each extraKeys as item, index (item.id)}
              <li class="row">
                {#if item.saved}
                  <span class="input mono grow fg-2" title={t("pdrawer.extraKeySavedTip")}>{item.value}</span>
                {:else}
                  <input class="input mono grow" type="password" bind:value={item.value} autocomplete="new-password" spellcheck="false" aria-label={t("pdrawer.extraKeyN", { n: index + 1 })} placeholder="sk-…" />
                {/if}
                <button class="btn ghost icon sm danger" type="button" disabled={busy} aria-label={t("pdrawer.extraKeyRemove", { n: index + 1 })} title={t("pdrawer.extraKeyRemove", { n: index + 1 })}
                  onclick={() => (extraKeys = extraKeys.filter((other) => other.id !== item.id))}><Icon name="x" size={14} /></button>
              </li>
            {/each}
          </ul>
        {/if}
        <div class="row">
          <button class="btn sm" type="button" disabled={busy || extraKeys.length >= MAX_EXTRA_KEYS} onclick={() => (extraKeys = [...extraKeys, { id: nextKeyId++, value: "", saved: false }])}><Icon name="plus" size={14} />{t("pdrawer.extraKeyAdd")}</button>
          {#if extraKeys.length >= MAX_EXTRA_KEYS}<span class="field-hint">{t("pdrawer.extraKeysFull", { max: MAX_EXTRA_KEYS })}</span>{/if}
        </div>
      </Field>
      <Field label={t("pdrawer.headers")} optional span hint={t("pdrawer.headersHint")} error={parsedHeaders.error}>
        <textarea class="textarea mono" rows="3" bind:value={headers} disabled={clearHeaders} spellcheck="false" aria-invalid={Boolean(parsedHeaders.error)}
          placeholder={editing && provider!.headerNames.length ? t("pdrawer.headersKeep", { names: provider!.headerNames.join(", ") }) : "HTTP-Referer: https://example.com"}></textarea>
      </Field>
    </div>
    {#if editing && provider!.headerNames.length}
      <Checkbox bind:checked={clearHeaders} label={t("pdrawer.clearHeaders", { n: provider!.headerNames.length })} />
    {/if}
    <!-- Without the routing settings (they failed to load) the current route is unknown, so it is not offered. -->
    {#if routing}
      <Field label={t("pdrawer.proxy")} hint={t("pdrawer.proxyHint")} group>
        <Segmented label={t("pdrawer.proxy")} value={proxy} onchange={(next) => (proxy = next)} options={PROXY_MODES.map((mode) => ({ value: mode, label: proxyModeLabel(mode) }))} />
      </Field>
    {/if}
    <Checkbox bind:checked={enabled} label={t("pdrawer.enabled")} description={t("pdrawer.enabledHint")} />
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" onclick={onclose} disabled={busy}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="provider-form" disabled={busy || invalid}>{busy ? t("common.saving") : editing ? t("common.save") : t("pdrawer.add")}</button>
  {/snippet}
</Drawer>
<style>
  .key-list { list-style: none; margin: 0 0 8px; padding: 0; display: grid; gap: 8px; }
</style>
