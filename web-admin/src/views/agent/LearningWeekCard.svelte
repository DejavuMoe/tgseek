<script lang="ts">
  import { untrack } from "svelte";
  import BarChart from "../../components/BarChart.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import { errorText, learningApi, learningUnavailable } from "../../lib/api";
  import { compact, count, dayLabel, percent } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { LearningOverview, LearningWeek } from "../../lib/types";

  /**
   * Dashboard card: the last 7 days of learning against the 7 days before, and the correction rate of the last eight
   * weeks. `refresh` changes whenever the dashboard reloads. A service without learning shows no card at all.
   */
  let { refresh = 0 }: { refresh?: number } = $props();

  let overview = $state<LearningOverview | null>(null);
  let error = $state("");
  let unavailable = $state(false);
  let loading = $state(false);

  async function load() {
    if (loading) return;
    loading = true;
    try {
      overview = await learningApi.overview();
      unavailable = false;
      error = "";
    } catch (err) {
      if (learningUnavailable(err)) unavailable = true;
      else error = errorText(err);
    } finally {
      loading = false;
    }
  }
  $effect(() => {
    void refresh;
    untrack(() => void load());
  });

  interface Figure { label: string; value: string; sub: string; tone?: "ok" | "warn"; title?: string }

  const week = $derived(overview?.weeks.at(-1) ?? null);
  const previous = $derived(overview && overview.weeks.length > 1 ? overview.weeks.at(-2)! : null);

  /** Lower is better for every figure compared here; a change below a tenth of a percent counts as none. */
  function trend(now: number | null, before: number | null, epsilon: number): { arrow: string; tone?: "ok" | "warn" } {
    if (now === null || before === null || Math.abs(now - before) < epsilon) return { arrow: "" };
    return now < before ? { arrow: "↓ ", tone: "ok" } : { arrow: "↑ ", tone: "warn" };
  }

  type RateKey = "corrected" | "retried" | "toolErrorTurns";
  function rate(label: string, key: RateKey, w: LearningWeek, p: LearningWeek | null): Figure {
    const now = w.turns ? w[key] / w.turns : null;
    const before = p && p.turns ? p[key] / p.turns : null;
    const { arrow, tone } = trend(now, before, 0.001);
    const sub = now === null ? t("dash.learn.noTurns") : before === null ? t("dash.learn.noPrev") : arrow + t("dash.learn.vsLast", { value: percent(p![key], p!.turns) });
    return { label, value: now === null ? "—" : percent(w[key], w.turns), sub, tone, title: t("dash.learn.rateTip", { n: count(w[key]), turns: count(w.turns) }) };
  }

  const main = $derived.by((): Figure[] => {
    if (!week) return [];
    return [
      { label: t("dash.learn.turns"), value: count(week.turns), sub: previous ? t("dash.learn.vsLast", { value: count(previous.turns) }) : t("dash.learn.noPrev") },
      rate(t("dash.learn.corrected"), "corrected", week, previous),
      rate(t("dash.learn.retried"), "retried", week, previous),
      rate(t("dash.learn.toolErrors"), "toolErrorTurns", week, previous),
      {
        label: t("dash.learn.used"), value: week.turns ? percent(week.withLessons, week.turns) : "—",
        sub: t("dash.learn.usedSub", { skills: count(week.withSkills), praised: count(week.praised) }),
        title: t("dash.learn.rateTip", { n: count(week.withLessons), turns: count(week.turns) }),
      },
    ];
  });

  const more = $derived.by((): Figure[] => {
    if (!week) return [];
    const failed = trend(week.failed, previous?.failed ?? null, 0.5);
    return [
      {
        label: t("dash.learn.failed"), value: count(week.failed), tone: failed.tone,
        sub: previous ? failed.arrow + t("dash.learn.vsLast", { value: count(previous.failed) }) : t("dash.learn.noPrev"),
      },
      { label: t("dash.learn.lessons"), value: count(week.lessonsAdded), sub: t("dash.learn.lessonsRetired", { n: count(week.lessonsRetired) }) },
      {
        label: t("dash.learn.skills"), value: count(week.skillsCreated + week.skillsUpdated),
        sub: t("dash.learn.skillsSub", { created: count(week.skillsCreated), updated: count(week.skillsUpdated), retired: count(week.skillsRetired) }),
      },
      {
        label: t("dash.learn.facts"), value: count(week.facts), sub: t("dash.learn.prefs", { n: week.preferences }),
        title: t("dash.learn.undoneTip", { undone: count(week.undone), rejected: count(week.rejected) }),
      },
      { label: t("dash.learn.tokens"), value: compact(week.tokens), sub: previous ? t("dash.learn.vsLast", { value: compact(previous.tokens) }) : t("dash.learn.noPrev") },
    ];
  });

  const pad = (n: number) => String(n).padStart(2, "0");
  const day = (ts: number) => {
    const d = new Date(ts);
    return dayLabel(d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()));
  };
  /** One column per rolling week, labelled with the day it ends; the value is the share of corrected turns. */
  const points = $derived((overview?.weeks ?? []).map((w) => ({
    label: day(w.until - 1),
    full: day(w.since) + " – " + day(w.until - 1),
    value: w.turns ? Math.round((w.corrected / w.turns) * 1000) / 10 : 0,
    sub: t("dash.learn.chartSub", { n: count(w.corrected), turns: count(w.turns) }),
  })));
</script>

{#snippet figures(items: Figure[], compactRow: boolean)}
  <div class="stats cols-{items.length}" class:compact={compactRow}>
    {#each items as item (item.label)}
      <div class="stat" title={item.title}>
        <span class="stat-label"><span class="truncate">{item.label}</span></span>
        <span class="stat-value"><span class="truncate">{item.value}</span></span>
        <span class="stat-sub" class:ok-fg={item.tone === "ok"} class:warn-fg={item.tone === "warn"}>{item.sub}</span>
      </div>
    {/each}
  </div>
{/snippet}

{#if !unavailable && (overview || error)}
  <Section title={t("dash.learn.title")} description={t("dash.learn.desc")}>
    {#snippet actions()}<a class="btn sm" href="#/agent/learning">{t("dash.learn.open")}<Icon name="arrow-right" size={13} /></a>{/snippet}
    {#if error}
      <Notice tone={overview ? "warn" : "danger"}>
        <div class="notice-row">
          <span class="grow">{t("common.loadFailedWith", { error })}</span>
          <button class="btn sm" type="button" disabled={loading} onclick={load}>{t("common.retry")}</button>
        </div>
      </Notice>
    {/if}
    {#if overview && week}
      <div class="card learn-week">
        {#if overview.pending > 0}
          <div class="card-band">
            <span class="band-title"><span class="dot warn"></span>{t("dash.learn.pending", { n: count(overview.pending) })}</span>
            <a class="btn sm" href="#/agent/learning">{t("dash.learn.review")}<Icon name="arrow-right" size={13} /></a>
          </div>
        {/if}
        {@render figures(main, false)}
        {@render figures(more, true)}
        <div class="card-band"><span>{t("dash.learn.chart")}</span></div>
        <BarChart {points} unit="%" label={t("dash.learn.chartAria")} empty={t("dash.learn.chartEmpty")} />
      </div>
    {/if}
  </Section>
{/if}

<style>
  :global(.notice) + .learn-week { margin-top: 12px; }
  /* `.stat-sub` sets its own colour after the shared tone classes. */
  .learn-week .stat-sub.ok-fg { color: var(--ok-fg); }
  .learn-week .stat-sub.warn-fg { color: var(--warn-fg); }
</style>
