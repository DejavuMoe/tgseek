<script lang="ts">
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import Select from "../../components/Select.svelte";
  import Setting from "../../components/Setting.svelte";
  import Switch from "../../components/Switch.svelte";
  import { api, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { EpisodeMode, LearningMode, LearnMode, RuntimeSettingsValues } from "../../lib/types";
  import { markUnsaved, toast } from "../../lib/ui.svelte";
  import { learnModeLabel } from "../labels";

  /**
   * Agent → Learning → Settings: what the bot may learn and how much it may spend on it, with the memory and
   * knowledge-base settings that decide what earlier work it carries into a turn. It lived on System → General
   * until DU-101; the page that shows what was learned is where it is changed.
   */
  let { onsaved }: { onsaved?: () => void } = $props();

  type Settings = RuntimeSettingsValues;
  interface LearningForm {
    factLearningMode: LearnMode; lessonLearningMode: LearnMode; preferenceLearningMode: LearnMode; learningMode: LearningMode;
    reflectionEnabled: boolean; learningWeeklySummary: boolean; autonomousLearningEnabled: boolean;
    episodeMode: EpisodeMode; kbAutoRetrieve: boolean;
    /** A cleared number input binds null; the field then shows its error and Save stays off. */
    kbMaxChunks: number | null;
    learningDailyTokens: number | null;
  }
  /** Same bounds as `kbMaxChunks` in src/settings.ts. */
  const KB_MAX_CHUNKS = { min: 1_000, max: 500_000 } as const;
  /** Same bounds and default as `learningDailyTokens` in src/settings.ts (0 = no limit). */
  const LEARNING_TOKENS = { min: 0, max: 100_000_000, default: 200_000 } as const;

  let saved = $state<LearningForm | null>(null);
  let learning = $state<LearningForm | null>(null);
  let loadError = $state("");
  let error = $state("");
  let busy = $state(false);

  /** Facts, lessons and owner preferences share one set of modes: never, after an owner approves, or at once with an undo. */
  const learnModes = $derived<Array<{ value: LearnMode; label: string; hint?: string }>>([
    { value: "off", label: learnModeLabel("off"), hint: t("learn.lm.offHint") },
    { value: "confirm", label: learnModeLabel("confirm"), hint: t("learn.lm.confirmHint") },
    { value: "auto", label: learnModeLabel("auto"), hint: t("learn.lm.autoHint") },
  ]);
  const learningModes = $derived<Array<{ value: LearningMode; label: string; hint?: string }>>([
    { value: "off", label: learnModeLabel("off"), hint: t("learn.mode.offHint") },
    { value: "confirm", label: learnModeLabel("confirm"), hint: t("learn.mode.confirmHint") },
    { value: "auto", label: learnModeLabel("auto"), hint: t("learn.mode.autoHint") },
  ]);
  const episodeModes = $derived<Array<{ value: EpisodeMode; label: string; hint?: string }>>([
    { value: "summary", label: t("learn.episode.summary"), hint: t("learn.episode.summaryHint") },
    { value: "outline", label: t("learn.episode.outline"), hint: t("learn.episode.outlineHint") },
    { value: "off", label: t("learn.episode.off"), hint: t("learn.episode.offHint") },
  ]);

  function learningOf(values: Settings): LearningForm {
    return {
      // A service from before v0.6.2 only knows the extraction switch.
      factLearningMode: values.factLearningMode ?? (values.autoExtractEnabled === false ? "off" : "auto"),
      lessonLearningMode: values.lessonLearningMode ?? "auto", preferenceLearningMode: values.preferenceLearningMode ?? "confirm",
      learningMode: values.learningMode, reflectionEnabled: values.reflectionEnabled, learningWeeklySummary: values.learningWeeklySummary ?? true,
      autonomousLearningEnabled: values.autonomousLearningEnabled ?? true,
      learningDailyTokens: values.learningDailyTokens ?? LEARNING_TOKENS.default,
      episodeMode: values.episodeMode ?? "summary", kbAutoRetrieve: values.kbAutoRetrieve ?? true, kbMaxChunks: values.kbMaxChunks ?? 50_000,
    };
  }

  /** Only the fields the operator changed, so a save never writes back what changed elsewhere in the meantime. */
  const patch = $derived.by((): Partial<LearningForm> => {
    if (!saved || !learning) return {};
    const out: Partial<LearningForm> = {};
    for (const key of Object.keys(learning) as Array<keyof LearningForm>) {
      if (JSON.stringify(learning[key]) !== JSON.stringify(saved[key])) (out as Record<string, unknown>)[key] = learning[key];
    }
    return out;
  });
  const dirty = $derived(Object.keys(patch).length > 0);
  const kbMaxError = $derived.by(() => {
    const value = learning?.kbMaxChunks;
    return typeof value === "number" && Number.isInteger(value) && value >= KB_MAX_CHUNKS.min && value <= KB_MAX_CHUNKS.max ? "" : t("learn.kbMaxInvalid");
  });
  const budgetError = $derived.by(() => {
    const value = learning?.learningDailyTokens;
    return typeof value === "number" && Number.isInteger(value) && value >= LEARNING_TOKENS.min && value <= LEARNING_TOKENS.max ? "" : t("learn.budgetInvalid");
  });

  $effect(() => {
    markUnsaved("learning-settings", dirty);
    return () => markUnsaved("learning-settings", false);
  });

  function take(values: Settings) {
    saved = learningOf(values);
    learning = learningOf(values);
  }

  async function load() {
    loadError = "";
    try {
      take((await api<{ settings: Settings }>("settings")).settings);
    } catch (err) {
      loadError = errorText(err);
    }
  }
  void load();

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!learning || busy || !dirty || kbMaxError || budgetError) return;
    busy = true;
    error = "";
    try {
      take((await api<{ settings: Settings }>("settings", "PUT", { ...patch })).settings);
      toast(t("gen.saved"));
      onsaved?.();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Section title={t("learn.title")} description={t("learn.desc")}>
  {#if loadError}
    <Notice tone="danger">
      <div class="notice-row">
        <span class="grow">{t("common.loadFailedWith", { error: loadError })}</span>
        <button class="btn sm" type="button" onclick={load}>{t("common.retry")}</button>
      </div>
    </Notice>
  {/if}
  {#if error}<Notice tone="danger">{error}</Notice>{/if}
  {#if learning}
    <form class="card" onsubmit={save}>
      <div class="card-body form">
        <span class="form-section-title">{t("learn.modesTitle")}</span>
        <span class="field-hint">{t("learn.modesDesc")}</span>
        <div class="form-grid">
          <Field label={t("learn.fact")} hint={t("learn.factHint")}>
            <Select label={t("learn.fact")} options={learnModes} bind:value={learning.factLearningMode} />
          </Field>
          <Field label={t("learn.lesson")} hint={t("learn.lessonHint")}>
            <Select label={t("learn.lesson")} options={learnModes} bind:value={learning.lessonLearningMode} />
          </Field>
          <Field label={t("learn.preference")} hint={t("learn.preferenceHint")}>
            <Select label={t("learn.preference")} options={learnModes} bind:value={learning.preferenceLearningMode} />
          </Field>
          <Field label={t("learn.mode")} hint={t("learn.modeHint")}>
            <Select label={t("learn.mode")} options={learningModes} bind:value={learning.learningMode} />
          </Field>
        </div>
        <div class="form-grid">
          <Field label={t("learn.budget")} hint={t("learn.budgetHint")} error={budgetError}>
            <input class="input tnum" type="number" min={LEARNING_TOKENS.min} max={LEARNING_TOKENS.max} step="1" inputmode="numeric"
              bind:value={learning.learningDailyTokens} aria-invalid={Boolean(budgetError)} required />
          </Field>
        </div>
      </div>
      <div class="settings">
        <Setting title={t("learn.reflection")} description={t("learn.reflectionDesc")}>
          <Switch checked={learning.reflectionEnabled} label={t("learn.reflection")} onchange={(v) => { if (learning) learning.reflectionEnabled = v; }} />
        </Setting>
        <Setting title={t("learn.weekly")} description={t("learn.weeklyDesc")}>
          <Switch checked={learning.learningWeeklySummary} label={t("learn.weekly")} onchange={(v) => { if (learning) learning.learningWeeklySummary = v; }} />
        </Setting>
        <Setting title={t("learn.autonomous")} description={t("learn.autonomousDesc")}>
          <Switch checked={learning.autonomousLearningEnabled} label={t("learn.autonomous")} onchange={(v) => { if (learning) learning.autonomousLearningEnabled = v; }} />
        </Setting>
      </div>
      <div class="card-body form">
        <span class="form-section-title">{t("learn.memoryTitle")}</span>
        <span class="field-hint">{t("learn.memoryDesc")}</span>
        <div class="form-grid">
          <Field label={t("learn.episodeMode")} hint={t("learn.episodeModeHint")}>
            <Select label={t("learn.episodeMode")} options={episodeModes} bind:value={learning.episodeMode} />
          </Field>
          <Field label={t("learn.kbMax")} hint={t("learn.kbMaxHint")} error={kbMaxError}>
            <input class="input tnum" type="number" min={KB_MAX_CHUNKS.min} max={KB_MAX_CHUNKS.max} step="1" inputmode="numeric"
              bind:value={learning.kbMaxChunks} aria-invalid={Boolean(kbMaxError)} required />
          </Field>
        </div>
      </div>
      <div class="settings">
        <Setting title={t("learn.kbAuto")} description={t("learn.kbAutoDesc")}>
          <Switch checked={learning.kbAutoRetrieve} label={t("learn.kbAuto")} onchange={(v) => { if (learning) learning.kbAutoRetrieve = v; }} />
        </Setting>
      </div>
      <div class="card-footer">
        <span class="grow"></span>
        <button class="btn" type="button" disabled={busy || !dirty} onclick={() => { if (saved) learning = { ...saved }; }}>{t("common.revert")}</button>
        <button class="btn primary" type="submit" disabled={busy || !dirty || Boolean(kbMaxError) || Boolean(budgetError)}>{busy ? t("common.saving") : t("common.save")}</button>
      </div>
    </form>
  {:else if !loadError}
    <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
  {/if}
</Section>
