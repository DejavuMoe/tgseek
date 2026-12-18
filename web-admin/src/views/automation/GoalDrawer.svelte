<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Empty from "../../components/Empty.svelte";
  import Field from "../../components/Field.svelte";
  import Select, { type SelectOption } from "../../components/Select.svelte";
  import { dataOf, fail, idle, loading, settle, type AsyncState } from "../../lib/async-state";
  import { api, enc, errorText } from "../../lib/api";
  import { joinList, chatKind, count, datetime, minutes, ms } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Chat, Goal, GoalRun, GoalStatus } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { goalRunLabel, goalRunTone, goalTriggerLabel } from "../labels";

  /**
   * One form for a goal, in two modes:
   * - create (no `goal`): POST /api/goals;
   * - edit (`goal` given): PATCH /api/goals/:id, with the scratchpad notes and the run history alongside.
   */
  let { goal = null, chats = [], onclose, onsaved }: {
    goal?: Goal | null; chats?: Chat[]; onclose: () => void; onsaved: () => void;
  } = $props();

  const editing = goal !== null;
  const targets = $derived(chats.filter((c) => c.isMember || c.chatType === "private"));
  const targetOptions = $derived(targets.map((c): SelectOption<string> => ({
    value: c.scopeKey, label: c.title || c.chatId, hint: joinList([chatKind(c.chatType), c.username ? "@" + c.username : false, c.scopeKey]),
  })));
  const statusOptions = (): Array<SelectOption<GoalStatus>> => [
    { value: "active", label: t("goal.status.active") },
    { value: "paused", label: t("goal.status.paused") },
    { value: "completed", label: t("goal.status.completed") },
    { value: "cancelled", label: t("goal.status.cancelled") },
  ];
  const createStatusOptions = (): Array<SelectOption<GoalStatus>> => statusOptions().filter((o) => o.value === "active" || o.value === "paused");

  let scopeKey = $state<string | null>(goal?.scopeKey ?? null);
  let title = $state(goal?.title ?? "");
  let objective = $state(goal?.objective ?? "");
  let successCriteria = $state(goal?.successCriteria ?? "");
  let cadenceMin = $state(String(goal?.cadenceMin ?? 0));
  /** Active hours as two `HH:MM` times; both empty for none. */
  let activeStart = $state(goal?.settings.activeHours?.start ?? "");
  let activeEnd = $state(goal?.settings.activeHours?.end ?? "");
  let keywords = $state((goal?.eventTrigger.keywords ?? []).join("\n"));
  let onMemberJoin = $state(goal?.eventTrigger.onMemberJoin === true);
  let webhookTag = $state(goal?.eventTrigger.webhookTag ?? "");
  let status = $state<GoalStatus>(goal?.status ?? "active");
  let stateMd = $state(goal?.stateMd ?? "");
  const stateLimit = 16_384;
  const stateBytes = $derived(new TextEncoder().encode(stateMd).length);
  const overLimit = $derived(stateBytes > stateLimit);
  /** The last tenth before the cap: the counter warns while there is still room to save. */
  const nearLimit = $derived(stateBytes >= stateLimit * 0.9);
  let busy = $state(false);
  let error = $state("");
  /** Field errors of the last save attempt, by field. */
  let errors = $state<Record<string, string>>({});

  const snapshot = () => JSON.stringify([scopeKey, title, objective, successCriteria, cadenceMin, activeStart, activeEnd, keywords, onMemberJoin, webhookTag, status, stateMd]);
  const initialForm = snapshot();
  const dirty = $derived(snapshot() !== initialForm);
  const cadenceHint = $derived.by(() => {
    const value = Number(cadenceMin);
    return Number.isInteger(value) && value >= 5 && value <= 43_200 ? t("goal.cadenceEvery", { every: minutes(value) }) + " " + t("goal.cadenceHint") : t("goal.cadenceHint");
  });

  let history = $state<AsyncState<GoalRun[]>>(idle);
  const runs = $derived(dataOf(history) ?? []);
  async function loadRuns() {
    if (!goal) return;
    history = loading(history, 1);
    try {
      const data = await api<{ runs: GoalRun[] }>("goals/" + enc(goal.id) + "/runs?limit=50");
      history = settle(history, 1, data.runs, Date.now());
    } catch (err) {
      history = fail(history, 1, errorText(err));
    }
  }
  loadRuns();

  const WEBHOOK_TAG_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
  const MAX_KEYWORDS = 10;
  const MAX_KEYWORD_CHARS = 64;

  function trigger() {
    const list = keywords.split(/[\n,]/).map((k) => k.trim()).filter(Boolean);
    const tag = webhookTag.trim();
    return { keywords: list, onMemberJoin, ...(tag ? { webhookTag: tag } : {}) };
  }

  /** The goal's own trigger in the same shape as `trigger()`, to tell whether it changed. */
  function savedTrigger(saved: Goal) {
    const tag = saved.eventTrigger.webhookTag?.trim();
    return { keywords: saved.eventTrigger.keywords ?? [], onMemberJoin: saved.eventTrigger.onMemberJoin === true, ...(tag ? { webhookTag: tag } : {}) };
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy || overLimit) return;
    error = "";
    const found: Record<string, string> = {};
    const cadence = Number(cadenceMin);
    if (!Number.isInteger(cadence) || cadence < 0 || cadence > 43_200 || (cadence > 0 && cadence < 5)) found.cadence = t("goal.errCadence");
    if ((activeStart === "") !== (activeEnd === "") || (activeStart !== "" && activeStart === activeEnd)) found.activeHours = t("goal.errActiveHours");
    const settings = activeStart && activeEnd ? { activeHours: { start: activeStart, end: activeEnd } } : {};
    if (!editing && scopeKey === null) found.scope = t("goal.errScope");
    if (!title.trim()) found.title = t("goal.errRequired");
    if (!objective.trim()) found.objective = t("goal.errRequired");
    const events = trigger();
    if (events.keywords.length > MAX_KEYWORDS || events.keywords.some((k) => k.length > MAX_KEYWORD_CHARS)) found.keywords = t("goal.errKeywords", { n: MAX_KEYWORDS, max: MAX_KEYWORD_CHARS });
    if (events.webhookTag && !WEBHOOK_TAG_RE.test(events.webhookTag)) found.webhookTag = t("goal.errWebhookTag");
    errors = found;
    if (Object.keys(found).length) return;
    const fields = {
      title: title.trim(), objective: objective.trim(), successCriteria: successCriteria.trim(),
      cadenceMin: cadence, eventTrigger: events, settings, status,
    };
    // Editing sends only what changed: the view masks private text, and sending it back would save the mask.
    const changes: Record<string, unknown> = {};
    if (goal) {
      if (fields.title !== goal.title.trim()) changes.title = fields.title;
      if (fields.objective !== goal.objective.trim()) changes.objective = fields.objective;
      if (fields.successCriteria !== goal.successCriteria.trim()) changes.successCriteria = fields.successCriteria;
      if (fields.cadenceMin !== goal.cadenceMin) changes.cadenceMin = fields.cadenceMin;
      if (JSON.stringify(events) !== JSON.stringify(savedTrigger(goal))) changes.eventTrigger = events;
      if (JSON.stringify(settings) !== JSON.stringify(goal.settings)) changes.settings = settings;
      if (status !== goal.status) changes.status = status;
      if (stateMd !== goal.stateMd) changes.stateMd = stateMd;
      if (!Object.keys(changes).length) { onclose(); return; }
    }
    busy = true;
    try {
      if (goal) {
        await api("goals/" + enc(goal.id), "PATCH", changes);
        toast(t("goal.updated", { title: fields.title }));
      } else {
        await api("goals", "POST", { ...fields, scopeKey });
        toast(t("goal.created", { title: fields.title }));
      }
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={editing ? t("goal.editTitle") : t("goal.createTitle")} subtitle={goal ? goal.id : t("goal.createSub")} wide {dirty} {busy} {onclose}>
  <form id="goal-form" class="form" onsubmit={save} novalidate>
    {#if goal}
      <dl class="kv plain">
        <dt>{t("goal.scope")}</dt><dd class="mono">{goal.scopeKey}</dd>
        <dt>{t("goal.createdAt")}</dt><dd class="tnum">{datetime(goal.createdAt)}</dd>
        <dt>{t("goal.lastRun")}</dt><dd class="tnum">{datetime(goal.lastRunAt)}</dd>
        <dt>{t("goal.nextWake")}</dt><dd class="tnum">{datetime(goal.nextWakeAt)}</dd>
      </dl>
    {:else}
      <Field label={t("goal.scope")} hint={t("goal.scopeHint")} error={errors.scope}>
        <Select options={targetOptions} bind:value={scopeKey} placeholder={t("goal.pickChat")} />
      </Field>
    {/if}
    <div class="form-grid">
      <Field label={t("goal.name")} span error={errors.title}>
        <input class="input" bind:value={title} maxlength="120" required />
      </Field>
      <Field label={t("goal.objective")} hint={t("goal.objectiveHint")} span error={errors.objective}>
        <textarea class="textarea" rows="4" bind:value={objective} maxlength="4000" required></textarea>
      </Field>
      <Field label={t("goal.criteria")} hint={t("goal.criteriaHint")} optional span>
        <textarea class="textarea" rows="2" bind:value={successCriteria} maxlength="2000"></textarea>
      </Field>
      <Field label={t("goal.cadence")} hint={cadenceHint} error={errors.cadence}>
        <input class="input mono" type="number" min="0" max="43200" step="1" bind:value={cadenceMin} required />
      </Field>
      <Field label={t("goal.status")}>
        <Select options={editing ? statusOptions() : createStatusOptions()} bind:value={status} />
      </Field>
      <Field label={t("goal.activeStart")} hint={t("goal.activeHoursHint")} error={errors.activeHours} optional>
        <input class="input mono" type="time" bind:value={activeStart} />
      </Field>
      <Field label={t("goal.activeEnd")} optional>
        <input class="input mono" type="time" bind:value={activeEnd} />
      </Field>
    </div>

    <div class="form-section">
      <span class="form-section-title">{t("goal.events")}</span>
      <div class="form">
        <Field label={t("goal.keywords")} hint={t("goal.keywordsHint")} optional error={errors.keywords}>
          <textarea class="textarea mono" rows="3" bind:value={keywords} placeholder={t("goal.keywordsPlaceholder")}></textarea>
        </Field>
        <Checkbox bind:checked={onMemberJoin} label={t("goal.onJoin")} description={t("goal.onJoinHint")} />
        <Field label={t("goal.webhookTag")} hint={t("goal.webhookTagHint")} optional error={errors.webhookTag}>
          <input class="input mono" bind:value={webhookTag} maxlength="64" spellcheck="false" />
        </Field>
      </div>
    </div>

    {#if goal}
      <Field label={t("goal.state")} hint={t("goal.stateHint")} error={overLimit ? t("goal.stateTooLong", { limit: count(stateLimit) }) : ""} optional>
        <textarea class="textarea mono" rows="8" bind:value={stateMd} aria-invalid={overLimit} aria-describedby="goal-bytes"></textarea>
        <span id="goal-bytes" class="tnum {overLimit ? 'field-error' : nearLimit ? 'field-hint warn-fg' : 'field-hint'}" aria-hidden="true">{count(stateBytes)} / {count(stateLimit)} B</span>
      </Field>
    {/if}
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>

  {#if goal}
    <div class="block-title">{t("goal.history")}</div>
    {#if history.status === "error"}
      <p class="form-error" role="alert">{t("common.loadFailedWith", { error: history.message })}</p>
    {:else if history.status === "ready" && runs.length === 0}
      <div class="card"><Empty title={t("goal.historyEmpty")} hint={t("goal.historyEmptyHint")} /></div>
    {:else}
      <div class="timeline">
        {#each runs as run (run.id)}
          <div class="timeline-item">
            <span class="dot {run.status === 'failed' ? 'danger' : run.status === 'skipped' ? 'off' : 'ok'}"></span>
            <div class="stack">
              <div class="list-meta">
                <Badge tone={goalRunTone(run.status)}>{goalRunLabel(run.status)}</Badge>
                <span class="fg-2">{goalTriggerLabel(run.trigger)}</span>
                <span class="tnum">{datetime(run.startedAt)}</span>
                <span class="tnum">{t("goal.took", { time: ms(run.finishedAt - run.startedAt) })}</span>
              </div>
              {#if run.summary}<div class="pre-wrap">{run.summary}</div>{/if}
            </div>
          </div>
        {/each}
      </div>
    {/if}
  {/if}

  {#snippet footer()}
    <button class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="goal-form" disabled={busy || overLimit}>{busy ? t("common.saving") : editing ? t("common.save") : t("goal.createAction")}</button>
  {/snippet}
</Drawer>
