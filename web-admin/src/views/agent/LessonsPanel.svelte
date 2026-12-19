<script lang="ts">
  import { untrack } from "svelte";
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import IdText from "../../components/IdText.svelte";
  import Notice from "../../components/Notice.svelte";
  import Tabs from "../../components/Tabs.svelte";
  import Select from "../../components/Select.svelte";
  import { errorText, learningApi } from "../../lib/api";
  import { count, datetime, datetimeFull, joinList, oneLine } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { latest } from "../../lib/request-guard";
  import type { Chat, Lesson, LessonKind, LessonScope } from "../../lib/types";
  import { toast, undoToast } from "../../lib/ui.svelte";
  import { LESSON_KINDS, learningOriginHint, learningOriginLabel, lessonKindHint, lessonKindLabel, lessonRetireLabel, lessonSourceLabel } from "../labels";
  import LessonDrawer from "./LessonDrawer.svelte";
  import { chatName } from "./scopes";

  /**
   * Lessons by scope: the global ones (mirrored to `global/LESSONS.md`) and those of each conversation, grouped by how
   * far they reach. Retired lessons stay restorable for 90 days. `onchanged` refreshes the figures above.
   */
  let { chats = [], onchanged }: { chats?: Chat[]; onchanged?: () => void } = $props();

  /** A page of the list; the rest comes with "load more". */
  const PAGE = 30;
  /** The scope choice that lists every scope's lessons together. */
  const ALL = "";
  /** `LESSON_RETIRED_RETENTION_MS` in src/db/repo/lessons.ts. */
  const RETENTION_MS = 90 * 86_400_000;
  type View = "live" | "retired";

  let scope = $state("global");
  let view = $state<View>("live");
  /** Narrows the lessons already loaded: the text, what it is about, or `#id`. */
  let search = $state("");
  let lessons = $state<Lesson[]>([]);
  let scopes = $state<LessonScope[]>([]);
  let caps = $state<Partial<Record<LessonKind, number>>>({});
  /** How many lessons of each kind this scope and view hold, however many are loaded; absent from an older service. */
  let kindCounts = $state<Partial<Record<LessonKind, number>>>({});
  let nextBefore = $state<number | null>(null);
  let loaded = $state(false);
  let loading = $state(false);
  let error = $state("");
  let editing = $state<{ lesson: Lesson | null } | null>(null);
  /** The lesson being retired or restored; one at a time. */
  let busy = $state<number | null>(null);
  /** A newer page request supersedes (and aborts) an older one, so a slow answer never lands on the wrong scope or view. */
  const guard = latest();
  $effect(() => () => guard.cancel());

  async function load(before: number | null = null) {
    const ticket = guard.begin();
    loading = true;
    try {
      const data = await learningApi.lessons({ scope: scope || undefined, retired: view === "retired", limit: PAGE, before: before ?? undefined }, ticket.signal);
      if (!ticket.current()) return;
      if (before === null) lessons = data.lessons;
      else {
        const known = new Set(lessons.map((l) => l.id));
        lessons = [...lessons, ...data.lessons.filter((l) => !known.has(l.id))];
      }
      scopes = data.scopes;
      caps = data.caps;
      kindCounts = data.kindCounts ?? {};
      nextBefore = data.nextBefore;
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
    void scope;
    void view;
    untrack(() => void load());
  });

  function changed() {
    void load();
    onchanged?.();
  }

  /** A saved lesson is in use: the list switches back to the live view (which loads it) or reloads. */
  function saved() {
    editing = null;
    if (view === "live") changed();
    else {
      view = "live";
      onchanged?.();
    }
  }

  const scopeTitle = (key: string) => {
    if (key === "global") return t("lsn.global");
    const chat = chats.find((c) => c.scopeKey === key);
    return chat ? chatName(chat) : key;
  };
  const countsOf = (key: string) => scopes.find((s) => s.scopeKey === key) ?? { scopeKey: key, live: 0, retired: 0 };
  const everywhere = $derived(scopes.reduce((sum, s) => ({ scopeKey: ALL, live: sum.live + s.live, retired: sum.retired + s.retired }), { scopeKey: ALL, live: 0, retired: 0 }));
  /** Every scope together first, then global, the scopes that hold lessons, and every other known conversation (so a first lesson can be added). */
  const scopeOptions = $derived.by(() => {
    const keys = ["global", ...scopes.map((s) => s.scopeKey).filter((key) => key !== "global")];
    for (const chat of chats) if (!keys.includes(chat.scopeKey)) keys.push(chat.scopeKey);
    if (scope !== ALL && !keys.includes(scope)) keys.push(scope);
    return [
      { value: ALL, label: t("lsn.scope.all"), hint: t("lsn.scopeCounts", { live: count(everywhere.live), retired: count(everywhere.retired) }) },
      ...keys.map((key) => {
        const c = countsOf(key);
        const counts = t("lsn.scopeCounts", { live: count(c.live), retired: count(c.retired) });
        return { value: key, label: scopeTitle(key), hint: key === "global" ? counts : joinList([counts, key]) };
      }),
    ];
  });
  const current = $derived(scope === ALL ? everywhere : countsOf(scope));
  const isGlobal = $derived(scope === "global");
  const needle = $derived(search.trim().toLowerCase());
  const found = $derived(needle
    ? lessons.filter((l) => [l.text, l.subject, l.subjectName, "#" + l.id, scope === ALL ? scopeTitle(l.scopeKey) : ""].some((text) => text?.toLowerCase().includes(needle)))
    : lessons);
  const groups = $derived(LESSON_KINDS.map((kind) => ({ kind, items: found.filter((l) => l.kind === kind) })).filter((g) => g.items.length > 0));
  /** "12", or "12 / 61" while more of that kind wait on a later page; a search counts what it found. */
  const groupCount = (kind: LessonKind, shown: number) => {
    const total = kindCounts[kind] ?? shown;
    return !needle && total > shown ? t("lsn.loadedOf", { loaded: count(shown), total: count(total) }) : count(shown);
  };

  /** Retiring is reversible on the service, so it happens at once and the toast offers Undo (a restore). */
  async function retire(lesson: Lesson) {
    if (busy !== null) return;
    busy = lesson.id;
    try {
      await learningApi.retireLesson(lesson.id);
      lessons = lessons.filter((l) => l.id !== lesson.id);
      undoToast(t("lsn.retiredUndo", { text: oneLine(lesson.text, 40) }), async () => {
        await learningApi.restoreLesson(lesson.id);
        changed();
      });
      changed();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = null;
    }
  }

  async function restore(lesson: Lesson) {
    if (busy !== null) return;
    busy = lesson.id;
    try {
      await learningApi.restoreLesson(lesson.id);
      lessons = lessons.filter((l) => l.id !== lesson.id);
      toast(t("lsn.restored"));
      changed();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = null;
    }
  }
