<script lang="ts">
  import { untrack } from "svelte";
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select from "../../components/Select.svelte";
  import { ApiError, errorText, learningApi } from "../../lib/api";
  import { count, datetime, datetimeFull, list, oneLine, relative } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { latest } from "../../lib/request-guard";
  import type { Chat, LearningEvent, LearningKind, LearningStatus } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import {
    LEARNING_KINDS, LEARNING_STATUS_TONE, LEARNING_STATUSES, learningActionLabel, learningKindLabel, learningOriginHint, learningOriginLabel,
    learningSourceLabel, learningStatusLabel, learningReasonLabel,
  } from "../labels";
  import { learningScopeName } from "./scopes";

  /**
   * The ledger: everything the bot learned, newest first, with approve and discard for what waits for an owner and undo
   * for what is in effect. It opens on the entries that wait when there are any. `onchanged` refreshes the figures above;
   * `onpending` hands on the count of waiting entries every answer carries.
   */
  let { chats = [], initialPending = 0, onchanged, onpending }: {
    chats?: Chat[]; initialPending?: number; onchanged?: () => void; onpending?: (n: number) => void;
  } = $props();

  const PAGE = 30;
  // `initialPending` is the count when the ledger opens; from then on every answer carries its own.
  const openedWith = untrack(() => initialPending);
  let status = $state<LearningStatus | "">(openedWith > 0 ? "pending" : "");
  let kind = $state<LearningKind | "">("");
  let events = $state<LearningEvent[]>([]);
  let pending = $state(openedWith);
  let nextBefore = $state<number | null>(null);
  let loaded = $state(false);
  let loading = $state(false);
  let error = $state("");
  /** The entry whose button was pressed; one step at a time. */
  let busy = $state<number | null>(null);
  /** A newer page request supersedes (and aborts) an older one, so a slow answer never lands on the wrong filter. */
  const guard = latest();
  $effect(() => () => guard.cancel());
  /**
   * Entries changed here, in order. A list answer that left before a change still shows the entry as it was: the
   * changes made since that request began are applied over it (SM-59).
   */
  const changed: LearningEvent[] = [];

  /** The list as the filter shows it, after `updated` changed. */
  const withChange = (list: LearningEvent[], updated: LearningEvent) =>
    list.flatMap((e) => (e.id !== updated.id ? [e] : status && updated.status !== status ? [] : [updated]));

  /** First page, or the next one after `before`. */
  async function load(before: number | null = null) {
    const ticket = guard.begin();
    const since = changed.length;
    loading = true;
    try {
      const data = await learningApi.events({ status: status || undefined, kind: kind || undefined, limit: PAGE, before: before ?? undefined }, ticket.signal);
      if (!ticket.current()) return;
      let page = data.events;
      for (const updated of changed.slice(since)) page = withChange(page, updated);
      if (before === null) events = page;
      else {
        const known = new Set(events.map((e) => e.id));
        events = [...events, ...page.filter((e) => !known.has(e.id))];
      }
      nextBefore = data.nextBefore;
      pending = data.pending;
      onpending?.(data.pending);
      error = "";
    } catch (err) {
      if (ticket.current()) error = errorText(err);
    } finally {
      if (ticket.current()) {
        loading = false;
        loaded = true;
      }
    }
  }
  $effect(() => {
    void status;
    void kind;
    untrack(() => void load());
  });

  async function step(event: LearningEvent, action: "approve" | "reject" | "undo") {
    if (busy !== null) return;
    if (action === "undo" && !(await confirmAction({ title: t("lrn.undoTitle"), body: t("lrn.undoBody", { summary: oneLine(event.summary, 160) }), confirmLabel: t("lrn.undo"), danger: true }))) return;
    busy = event.id;
    try {
      const { event: updated } = await learningApi.resolve(event.id, action);
      // An entry that no longer matches the status filter leaves the list; the others show their new state.
      changed.push(updated);
      events = withChange(events, updated);
      if (event.status === "pending") pending = Math.max(0, pending - 1);
      onpending?.(pending);
      toast(action === "approve" ? t("lrn.approved") : action === "reject" ? t("lrn.rejected") : t("lrn.undone"));
      onchanged?.();
    } catch (err) {
      toast(errorText(err), "danger");
      // Someone else handled it meanwhile (the owner's direct chat, another tab): show how it stands now.
      if (err instanceof ApiError && err.data.code === "LEARNING_WRONG_STATUS") void load();
    } finally {
      busy = null;
    }
  }

  const statusOptions = $derived([
    { value: "" as const, label: t("lrn.filter.allStatus") },
    ...LEARNING_STATUSES.map((value) => ({ value, label: value === "pending" ? t("lrn.filter.pending", { n: count(pending) }) : learningStatusLabel(value) })),
  ]);
  const kindOptions = $derived([
    { value: "" as const, label: t("lrn.filter.allKinds") },
    ...LEARNING_KINDS.map((value) => ({ value, label: learningKindLabel(value) })),
  ]);
  const filtered = $derived(status !== "" || kind !== "");

  /** The readable text of a state snapshot: a lesson or a preference has `text`, a memory `fact`. */
  function stateText(state: Record<string, unknown> | null): string | null {
    const value = state?.text ?? state?.fact;
    return typeof value === "string" && value.trim() ? value : null;
  }

  function evidenceText(event: LearningEvent): string {
    const ev = event.evidence ?? {};
    const turns = ev.turns?.length ?? (ev.turnId ? 1 : 0);
    const parts = [
      turns ? t("lrn.ev.turns", { n: turns }) : "",
      ev.traces?.length ? t("lrn.ev.traces", { n: ev.traces.length }) : "",
      ev.episodes?.length ? t("lrn.ev.episodes", { n: ev.episodes.length }) : "",
    ].filter(Boolean);
    return parts.length ? t("lrn.ev", { list: list(parts) }) : "";
  }

  function resolvedText(by: string): string {
    if (by === "auto") return t("lrn.by.auto");
    if (by === "admin") return t("lrn.by.admin");
    if (by === "expired") return t("lrn.by.expired");
    if (by.startsWith("owner:")) return t("lrn.by.owner", { id: by.slice(6) });
    return t("lrn.by.other", { who: by });
  }

  /** A profile entry is named after its person when the entry came from them. */
  const scopeName = (event: LearningEvent) =>
    learningScopeName(event.scopeKey, chats, event.originUserId && event.scopeKey.endsWith(":user:" + event.originUserId) ? event.originName : null);
