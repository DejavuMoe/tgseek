<script lang="ts">
  import QrPanel from "./QrPanel.svelte";
  import Badge from "../../components/Badge.svelte";
  import Checkbox from "../../components/Checkbox.svelte";
  import ConfigEditor from "../../components/ConfigEditor.svelte";
  import CopyButton from "../../components/CopyButton.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import SecretBinder from "../../components/SecretBinder.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import Select from "../../components/Select.svelte";
  import { api, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import { fieldsOf, type FieldSpec } from "../../lib/schema";
  import { createSecret, draftValid, releaseSecret, type SecretDraft } from "../../lib/secrets";
  import type { ChannelInstance, DriverInfo, ProxyMode, Secret } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { PROXY_MODES, proxyModeLabel } from "../labels";

  let { instance, drivers, platform: initialPlatform = "", secrets, vaultConfigured, onclose, onsaved }: {
    /** The instance being edited; null creates a new one. */
    instance: ChannelInstance | null;
    drivers: DriverInfo[];
    platform?: string;
    secrets: Secret[];
    vaultConfigured: boolean;
    onclose: () => void;
    onsaved: () => void;
  } = $props();

  const ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;
  const editing = instance !== null;

  let platform = $state(instance?.platform ?? initialPlatform ?? drivers[0]?.platform ?? "");
  let id = $state(instance?.id ?? "");
  let name = $state(instance?.name ?? "");
  let proxyMode = $state<ProxyMode>(instance?.proxyMode ?? "inherit");
  let config = $state<Record<string, unknown>>({ ...(instance?.config ?? {}) });
  let startNow = $state(false);
  let busy = $state(false);
  let error = $state("");
  let verdict = $state<{ ok: boolean; text: string } | null>(null);

  const driver = $derived(drivers.find((item) => item.platform === platform) ?? null);
  const schema = $derived(driver?.configSchema ?? null);
  /** Fields that hold a vault secret name. */
  const secretFields = $derived(fieldsOf(schema).filter((field) => field.secret));
  const consumer = $derived("channel:" + (id || "<id>"));
  let drafts = $state<Record<string, SecretDraft | null>>({});
  const idBad = $derived(id !== "" && !ID_RE.test(id));
  const origin = location.origin;

  const secretName = (key: string) => (typeof config[key] === "string" ? (config[key] as string) : "");
  function setSecretName(key: string, next: string) {
    const copy = { ...config };
    if (next) copy[key] = next;
    else delete copy[key];
    config = copy;
  }

  /** The vault kind a secret field expects: the schema hint, the driver's only kind, or the best token match. */
  function suggestKind(field: FieldSpec): string {
    if (field.secretKind) return field.secretKind;
    const kinds = (driver?.secretKinds ?? []).filter((kind) => kind !== "*");
    if (kinds.length === 1) return kinds[0]!;
    const tokens = field.key.replace(/Secret$/i, "").split(/(?=[A-Z])|[_-]/).map((token) => token.toLowerCase()).filter(Boolean);
    let best = "";
    let bestScore = 0;
    for (const kind of kinds) {
      const parts = kind.toLowerCase().split(/[_.-]/);
      const score = tokens.filter((token) => parts.includes(token)).length;
      if (score > bestScore) { best = kind; bestScore = score; }
    }
    return best;
  }

  async function validate() {
    if (!driver) return;
    try {
      const result = await api<{ ok: boolean; error?: string; errors?: string[] }>("channels/validate", "POST", { platform, config });
      verdict = result.ok ? { ok: true, text: t("chan.validate.ok") } : { ok: false, text: t("chan.validate.fail", { error: result.error ?? result.errors?.join("; ") ?? "" }) };
    } catch (err) {
      verdict = { ok: false, text: t("chan.validate.fail", { error: errorText(err) }) };
    }
  }

  async function save() {
    if (!driver && !editing) { error = t("chan.noDrivers.title"); return; }
    if (!editing && !ID_RE.test(id)) { error = t("chan.f.idHint"); return; }
    for (const field of secretFields) {
      const draft = drafts[field.key];
      if (draft && !draftValid(draft)) { error = t("secret.draftIncomplete", { field: field.key }); return; }
    }
    busy = true;
    error = "";
    const channelId = editing ? instance!.id : id;
    const target = "channel:" + channelId;
    const writeSecrets = async () => {
      for (const field of secretFields) {
        const draft = drafts[field.key];
        const chosen = secretName(field.key);
        if (draft && draftValid(draft)) await createSecret(draft, target);
        else if (chosen) {
          const secret = secrets.find((item) => item.name === chosen);
          if (secret) await releaseSecret(secret, target);
        }
      }
    };
    try {
      const body = { name: name.trim() || channelId, config, proxyMode };
      let saved: ChannelInstance;
      if (editing) {
        // The instance may be running: release secrets first so the restart triggered by the update can read them.
        await writeSecrets();
        saved = (await api<{ channel: ChannelInstance }>("channels/" + channelId, "PATCH", body)).channel;
      } else {
        // Create stopped (this validates the settings), release the secrets, then start.
        saved = (await api<{ channel: ChannelInstance }>("channels", "POST", { id, platform, ...body, enabled: false })).channel;
        await writeSecrets();
        if (startNow) saved = (await api<{ channel: ChannelInstance }>("channels/" + channelId + "/start", "POST")).channel;
      }
      toast(editing ? t("chan.saved", { name: saved.name }) : t("chan.created", { name: saved.name }));
      onsaved();
      onclose();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={editing ? t("chan.drawer.editTitle", { name: instance!.name }) : t("chan.drawer.createTitle")} subtitle={editing ? t("chan.drawer.editSub") : t("chan.drawer.createSub")} wide {onclose}>
  <div class="form">
    {#if editing}<QrPanel channel={instance!} />{/if}
    {#if editing && !instance!.driverAvailable}<Notice tone="warn">{t("chan.driverMissing")}</Notice>{/if}

    <div class="form-grid">
      <Field label={t("chan.f.platform")}>
        {#if editing}
          <input class="input" value={driver?.name ?? platform} readonly />
        {:else}
          <Select value={platform} onchange={(next) => { platform = next; config = {}; drafts = {}; verdict = null; }} label={t("chan.f.platform")}
            options={drivers.map((item) => ({ value: item.platform, label: item.name, hint: item.pluginId }))} />
        {/if}
      </Field>
      <Field label={t("chan.f.id")} hint={idBad ? t("chan.f.idHint") : editing ? "" : t("chan.f.idHint")}>
        <input class="input mono" bind:value={id} readonly={editing} autocomplete="off" spellcheck="false" placeholder="telegram-main" aria-invalid={idBad} />
      </Field>
      <Field label={t("chan.f.name")} optional span>
        <input class="input" bind:value={name} maxlength="64" />
      </Field>
    </div>

    {#if driver}
      {#if secretFields.length}
        <div class="form-section">
          <h3 class="form-section-title">{t("chan.f.credentials")}</h3>
          <p class="panel-note">{t("chan.f.credentialsHint", { id: id || "…" })}</p>
          {#each secretFields as field (field.key)}
            <SecretBinder label={field.key} hint={field.description} {secrets} {consumer} configured={vaultConfigured}
              suggestedKind={suggestKind(field)} allowedKinds={driver?.secretKinds ?? []} required={field.required}
              bind:name={() => secretName(field.key), (next) => setSecretName(field.key, next)}
              bind:draft={() => drafts[field.key] ?? null, (next) => (drafts[field.key] = next)} />
          {/each}
        </div>
      {/if}
      <div class="form-section">
        <h3 class="form-section-title">{t("chan.f.config")}</h3>
        <ConfigEditor {schema} bind:value={config} exclude={secretFields.map((field) => field.key)} label={t("chan.f.config")} />
      </div>
    {/if}

    <div class="form-section">
      <Field label={t("chan.f.proxy")} hint={t("chan.f.proxyHint")} group>
        <Segmented label={t("chan.f.proxy")} value={proxyMode} onchange={(next) => (proxyMode = next)}
          options={PROXY_MODES.map((mode) => ({ value: mode, label: proxyModeLabel(mode) }))} />
      </Field>
    </div>

    {#if editing}
      <div class="form-section">
        <h3 class="form-section-title">{t("chan.ingress.title")}</h3>
        <p class="panel-note">{t("chan.ingress.desc")}</p>
        <div class="hash-box">
          <span class="field-label">{t("chan.ingress.webhook")}</span>
          <span class="row"><code class="mono truncate grow">{origin + instance!.webhookPath}</code><CopyButton value={origin + instance!.webhookPath} /></span>
        </div>
        <div class="hash-box">
          <span class="field-label">{t("chan.ingress.ws")}</span>
          <span class="row"><code class="mono truncate grow">{origin.replace(/^http/, "ws") + instance!.wsPath}</code><CopyButton value={origin.replace(/^http/, "ws") + instance!.wsPath} /></span>
        </div>
        <p class="panel-note">{t("chan.ingress.note")}</p>
        {#if instance!.health?.lastError}<Notice tone="danger"><strong>{t("chan.live.error")}</strong> {instance!.health.lastError}</Notice>{/if}
      </div>
    {:else}
      <Checkbox bind:checked={startNow} label={t("chan.f.startNow")} description={t("chan.f.startNowHint")} />
    {/if}

    {#if verdict}<Notice tone={verdict.ok ? "info" : "danger"}>{verdict.text}</Notice>{/if}
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </div>
  {#snippet footer()}
    <button class="btn" type="button" onclick={validate} disabled={!driver || busy}>{t("chan.validate")}</button>
    <span class="grow"></span>
    <button class="btn" type="button" onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="button" onclick={save} disabled={busy || (!driver && !editing)}>{busy ? t("common.saving") : t("common.save")}</button>
  {/snippet}
</Drawer>
