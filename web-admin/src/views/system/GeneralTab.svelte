<script lang="ts">
  import Appearance from "../../components/Appearance.svelte";
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import Select from "../../components/Select.svelte";
  import Setting from "../../components/Setting.svelte";
  import Switch from "../../components/Switch.svelte";
  import { api, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { LearningMode, LogLevel, RuntimeSettingsValues, SandboxMode } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";

  let saved = $state<RuntimeSettingsValues | null>(null);
  let draft = $state<RuntimeSettingsValues | null>(null);
  let sensitive = $state("");
  let error = $state("");
  let busy = $state(false);

  const levels = $derived<Array<{ value: LogLevel; label: string; hint?: string }>>([
    { value: "debug", label: "debug", hint: t("gen.log.debug") },
    { value: "info", label: "info", hint: t("gen.log.info") },
    { value: "warn", label: "warn" },
    { value: "error", label: "error" },
  ]);
  const chatIterPresets = [8, 15, 30, 50] as const;
  const bgIterPresets = [30, 50, 80, 100] as const;

  interface SandboxForm {
    mode: SandboxMode; timeoutSec: number; mountEnabled: boolean;
    codeTimeoutSec: number; codeOutputKib: number; codeAllowNetwork: boolean;
  }
  interface LearningForm { learningMode: LearningMode; autoExtractEnabled: boolean; reflectionEnabled: boolean }

  let sandbox = $state<SandboxForm | null>(null);
  let sandboxBusy = $state(false);
  let sandboxError = $state("");
  let learning = $state<LearningForm | null>(null);
  let learningBusy = $state(false);
  let learningError = $state("");

  const modes = $derived<Array<{ value: SandboxMode; label: string; hint?: string }>>([
    { value: "off", label: t("sbx.mode.off"), hint: t("sbx.mode.offHint") },
    { value: "owner_dm", label: t("sbx.mode.ownerDm"), hint: t("sbx.mode.ownerDmHint") },
    { value: "owner_anywhere", label: t("sbx.mode.ownerAnywhere"), hint: t("sbx.mode.ownerAnywhereHint") },
  ]);
  const learningModes = $derived<Array<{ value: LearningMode; label: string; hint?: string }>>([
    { value: "auto", label: t("learn.mode.auto"), hint: t("learn.mode.autoHint") },
    { value: "confirm", label: t("learn.mode.confirm"), hint: t("learn.mode.confirmHint") },
  ]);

  function sandboxOf(values: RuntimeSettingsValues): SandboxForm {
    return {
      mode: values.sandboxMode, timeoutSec: values.sandboxTimeoutSec, mountEnabled: values.sandboxMountEnabled,
      codeTimeoutSec: values.sandboxCodeTimeoutSec, codeOutputKib: Math.round(values.sandboxCodeMaxOutputBytes / 1024),
      codeAllowNetwork: values.sandboxCodeAllowNetwork,
    };
  }

  function learningOf(values: RuntimeSettingsValues): LearningForm {
    return { learningMode: values.learningMode, autoExtractEnabled: values.autoExtractEnabled, reflectionEnabled: values.reflectionEnabled };
  }

  function apply(values: RuntimeSettingsValues) {
    saved = values;
    draft = { ...values };
    sensitive = values.sensitiveValues.join("\n");
    sandbox = sandboxOf(values);
    learning = learningOf(values);
  }

  api<{ settings: RuntimeSettingsValues }>("settings")
    .then((data) => apply(data.settings))
    .catch((err) => { error = errorText(err); });

  const sensitiveList = $derived([...new Set(sensitive.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))]);
  const dirty = $derived(!!saved && !!draft && JSON.stringify({ ...draft, sensitiveValues: sensitiveList }) !== JSON.stringify(saved));
  const sandboxDirty = $derived(!!saved && !!sandbox && JSON.stringify(sandbox) !== JSON.stringify(sandboxOf(saved)));
  const learningDirty = $derived(!!saved && !!learning && JSON.stringify(learning) !== JSON.stringify(learningOf(saved)));
  /** Public-address detection is read when the process starts. */
  const needsRestart = $derived(!!saved && !!draft && draft.detectPublicIp !== saved.detectPublicIp);

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!draft || busy) return;
    busy = true;
    error = "";
    const restart = needsRestart;
    try {
      const data = await api<{ settings: RuntimeSettingsValues }>("settings", "PUT", {
        logLevel: draft.logLevel, rateLimitChatPerMin: draft.rateLimitChatPerMin, rateLimitUserPerMin: draft.rateLimitUserPerMin,
        chatMaxIterations: draft.chatMaxIterations, bgMaxIterations: draft.bgMaxIterations,
        sensitiveValues: sensitiveList, detectPublicIp: draft.detectPublicIp, allowDangerousPlugins: draft.allowDangerousPlugins,
      });
      apply(data.settings);
      toast(restart ? t("gen.savedRestart") : t("gen.saved"));
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
  async function saveSandbox(event: SubmitEvent) {
    event.preventDefault();
    if (!sandbox || sandboxBusy) return;
    sandboxBusy = true;
    sandboxError = "";
    try {
      const data = await api<{ settings: RuntimeSettingsValues }>("settings", "PUT", {
        sandboxMode: sandbox.mode, sandboxTimeoutSec: sandbox.timeoutSec, sandboxMountEnabled: sandbox.mountEnabled,
        sandboxCodeTimeoutSec: sandbox.codeTimeoutSec, sandboxCodeMaxOutputBytes: Math.round(sandbox.codeOutputKib * 1024),
        sandboxCodeAllowNetwork: sandbox.codeAllowNetwork,
      });
      apply(data.settings);
      toast(t("gen.saved"));
    } catch (err) {
      sandboxError = errorText(err);
    } finally {
      sandboxBusy = false;
    }
  }

  async function saveLearning(event: SubmitEvent) {
    event.preventDefault();
    if (!learning || learningBusy) return;
    learningBusy = true;
    learningError = "";
    try {
      const data = await api<{ settings: RuntimeSettingsValues }>("settings", "PUT", { ...learning });
      apply(data.settings);
      toast(t("gen.saved"));
    } catch (err) {
      learningError = errorText(err);
    } finally {
      learningBusy = false;
    }
  }

  async function resetSandbox() {
    if (!(await confirmAction({ title: t("sbx.resetTitle"), body: t("sbx.resetBody"), confirmLabel: t("sbx.reset"), danger: true }))) return;
    sandboxBusy = true;
    sandboxError = "";
    try {
      await api("sandbox/reset", "POST");
      toast(t("sbx.resetDone"));
    } catch (err) {
      sandboxError = errorText(err);
    } finally {
      sandboxBusy = false;
    }
  }
</script>

<Section title={t("gen.appearance")} description={t("gen.appearanceDesc")}>
  <div class="card card-body"><Appearance labels accents /></div>
</Section>

<Section title={t("gen.title")} description={t("gen.desc")}>
  {#if error}<Notice tone="danger">{error}</Notice>{/if}
  {#if draft}
    <form class="card" onsubmit={save}>
      <div class="card-body form">
        <span class="form-section-title">{t("gen.limits")}</span>
        <span class="field-hint">{t("gen.limitsDesc")}</span>
        <div class="form-grid three">
          <Field label={t("gen.chatLimit")}>
            <input class="input" type="number" min="0" max="10000" step="1" bind:value={draft.rateLimitChatPerMin} required />
          </Field>
          <Field label={t("gen.userLimit")}>
            <input class="input" type="number" min="0" max="10000" step="1" bind:value={draft.rateLimitUserPerMin} required />
          </Field>
          <Field label={t("gen.logLevel")}>
            <Select label={t("gen.logLevel")} options={levels} bind:value={draft.logLevel} />
          </Field>
        </div>
        <span class="form-section-title">{t("gen.budgets")}</span>
        <span class="field-hint">{t("gen.budgetsDesc")}</span>
        <div class="form-grid">
          <Field label={t("gen.chatMaxIter")} hint={t("gen.chatMaxIterHint")}>
            <input class="input" type="number" min="1" max="50" step="1" bind:value={draft.chatMaxIterations} required />
            <div class="row-actions">
              {#each chatIterPresets as preset}
                <button
                  class="btn sm"
                  class:primary={draft.chatMaxIterations === preset}
                  type="button"
                  onclick={() => { if (draft) draft.chatMaxIterations = preset; }}
                >{preset === 15 ? t("gen.presetRec", { n: preset }) : preset}</button>
              {/each}
            </div>
          </Field>
          <Field label={t("gen.bgMaxIter")} hint={t("gen.bgMaxIterHint")}>
            <input class="input" type="number" min="5" max="100" step="1" bind:value={draft.bgMaxIterations} required />
            <div class="row-actions">
              {#each bgIterPresets as preset}
                <button
                  class="btn sm"
                  class:primary={draft.bgMaxIterations === preset}
                  type="button"
                  onclick={() => { if (draft) draft.bgMaxIterations = preset; }}
                >{preset === 50 ? t("gen.presetRec", { n: preset }) : preset}</button>
              {/each}
            </div>
          </Field>
        </div>
        <span class="form-section-title">{t("gen.privacy")}</span>
        <span class="field-hint">{t("gen.privacyDesc")}</span>
        <Field label={t("gen.sensitive")} optional hint={t("gen.sensitiveHint")}>
          <textarea class="textarea mono" rows="3" spellcheck="false" bind:value={sensitive}></textarea>
        </Field>
      </div>
      <div class="settings">
        <Setting title={t("gen.detectIp")} description={t("gen.detectIpDesc")}>
          <Switch checked={draft.detectPublicIp} label={t("gen.detectIp")} onchange={(v) => { if (draft) draft.detectPublicIp = v; }} />
        </Setting>
        <Setting title={t("gen.dangerous")} description={t("gen.dangerousDesc")}>
          <Switch checked={draft.allowDangerousPlugins} label={t("gen.dangerous")} onchange={(v) => { if (draft) draft.allowDangerousPlugins = v; }} />
        </Setting>
      </div>
      <div class="card-footer">
        {#if dirty && needsRestart}<span>{t("gen.restartNote")}</span>{/if}
        <span class="grow"></span>
        <button class="btn" type="button" disabled={busy || !dirty} onclick={() => saved && apply(saved)}>{t("common.reset")}</button>
        <button class="btn primary" type="submit" disabled={busy || !dirty}>{busy ? t("common.saving") : t("common.save")}</button>
      </div>
    </form>
  {:else if !error}
    <div class="card card-body"><div class="skeleton"><span></span><span></span></div></div>
  {/if}
</Section>

<Section title={t("learn.title")} description={t("learn.desc")}>
  {#if learningError}<Notice tone="danger">{learningError}</Notice>{/if}
  {#if learning}
    <form class="card" onsubmit={saveLearning}>
      <div class="card-body form">
        <div class="form-grid three">
          <Field label={t("learn.mode")} hint={t("learn.modeHint")}>
            <Select label={t("learn.mode")} options={learningModes} bind:value={learning.learningMode} />
          </Field>
        </div>
      </div>
      <div class="settings">
        <Setting title={t("learn.autoExtract")} description={t("learn.autoExtractDesc")}>
          <Switch checked={learning.autoExtractEnabled} label={t("learn.autoExtract")} onchange={(v) => { if (learning) learning.autoExtractEnabled = v; }} />
        </Setting>
        <Setting title={t("learn.reflection")} description={t("learn.reflectionDesc")}>
          <Switch checked={learning.reflectionEnabled} label={t("learn.reflection")} onchange={(v) => { if (learning) learning.reflectionEnabled = v; }} />
        </Setting>
      </div>
      <div class="card-footer">
        <span class="grow"></span>
        <button class="btn" type="button" disabled={learningBusy || !learningDirty} onclick={() => { if (saved) learning = learningOf(saved); }}>{t("common.reset")}</button>
        <button class="btn primary" type="submit" disabled={learningBusy || !learningDirty}>{learningBusy ? t("common.saving") : t("common.save")}</button>
      </div>
    </form>
  {/if}
</Section>

<Section title={t("sbx.title")} description={t("sbx.desc")}>
  <Notice tone="warn"><span><strong>{t("sbx.warnTitle")}</strong> {t("sbx.warnBody")}</span></Notice>
  {#if sandboxError}<Notice tone="danger">{sandboxError}</Notice>{/if}
  {#if sandbox}
    <form class="card" onsubmit={saveSandbox}>
      <div class="card-body form">
        <span class="form-section-title">{t("sbx.mode")}</span>
        <span class="field-hint">{t("sbx.modeDesc")}</span>
        <div class="form-grid three">
          <Field label={t("sbx.mode")}>
            <Select label={t("sbx.mode")} options={modes} bind:value={sandbox.mode} />
          </Field>
          <Field label={t("sbx.timeout")} hint={t("sbx.timeoutHint")}>
            <input class="input" type="number" min="5" max="600" step="1" bind:value={sandbox.timeoutSec} required />
          </Field>
        </div>
      </div>
      <div class="settings">
        <Setting title={t("sbx.mount")} description={t("sbx.mountDesc")}>
          <Switch checked={sandbox.mountEnabled} label={t("sbx.mount")} onchange={(v) => { if (sandbox) sandbox.mountEnabled = v; }} />
        </Setting>
      </div>
      <div class="card-body form">
        <span class="form-section-title">{t("sbx.codeTitle")}</span>
        <span class="field-hint">{t("sbx.codeDesc")}</span>
        <div class="form-grid three">
          <Field label={t("sbx.codeTimeout")} hint={t("sbx.codeTimeoutHint")}>
            <input class="input" type="number" min="1" max="60" step="1" bind:value={sandbox.codeTimeoutSec} required />
          </Field>
          <Field label={t("sbx.codeOutput")} hint={t("sbx.codeOutputHint")}>
            <input class="input" type="number" min="1" max="64" step="1" bind:value={sandbox.codeOutputKib} required />
          </Field>
        </div>
      </div>
      <div class="settings">
        <Setting title={t("sbx.codeNetwork")} description={t("sbx.codeNetworkDesc")}>
          <Switch checked={sandbox.codeAllowNetwork} label={t("sbx.codeNetwork")} onchange={(v) => { if (sandbox) sandbox.codeAllowNetwork = v; }} />
        </Setting>
        <Setting title={t("sbx.reset")} description={t("sbx.resetDesc")}>
          <button class="btn danger" type="button" disabled={sandboxBusy} onclick={resetSandbox}>{t("sbx.reset")}</button>
        </Setting>
      </div>
      <div class="card-footer">
        <span class="grow"></span>
        <button class="btn" type="button" disabled={sandboxBusy || !sandboxDirty} onclick={() => { if (saved) sandbox = sandboxOf(saved); }}>{t("common.reset")}</button>
        <button class="btn primary" type="submit" disabled={sandboxBusy || !sandboxDirty}>{sandboxBusy ? t("common.saving") : t("common.save")}</button>
      </div>
    </form>
  {/if}
</Section>
