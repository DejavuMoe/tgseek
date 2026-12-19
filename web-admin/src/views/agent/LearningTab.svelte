<script lang="ts">
  import { tick } from "svelte";
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import Stats, { type StatItem } from "../../components/Stats.svelte";
  import Tabs from "../../components/Tabs.svelte";
  import { api, errorText, learningApi, learningUnavailable } from "../../lib/api";
  import { compact, count, percent } from "../../lib/format";
  import { latest } from "../../lib/request-guard";
  import { t } from "../../lib/i18n.svelte";
  import type { Chat, LearningModes, LearningOverview } from "../../lib/types";
  import { confirmDiscard, hashParams } from "../../lib/ui.svelte";
  import { learnModeLabel } from "../labels";
  import LearningLedger from "./LearningLedger.svelte";
  import LearningSettings from "./LearningSettings.svelte";
  import LessonsPanel from "./LessonsPanel.svelte";

  /** Agent → Learning: what waits for an owner, today's budget and the modes, then the ledger, the lessons and the settings. */
  type Part = "ledger" | "lessons" | "settings";

  let overview = $state<LearningOverview | null>(null);
  let loaded = $state(false);
  let error = $state("");
  /** The service has no learning endpoints (an older build): nothing below can work. */
  let unavailable = $state(false);
  let chats = $state<Chat[]>([]);
  // `#/agent/learning?part=settings` opens the settings (the old General page link sends people here).
  let part = $state<Part>(hashParams().get("part") === "settings" ? "settings" : "ledger");
  /** Kept current by the ledger, whose every answer carries the count. */
  let pending = $state(0);

  /** Every change below reloads the overview: only the newest answer applies. */
  const guard = latest();
  async function load() {
    const ticket = guard.begin();
    try {
      const next = await learningApi.overview();
      if (!ticket.current()) return;
      overview = next;
      pending = next.pending;
      unavailable = false;
      error = "";
      loaded = true;
    } catch (err) {
      if (!ticket.current()) return;
      if (learningUnavailable(err)) unavailable = true;
      else error = errorText(err);
      loaded = true;
    }
  }
  void load();
  $effect(() => () => guard.cancel());

  // Conversation names for scope keys; without them the keys show as they are.
  void api<{ chats: Chat[] }>("chats").then((data) => { chats = data.chats; }).catch(() => {});

  async function switchPart(next: Part) {
    // Only the settings part holds an editor of its own (drawers are modal).
    if (part === next || !(await confirmDiscard(["learning-settings"]))) return;
    part = next;
  }

  /** The parts sit below the overview: the settings are scrolled into view when asked for. */
  let parts = $state<HTMLElement>();
  async function openSettings() {
    await switchPart("settings");
    if (part !== "settings") return;
    await tick();
    parts?.scrollIntoView({ block: "start", behavior: "smooth" });
  }
  $effect(() => {
    if (loaded && parts && hashParams().get("part") === "settings") void tick().then(() => parts?.scrollIntoView({ block: "start" }));
  });

  const stats = $derived.by((): StatItem[] => {
    if (!overview) return [];
    const { budget, lessons } = overview;
    return [
      {
        label: t("lrn.stat.pending"), value: count(pending),
        sub: pending > 0 ? t("lrn.stat.pendingSub") : t("lrn.stat.pendingNone"), dot: pending > 0 ? "warn" : undefined,
      },
      {
        label: t("lrn.stat.budget"),
        value: budget.limit > 0 ? compact(budget.used) + " / " + compact(budget.limit) : compact(budget.used), unit: t("lrn.tokenUnit"),
        sub: budget.exhausted ? t("lrn.stat.budgetPaused") : budget.limit > 0 ? t("lrn.stat.budgetShare", { p: percent(budget.used, budget.limit) }) : t("lrn.stat.budgetNoLimit"),
        dot: budget.exhausted ? "danger" : undefined,
        title: budget.exhausted ? t("lrn.stat.budgetPaused") : undefined,
      },
      {
        label: t("lrn.stat.lessons"), value: count(lessons.live),
        sub: t("lrn.stat.lessonsWeek", { added: count(lessons.added), retired: count(lessons.retired) }),
      },
    ];
  });

  type ModeRow = { label: string; value: string; tone: "neutral" | "ok" | "accent" };
  function modeRows(modes: LearningModes): ModeRow[] {
    const mode = (label: string, value: string): ModeRow => ({ label, value: learnModeLabel(value), tone: value === "off" ? "neutral" : value === "confirm" ? "accent" : "ok" });
    const flag = (label: string, on: boolean): ModeRow => ({ label, value: on ? t("common.on") : t("common.off"), tone: on ? "ok" : "neutral" });
    return [
      mode(t("lrn.modes.fact"), modes.factLearningMode),
      mode(t("lrn.modes.lesson"), modes.lessonLearningMode),
      mode(t("lrn.modes.preference"), modes.preferenceLearningMode),
      mode(t("lrn.modes.skill"), modes.learningMode),
      flag(t("lrn.modes.reflection"), modes.reflectionEnabled),
      flag(t("lrn.modes.weekly"), modes.learningWeeklySummary),
      // Automated runs only ever propose lessons: with the setting off, or lessons off, nothing is learned from them.
      flag(t("lrn.modes.autonomous"), modes.autonomousLearningEnabled === true && modes.lessonLearningMode !== "off"),
    ];
  }