</script>

<div class="lrn-ledger">
  <div class="toolbar">
    <Select size="sm" class="lrn-filter" label={t("lrn.filter.status")} bind:value={status} options={statusOptions} />
    <Select size="sm" class="lrn-filter" label={t("lrn.filter.kind")} bind:value={kind} options={kindOptions} />
    <button class="btn sm end" type="button" disabled={loading} onclick={() => load()}>
      <span class:spin={loading}><Icon name="refresh" size={14} /></span>{t("common.refresh")}
    </button>
  </div>

  {#if pending > 0 && status !== "pending"}
    <Notice>
      <div class="notice-row">
        <span class="grow">{t("lrn.pendingNotice", { n: count(pending) })}</span>
        <button class="btn sm" type="button" onclick={() => { status = "pending"; kind = ""; }}>{t("lrn.pendingShow")}</button>
      </div>
    </Notice>
  {/if}

  {#if error}
    <Notice tone="danger">
      <div class="notice-row">
        <span class="grow">{t("common.loadFailedWith", { error })}</span>
        <button class="btn sm" type="button" disabled={loading} onclick={() => load(events.length ? nextBefore : null)}>{t("common.retry")}</button>
      </div>
    </Notice>
  {/if}

  {#if !loaded}
    <div class="card card-body"><div class="skeleton"><span></span><span></span><span></span></div></div>
  {:else if events.length === 0}
    {#if !error}
      <div class="card">
        {#if status === "pending" && kind === ""}<Empty icon="check" title={t("lrn.empty.pending")} hint={t("lrn.empty.pendingHint")} />
        {:else if filtered}
          <Empty icon="search" title={t("lrn.emptyFiltered")} hint={t("lrn.emptyFilteredHint")}>
            {#snippet action()}<button class="btn sm" type="button" onclick={() => { status = ""; kind = ""; }}><Icon name="x" size={14} />{t("common.clearFilters")}</button>{/snippet}
          </Empty>
        {:else}<Empty icon="sparkles" title={t("lrn.empty")} hint={t("lrn.emptyHint")} />{/if}
      </div>
    {/if}
  {:else}
    <div class="card">
      <div class="list">
        {#each events as event (event.id)}
          {@const before = stateText(event.before)}
          {@const after = stateText(event.after)}
          {@const evidence = evidenceText(event)}
          <div class="list-item">
            <div class="list-body">
              <span class="cell-title">
                <Badge tone={LEARNING_STATUS_TONE[event.status] ?? "neutral"} dot>{learningStatusLabel(event.status)}</Badge>
                <Badge outline>{learningKindLabel(event.kind)}</Badge>
                <span class="fg-2">{learningActionLabel(event.action)}</span>
              </span>
              <span class="list-text break-anywhere">{event.summary}</span>
              {#if before && after && before !== after}
                <dl class="kv compact lrn-diff">
                  <dt>{t("lrn.before")}</dt><dd class="pre-wrap fg-2">{before}</dd>
                  <dt>{t("lrn.after")}</dt><dd class="pre-wrap">{after}</dd>
                </dl>
              {/if}
              {#if event.evidence?.reason}<span class="fg-2 break-anywhere lrn-why">{t("lrn.why", { reason: learningReasonLabel(event.evidence.reason) })}</span>{/if}
              <span class="list-meta">
                <span class="meta"><span title={learningOriginHint(event.origin)}>{learningOriginLabel(event.origin)}</span>{#if event.originName || event.originUserId}<span class="break-anywhere" title={event.originUserId ?? undefined}>{event.originName || event.originUserId}</span>{/if}</span>
                <span class="break-anywhere" title={event.scopeKey}>{scopeName(event)}</span>
                <span>{learningSourceLabel(event.source)}</span>
                <span class="tnum" title={datetimeFull(event.createdAt)}>{relative(event.createdAt)}</span>
                {#if evidence}<span>{evidence}</span>{/if}
                {#if event.resolvedBy && event.status !== "pending"}
                  <span class="meta" title={event.resolvedAt ? datetimeFull(event.resolvedAt) : undefined}><span>{resolvedText(event.resolvedBy)}</span>{#if event.resolvedAt && event.resolvedBy !== "auto"}<span class="tnum">{datetime(event.resolvedAt)}</span>{/if}</span>
                {/if}
                <span class="tnum">#{event.id}</span>
              </span>
            </div>
            {#if event.status === "pending" || event.status === "applied"}
              <div class="row-actions">
                {#if event.status === "pending"}
                  <button class="btn primary sm" type="button" disabled={busy !== null} aria-busy={busy === event.id} onclick={() => step(event, "approve")}>{t("lrn.approve")}</button>
                  <button class="btn sm danger" type="button" disabled={busy !== null} onclick={() => step(event, "reject")}>{t("lrn.reject")}</button>
                {:else}
                  <button class="btn sm" type="button" disabled={busy !== null} aria-busy={busy === event.id} onclick={() => step(event, "undo")}><Icon name="history" size={14} />{t("lrn.undo")}</button>
                {/if}
              </div>
            {/if}
          </div>
        {/each}
      </div>
    </div>
    {#if loading && events.length}<p class="fg-2" role="status">{t("common.loading")}</p>{/if}
    {#if nextBefore !== null && !loading}
      <div class="lrn-more"><button class="btn sm" type="button" onclick={() => load(nextBefore)}>{t("lrn.older")}</button></div>
    {/if}
  {/if}
</div>

<style>
  .lrn-ledger { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; min-width: 0; }
  .lrn-ledger > :global(*) { margin-top: 0; }
  .lrn-ledger :global(.lrn-filter) { width: 200px; max-width: 100%; }
  /* Before and after stand in a tinted box, apart from the row's own text. */
  .lrn-diff { padding: 8px 12px; border-radius: var(--r); background: var(--bg-subtle); }
  .lrn-why { font-size: var(--text); }
  .lrn-more { display: flex; justify-content: center; }
  @media (max-width: 640px) {
    .lrn-ledger :global(.lrn-filter) { width: auto; flex: 1 1 140px; }
  }
</style>
