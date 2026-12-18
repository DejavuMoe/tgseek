<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Icon from "../../components/Icon.svelte";
  import IdText from "../../components/IdText.svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { dataOf, errorOf, fail, idle, loading, settle, type AsyncState } from "../../lib/async-state";
  import { count, datetime, datetimeFull, oneLine, relative } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { latest } from "../../lib/request-guard";
  import type { Memory, PersonProfile } from "../../lib/types";
  import { confirmAction, flushRemovals, removed, removeWithUndo, toast } from "../../lib/ui.svelte";
  import { categoryLabel, memorySourceLabel } from "../labels";
  import RetiredDrawer from "./RetiredDrawer.svelte";

  /**
   * What people told the bot about themselves (`<instanceId>:user:<userId>`): the list of everyone with a
   * profile, then one profile with its entries. Deleting here is final, as the bot's own "forget" is.
   */
  interface PeopleList { people: PersonProfile[]; maxEntries: number }
  interface Entries { memories: Memory[]; retired: number }
  /** SM-51: the list, or one person with their entries and what is being done to them. */
  type PeopleView =
    | { s: "list" }
    | { s: "person"; person: PersonProfile; entries: AsyncState<Entries>; op: "idle" | "deletingAll" };

  let list = $state<AsyncState<PeopleList>>(idle);
  let view = $state<PeopleView>({ s: "list" });
  let query = $state("");
  let showRetired = $state(false);
  const listGuard = latest();
  const entriesGuard = latest();

  const people = $derived(dataOf(list)?.people ?? []);
  const maxEntries = $derived(dataOf(list)?.maxEntries ?? 30);
  const loaded = $derived(dataOf(list) !== null || list.status === "error");
  const error = $derived(errorOf(list));

  async function load() {
    const ticket = listGuard.begin();
    list = loading(list, ticket.gen);
    try {
      const data = await api<PeopleList>("memories/people", "GET", undefined, ticket.signal);
      if (ticket.current()) list = settle(list, ticket.gen, data, Date.now());
    } catch (err) {
      if (ticket.current()) list = fail(list, ticket.gen, errorText(err));
    }
  }
  void load();
  $effect(() => () => { listGuard.cancel(); entriesGuard.cancel(); });

  const nameOf = (p: PersonProfile) => p.displayName || (p.username ? "@" + p.username : p.userId);
  const filtered = $derived.by(() => {
    const q = query.trim().toLowerCase();
    if (!q) return people;
    return people.filter((p) => [p.displayName ?? "", p.username ?? "", p.userId, p.instanceId].some((text) => text.toLowerCase().includes(q)));
  });

  const isOpen = (scopeKey: string) => view.s === "person" && view.person.scopeKey === scopeKey;

  async function loadEntries() {
    if (view.s !== "person") return;
    const scopeKey = view.person.scopeKey;
    const ticket = entriesGuard.begin();
    view.entries = loading(view.entries, ticket.gen);
    try {
      const [profile, retired] = await Promise.all([
        api<{ memories: Memory[] }>("memories/profile?scope=" + enc(scopeKey), "GET", undefined, ticket.signal),
        api<{ total: number }>("memories/retired?scope=" + enc(scopeKey) + "&limit=1", "GET", undefined, ticket.signal).catch(() => ({ total: 0 })),
      ]);
      if (ticket.current() && view.s === "person" && isOpen(scopeKey)) {
        view.entries = settle(view.entries, ticket.gen, { memories: profile.memories, retired: retired.total }, Date.now());
      }
    } catch (err) {
      if (ticket.current() && view.s === "person" && isOpen(scopeKey)) view.entries = fail(view.entries, ticket.gen, errorText(err));
    }
  }

  function openPerson(person: PersonProfile) {
    entriesGuard.cancel();
    view = { s: "person", person, entries: idle, op: "idle" };
    void loadEntries();
  }

  function back() {
    entriesGuard.cancel();
    view = { s: "list" };
    showRetired = false;
    void load();
  }

  const entries = $derived(view.s === "person" ? (dataOf(view.entries)?.memories ?? []) : []);
  const retiredCount = $derived(view.s === "person" ? (dataOf(view.entries)?.retired ?? 0) : 0);
  const entriesError = $derived(view.s === "person" ? errorOf(view.entries) : "");
  const entriesLoaded = $derived(view.s === "person" && (dataOf(view.entries) !== null || view.entries.status === "error"));
  const busy = $derived(view.s === "person" && view.op !== "idle");

  /** Entries still shown: one removed here leaves at once, while its delete waits out the Undo window. */
  const shown = $derived(entries.filter((m) => !removed.has("memory:" + m.id)));

  /** Undo instead of a confirmation: the entry leaves at once and is deleted when the Undo window ends. */
  function removeEntry(memory: Memory) {
    if (view.s !== "person" || busy) return;
    const scopeKey = view.person.scopeKey;
    removeWithUndo("memory:" + memory.id, t("ppl.entryDeletedUndo", { text: oneLine(memory.fact, 40) }),
      // Once sent, the entry stays hidden through `removed`; the next load no longer has it.
      () => api("memories/profile?scope=" + enc(scopeKey) + "&id=" + memory.id, "DELETE"));
  }

  async function removeAll() {
    if (view.s !== "person" || busy) return;
    const person = view.person;
    const name = nameOf(person);
    if (!(await confirmAction({ title: t("ppl.deleteAllTitle", { name }), body: t("ppl.deleteAllBody", { n: shown.length }), confirmLabel: t("ppl.deleteAll"), danger: true }))) return;
    if (view.s !== "person" || !isOpen(person.scopeKey) || view.op !== "idle") return;
    view.op = "deletingAll";
    try {
      // This person's single removals still waiting go first, so they do not fail on entries this request deletes.
      // Removals elsewhere in the console (another person, a chat's memories) keep their own Undo window.
      await flushRemovals(entries.map((m) => "memory:" + m.id));
      await api("memories/profile?scope=" + enc(person.scopeKey), "DELETE");
      toast(t("ppl.deletedAll", { name }));
      if (isOpen(person.scopeKey)) back();
    } catch (err) {
      toast(errorText(err), "danger");
      if (view.s === "person" && isOpen(person.scopeKey)) view.op = "idle";
    }
  }