</script>

{#snippet subjectOf(lesson: Lesson)}
  {#if scope === ALL}<span class="badge lsn-where" title={joinList([scopeTitle(lesson.scopeKey), lesson.scopeKey])}><span class="truncate">{scopeTitle(lesson.scopeKey)}</span></span>{/if}
  {#if lesson.kind === "member"}
    <span class="break-anywhere" title={lesson.subject}>{t("lsn.member", { name: lesson.subjectName || lesson.subject })}</span>
  {:else if lesson.subject}
    <Badge outline><Icon name={lesson.kind === "tool" ? "zap" : "book"} size={12} /><IdText text={lesson.subject} /></Badge>
  {/if}
{/snippet}

<div class="lsn">
  <div class="toolbar">
    <Select size="sm" class="lsn-scope" label={t("lsn.scope")} bind:value={scope} options={scopeOptions} />
    <Tabs pills label={t("lsn.view")} value={view} onchange={(next) => (view = next)} options={[
      { value: "live", label: t("lsn.view.live"), count: current.live },
      { value: "retired", label: t("lsn.view.retired"), count: current.retired },
    ]} />
    <div class="search grow"><Icon name="search" size={14} /><input class="input sm" type="search" placeholder={t("lsn.search")} aria-label={t("lsn.search")} bind:value={search} /></div>
    <button class="btn primary sm" type="button" onclick={() => (editing = { lesson: null })}><Icon name="plus" size={14} />{t("lsn.add")}</button>
  </div>

  <p class="panel-note"><Icon name="info" size={14} />{view === "retired" ? t("lsn.retiredNote") : t("lsn.note")}</p>
  {#if isGlobal}<p class="panel-note"><Icon name="file" size={14} />{t("lsn.mirror")}</p>{/if}

  {#if error}
    <Notice tone="danger">
      <div class="notice-row">
        <span class="grow">{t("common.loadFailedWith", { error })}</span>
        <button class="btn sm" type="button" disabled={loading} onclick={() => load()}>{t("common.retry")}</button>
      </div>
    </Notice>
  {/if}

  {#if !loaded}
    <div class="card card-body"><div class="skeleton"><span></span><span></span></div></div>
  {:else if lessons.length === 0}
    {#if !error}
      <div class="card">
        {#if view === "retired"}<Empty icon="history" title={t("lsn.emptyRetired")} hint={t("lsn.emptyRetiredHint")} />
        {:else}<Empty icon="book" title={t("lsn.empty")} hint={t("lsn.emptyHint")} />{/if}
      </div>
    {/if}
  {:else if found.length === 0}
    <div class="card"><Empty icon="search" title={t("lsn.noMatch")} hint={nextBefore !== null ? t("lsn.noMatchMore") : undefined} /></div>
  {:else if view === "retired"}
    <div class="card">
      <div class="list">
        {#each found as lesson (lesson.id)}
          {@const at = lesson.retiredAt ?? lesson.updatedAt}
          <div class="list-item">
            <div class="list-body">
              <span class="list-text break-anywhere">{lesson.text}</span>
              <span class="list-meta">
                <Badge tone="warn">{lessonRetireLabel(lesson.retiredReason)}</Badge>
                <span>{lessonKindLabel(lesson.kind)}</span>
                {@render subjectOf(lesson)}
                {#if lesson.supersededBy}<span class="tnum">{t("lsn.replacedBy", { id: lesson.supersededBy })}</span>{/if}
                <span class="tnum" title={datetimeFull(at)}>{t("lsn.retiredAt", { when: datetime(at) })}</span>
                <span class="tnum warn-fg" title={datetimeFull(at + RETENTION_MS)}>{t("lsn.purgeAt", { when: datetime(at + RETENTION_MS) })}</span>
                <span class="tnum">#{lesson.id}</span>
              </span>
            </div>
            <div class="row-actions">
              <button class="btn sm" type="button" disabled={busy !== null} aria-label={t("lsn.restoreNamed", { id: lesson.id })} onclick={() => restore(lesson)}>
                <span class:spin={busy === lesson.id}><Icon name={busy === lesson.id ? "loader" : "history"} size={14} /></span>{t("lsn.restore")}
              </button>
            </div>
          </div>
        {/each}
      </div>
    </div>
  {:else}
    {#each groups as group (group.kind)}
      <div class="card">
        <div class="card-band">
          <span class="band-title">{lessonKindLabel(group.kind)}<span class="fg-2 tnum" title={(kindCounts[group.kind] ?? 0) > group.items.length ? t("lsn.loadedOfTip") : undefined}>{groupCount(group.kind, group.items.length)}</span></span>
          <span class="lsn-band-hint">{lessonKindHint(group.kind, isGlobal)}</span>
        </div>
        <div class="list">
          {#each group.items as lesson (lesson.id)}
            <div class="list-item">
              <div class="list-body">
                <span class="list-text break-anywhere">{lesson.text}</span>
                <span class="list-meta">
                  {@render subjectOf(lesson)}
                  <span class="tnum" title={t("lsn.confidenceTip")}>{t("lsn.confidence", { p: Math.round(lesson.confidence * 100) + "%" })}</span>
                  {#if lesson.useCount}
                    <span class="tnum" title={lesson.lastUsedAt ? t("mem.usedTip", { when: datetimeFull(lesson.lastUsedAt) }) : undefined}>{t("mem.used", { n: lesson.useCount })}</span>
                  {:else}<span>{t("lsn.unused")}</span>{/if}
                  {#if lesson.praisedCount}<span class="tnum">{t("lsn.praised", { n: lesson.praisedCount })}</span>{/if}
                  {#if lesson.correctedCount}<span class="tnum">{t("lsn.corrected", { n: lesson.correctedCount })}</span>{/if}
                  {#if lesson.correctedCount >= 2 && lesson.correctedCount > lesson.praisedCount}<Badge tone="warn">{t("lsn.correctedOften")}</Badge>{/if}
                  <span title={learningOriginHint(lesson.origin)}>{t("lsn.from", { origin: learningOriginLabel(lesson.origin) })}</span>
                  <span>{lessonSourceLabel(lesson.source)}</span>
                  <span class="tnum" title={datetimeFull(lesson.updatedAt)}>{t("common.updatedAt", { when: datetime(lesson.updatedAt) })}</span>
                  <span class="tnum">#{lesson.id}</span>
                </span>
              </div>
              <div class="row-actions">
                <button class="btn ghost sm" type="button" disabled={busy !== null} onclick={() => (editing = { lesson })}>{t("common.edit")}</button>
                <button class="btn ghost sm danger" type="button" disabled={busy !== null} onclick={() => retire(lesson)}>{t("lsn.retire")}</button>
              </div>
            </div>
          {/each}
        </div>
      </div>
    {/each}
  {/if}
  {#if loaded && loading && lessons.length}<p class="fg-2" role="status">{t("common.loading")}</p>{/if}
  {#if nextBefore !== null && !loading}
    <div class="lsn-more">
      <button class="btn sm" type="button" onclick={() => load(nextBefore)}>{t("mem.loadMore")}</button>
      <span class="fg-2 tnum">{t("lsn.loaded", { n: count(lessons.length) })}</span>
    </div>
  {/if}
</div>

{#if editing}
  <!-- A lesson being edited keeps its own scope; a new one from the list of every scope is a global one. -->
  <LessonDrawer scopeKey={editing.lesson?.scopeKey ?? (scope || "global")} scopeLabel={scopeTitle(editing.lesson?.scopeKey ?? (scope || "global"))} lesson={editing.lesson} {caps} onclose={() => (editing = null)}
    onsaved={saved} />
{/if}

<style>
  .lsn { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; min-width: 0; }
  .lsn > :global(*) { margin-top: 0; }
  .lsn :global(.lsn-scope) { flex: 0 1 320px; min-width: 0; max-width: none; }
  .lsn .toolbar > .search { min-width: 160px; }
  /* Which scope a lesson belongs to, in the list of every scope: one line, however long the conversation's name. */
  /* A length, not a share of the row: a percentage counts as no limit while the row measures its narrowest width, and the name would widen the row. */
  .lsn-where { max-width: 240px; }
  .lsn .band-title > span { font-weight: 400; }
  .lsn-band-hint { min-width: 0; overflow-wrap: anywhere; }
  .lsn-more { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 8px 12px; }
  @media (max-width: 640px) {
    .lsn :global(.lsn-scope) { flex: 1 1 100%; }
  }
</style>
