<script lang="ts">
  import Appearance from "../../components/Appearance.svelte";
  import Empty from "../../components/Empty.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import Select from "../../components/Select.svelte";
  import Setting from "../../components/Setting.svelte";
  import Switch from "../../components/Switch.svelte";
  import { tick } from "svelte";
  import { api, errorText } from "../../lib/api";
  import { LANGS, t } from "../../lib/i18n.svelte";
  import type { ContextBudget, EpisodeMode, LearningMode, LearnMode, Locale, LogLevel, RuntimeSettingsValues, SandboxEnvironment, SandboxMode } from "../../lib/types";
  import { confirmAction, hashParams, markUnsaved, toast } from "../../lib/ui.svelte";
  import { learnModeLabel, logLevelLabel } from "../labels";
  import SandboxActivityPanel from "./SandboxActivityPanel.svelte";
  import SandboxFilesPanel from "./SandboxFilesPanel.svelte";
  import ToolboxPanel from "./ToolboxPanel.svelte";

  type Settings = RuntimeSettingsValues;

  /** What the service last answered. Each of the three forms below compares itself with it. */
  let saved = $state<Settings | null>(null);
  let loadError = $state("");
  let loading = $state(false);

  interface GeneralForm {
    defaultLocale: Locale;
    logLevel: LogLevel; rateLimitChatPerMin: number; rateLimitUserPerMin: number;
    chatMaxIterations: number; bgMaxIterations: number; contextBudget: ContextBudget; chatTurnTimeoutSec: number; detectPublicIp: boolean; allowDangerousPlugins: boolean;
  }
  let draft = $state<GeneralForm | null>(null);
  let sensitive = $state("");
  let error = $state("");
  let busy = $state(false);

  const levels = $derived<Array<{ value: LogLevel; label: string; hint: string }>>([
    { value: "debug", label: logLevelLabel("debug"), hint: t("gen.log.debug") },
    { value: "info", label: logLevelLabel("info"), hint: t("gen.log.info") },
    { value: "warn", label: logLevelLabel("warn"), hint: t("gen.log.warn") },
    { value: "error", label: logLevelLabel("error"), hint: t("gen.log.error") },
  ]);
  const budgets = $derived<Array<{ value: ContextBudget; label: string; hint: string }>>([
    { value: "compact", label: t("budget.compact"), hint: t("budget.compactHint") },
    { value: "balanced", label: t("budget.balanced"), hint: t("budget.balancedHint") },
    { value: "generous", label: t("budget.generous"), hint: t("budget.generousHint") },
  ]);
  /** Same presets and defaults as src/settings.ts and the chat tool that changes them. */
  const CHAT_ITER = { presets: [8, 15, 30, 50], recommended: 15 } as const;
  const BG_ITER = { presets: [30, 50, 80, 100], recommended: 50 } as const;

  interface SandboxForm {
    mode: SandboxMode; timeoutSec: number; mountEnabled: boolean;
    /** Size cap of the shared toolbox in GiB; a cleared number input binds null. */
    toolboxMaxGiB: number | null;
    codeTimeoutSec: number; codeOutputKib: number; codeAllowNetwork: boolean;
    /** Per-command limits; a cleared number input binds null (the field then shows its error). */
    maxProcs: number | null; maxCpuSec: number | null; maxMemMiB: number | null;
    codeMaxProcs: number | null; codeMaxCpuSec: number | null; codeMaxMemMiB: number | null;
    /** `sandboxEnv` as `NAME=value` lines. */
    env: string;
  }
  /** Same bounds and defaults as src/settings.ts. */
  const SBX_LIMITS = {
    maxProcs: { min: 16, max: 4096, default: 512 },
    maxCpuSec: { min: 10, max: 14_400, default: 1200 },
    maxMemMiB: { min: 256, max: 32_768, default: 2048 },
    codeMaxProcs: { min: 8, max: 512, default: 64 },
    codeMaxCpuSec: { min: 5, max: 600, default: 60 },
    codeMaxMemMiB: { min: 256, max: 4096, default: 512 },
  } as const;
  type SandboxLimitKey = keyof typeof SBX_LIMITS;
  /** Same bounds and default as `sandboxToolboxMaxGiB` in src/settings.ts. */
  const TOOLBOX_GIB = { min: 0.5, max: 500, default: 10 } as const;
  const OWNER_LIMITS = [
    { key: "maxProcs", label: "sbx.maxProcs" }, { key: "maxCpuSec", label: "sbx.maxCpu" }, { key: "maxMemMiB", label: "sbx.maxMem" },
  ] as const;
  const CODE_LIMITS = [
    { key: "codeMaxProcs", label: "sbx.maxProcs" }, { key: "codeMaxCpuSec", label: "sbx.maxCpu" }, { key: "codeMaxMemMiB", label: "sbx.maxMem" },
  ] as const;
  /** Same rules as `sandboxEnv` in src/settings.ts: the service checks again, and refuses a value that carries a secret. */
  const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
  const ENV_RESERVED = new Set(["PATH", "LD_PRELOAD", "LD_AUDIT", "LD_LIBRARY_PATH", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "HOME", "TMPDIR"]);
  const ENV_MAX = 50;
  const ENV_VALUE_MAX = 2048;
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

  /** Daily limits on what model use may cost or spend; 0 = no limit. A cleared number input binds null (the field then shows its error). */
  interface BudgetForm {
    budgetDailyUsd: number | null; budgetDailyTokens: number | null;
    budgetChatDailyUsd: number | null; budgetChatDailyTokens: number | null;
    budgetMemberDailyUsd: number | null; budgetMemberDailyTokens: number | null;
    budgetOwnersExempt: boolean;
  }
  /** Same bounds as `BUDGET_USD_MAX` and `BUDGET_TOKENS_MAX` in src/settings.ts. */
  const BUDGET_USD_MAX = 100_000;
  const BUDGET_TOKENS_MAX = 10_000_000_000;
  const USD_KEYS = ["budgetDailyUsd", "budgetChatDailyUsd", "budgetMemberDailyUsd"] as const;
  const TOKEN_KEYS = ["budgetDailyTokens", "budgetChatDailyTokens", "budgetMemberDailyTokens"] as const;
  const BUDGET_ROWS = [
    { usd: "budgetDailyUsd", tokens: "budgetDailyTokens", title: "bud.global", hint: "bud.globalHint" },
    { usd: "budgetChatDailyUsd", tokens: "budgetChatDailyTokens", title: "bud.chat", hint: "bud.chatHint" },
    { usd: "budgetMemberDailyUsd", tokens: "budgetMemberDailyTokens", title: "bud.member", hint: "bud.memberHint" },
  ] as const;
  let budget = $state<BudgetForm | null>(null);
  let budgetBusy = $state(false);
  let budgetError = $state("");

  let sandbox = $state<SandboxForm | null>(null);
  let sandboxBusy = $state(false);
  let sandboxError = $state("");
  /** What the kernel enforces (`GET /api/sandbox/status`); null until known or from an older service. */
  let sandboxStatus = $state<SandboxEnvironment | null>(null);
  let learning = $state<LearningForm | null>(null);
  let learningBusy = $state(false);
  let learningError = $state("");

  const modes = $derived<Array<{ value: SandboxMode; label: string; hint?: string }>>([
    { value: "off", label: t("sbx.mode.off"), hint: t("sbx.mode.offHint") },
    { value: "owner_dm", label: t("sbx.mode.ownerDm"), hint: t("sbx.mode.ownerDmHint") },
    { value: "owner_anywhere", label: t("sbx.mode.ownerAnywhere"), hint: t("sbx.mode.ownerAnywhereHint") },
  ]);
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

  function generalOf(values: Settings): GeneralForm {
    return {
      // A service from before v0.6.3 has no setting and writes its notices in Chinese.
      defaultLocale: values.defaultLocale ?? "zh-CN",
      logLevel: values.logLevel, rateLimitChatPerMin: values.rateLimitChatPerMin, rateLimitUserPerMin: values.rateLimitUserPerMin,
      chatMaxIterations: values.chatMaxIterations, bgMaxIterations: values.bgMaxIterations,
      contextBudget: values.contextBudget, chatTurnTimeoutSec: values.chatTurnTimeoutSec,
      detectPublicIp: values.detectPublicIp, allowDangerousPlugins: values.allowDangerousPlugins,
    };
  }

  function budgetOf(values: Settings): BudgetForm {
    // A service from before v0.6.5 has no budget: nothing is limited and owners are exempt.
    return {
      budgetDailyUsd: values.budgetDailyUsd ?? 0, budgetDailyTokens: values.budgetDailyTokens ?? 0,
      budgetChatDailyUsd: values.budgetChatDailyUsd ?? 0, budgetChatDailyTokens: values.budgetChatDailyTokens ?? 0,
      budgetMemberDailyUsd: values.budgetMemberDailyUsd ?? 0, budgetMemberDailyTokens: values.budgetMemberDailyTokens ?? 0,
      budgetOwnersExempt: values.budgetOwnersExempt ?? true,
    };
  }

  function sandboxOf(values: Settings): SandboxForm {
    // A service from before v0.6.6 has no limits and no variables: the defaults stand in.
    return {
      mode: values.sandboxMode, timeoutSec: values.sandboxTimeoutSec, mountEnabled: values.sandboxMountEnabled,
      toolboxMaxGiB: values.sandboxToolboxMaxGiB ?? TOOLBOX_GIB.default,
      codeTimeoutSec: values.sandboxCodeTimeoutSec, codeOutputKib: Math.round(values.sandboxCodeMaxOutputBytes / 1024),
      codeAllowNetwork: values.sandboxCodeAllowNetwork,
      maxProcs: values.sandboxMaxProcs ?? SBX_LIMITS.maxProcs.default,
      maxCpuSec: values.sandboxMaxCpuSec ?? SBX_LIMITS.maxCpuSec.default,
      maxMemMiB: values.sandboxMaxMemMiB ?? SBX_LIMITS.maxMemMiB.default,
      codeMaxProcs: values.sandboxCodeMaxProcs ?? SBX_LIMITS.codeMaxProcs.default,
      codeMaxCpuSec: values.sandboxCodeMaxCpuSec ?? SBX_LIMITS.codeMaxCpuSec.default,
      codeMaxMemMiB: values.sandboxCodeMaxMemMiB ?? SBX_LIMITS.codeMaxMemMiB.default,
      env: Object.entries(values.sandboxEnv ?? {}).map(([key, value]) => `${key}=${value}`).join("\n"),
    };
  }

  /** `NAME=value` lines (blank lines and `#` comments skipped), or the first problem found. */
  function parseEnv(text: string): { env: Record<string, string>; error: string } {
    const env: Record<string, string> = {};
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      const key = eq > 0 ? line.slice(0, eq).trim() : "";
      if (!ENV_KEY.test(key)) return { env, error: t("sbx.env.badLine", { line: line.slice(0, 40) }) };
      const upper = key.toUpperCase();
      if (ENV_RESERVED.has(upper) || upper.startsWith("LD_") || upper.startsWith("TGSEEK_")) return { env, error: t("sbx.env.reserved", { key }) };
      const value = line.slice(eq + 1);
      if (value.length > ENV_VALUE_MAX) return { env, error: t("sbx.env.tooLong", { key, max: ENV_VALUE_MAX }) };
      env[key] = value;
    }
    if (Object.keys(env).length > ENV_MAX) return { env, error: t("sbx.env.tooMany", { max: ENV_MAX }) };
    return { env, error: "" };
  }

  /** The sandbox form in the service's field names and units. */
  function sandboxSettings(form: SandboxForm): Partial<Settings> {
    return {
      sandboxMode: form.mode, sandboxTimeoutSec: form.timeoutSec, sandboxMountEnabled: form.mountEnabled,
      sandboxToolboxMaxGiB: form.toolboxMaxGiB ?? undefined,
      sandboxCodeTimeoutSec: form.codeTimeoutSec, sandboxCodeMaxOutputBytes: Math.round(form.codeOutputKib * 1024),
      sandboxCodeAllowNetwork: form.codeAllowNetwork,
      sandboxMaxProcs: form.maxProcs ?? undefined, sandboxMaxCpuSec: form.maxCpuSec ?? undefined, sandboxMaxMemMiB: form.maxMemMiB ?? undefined,
      sandboxCodeMaxProcs: form.codeMaxProcs ?? undefined, sandboxCodeMaxCpuSec: form.codeMaxCpuSec ?? undefined,
      sandboxCodeMaxMemMiB: form.codeMaxMemMiB ?? undefined,
      sandboxEnv: parseEnv(form.env).env,
    };
  }

  function limitError(key: SandboxLimitKey): string {
    const value = sandbox?.[key];
    const { min, max } = SBX_LIMITS[key];
    return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? "" : t("sbx.limitInvalid", { min, max });
  }

  const toolboxCapError = $derived.by(() => {
    const value = sandbox?.toolboxMaxGiB;
    return typeof value === "number" && Number.isFinite(value) && value >= TOOLBOX_GIB.min && value <= TOOLBOX_GIB.max ? "" : t("sbx.toolboxCapInvalid");
  });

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

  /**
   * Only the fields the operator changed. A save then never writes back values that changed elsewhere in the
   * meantime (another tab, or an owner asking the bot in chat to change the iteration budgets).
   */
  function changed<T extends object>(next: T, base: T): Partial<T> {
    const patch: Partial<T> = {};
    for (const key of Object.keys(next) as Array<keyof T>) {
      if (JSON.stringify(next[key]) !== JSON.stringify(base[key])) patch[key] = next[key];
    }
    return patch;
  }

  const sensitiveList = $derived([...new Set(sensitive.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))]);
  const generalPatch = $derived<Partial<GeneralForm & { sensitiveValues: string[] }>>(saved && draft
    ? changed({ ...draft, sensitiveValues: sensitiveList }, { ...generalOf(saved), sensitiveValues: saved.sensitiveValues })
    : {});
  // Comparing the converted values means an untouched KiB field is never rounded and sent back.
  const sandboxPatch = $derived<Partial<Settings>>(saved && sandbox ? changed(sandboxSettings(sandbox), sandboxSettings(sandboxOf(saved))) : {});
  const learningPatch = $derived<Partial<LearningForm>>(saved && learning ? changed({ ...learning }, learningOf(saved)) : {});
  const budgetPatch = $derived<Partial<BudgetForm>>(saved && budget ? changed({ ...budget }, budgetOf(saved)) : {});
  const budgetDirty = $derived(Object.keys(budgetPatch).length > 0);
  const usdError = (key: (typeof USD_KEYS)[number]) => {
    const value = budget?.[key];
    return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= BUDGET_USD_MAX ? "" : t("bud.usdInvalid", { max: BUDGET_USD_MAX });
  };
  const tokenError = (key: (typeof TOKEN_KEYS)[number]) => {
    const value = budget?.[key];
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= BUDGET_TOKENS_MAX ? "" : t("bud.tokensInvalid");
  };
  const budgetInvalid = $derived(USD_KEYS.some((key) => usdError(key)) || TOKEN_KEYS.some((key) => tokenError(key)));
  const dirty = $derived(Object.keys(generalPatch).length > 0);
  const sandboxDirty = $derived(Object.keys(sandboxPatch).length > 0);
  const envError = $derived(sandbox ? parseEnv(sandbox.env).error : "");
  const sandboxInvalid = $derived(Boolean(envError) || Boolean(toolboxCapError) || (Object.keys(SBX_LIMITS) as SandboxLimitKey[]).some((key) => limitError(key)));
  const learningDirty = $derived(Object.keys(learningPatch).length > 0);
  const kbMaxError = $derived.by(() => {
    const value = learning?.kbMaxChunks;
    return typeof value === "number" && Number.isInteger(value) && value >= KB_MAX_CHUNKS.min && value <= KB_MAX_CHUNKS.max ? "" : t("learn.kbMaxInvalid");
  });
  const learnBudgetError = $derived.by(() => {
    const value = learning?.learningDailyTokens;
    return typeof value === "number" && Number.isInteger(value) && value >= LEARNING_TOKENS.min && value <= LEARNING_TOKENS.max ? "" : t("learn.budgetInvalid");
  });
  /** Public-address detection is read when the process starts. */
  const needsRestart = $derived(!!saved && !!draft && draft.detectPublicIp !== saved.detectPublicIp);

  $effect(() => {
    markUnsaved("system-general", dirty || sandboxDirty || learningDirty || budgetDirty);
    return () => markUnsaved("system-general", false);
  });

  /**
   * Takes a new answer from the service. `own` is the form that was just saved (or `all` on load): it shows
   * the stored values; the other forms keep their unsaved edits and only follow the service when untouched.
   */
  function rebase(values: Settings, own: "general" | "sandbox" | "learning" | "budget" | "all") {
    const keepGeneral = own !== "general" && own !== "all" && dirty;
    const keepSandbox = own !== "sandbox" && own !== "all" && sandboxDirty;
    const keepLearning = own !== "learning" && own !== "all" && learningDirty;
    const keepBudget = own !== "budget" && own !== "all" && budgetDirty;
    saved = values;
    if (!keepGeneral) { draft = generalOf(values); sensitive = values.sensitiveValues.join("\n"); }
    if (!keepSandbox) sandbox = sandboxOf(values);
    if (!keepLearning) learning = learningOf(values);
    if (!keepBudget) budget = budgetOf(values);
  }

  /** `#/system/general?section=learning` (the Learning tab's link) scrolls to the learning form once it is shown. */
  let learningSection = $state<HTMLElement>();

  async function load() {
    loading = true;
    loadError = "";
    try {
      rebase((await api<{ settings: Settings }>("settings")).settings, "all");
      if (hashParams().get("section") === "learning") void tick().then(() => learningSection?.scrollIntoView({ block: "start" }));
    } catch (err) {
      loadError = errorText(err);
    } finally {
      loading = false;
    }
  }
  void load();

  async function loadSandboxStatus() {
    try {
      sandboxStatus = (await api<{ sandbox: SandboxEnvironment | null }>("sandbox/status")).sandbox;
    } catch {
      sandboxStatus = null;
    }
  }
  void loadSandboxStatus();

  /** Changes that widen what the bot may do are confirmed before they are sent. */
  function confirmRisks(risks: string[]): Promise<boolean> {
    if (!risks.length) return Promise.resolve(true);
    return confirmAction({ title: t("gen.riskyTitle"), body: risks.join(" "), confirmLabel: t("gen.riskyConfirm"), danger: true });
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!draft || busy || !dirty) return;
    const patch = { ...generalPatch };
    if (!(await confirmRisks(patch.allowDangerousPlugins === true ? [t("gen.risk.dangerous")] : []))) return;
    busy = true;
    error = "";
    const restart = needsRestart;
    try {
      const data = await api<{ settings: Settings }>("settings", "PUT", patch);
      rebase(data.settings, "general");
      toast(restart ? t("gen.savedRestart") : t("gen.saved"));
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }

  async function saveSandbox(event: SubmitEvent) {
    event.preventDefault();
    if (!sandbox || sandboxBusy || !sandboxDirty || sandboxInvalid) return;
    const patch = { ...sandboxPatch };
    const risks = [
      ...(patch.sandboxMode === "owner_anywhere" ? [t("sbx.risk.anywhere")] : []),
      ...(patch.sandboxCodeAllowNetwork === true ? [t("sbx.risk.network")] : []),
    ];
    if (!(await confirmRisks(risks))) return;
    sandboxBusy = true;
    sandboxError = "";
    try {
      const data = await api<{ settings: Settings }>("settings", "PUT", patch);
      rebase(data.settings, "sandbox");
      toast(t("gen.saved"));
      void loadSandboxStatus();
    } catch (err) {
      sandboxError = errorText(err);
    } finally {
      sandboxBusy = false;
    }
  }

  async function saveLearning(event: SubmitEvent) {
    event.preventDefault();
    if (!learning || learningBusy || !learningDirty || kbMaxError || learnBudgetError) return;
    learningBusy = true;
    learningError = "";
    try {
      const data = await api<{ settings: Settings }>("settings", "PUT", { ...learningPatch });
      rebase(data.settings, "learning");
      toast(t("gen.saved"));
    } catch (err) {
      learningError = errorText(err);
    } finally {
      learningBusy = false;
    }
  }

  async function saveBudget(event: SubmitEvent) {
    event.preventDefault();
    if (!budget || budgetBusy || !budgetDirty || budgetInvalid) return;
    budgetBusy = true;
    budgetError = "";
    try {
      const data = await api<{ settings: Settings }>("settings", "PUT", { ...budgetPatch });
      rebase(data.settings, "budget");
      toast(t("gen.saved"));
    } catch (err) {
      budgetError = errorText(err);
    } finally {
      budgetBusy = false;
    }
  }

  function revertGeneral() {
    if (!saved) return;
    draft = generalOf(saved);
    sensitive = saved.sensitiveValues.join("\n");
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

<!-- The three forms below share one load: while it runs or after it failed, one placeholder stands in for all of them. -->
{#if !saved || !draft || !sandbox || !learning}
  <Section title={t("gen.title")} description={t("gen.desc")}>
    {#if loadError}
      <div class="card">
        <Empty icon="alert" title={t("common.loadFailed")} hint={loadError}>
          {#snippet action()}<button class="btn" type="button" disabled={loading} onclick={() => void load()}><Icon name="refresh" size={14} />{t("common.retry")}</button>{/snippet}
        </Empty>
      </div>
    {:else}
      <div class="card card-body"><div class="skeleton"><span></span><span></span></div></div>
    {/if}
  </Section>
{:else}
  <Section title={t("gen.title")} description={t("gen.desc")}>
    {#if error}<Notice tone="danger">{error}</Notice>{/if}
    <form class="card" onsubmit={save}>
      <div class="card-body form">
        <span class="form-section-title">{t("gen.chatLang")}</span>
        <span class="field-hint">{t("gen.chatLangDesc")}</span>
        <div class="form-grid">
          <Field label={t("gen.defaultLocale")} hint={t("gen.defaultLocaleHint")}>
            <Select label={t("gen.defaultLocale")} options={LANGS.map((lang) => ({ value: lang.id, label: lang.label }))} bind:value={draft.defaultLocale} />
          </Field>
        </div>
        <span class="form-section-title">{t("gen.limits")}</span>
        <span class="field-hint">{t("gen.limitsDesc")}</span>
        <div class="form-grid">
          <Field label={t("gen.chatLimit")}>
            <input class="input" type="number" min="0" max="10000" step="1" inputmode="numeric" bind:value={draft.rateLimitChatPerMin} required />
          </Field>
          <Field label={t("gen.userLimit")}>
            <input class="input" type="number" min="0" max="10000" step="1" inputmode="numeric" bind:value={draft.rateLimitUserPerMin} required />
          </Field>
        </div>
        <span class="form-section-title">{t("gen.budgets")}</span>
        <span class="field-hint">{t("gen.budgetsDesc")}</span>
        <div class="form-grid">
          <!-- `group`: the preset buttons may not sit inside the input's <label>; the input names itself. -->
          <Field label={t("gen.chatMaxIter")} hint={t("gen.chatMaxIterHint")} group>
            <input class="input" type="number" min="1" max="50" step="1" inputmode="numeric" aria-label={t("gen.chatMaxIter")} bind:value={draft.chatMaxIterations} required />
            <div class="row-actions">
              {#each CHAT_ITER.presets as preset (preset)}
                <button
                  class="btn sm"
                  class:primary={draft.chatMaxIterations === preset}
                  type="button"
                  aria-pressed={draft.chatMaxIterations === preset}
                  onclick={() => { if (draft) draft.chatMaxIterations = preset; }}
                >{preset === CHAT_ITER.recommended ? t("gen.presetRec", { n: preset }) : preset}</button>
              {/each}
            </div>
          </Field>
          <Field label={t("gen.bgMaxIter")} hint={t("gen.bgMaxIterHint")} group>
            <input class="input" type="number" min="5" max="100" step="1" inputmode="numeric" aria-label={t("gen.bgMaxIter")} bind:value={draft.bgMaxIterations} required />
            <div class="row-actions">
              {#each BG_ITER.presets as preset (preset)}
                <button
                  class="btn sm"
                  class:primary={draft.bgMaxIterations === preset}
                  type="button"
                  aria-pressed={draft.bgMaxIterations === preset}
                  onclick={() => { if (draft) draft.bgMaxIterations = preset; }}
                >{preset === BG_ITER.recommended ? t("gen.presetRec", { n: preset }) : preset}</button>
              {/each}
            </div>
          </Field>
        </div>
        <div class="form-grid">
          <Field label={t("gen.ctxBudget")} hint={t("gen.ctxBudgetHint")}>
            <Select label={t("gen.ctxBudget")} options={budgets} bind:value={draft.contextBudget} />
          </Field>
          <Field label={t("gen.turnTimeout")} hint={t("gen.turnTimeoutHint")}>
            <input class="input" type="number" min="60" max="900" step="1" inputmode="numeric" bind:value={draft.chatTurnTimeoutSec} required />
          </Field>
        </div>
        <span class="form-section-title">{t("gen.log")}</span>
        <span class="field-hint">{t("gen.logDesc")}</span>
        <div class="form-grid">
          <Field label={t("gen.logLevel")}>
            <Select label={t("gen.logLevel")} options={levels} bind:value={draft.logLevel} />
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
        {#if needsRestart}<span class="warn-fg">{t("gen.restartNote")}</span>{/if}
        <span class="grow"></span>
        <button class="btn" type="button" disabled={busy || !dirty} onclick={revertGeneral}>{t("common.revert")}</button>
        <button class="btn primary" type="submit" disabled={busy || !dirty}>{busy ? t("common.saving") : t("common.save")}</button>
      </div>
    </form>
  </Section>

  <div id="learning" class="anchor-target" bind:this={learningSection}>
  <Section title={t("learn.title")} description={t("learn.desc")}>
    {#snippet actions()}<a class="btn sm" href="#/agent/learning">{t("learn.ledgerLink")}<Icon name="arrow-right" size={13} /></a>{/snippet}
    {#if learningError}<Notice tone="danger">{learningError}</Notice>{/if}
    <form class="card" onsubmit={saveLearning}>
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
          <Field label={t("learn.budget")} hint={t("learn.budgetHint")} error={learnBudgetError}>
            <input class="input tnum" type="number" min={LEARNING_TOKENS.min} max={LEARNING_TOKENS.max} step="1" inputmode="numeric"
              bind:value={learning.learningDailyTokens} aria-invalid={Boolean(learnBudgetError)} required />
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
        <button class="btn" type="button" disabled={learningBusy || !learningDirty} onclick={() => { if (saved) learning = learningOf(saved); }}>{t("common.revert")}</button>
        <button class="btn primary" type="submit" disabled={learningBusy || !learningDirty || Boolean(kbMaxError) || Boolean(learnBudgetError)}>{learningBusy ? t("common.saving") : t("common.save")}</button>
      </div>
    </form>
  </Section>
  </div>

  {#if budget}
  <Section title={t("bud.title")} description={t("bud.desc")}>
    {#if budgetError}<Notice tone="danger">{budgetError}</Notice>{/if}
    <form class="card" onsubmit={saveBudget} novalidate>
      <div class="card-body form">
        <span class="field-hint">{t("bud.zero")}</span>
        {#each BUDGET_ROWS as row (row.usd)}
          <span class="form-section-title">{t(row.title)}</span>
          <span class="field-hint">{t(row.hint)}</span>
          <div class="form-grid">
            <Field label={t("bud.usd")} hint={t("bud.usdHint")} error={usdError(row.usd)}>
              <input class="input tnum" type="number" min="0" max={BUDGET_USD_MAX} step="any" inputmode="decimal" bind:value={budget[row.usd]} aria-invalid={Boolean(usdError(row.usd))} required />
            </Field>
            <Field label={t("bud.tokens")} hint={t("bud.tokensHint")} error={tokenError(row.tokens)}>
              <input class="input tnum" type="number" min="0" max={BUDGET_TOKENS_MAX} step="1" inputmode="numeric" bind:value={budget[row.tokens]} aria-invalid={Boolean(tokenError(row.tokens))} required />
            </Field>
          </div>
        {/each}
      </div>
      <div class="settings">
        <Setting title={t("bud.owners")} description={t("bud.ownersDesc")}>
          <Switch checked={budget.budgetOwnersExempt} label={t("bud.owners")} onchange={(v) => { if (budget) budget.budgetOwnersExempt = v; }} />
        </Setting>
      </div>
      <div class="card-footer">
        <span class="grow"></span>
        <button class="btn" type="button" disabled={budgetBusy || !budgetDirty} onclick={() => { if (saved) budget = budgetOf(saved); }}>{t("common.revert")}</button>
        <button class="btn primary" type="submit" disabled={budgetBusy || !budgetDirty || budgetInvalid}>{budgetBusy ? t("common.saving") : t("common.save")}</button>
      </div>
    </form>
  </Section>
  {/if}

  <Section title={t("sbx.title")} description={t("sbx.desc")}>
    <Notice tone="warn"><span><strong>{t("sbx.warnTitle")}</strong> {t("sbx.warnBody")}</span></Notice>
    {#if sandboxStatus?.available}
      <Notice tone="info">
        <span>
          {t("sbx.kernel", { abi: sandboxStatus.landlockAbi })}
          {sandboxStatus.procVisible ? t("sbx.kernel.procOn") : t("sbx.kernel.procOff")}
          {sandboxStatus.signalScope ? "" : t("sbx.kernel.noSignals")}
          {sandboxStatus.network === "proxy" ? t("sbx.kernel.netProxy") : sandboxStatus.network === "blocked" ? t("sbx.kernel.netBlocked") : t("sbx.kernel.netDirect")}
        </span>
      </Notice>
    {/if}
    {#if sandboxError}<Notice tone="danger">{sandboxError}</Notice>{/if}
    <form class="card" onsubmit={saveSandbox}>
      <div class="card-body form">
        <span class="form-section-title">{t("sbx.ownerTitle")}</span>
        <span class="field-hint">{t("sbx.modeDesc")}</span>
        <div class="form-grid">
          <Field label={t("sbx.mode")}>
            <Select label={t("sbx.mode")} options={modes} bind:value={sandbox.mode} />
          </Field>
          <Field label={t("sbx.timeout")} hint={t("sbx.timeoutHint")}>
            <input class="input" type="number" min="5" max="600" step="1" inputmode="numeric" bind:value={sandbox.timeoutSec} required />
          </Field>
        </div>
        <span class="form-section-title">{t("sbx.limitsTitle")}</span>
        <span class="field-hint">{t("sbx.limitsDesc")}</span>
        <div class="form-grid">
          {#each OWNER_LIMITS as item (item.key)}
            <Field label={t(item.label)} hint={t("sbx.limitRange", { min: SBX_LIMITS[item.key].min, max: SBX_LIMITS[item.key].max })} error={limitError(item.key)}>
              <input class="input tnum" type="number" min={SBX_LIMITS[item.key].min} max={SBX_LIMITS[item.key].max} step="1" inputmode="numeric"
                bind:value={sandbox[item.key]} aria-invalid={Boolean(limitError(item.key))} required />
            </Field>
          {/each}
        </div>
        <Field label={t("sbx.toolboxCap")} hint={t("sbx.toolboxCapHint")} error={toolboxCapError}>
          <input class="input tnum" type="number" min={TOOLBOX_GIB.min} max={TOOLBOX_GIB.max} step="0.5" inputmode="decimal"
            bind:value={sandbox.toolboxMaxGiB} aria-invalid={Boolean(toolboxCapError)} required />
        </Field>
        <Field label={t("sbx.env")} optional hint={t("sbx.envHint")} error={envError}>
          <textarea class="textarea mono" rows="3" spellcheck="false" placeholder="PIP_DEFAULT_TIMEOUT=60" bind:value={sandbox.env} aria-invalid={Boolean(envError)}></textarea>
        </Field>
      </div>
      <div class="settings">
        <Setting title={t("sbx.mount")} description={t("sbx.mountDesc")}>
          <Switch checked={sandbox.mountEnabled} label={t("sbx.mount")} onchange={(v) => { if (sandbox) sandbox.mountEnabled = v; }} />
        </Setting>
        <!-- Acts at once (not part of Save) and only on the owner workspace, so it sits with the owner settings. -->
        <Setting title={t("sbx.reset")} description={t("sbx.resetDesc")}>
          <button class="btn danger" type="button" disabled={sandboxBusy} onclick={resetSandbox}>{t("sbx.reset")}</button>
        </Setting>
      </div>
      <div class="card-body form">
        <span class="form-section-title">{t("sbx.codeTitle")}</span>
        <span class="field-hint">{t("sbx.codeDesc")}</span>
        <div class="form-grid">
          <Field label={t("sbx.codeTimeout")} hint={t("sbx.codeTimeoutHint")}>
            <input class="input" type="number" min="1" max="60" step="1" inputmode="numeric" bind:value={sandbox.codeTimeoutSec} required />
          </Field>
          <Field label={t("sbx.codeOutput")} hint={t("sbx.codeOutputHint")}>
            <input class="input" type="number" min="1" max="64" step="1" inputmode="numeric" bind:value={sandbox.codeOutputKib} required />
          </Field>
        </div>
        <div class="form-grid">
          {#each CODE_LIMITS as item (item.key)}
            <Field label={t(item.label)} hint={t("sbx.limitRange", { min: SBX_LIMITS[item.key].min, max: SBX_LIMITS[item.key].max })} error={limitError(item.key)}>
              <input class="input tnum" type="number" min={SBX_LIMITS[item.key].min} max={SBX_LIMITS[item.key].max} step="1" inputmode="numeric"
                bind:value={sandbox[item.key]} aria-invalid={Boolean(limitError(item.key))} required />
            </Field>
          {/each}
        </div>
      </div>
      <div class="settings">
        <Setting title={t("sbx.codeNetwork")} description={t("sbx.codeNetworkDesc")}>
          <Switch checked={sandbox.codeAllowNetwork} label={t("sbx.codeNetwork")} onchange={(v) => { if (sandbox) sandbox.codeAllowNetwork = v; }} />
        </Setting>
      </div>
      <div class="card-footer">
        <span class="grow"></span>
        <button class="btn" type="button" disabled={sandboxBusy || !sandboxDirty} onclick={() => { if (saved) sandbox = sandboxOf(saved); }}>{t("common.revert")}</button>
        <button class="btn primary" type="submit" disabled={sandboxBusy || !sandboxDirty || sandboxInvalid}>{sandboxBusy ? t("common.saving") : t("common.save")}</button>
      </div>
    </form>
  </Section>
  <!-- Sandbox → Activity (SB-8) beside the toolbox (TB-4): records stay readable after the sandbox is turned off. -->
  {#if saved}<SandboxActivityPanel />{/if}
  {#if saved}<SandboxFilesPanel />{/if}
  {#if saved && saved.sandboxMode !== "off"}<ToolboxPanel reloadKey={saved.sandboxToolboxMaxGiB ?? 0} />{/if}
{/if}
