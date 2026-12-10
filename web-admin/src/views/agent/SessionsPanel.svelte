<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select from "../../components/Select.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { count, datetime, datetimeFull, relative } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { SessionEvent, SessionScope, SessionTurn } from "../../lib/types";

  const PAGE = 30;

  let scopes = $state<SessionScope[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let selected = $state("");
  let turns = $state<SessionTurn[]>([]);
  let nextBefore = $state<number | null>(null);
  let turnsLoading = $state(false);
  let turnsError = $state("");
  let controller: AbortController | null = null;

  async function loadScopes() {
    try {
      const data = await api<{ scopes: SessionScope[] }>("sessions");
      scopes = data.scopes;
      error = "";
      if (!selected && scopes.length) void pick(scopes[0].scopeKey);
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  void loadScopes();
  $effect(() => () => controller?.abort());

  /** Loads one page of turns; a newer call aborts an older one so a slow answer never lands on the wrong conversation. */
  async function loadTurns(scope: string, before: number | null) {
    controller?.abort();
    const mine = (controller = new AbortController());
    turnsLoading = true;
    turnsError = "";
    try {
      const query = "sessions?scope=" + enc(scope) + "&limit=" + PAGE + (before !== null ? "&before=" + before : "");
      const data = await api<{ turns: SessionTurn[]; nextBefore: number | null }>(query, "GET", undefined, mine.signal);
      turns = before === null ? data.turns : [...turns, ...data.turns];
      nextBefore = data.nextBefore;
    } catch (err) {
      if (!mine.signal.aborted) turnsError = errorText(err);
    } finally {
      if (controller === mine) { turnsLoading = false; controller = null; }
    }
  }

  async function pick(scope: string) {
    selected = scope;
    turns = [];
    nextBefore = null;
    await loadTurns(scope, null);
  }

  /** Autonomous lanes get a label; an ordinary chat lane has none. */
  function laneLabel(lane: string): string {
    if (lane.startsWith("goal:")) return t("sess.lane.goal");
    if (lane.startsWith("bg:")) return t("sess.lane.bg");
    if (lane.startsWith("job:")) return t("sess.lane.job");
    return "";
  }

  const current = $derived(scopes.find((s) => s.scopeKey === selected));
  const options = $derived(scopes.map((s) => ({
    value: s.scopeKey,
    label: t("sess.option", { title: s.title || s.scopeKey, turns: count(s.turns) }),
    hint: s.scopeKey + " · " + t("sess.last", { when: relative(s.lastAt) }),
  })));
</script>

{#snippet eventView(e: SessionEvent)}
  {#if e.kind === "user"}
    <div class="sess-ev"><span class="sess-role">{t("sess.user")}</span><div class="sess-text">{e.content}</div></div>
  {:else if e.kind === "assistant"}
    <div class="sess-ev"><span class="sess-role">{t("sess.assistant")}</span><div class="sess-text">{e.content}</div></div>
  {:else if e.kind === "tool_call"}
    <div class="sess-ev">
      <span class="sess-role">{t("sess.toolCall")}</span>
      <div class="stack">
        <span class="mono break-anywhere">{e.toolName ?? "?"}</span>
        <pre class="pre sess-pre">{e.content}</pre>
      </div>
    </div>
  {:else if e.kind === "tool_result"}
    <div class="sess-ev">
      <span class="sess-role">{t("sess.toolResult")}</span>
      <details class="manual sess-result">
        <summary>
          <span class="mono">{e.toolName ?? "?"}</span>
          {#if e.isError}<Badge tone="danger">{t("sess.failed")}</Badge>{/if}
          <span class="fg-3 tnum">{t("sess.tokens", { n: count(e.tokensEst) })}</span>
        </summary>
        <div class="manual-body"><pre class="pre sess-pre">{e.content}</pre></div>
      </details>
    </div>
  {:else}
    <div class="sess-ev"><Notice><span>{t("sess.compaction")}</span></Notice></div>
  {/if}
{/snippet}

{#if error}
  <Notice tone="danger">
    <div class="notice-row">
      <span class="grow">{t("common.loadFailedWith", { error })}</span>
      <button class="btn sm" type="button" onclick={loadScopes}>{t("common.retry")}</button>
    </div>
  </Notice>
{/if}

<div class="sess">
  <div class="stack">
    <h2>{t("sess.title")}</h2>
    <span class="cell-sub">{t("sess.desc")}</span>
  </div>

  {#if !loaded}
    <p class="fg-3" role="status">{t("common.loading")}</p>
  {:else if scopes.length === 0}
    {#if !error}<div class="card"><Empty icon="inbox" title={t("sess.empty")} hint={t("sess.emptyHint")} /></div>{/if}
  {:else}
    <Field label={t("sess.pick")} hint={current ? t("sess.pickHint", { key: current.scopeKey, when: datetimeFull(current.lastAt) }) : ""}>
      <Select label={t("sess.pick")} value={selected} onchange={pick} {options} />
    </Field>

    {#if turnsError}
      <Notice tone="danger">
        <div class="notice-row">
          <span class="grow">{t("common.loadFailedWith", { error: turnsError })}</span>
          <button class="btn sm" type="button" onclick={() => loadTurns(selected, turns.length ? nextBefore : null)}>{t("common.retry")}</button>
        </div>
      </Notice>
    {/if}
    {#each turns as turn (turn.turnId)}
      {@const lane = laneLabel(turn.laneKey)}
      <div class="card">
        <div class="card-band">
          <span class="row wrap">
            <span class="card-title tnum" title={datetimeFull(turn.startedAt)}>{datetime(turn.startedAt)}</span>
            <Badge mono>{turn.callerId}</Badge>
            {#if lane}<Badge tone="accent">{lane}</Badge>{/if}
            <span class="fg-3 mono break-anywhere">{turn.laneKey}</span>
          </span>
        </div>
        <div class="card-body sess-events">
          {#each turn.events as e (e.id)}{@render eventView(e)}{/each}
        </div>
      </div>
    {/each}
    {#if turnsLoading}<p class="fg-3" role="status">{t("common.loading")}</p>{/if}
    {#if nextBefore !== null && !turnsLoading}
      <div><button class="btn" type="button" onclick={() => loadTurns(selected, nextBefore)}>{t("sess.older")}</button></div>
    {/if}
  {/if}
</div>

<style>
  .sess { display: grid; gap: 12px; padding: 4px 2px 20px; min-width: 0; overflow: auto; }
  .sess-events { display: grid; gap: 10px; }
  .sess-ev { display: grid; grid-template-columns: 84px minmax(0, 1fr); gap: 10px; align-items: start; }
  .sess-role { font-size: 12px; color: var(--fg-3); padding-top: 2px; }
  .sess-text { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.6; }
  .sess-pre { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; max-height: 360px; overflow: auto; }
  .sess-result summary { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  @media (max-width: 860px) {
    .sess-ev { grid-template-columns: minmax(0, 1fr); gap: 2px; }
  }
</style>
