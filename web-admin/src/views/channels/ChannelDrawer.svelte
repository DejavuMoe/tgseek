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
  import { untrack } from "svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import { fieldsOf, type FieldSpec } from "../../lib/schema";
  import { boundName, commit, fromFields, type SecretWriter } from "../../lib/secret-binding";
  import { doneOf, editing as idle, invalidate, isSaving, runSteps, stepDone, type SaveState, type SaveStep } from "../../lib/save-pipeline";
  import { createSecret, draftValid, releaseSecret, type SecretDraft } from "../../lib/secrets";
  import type { ChannelInstance, DriverInfo, ProxyMode, Secret } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { channelError, PROXY_MODES, proxyModeLabel, RESERVED_INSTANCE_IDS } from "../labels";
  import { channelFieldLabel } from "./fields";
  import { reportStart } from "./report";

  let { instance, channels, drivers, platform: initialPlatform = "", secrets, vaultConfigured, secretsError = "", onretrysecrets, onclose, onsaved }: {
    /** The instance as it was when the drawer opened (the form starts from it); null creates a new one. */
    instance: ChannelInstance | null;
    /** The live list the page polls: the QR code, errors and addresses shown here come from it. */
    channels: ChannelInstance[];
    drivers: DriverInfo[];
    platform?: string;
    secrets: Secret[];
    vaultConfigured: boolean;
    /** Why the vault list could not be read at all (there is no earlier list to show); empty otherwise. */
    secretsError?: string;
    onretrysecrets?: () => void;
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
  /** SM-22: the save is one state; `create` / `patch` write the instance, `secrets` the vault, `start` runs it. */
  type Step = "create" | "secrets" | "start" | "patch";
  let saveState = $state<SaveState<Step>>(idle);
  const busy = $derived(isSaving(saveState));
  let validating = $state(false);
  let submitted = $state(false);
  let configValid = $state(true);
  let error = $state("");
  /** Result of "validate settings", for the settings it checked (`key`): editing them hides it again. */
  let verdict = $state<{ ok: boolean; text: string; key: string } | null>(null);
  let drafts = $state<Record<string, SecretDraft | null>>({});
  /** The stored instance: set on open for an edit, or as soon as a create went through (a later step may fail). */
  let savedId = $state<string | null>(instance?.id ?? null);
  /** This drawer creates an instance (it did not open on a stored one). */
  const isNew = instance === null;
  /** Created in this drawer: saving again updates that instance instead of creating it twice, and still starts it. */
  const createdHere = $derived(isNew && stepDone(saveState, "create"));
  /** What the last step that wrote the instance answered. */
  let lastChannel: ChannelInstance | null = null;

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
  /** Moves forward once part of the save went through (the instance exists now), so the drawer stops asking to discard it. */
  let baseline = $state(snapshot());
  const dirty = $derived(snapshot() !== baseline);

  const secretName = (key: string) => (typeof config[key] === "string" ? (config[key] as string) : "");
  /** SM-16: the binding each secret field stands for; `boundName` is what the form saves, never a typed name that was backed out of. */
  const bindingOf = (key: string) => fromFields(secretName(key), drafts[key] ?? null);
  /** The settings as the service gets them: secret fields carry the bound name (or none). */
  function configBody(): Record<string, unknown> {
    const copy = { ...config };
    for (const field of secretFields) {
      const bound = boundName(bindingOf(field.key));
      if (bound) copy[field.key] = bound;
      else delete copy[field.key];
    }
    return copy;
  }
  /** What each step sends, so an edit after a failure makes that step (and those after it) run again. */
  const bodyKey = $derived(JSON.stringify({ platform, id, name, proxyMode, config, secrets: secretFields.map((field) => boundName(bindingOf(field.key))) }));
  const secretsKey = $derived(JSON.stringify(secretFields.map((field) => [field.key, boundName(bindingOf(field.key))])));
  const ORDER: readonly Step[] = isNew ? ["create", "secrets", "start"] : ["secrets", "patch"];
  // An edit after a part-way save: the step that sends the edited field is not done any more (SM-22).
  $effect(() => {
    void bodyKey;
    untrack(() => {
      const next = invalidate(saveState, isNew ? "create" : "patch", ORDER);
      if (next !== saveState) saveState = next;
    });
  });
  $effect(() => {
    void secretsKey;
    untrack(() => {
      const next = invalidate(saveState, "secrets", ORDER);
      if (next !== saveState) saveState = next;
    });
  });
  const shownError = $derived(error || (saveState.s === "partial" ? (createdHere ? t("chan.createdPartly", { error: saveState.message }) : saveState.message) : ""));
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
    if (!driver || validating || busy) return;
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

  const writer: SecretWriter = { create: createSecret, release: releaseSecret };

  function stepsFor(channelId: string): Array<SaveStep<Step>> {
    const target = "channel:" + channelId;
    // Without its driver the settings cannot be checked, so only the name and the network route are saved.
    const body = () => ({ name: name.trim() || channelId, proxyMode, ...(driver ? { config: configBody() } : {}) });
    const writeSecrets: SaveStep<Step> = {
      id: "secrets", key: secretsKey,
      async run() {
        for (const field of secretFields) {
          const result = await commit(bindingOf(field.key), secrets, target, writer);
          // Written: a retry binds the secret by name instead of creating it twice.
          if (result.binding.mode === "existing") {
            drafts[field.key] = null;
            setSecretName(field.key, result.binding.name);
          }
        }
      },
    };
    if (!isNew) {
      return [writeSecrets, {
        // The instance may be running: release secrets first so the restart triggered by the update can read them.
        id: "patch", key: bodyKey,
        async run() { lastChannel = (await api<{ channel: ChannelInstance }>("channels/" + enc(channelId), "PATCH", body())).channel; },
      }];
    }
    return [{
      // Create stopped (this validates the settings); once it exists a later run updates it instead of creating it twice.
      id: "create", key: bodyKey,
      async run() {
        if (savedId === null) {
          lastChannel = (await api<{ channel: ChannelInstance }>("channels", "POST", { id, platform, ...body(), enabled: false })).channel;
          savedId = lastChannel.id;
          onsaved();
        } else {
          lastChannel = (await api<{ channel: ChannelInstance }>("channels/" + enc(savedId), "PATCH", body())).channel;
        }
      },
    }, writeSecrets, ...(startNow ? [{
      id: "start" as const,
      async run() {
        if (lastChannel && !lastChannel.enabled) lastChannel = (await api<{ channel: ChannelInstance }>("channels/" + enc(lastChannel.id) + "/start", "POST")).channel;
      },
    }] : [])];
  }

  async function save() {
    if (busy) return;
    submitted = true;
    if (!driver && !editing) { error = t("chan.noDrivers.title"); return; }
    if (idError || !configValid) return;
    for (const field of secretFields) {
      const draft = drafts[field.key];
      if (draft && !draftValid(draft)) { error = t("secret.draftIncomplete", { field: field.key }); return; }
    }
    error = "";
    const result = await runSteps(stepsFor(savedId ?? id), saveState, (state) => {
      saveState = state;
      if ((state.s === "partial" || state.s === "saved") && doneOf(state).length > 0) baseline = snapshot();
    }, errorText);
    if (result.s !== "saved" || !lastChannel) return;
    const done = t(createdHere ? "chan.created" : "chan.saved", { name: lastChannel.name });
    // Saving an enabled instance restarts it: say so when that failed.
    if (lastChannel.enabled) reportStart(lastChannel, done);
    else toast(done);
    onsaved();
    onclose();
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
          {#if secretsError}
            <Notice tone="warn">
              <div class="notice-row">
                <span class="grow">{t("chan.secretsFailed", { error: secretsError })}</span>
                {#if onretrysecrets}<button class="btn sm" type="button" onclick={onretrysecrets}>{t("common.retry")}</button>{/if}
              </div>
            </Notice>
          {:else}
            {#each secretFields as field (field.key)}
              <SecretBinder label={channelFieldLabel(field.key) ?? field.label} hint={field.description} {secrets} {consumer} configured={vaultConfigured}
                suggestedKind={suggestKind(field)} allowedKinds={driver?.secretKinds ?? []} required={field.required}
                bind:name={() => secretName(field.key), (next) => setSecretName(field.key, next)}
                bind:draft={() => drafts[field.key] ?? null, (next) => (drafts[field.key] = next)} />
            {/each}
          {/if}
        </div>
      {/if}
      <div class="form-section">
        <h3 class="form-section-title">{t("chan.f.config")}</h3>
        <ConfigEditor {schema} bind:value={config} bind:valid={configValid} exclude={secretFields.map((field) => field.key)} label={t("chan.f.config")}
          labelFor={channelFieldLabel} />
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
    {#if shownError}<p class="form-error" role="alert">{shownError}</p>{/if}
  </div>
  {#snippet footer()}
    <button class="btn" type="button" onclick={validate} disabled={!driver || busy || validating}>{validating ? t("chan.validating") : t("chan.validate")}</button>
    <span class="grow"></span>
    <button class="btn" type="button" onclick={onclose} disabled={busy}>{t("common.cancel")}</button>
    <button class="btn primary" type="button" onclick={save} disabled={busy || (!driver && !editing) || !configValid || Boolean(idError)}>{busy ? t("common.saving") : t("common.save")}</button>
  {/snippet}
</Drawer>