</script>

{#if unavailable}
  <Section title={t("lrn.title")}>
    <div class="card"><Empty icon="sparkles" title={t("lrn.unavailable")} hint={t("lrn.unavailableHint")} /></div>
  </Section>
{:else}
  <Section title={t("lrn.title")}>
    {#snippet actions()}
      <button class="btn sm" type="button" onclick={() => void openSettings()}><Icon name="settings" size={14} />{t("lrn.modesEdit")}</button>
    {/snippet}
    {#if error}
      <Notice tone="danger">
        <div class="notice-row">
          <span class="grow">{t("common.loadFailedWith", { error })}</span>
          <button class="btn sm" type="button" onclick={load}>{t("common.retry")}</button>
        </div>
      </Notice>
    {/if}
    {#if overview}
      <div class="card lrn-head">
        <Stats items={stats} />
        {#if overview.modes}
          <div class="lrn-strip">
            <span class="band-title" id="lrn-modes-title">{t("lrn.modes")}</span>
            <dl class="lrn-modes" aria-labelledby="lrn-modes-title">
              {#each modeRows(overview.modes) as row (row.label)}
                <div class="lrn-mode"><dt>{row.label}</dt><dd><Badge tone={row.tone}>{row.value}</Badge></dd></div>
              {/each}
            </dl>
          </div>
        {/if}
      </div>
    {:else if !loaded}
      <div class="card card-body"><div class="skeleton"><span></span><span></span></div></div>
    {/if}
  </Section>

  {#if loaded}
    <div class="tab-subtabs lrn-parts anchor-target" bind:this={parts}>
      <Tabs pills label={t("lrn.parts")} value={part} onchange={switchPart} options={[
        { value: "ledger", label: t("lrn.part.ledger"), count: pending > 0 ? pending : undefined },
        { value: "lessons", label: t("lrn.part.lessons"), count: overview ? overview.lessons.live : undefined },
        { value: "settings", label: t("lrn.part.settings") },
      ]} />
    </div>
    <div class="tab-panel">
      {#if part === "ledger"}
        <LearningLedger {chats} initialPending={pending} onchanged={load} onpending={(n) => (pending = n)} />
      {:else if part === "lessons"}
        <LessonsPanel {chats} onchanged={load} />
      {:else}
        <LearningSettings onsaved={load} />
      {/if}
    </div>
  {/if}
{/if}

<style>
  :global(.notice) + .lrn-head { margin-top: 12px; }
  /* The modes are one strip under the figures: a name and its state side by side, wrapping as the card narrows. */
  .lrn-strip {
    display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; padding: 10px 20px;
    border-top: var(--hairline) solid var(--border); font-size: var(--text-sm); line-height: var(--lh-sm);
  }
  .lrn-modes { display: flex; flex-wrap: wrap; gap: 6px 16px; min-width: 0; margin: 0; }
  .lrn-mode { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
  .lrn-mode dt { font-size: var(--text-sm); color: var(--fg-2); overflow-wrap: anywhere; }
  .lrn-mode dd { margin: 0; }
  .lrn-parts { margin-top: 32px; }
  @media (max-width: 640px) {
    .lrn-strip { padding: 10px 16px; }
  }
</style>
