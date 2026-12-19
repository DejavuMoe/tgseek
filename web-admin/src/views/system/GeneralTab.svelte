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
  import { api, errorText } from "../../lib/api";
  import { LANGS, t } from "../../lib/i18n.svelte";
  import { latest } from "../../lib/request-guard";
  import type { ContextBudget, Locale, LogLevel, RuntimeSettingsValues } from "../../lib/types";
  import { confirmAction, hashParams, markUnsaved, toast } from "../../lib/ui.svelte";
  import { logLevelLabel } from "../labels";

  type Settings = RuntimeSettingsValues;

  /** What the service last answered. Each of the two forms below compares itself with it. */
  const requests = latest({ abortPrevious: false });
  let settings = $state<{ gen: number; values: Settings } | null>(null);
  const saved = $derived(settings?.values ?? null);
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
    { usd: "budgetDailyUsd", tokens: "budgetDailyTokens", title: "bud.global" },
    { usd: "budgetChatDailyUsd", tokens: "budgetChatDailyTokens", title: "bud.chat" },
    { usd: "budgetMemberDailyUsd", tokens: "budgetMemberDailyTokens", title: "bud.member" },
  ] as const;
  let budget = $state<BudgetForm | null>(null);
  let budgetBusy = $state(false);
  let budgetError = $state("");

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
  /** Public-address detection is read when the process starts. */
  const needsRestart = $derived(!!saved && !!draft && draft.detectPublicIp !== saved.detectPublicIp);

  $effect(() => {
    markUnsaved("system-general", dirty || budgetDirty);
    return () => markUnsaved("system-general", false);
  });

  /**
   * Takes a new answer from the service. `own` is the form that was just saved (or `all` on load): it shows
   * the stored values; the other form keeps its unsaved edits and only follows the service when untouched.
   */
  function rebase(gen: number, values: Settings, own: "general" | "budget" | "all") {
    if (settings && gen < settings.gen) return;
    const keepGeneral = own !== "general" && own !== "all" && dirty;
    const keepBudget = own !== "budget" && own !== "all" && budgetDirty;
    settings = { gen, values };
    if (!keepGeneral) { draft = generalOf(values); sensitive = values.sensitiveValues.join("\n"); }
    if (!keepBudget) budget = budgetOf(values);
  }

  async function load() {
    loading = true;
    loadError = "";
    try {
      rebase(requests.begin().gen, (await api<{ settings: Settings }>("settings")).settings, "all");
    } catch (err) {
      loadError = errorText(err);
    } finally {
      loading = false;
    }
  }
  // The learning settings moved to Agent → Learning (DU-101); an old link to them lands there.
  if (hashParams().get("section") === "learning") location.hash = "#/agent/learning?part=settings";
  void load();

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
      const { gen } = requests.begin();
      const data = await api<{ settings: Settings }>("settings", "PUT", patch);
      rebase(gen, data.settings, "general");
      toast(restart ? t("gen.savedRestart") : t("gen.saved"));
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }

  async function saveBudget(event: SubmitEvent) {
    event.preventDefault();
    if (!budget || budgetBusy || !budgetDirty || budgetInvalid) return;
    budgetBusy = true;
    budgetError = "";
    try {
      const { gen } = requests.begin();
      const data = await api<{ settings: Settings }>("settings", "PUT", { ...budgetPatch });
      rebase(gen, data.settings, "budget");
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
</script>

<Section title={t("gen.appearance")} description={t("gen.appearanceDesc")}>
  <div class="card card-body"><Appearance labels accents /></div>
</Section>

<!-- The two forms below share one load: while it runs or after it failed, one placeholder stands in for both. -->
{#if !saved || !draft}
  <Section title={t("gen.title")}>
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
  <Section title={t("gen.title")}>
    {#if error}<Notice tone="danger">{error}</Notice>{/if}
    <form class="card" class:changed={dirty} onsubmit={save}>
      <div class="card-body form">
        <span class="form-section-title">{t("gen.chatLang")}</span>
        <div class="form-grid">
          <Field label={t("gen.defaultLocale")}>
            <Select label={t("gen.defaultLocale")} options={LANGS.map((lang) => ({ value: lang.id, label: lang.label }))} bind:value={draft.defaultLocale} />
          </Field>
        </div>
        <span class="form-section-title">{t("gen.limits")}</span>
        <div class="form-grid">
          <Field label={t("gen.chatLimit")} hint={t("gen.limitsDesc")}>
            <input class="input" type="number" min="0" max="10000" step="1" inputmode="numeric" bind:value={draft.rateLimitChatPerMin} required />
          </Field>
          <Field label={t("gen.userLimit")} hint={t("gen.limitsDesc")}>
            <input class="input" type="number" min="0" max="10000" step="1" inputmode="numeric" bind:value={draft.rateLimitUserPerMin} required />
          </Field>
        </div>
        <span class="form-section-title">{t("gen.budgets")}</span>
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
        <div class="form-grid">
          <Field label={t("gen.logLevel")}>
            <Select label={t("gen.logLevel")} options={levels} bind:value={draft.logLevel} />
          </Field>
        </div>
        <span class="form-section-title">{t("gen.privacy")}</span>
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
        <button class="btn primary" type="submit" disabled={busy || !dirty}>{busy ? t("common.saving") : t("gen.save")}</button>
      </div>
    </form>
  </Section>

  {#if budget}
  <Section title={t("bud.title")} description={t("bud.desc")}>
    {#if budgetError}<Notice tone="danger">{budgetError}</Notice>{/if}
    <form class="card" class:changed={budgetDirty} onsubmit={saveBudget} novalidate>
      <div class="card-body form">
        <span class="field-hint">{t("bud.zero")}</span>
        {#each BUDGET_ROWS as row (row.usd)}
          <span class="form-section-title">{t(row.title)}</span>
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
        <button class="btn primary" type="submit" disabled={budgetBusy || !budgetDirty || budgetInvalid}>{budgetBusy ? t("common.saving") : t("bud.save")}</button>
      </div>
    </form>
  </Section>
  {/if}
{/if}

<style>
  form.changed { overflow: clip; }
  .changed .card-footer { position: sticky; bottom: 0; background: var(--bg); z-index: 1; }
</style>
