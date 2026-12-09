<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Checkbox from "../../components/Checkbox.svelte";
  import Drawer from "../../components/Drawer.svelte";
  import Empty from "../../components/Empty.svelte";
  import Field from "../../components/Field.svelte";
  import Select, { type SelectOption } from "../../components/Select.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { chatKind, datetime, ms } from "../../lib/format";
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
    value: c.scopeKey, label: c.title || c.chatId, hint: chatKind(c.chatType) + (c.username ? " · @" + c.username : "") + " · " + c.scopeKey,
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
  let keywords = $state((goal?.eventTrigger.keywords ?? []).join("\n"));
  let onMemberJoin = $state(goal?.eventTrigger.onMemberJoin === true);
  let webhookTag = $state(goal?.eventTrigger.webhookTag ?? "");
  let status = $state<GoalStatus>(goal?.status ?? "active");
  let stateMd = $state(goal?.stateMd ?? "");
  let busy = $state(false);
  let error = $state("");

  let runs = $state<GoalRun[]>([]);
  let runsLoaded = $state(false);
  async function loadRuns() {
    if (!goal) return;
    try {
      runs = (await api<{ runs: GoalRun[] }>("goals/" + enc(goal.id) + "/runs?limit=50")).runs;
    } catch (err) {
      error = errorText(err);
    } finally {
      runsLoaded = true;
    }
  }
  loadRuns();

  function trigger() {
    const list = keywords.split(/[\n,]/).map((k) => k.trim()).filter(Boolean);
    const tag = webhookTag.trim();
    return { keywords: list, onMemberJoin, ...(tag ? { webhookTag: tag } : {}) };
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    error = "";
    const cadence = Number(cadenceMin);
    if (!Number.isInteger(cadence) || cadence < 0 || cadence > 43_200 || (cadence > 0 && cadence < 5)) { error = t("goal.errCadence"); return; }
    if (!editing && scopeKey === null) { error = t("goal.errScope"); return; }
    busy = true;
    try {
      const fields = {
        title: title.trim(), objective: objective.trim(), successCriteria: successCriteria.trim(),
        cadenceMin: cadence, eventTrigger: trigger(), status,
      };
      if (goal) {
        await api("goals/" + enc(goal.id), "PATCH", { ...fields, stateMd });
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

<Drawer title={editing ? t("goal.editTitle") : t("goal.createTitle")} subtitle={goal ? goal.id : t("goal.createSub")} wide {onclose}>
  <form id="goal-form" class="form" onsubmit={save}>
    {#if goal}
      <dl class="kv plain">
        <dt>{t("goal.scope")}</dt><dd class="mono">{goal.scopeKey}</dd>
        <dt>{t("goal.createdAt")}</dt><dd class="tnum">{datetime(goal.createdAt)}</dd>
        <dt>{t("goal.lastRun")}</dt><dd class="tnum">{datetime(goal.lastRunAt)}</dd>
        <dt>{t("goal.nextWake")}</dt><dd class="tnum">{datetime(goal.nextWakeAt)}</dd>
      </dl>
    {:else}
      <Field label={t("goal.scope")} hint={t("goal.scopeHint")}>
        <Select options={targetOptions} bind:value={scopeKey} placeholder={t("goal.pickChat")} />
      </Field>
    {/if}
    <div class="form-grid">
      <Field label={t("goal.name")} span>
        <input class="input" bind:value={title} maxlength="120" required />
      </Field>
      <Field label={t("goal.objective")} hint={t("goal.objectiveHint")} span>
        <textarea class="textarea" rows="4" bind:value={objective} maxlength="4000" required></textarea>
      </Field>
      <Field label={t("goal.criteria")} hint={t("goal.criteriaHint")} optional span>
        <textarea class="textarea" rows="2" bind:value={successCriteria} maxlength="2000"></textarea>
      </Field>
      <Field label={t("goal.cadence")} hint={t("goal.cadenceHint")}>
        <input class="input mono" type="number" min="0" max="43200" step="1" bind:value={cadenceMin} required />
      </Field>
      <Field label={t("goal.status")}>
        <Select options={editing ? statusOptions() : createStatusOptions()} bind:value={status} />
      </Field>
    </div>

    <div class="form-section">
      <span class="form-section-title">{t("goal.events")}</span>
      <div class="form">
        <Field label={t("goal.keywords")} hint={t("goal.keywordsHint")} optional>
          <textarea class="textarea mono" rows="3" bind:value={keywords} placeholder={t("goal.keywordsPlaceholder")}></textarea>
        </Field>
        <Checkbox bind:checked={onMemberJoin} label={t("goal.onJoin")} description={t("goal.onJoinHint")} />
        <Field label={t("goal.webhookTag")} hint={t("goal.webhookTagHint")} optional>
          <input class="input mono" bind:value={webhookTag} maxlength="64" />
        </Field>
      </div>
    </div>

    {#if goal}
      <Field label={t("goal.state")} hint={t("goal.stateHint")} optional>
        <textarea class="textarea mono" rows="8" bind:value={stateMd}></textarea>
      </Field>
    {/if}
    {#if error}<p class="form-error">{error}</p>{/if}
  </form>

  {#if goal}
    <div class="block-title">{t("goal.history")}</div>
    {#if runsLoaded && runs.length === 0}
      <div class="card"><Empty title={t("goal.historyEmpty")} hint={t("goal.historyEmptyHint")} /></div>
    {:else}
      <div class="timeline">
        {#each runs as run (run.id)}
          <div class="timeline-item">
            <span class="dot {run.status === 'failed' ? 'danger' : run.status === 'skipped' ? 'off' : 'ok'}"></span>
            <div class="stack">
              <div class="list-meta">
                <Badge tone={goalRunTone(run.status)}>{goalRunLabel(run.status)}</Badge>
                <span class="fg-3">{goalTriggerLabel(run.trigger)}</span>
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
    <button class="btn" type="button" onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="goal-form" disabled={busy}>{editing ? t("common.save") : t("goal.createAction")}</button>
  {/snippet}
</Drawer>
