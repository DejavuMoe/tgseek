<script lang="ts">
  import QrPanel from "./QrPanel.svelte";
  import Checkbox from "../../components/Checkbox.svelte";
  import ConfigEditor from "../../components/ConfigEditor.svelte";
  import CopyButton from "../../components/CopyButton.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import SecretBinder from "../../components/SecretBinder.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import Select from "../../components/Select.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import { fieldsOf, type FieldSpec } from "../../lib/schema";
  import { createSecret, draftValid, releaseSecret, type SecretDraft } from "../../lib/secrets";
  import type { ChannelInstance, DriverInfo, ProxyMode, Secret } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { channelError, PROXY_MODES, proxyModeLabel, RESERVED_INSTANCE_IDS } from "../labels";
  import { reportStart } from "./report";

  let { instance, channels, drivers, platform: initialPlatform = "", secrets, vaultConfigured, onclose, onsaved }: {
    /** The instance as it was when the drawer opened (the form starts from it); null creates a new one. */
    instance: ChannelInstance | null;
    /** The live list the page polls: the QR code, errors and addresses shown here come from it. */
    channels: ChannelInstance[];
    drivers: DriverInfo[];
    platform?: string;
    secrets: Secret[];
    vaultConfigured: boolean;
    onclose: () => void;
    onsaved: () => void;
  } = $props();

  const ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;

  let platform = $state(instance?.platform || initialPlatform || drivers[0]?.platform || "");
  let id = $state(instance?.id ?? "");
  let name = $state(instance?.name ?? "");
  let proxyMode = $state<ProxyMode>(instance?.proxyMode ?? "inherit");
  let config = $state<Record<string, unknown>>({ ...(instance?.config ?? {}) });
  let startNow = $state(false);
  let busy = $state(false);
  let validating = $state(false);
  let submitted = $state(false);
  let configValid = $state(true);
  let error = $state("");
  /** Result of "validate settings", for the settings it checked (`key`): editing them hides it again. */
  let verdict = $state<{ ok: boolean; text: string; key: string } | null>(null);
  let drafts = $state<Record<string, SecretDraft | null>>({});
  /** The stored instance: set on open for an edit, or as soon as a create went through (a later step may fail). */
  let savedId = $state<string | null>(instance?.id ?? null);
  /** Created in this drawer: saving again updates that instance instead of creating it twice, and still starts it. */
  let createdHere = $state(false);

  const editing = $derived(savedId !== null);
  const live = $derived(savedId === null ? null : (channels.find((item) => item.id === savedId) ?? null));
  /** Latest known state of the instance: the polled one, else the snapshot it opened with. */
  const shown = $derived(live ?? instance);
  const driver = $derived(drivers.find((item) => item.platform === platform) ?? null);
  const schema = $derived(driver?.configSchema ?? null);
  /** Fields that hold a vault secret name. */
  const secretFields = $derived(fieldsOf(schema).filter((field) => field.secret));
  const consumer = $derived("channel:" + (savedId ?? (id || "<id>")));
  const origin = location.origin;
  const settingsKey = $derived(JSON.stringify({ platform, config }));
  const shownVerdict = $derived(verdict !== null && verdict.key === settingsKey ? verdict : null);

  const idError = $derived.by(() => {
    if (editing) return "";
    if (id === "") return submitted ? t("chan.f.idRequired") : "";
    if (!ID_RE.test(id)) return t("chan.f.idInvalid");
    if (RESERVED_INSTANCE_IDS.includes(id)) return t("chan.f.idReserved", { id });
    if (channels.some((item) => item.id === id)) return t("chan.f.idTaken");
    return "";
  });

  const snapshot = () => JSON.stringify({ platform, id, name, proxyMode, config, drafts, startNow });
  const baseline = snapshot();
  const dirty = $derived(snapshot() !== baseline);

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
    if (!driver || validating) return;
    validating = true;
    const key = settingsKey;
    try {
      const result = await api<{ ok: boolean; error?: string }>("channels/validate", "POST", { platform, config });
      verdict = result.ok ? { ok: true, text: t("chan.validate.ok"), key } : { ok: false, text: t("chan.validate.fail", { error: result.error ?? "" }), key };
    } catch (err) {
      verdict = { ok: false, text: t("chan.validate.fail", { error: errorText(err) }), key };
    } finally {
      validating = false;
    }
  }

  async function save() {
    submitted = true;
    if (!driver && !editing) { error = t("chan.noDrivers.title"); return; }
    if (idError || !configValid) return;
    for (const field of secretFields) {
      const draft = drafts[field.key];
      if (draft && !draftValid(draft)) { error = t("secret.draftIncomplete", { field: field.key }); return; }
    }
    busy = true;
    error = "";
    const channelId = savedId ?? id;
    const target = "channel:" + channelId;
    const writeSecrets = async () => {
      for (const field of secretFields) {
        const draft = drafts[field.key];
        const chosen = secretName(field.key);
        if (draft && draftValid(draft)) {
          await createSecret(draft, target);
          // Written: if a later step fails, saving again picks this secret instead of creating it twice.
          drafts[field.key] = null;
          setSecretName(field.key, draft.name);
        } else if (chosen) {
          const secret = secrets.find((item) => item.name === chosen);
          if (secret) await releaseSecret(secret, target);
        }
      }
    };
    // Without its driver the settings cannot be checked, so only the name and the network route are saved.
    const body = { name: name.trim() || channelId, proxyMode, ...(driver ? { config } : {}) };
    try {
      let saved: ChannelInstance;
      if (savedId === null) {
        // Create stopped (this validates the settings), release the secrets, then start.
        saved = (await api<{ channel: ChannelInstance }>("channels", "POST", { id, platform, ...body, enabled: false })).channel;
        savedId = saved.id;
        createdHere = true;
        onsaved();
        await writeSecrets();
      } else {
        // The instance may be running: release secrets first so the restart triggered by the update can read them.
        await writeSecrets();
        saved = (await api<{ channel: ChannelInstance }>("channels/" + enc(savedId), "PATCH", body)).channel;
      }
      const done = t(createdHere ? "chan.created" : "chan.saved", { name: saved.name });
      if (createdHere && startNow && !saved.enabled) saved = (await api<{ channel: ChannelInstance }>("channels/" + enc(saved.id) + "/start", "POST")).channel;
      // Saving an enabled instance restarts it: say so when that failed.
      if (saved.enabled) reportStart(saved, done);
      else toast(done);
      onsaved();
      onclose();
    } catch (err) {
      error = createdHere ? t("chan.createdPartly", { error: errorText(err) }) : errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={editing ? t("chan.drawer.editTitle", { name: shown?.name ?? (name.trim() || id) }) : t("chan.drawer.createTitle")}
  subtitle={editing ? t("chan.drawer.editSub") : t("chan.drawer.createSub")} wide {dirty} {busy} {onclose}>
  <div class="form">
    {#if shown}<QrPanel channel={shown} />{/if}
    {#if shown && !shown.driverAvailable}<Notice tone="warn">{t("chan.driverMissing")}</Notice>{/if}

    <div class="form-grid">
      <Field label={t("chan.f.platform")}>
        {#if editing}
          <input class="input" value={driver?.name ?? platform} readonly />
        {:else}
          <Select value={platform} onchange={(next) => { platform = next; config = {}; drafts = {}; }} label={t("chan.f.platform")}
            options={drivers.map((item) => ({ value: item.platform, label: item.name, hint: item.pluginId }))} />
        {/if}
      </Field>
      <Field label={t("chan.f.id")} hint={editing ? "" : t("chan.f.idHint")} error={idError}>
        <input class="input mono" bind:value={id} readonly={editing} autocomplete="off" spellcheck="false"
          placeholder={(platform || "telegram") + "-main"} aria-invalid={idError ? "true" : undefined} />
      </Field>
      <Field label={t("chan.f.name")} optional span hint={t("chan.f.nameHint")}>
        <input class="input" bind:value={name} maxlength="64" placeholder={savedId ?? id} />
      </Field>
    </div>

    {#if driver}
      {#if secretFields.length}
        <div class="form-section">
          <h3 class="form-section-title">{t("chan.f.credentials")}</h3>
          <p class="panel-note">{t("chan.f.credentialsHint", { id: savedId ?? (id || "…") })}</p>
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
        <ConfigEditor {schema} bind:value={config} bind:valid={configValid} exclude={secretFields.map((field) => field.key)} label={t("chan.f.config")} />
      </div>
    {/if}

    <div class="form-section">
      <Field label={t("chan.f.proxy")} hint={t("chan.f.proxyHint")} group>
        <Segmented label={t("chan.f.proxy")} value={proxyMode} onchange={(next) => (proxyMode = next)}
          options={PROXY_MODES.map((mode) => ({ value: mode, label: proxyModeLabel(mode) }))} />
      </Field>
    </div>

    {#if shown}
      {@const failure = channelError(shown)}
      <div class="form-section">
        <h3 class="form-section-title">{t("chan.ingress.title")}</h3>
        <p class="panel-note">{t("chan.ingress.desc")}</p>
        <div class="hash-box">
          <span class="field-label">{t("chan.ingress.webhook")}</span>
          <span class="row"><code class="mono truncate grow">{origin + shown.webhookPath}</code><CopyButton value={origin + shown.webhookPath} /></span>
        </div>
        <div class="hash-box">
          <span class="field-label">{t("chan.ingress.ws")}</span>
          <span class="row"><code class="mono truncate grow">{origin.replace(/^http/, "ws") + shown.wsPath}</code><CopyButton value={origin.replace(/^http/, "ws") + shown.wsPath} /></span>
        </div>
        <p class="panel-note">{t("chan.ingress.note")}</p>
        {#if failure}<Notice tone="danger"><strong>{t("chan.live.error")}</strong> {failure}</Notice>{/if}
      </div>
    {/if}
    {#if !editing || createdHere}
      <Checkbox bind:checked={startNow} label={t("chan.f.startNow")} description={t("chan.f.startNowHint")} />
    {/if}

    {#if shownVerdict}<Notice tone={shownVerdict.ok ? "info" : "danger"}>{shownVerdict.text}</Notice>{/if}
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </div>
  {#snippet footer()}
    <button class="btn" type="button" onclick={validate} disabled={!driver || busy || validating}>{validating ? t("chan.validating") : t("chan.validate")}</button>
    <span class="grow"></span>
    <button class="btn" type="button" onclick={onclose} disabled={busy}>{t("common.cancel")}</button>
    <button class="btn primary" type="button" onclick={save} disabled={busy || (!driver && !editing) || !configValid || Boolean(idError)}>{busy ? t("common.saving") : t("common.save")}</button>
  {/snippet}
</Drawer>
