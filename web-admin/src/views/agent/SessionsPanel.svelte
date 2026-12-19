<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { count, datetime, datetimeFull, joinList, ms } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { SessionEvent, SessionTurn } from "../../lib/types";
  import ToolAuditView from "../automation/ToolAuditView.svelte";

  /** The turn-by-turn replay of one conversation; the conversation is chosen in the list beside it. */
  let { scope }: { scope: string } = $props();

  /** Turns per page: a turn is a tall card, so a short page keeps the workspace light; older ones load on request. */
  const PAGE = 15;

  let turns = $state<SessionTurn[]>([]);
  let nextBefore = $state<number | null>(null);
  let loading = $state(true);
  let error = $state("");
  let controller: AbortController | null = null;
  $effect(() => () => controller?.abort());

  /** Loads one page of turns; a newer call aborts an older one so a slow answer never lands on the wrong conversation. */
  async function load(before: number | null) {
    controller?.abort();
    const mine = (controller = new AbortController());
    loading = true;
    error = "";
    try {
      const query = "sessions?scope=" + enc(scope) + "&limit=" + PAGE + (before !== null ? "&before=" + before : "");
      const data = await api<{ turns: SessionTurn[]; nextBefore: number | null }>(query, "GET", undefined, mine.signal);
      turns = before === null ? data.turns : [...turns, ...data.turns];
      nextBefore = data.nextBefore;
    } catch (err) {
      if (!mine.signal.aborted) error = errorText(err);
    } finally {
      if (controller === mine) { loading = false; controller = null; }
    }
  }
  void load(null);

  /** Autonomous lanes get a label; an ordinary chat lane has none. */
  function laneLabel(lane: string): string {
    if (lane.startsWith("goal:")) return t("sess.lane.goal");
    if (lane.startsWith("bg:")) return t("sess.lane.bg");
    if (lane.startsWith("job:")) return t("sess.lane.job");
    return "";
  }
</script>

{#snippet eventView(e: SessionEvent)}
  {#if e.kind === "user" || e.kind === "assistant"}
    <div class="sess-ev" class:mine={e.kind === "assistant"}>
      <span class="sess-role">{t(e.kind === "user" ? "sess.user" : "sess.assistant")}</span>
      <div class="sess-text">{e.content}</div>
    </div>
  {:else if e.kind === "tool_call" || e.kind === "tool_result"}
    <div class="sess-ev">
      <span class="sess-role">{t(e.kind === "tool_call" ? "sess.toolCall" : "sess.toolResult")}</span>
      <details class="disclosure sess-tool">
        <summary>
          <span class="mono break-anywhere">{e.toolName ?? "?"}</span>
          {#if e.isError}<Badge tone="danger">{t("sess.failed")}</Badge>{/if}
          {#if e.kind === "tool_result"}<span class="meta fg-2 tnum sess-tokens">{#if e.ms !== undefined}<span>{ms(e.ms)}</span>{/if}<span>{t("sess.tokens", { n: count(e.tokensEst) })}</span></span>{/if}
        </summary>
        <pre class="pre sess-pre">{e.content}</pre>
      </details>
    </div>
  {:else}
    <p class="panel-note"><Icon name="info" size={14} />{t("sess.compaction")}</p>
  {/if}
{/snippet}

<div class="sess">
  <p class="panel-note"><Icon name="info" size={14} />{t("sess.desc")}</p>

  {#if error}
    <Notice tone="danger">
      <div class="notice-row">
        <span class="grow">{t("common.loadFailedWith", { error })}</span>
        <button class="btn sm" type="button" onclick={() => load(turns.length ? nextBefore : null)}>{t("common.retry")}</button>
      </div>
    </Notice>
  {/if}

  {#each turns as turn (turn.turnId)}
    {@const lane = laneLabel(turn.laneKey)}
    {@const reply = turn.events.findLast((e) => e.kind === "assistant")}
    <article class="card">
      <header class="card-band">
        <span class="row wrap">
          <span class="band-title tnum" title={datetimeFull(turn.startedAt)}>{datetime(turn.startedAt)}</span>
          {#if lane}<Badge tone="accent">{lane}</Badge>{/if}
          {#if turn.callerName}<span class="fg-2 break-anywhere" title={joinList([turn.callerId ?? "", turn.laneKey])}>{turn.callerName}</span>
          {:else}<span class="fg-2 mono break-anywhere" title={turn.laneKey}>{turn.callerId || turn.laneKey}</span>{/if}
        </span>
        {#if reply?.ms !== undefined}<span class="fg-2 tnum sess-took" title={t("sess.tookTip")}>{t("sess.took", { time: ms(reply.ms) })}</span>
        {:else if !reply}<span class="fg-2 sess-took">{t("sess.noReply")}</span>{/if}
      </header>
      <div class="card-body sess-events">
        {#each turn.events as e (e.id)}{@render eventView(e)}{/each}
        {#if turn.toolAudit}<ToolAuditView audit={turn.toolAudit} />{/if}
      </div>
    </article>
  {/each}

  {#if loading}
    <div class="card card-body" role="status" aria-label={t("common.loading")}><div class="skeleton"><span></span><span></span><span></span></div></div>
  {:else if turns.length === 0 && !error}
    <div class="card"><Empty icon="inbox" title={t("sess.empty")} hint={t("sess.emptyHint")} /></div>
  {/if}
  {#if nextBefore !== null && !loading}
    <div class="more"><button class="btn" type="button" onclick={() => load(nextBefore)}>{t("sess.older")}</button></div>
  {/if}
</div>

<style>
  /* A column of cards that keeps its own height: the workspace scrolls, the cards never shrink. */
  .sess { display: flex; flex-direction: column; gap: 12px; min-width: 0; flex-shrink: 0; }
  .sess > :global(*) { flex-shrink: 0; margin-top: 0; }
  .sess-events { display: grid; gap: 12px; }
  .sess-ev { display: grid; grid-template-columns: 72px minmax(0, 1fr); gap: 12px; align-items: baseline; }
  .sess-role { font-size: var(--text-sm); line-height: 22px; color: var(--fg-2); }
  .sess-text { max-width: 72ch; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 22px; }
  .sess-ev.mine .sess-text { color: var(--fg); }
  .sess-tool { min-width: 0; }
  .sess-tokens { margin-left: auto; font-size: var(--text-sm); }
  .sess-took { font-size: var(--text-sm); white-space: nowrap; }
  .sess-pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 360px; overflow: auto; }
  .more { display: flex; justify-content: center; }
  /* A turn's card is the whole world of what is laid out inside it: nothing in it can size the workspace or the page. */
  .sess > :global(article.card) { contain: layout; }
  @media (max-width: 860px) {
    .sess-ev { grid-template-columns: minmax(0, 1fr); gap: 2px; }
  }
</style>