</script>

{#snippet identity(p: PersonProfile)}
  {#if p.platform}<Badge>{p.platform}</Badge>{/if}
  {#if p.username && p.displayName}<span class="mono break-anywhere">@{p.username}</span>{/if}
  <span class="id"><IdText text={p.scopeKey} /></span>
{/snippet}

<div class="people">
  {#if view.s === "person"}
    {@const person = view.person}
    <div class="toolbar">
      <button class="btn sm" type="button" disabled={busy} onclick={back}>{t("ppl.back")}</button>
      <span class="grow"></span>
      <button class="btn sm" type="button" title={t("ret.buttonTip")} onclick={() => (showRetired = true)}><Icon name="history" size={14} />{t("ret.button", { n: count(retiredCount) })}</button>
      <button class="btn sm danger" type="button" disabled={busy || shown.length === 0} onclick={removeAll}><Icon name="trash" size={14} />{t("ppl.deleteAll")}</button>
    </div>
    {#if entriesError}
      <Notice tone="danger">
        <div class="notice-row">
          <span class="grow">{t("common.loadFailedWith", { error: entriesError })}</span>
          <button class="btn sm" type="button" onclick={loadEntries}>{t("common.retry")}</button>
        </div>
      </Notice>
    {/if}
    <div class="card">
      <div class="card-header">
        <div class="stack">
          <h3 class="break-anywhere">{nameOf(person)}</h3>
          <span class="cell-sub">{@render identity(person)}</span>
        </div>
      </div>
      {#if shown.length}
        <div class="list">
          {#each shown as memory (memory.id)}
            {@const everywhere = memory.visibility === "everywhere"}
            <div class="list-item">
              <div class="list-body">
                <div class="list-text">{memory.fact}</div>
                <div class="list-meta">
                  <Badge tone={everywhere ? "accent" : "neutral"} title={everywhere ? t("ppl.vis.everywhereTip") : t("ppl.vis.privateTip")}>
                    <Icon name={everywhere ? "globe" : "lock"} size={12} />{everywhere ? t("ppl.vis.everywhere") : t("ppl.vis.private")}
                  </Badge>
                  <Badge>{categoryLabel(memory.category)}</Badge>
                  {#if memory.source}<span>{memorySourceLabel(memory.source)}</span>{/if}
                  {#if memory.useCount}<span class="tnum" title={memory.lastUsedAt ? t("mem.usedTip", { when: datetimeFull(memory.lastUsedAt) }) : undefined}>{t("mem.used", { n: memory.useCount })}</span>{/if}
                  <span class="tnum" title={datetimeFull(memory.updatedAt || memory.createdAt)}>{t("common.updatedAt", { when: datetime(memory.updatedAt || memory.createdAt) })}</span>
                </div>
              </div>
              <div class="row-actions">
                <button class="btn ghost danger" type="button" disabled={busy} onclick={() => removeEntry(memory)}>{t("common.delete")}</button>
              </div>
            </div>
          {/each}
        </div>
      {:else if entriesLoaded}
        {#if !entriesError}<Empty icon="user" title={t("ppl.entriesEmpty")} />{/if}
      {:else}
        <p class="card-body fg-2" role="status">{t("common.loading")}</p>
      {/if}
    </div>
    <p class="panel-note"><Icon name="info" size={14} />{t("ppl.deleteNote")}</p>
  {:else}
    <div class="toolbar">
      <div class="search grow"><Icon name="search" size={14} /><input class="input sm" type="search" placeholder={t("ppl.search")} aria-label={t("ppl.search")} bind:value={query} /></div>
    </div>
    <p class="panel-note"><Icon name="info" size={14} />{t("ppl.limitNote", { max: maxEntries })}</p>
    {#if error}
      <Notice tone="danger">
        <div class="notice-row">
          <span class="grow">{t("common.loadFailedWith", { error })}</span>
          <button class="btn sm" type="button" onclick={load}>{t("common.retry")}</button>
        </div>
      </Notice>
    {/if}
    <div class="card">
      {#if filtered.length}
        <div class="list">
          {#each filtered as person (person.scopeKey)}
            <div class="list-item">
              <div class="list-body">
                <span class="cell-title break-anywhere">{nameOf(person)}</span>
                <div class="list-meta">
                  {@render identity(person)}
                  <span class="tnum">{t("ppl.entries", { n: person.entries })}</span>
                  {#if person.shared}<span class="tnum">{t("ppl.shared", { n: person.shared })}</span>{/if}
                  {#if person.retired}<span class="tnum">{t("ret.button", { n: count(person.retired) })}</span>{/if}
                  <span title={datetimeFull(person.updatedAt)}>{t("common.updatedAt", { when: relative(person.updatedAt) })}</span>
                </div>
              </div>
              <div class="row-actions">
                <button class="btn ghost" type="button" aria-label={t("ppl.openNamed", { name: nameOf(person) })} onclick={() => openPerson(person)}>{t("ppl.open")}</button>
              </div>
            </div>
          {/each}
        </div>
      {:else if loaded}
        {#if !error}<Empty icon="users" title={query.trim() ? t("ppl.noMatch") : t("ppl.empty")} hint={query.trim() ? "" : t("ppl.emptyHint")} />{/if}
      {:else}
        <p class="card-body fg-2" role="status">{t("common.loading")}</p>
      {/if}
    </div>
  {/if}
</div>

{#if showRetired && view.s === "person"}
  <RetiredDrawer scope={view.person.scopeKey} scopeLabel={nameOf(view.person)} onclose={() => (showRetired = false)} onrestored={loadEntries} />
{/if}

<style>
  /* Inside the scrolling workspace column nothing here may shrink. */
  .people { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; flex-shrink: 0; min-width: 0; }
  /* The grid gap spaces the parts; the shared toolbar/card margins would double it. */
  .people > :global(*) { margin-top: 0; }
  .id { display: inline-flex; min-width: 0; max-width: 100%; }
  .card-header .stack { min-width: 0; }
</style>
