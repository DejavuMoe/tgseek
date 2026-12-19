<script lang="ts">
  import { untrack } from "svelte";
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import IdText from "../../components/IdText.svelte";
  import Notice from "../../components/Notice.svelte";
  import Stats, { type StatItem } from "../../components/Stats.svelte";
  import { ApiError, errorText, kbApi } from "../../lib/api";
  import { dataOf, errorOf, fail, idle, loading, settle, type AsyncState } from "../../lib/async-state";
  import { compact, count, datetimeFull, percent, relative, size } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { closedNote, dirty as noteDirty, mayReindex, noteBusy, noteGen, noteReducer, type NoteEditor, type NoteEvent } from "../../lib/note-editor";
  import { latest } from "../../lib/request-guard";
  import type { KbBinding, KbChunk, KbCoverage, KbDocument, KbEmbeddingStatus, KbOverview, KnowledgeNote } from "../../lib/types";
  import { confirmAction, confirmDiscard, markUnsaved, toast } from "../../lib/ui.svelte";
  import { kbEmbedding, kbEmbeddingNote, kbSourceLabel } from "../labels";
  import KbImportDrawer from "./KbImportDrawer.svelte";
  import { kbImports } from "./kb-imports.svelte";
  import { editorKeys } from "./scopes";

  /** `scopeLabel`: how the import drawer names the knowledge base ("Shared knowledge base" or the chat's name). */
  let { scope, scopeLabel }: { scope: string; scopeLabel: string } = $props();

  /** `KB_MAX_FILE_BYTES` in src/memory/kb.ts: what the console may save in one note. */
  const SIZE_LIMIT = 1024 * 1024;
  /** The bot's own notes (`RESERVED_NOTES` in src/memory/kb.ts) are editable here but never indexed. */
  const RESERVED = new Set(["MEMORY.md", "LESSONS.md", "USER.md"]);
  // The panel is mounted anew for each knowledge base (`{#key}` in MemoryTab), so its scope never changes.
  const mark = editorKeys.kb(untrack(() => scope));

  /** The files and, when the index answered, what it made of them. */
  interface KbList {
    notes: KnowledgeNote[];
    documents: KbDocument[];
    coverage: KbCoverage | null;
    embeddingModel: string | null;
    embeddingStatus?: KbEmbeddingStatus;
    bindings: KbBinding[];
    overview: KbOverview | null;
  }
  let list = $state<AsyncState<KbList>>(idle);
  const guard = latest();
  const data = $derived(dataOf(list));
  const notes = $derived(data?.notes ?? []);
  const documents = $derived(data?.documents ?? []);
  const coverage = $derived(data?.coverage ?? null);
  /** Why semantic search works or does not: a model that is resting is not a model that was never set up (DEF-01). */
  const embedding = $derived(kbEmbedding(data?.embeddingStatus ?? data?.overview?.embeddingStatus, data?.embeddingModel ?? null));
  const bindings = $derived(data?.bindings ?? []);
  const overview = $derived(data?.overview ?? null);
  const listed = $derived(data !== null);
  const listError = $derived(errorOf(list));

  /** SM-52: what is open in the editor and what is being sent for it. */
  let note = $state<NoteEditor>(closedNote);
  const nextGen = noteGen();
  const send = (event: NoteEvent) => { note = noteReducer(note, event); };
  /** A reindex never runs beside a save, an open or a delete (and a save waits for the reindex). */
  let reindexing = $state(false);
  let importing = $state(false);
  /** What the last save, open or delete answered. */
  let error = $state("");

  const busy = $derived(noteBusy(note));
  const isNew = $derived(note.s === "new" || (note.s === "saving" && note.from === "new"));
  /** The note shown in the editor (also while it is sent or deleted). */
  const editing = $derived(note.s === "new" || note.s === "existing" || note.s === "saving" || note.s === "deleting");
  const path = $derived(note.s === "closed" ? "" : note.path);
  const content = $derived(note.s === "new" || note.s === "existing" || note.s === "saving" || note.s === "deleting" ? note.content : "");
  /** The stored note open in the editor, by path ("" when none is). */
  const openPath = $derived(editing && !isNew ? path : "");
  const contentBytes = $derived(new TextEncoder().encode(content).length);
  const dirty = $derived(noteDirty(note));

  /** The service checks the same and more (reserved names, secrets in the path). */
  const pathError = $derived.by(() => {
    if (note.s !== "new" || path === "") return "";
    if (!path.endsWith(".md")) return t("kb.pathMd");
    if (path.split("/").some((part) => part === "" || part === "." || part === "..")) return t("kb.invalidPath");
    if (notes.some((item) => item.path.toLowerCase() === path.toLowerCase())) return t("kb.duplicate");
    return "";
  });
  const canSave = $derived((note.s === "new" || note.s === "existing") && !reindexing && path !== "" && !pathError && dirty && contentBytes <= SIZE_LIMIT);

  // Switching notes, scopes, tabs or pages asks before unsaved text is dropped.
  $effect(() => {
    markUnsaved(mark, dirty);
    return () => markUnsaved(mark, false);
  });

  function failure(err: unknown): string {
    if (err instanceof ApiError) {
      switch (err.data.code) {
        case "KB_PATH": return t("kb.invalidPath");
        case "KB_SIZE": return t("kb.size");
        case "KB_LIMIT": return t("kb.limit");
        case "KB_NOT_FOUND": return t("kb.missing");
      }
    }
    return errorText(err);
  }

  /**
   * Notes are the files; documents are what the index made of them. The index part may be missing (no index
   * service): the last answer it gave stays. Only the newest refresh applies its answer (P0-2).
   */
  async function refresh(): Promise<void> {
    const ticket = guard.begin();
    list = loading(list, ticket.gen);
    try {
      const [files, docs, totals] = await Promise.all([
        kbApi.list(scope),
        kbApi.documents(scope).catch(() => null),
        kbApi.overview().catch(() => null),
      ]);
      if (!ticket.current()) return;
      const before = dataOf(list);
      list = settle(list, ticket.gen, {
        notes: files.notes,
        documents: docs ? docs.documents : (before?.documents ?? []),
        coverage: docs ? docs.coverage : (before?.coverage ?? null),
        embeddingModel: docs ? docs.embeddingModel : (before?.embeddingModel ?? null),
        embeddingStatus: docs ? docs.embeddingStatus : before?.embeddingStatus,
        bindings: docs ? docs.bindings : (before?.bindings ?? []),
        // Totals are the same for every conversation: a failed or slow answer keeps the last one instead of hiding them.
        overview: totals ?? before?.overview ?? null,
      }, Date.now());
    } catch (err) {
      if (ticket.current()) list = fail(list, ticket.gen, failure(err));
    }
  }
  void refresh();
  $effect(() => () => guard.cancel());

  // An import that ends (in this scope or another) may have added a document here.
  let seenImports = kbImports.done;
  $effect(() => {
    const done = kbImports.done;
    if (done === seenImports) return;
    seenImports = done;
    void refresh();
  });
  const running = $derived(kbImports.jobs.filter((job) => job.scope === scope));
  let now = $state(Date.now());
  $effect(() => {
    if (!running.length) return;
    const timer = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(timer);
  });

  const docByPath = $derived(new Map(documents.map((doc) => [doc.path, doc])));
  /** Every file, with its index entry when it has one; a document whose file is gone still shows until the next sync. */
  const files = $derived.by(() => {
    const known = new Set(notes.map((item) => item.path));
    const rows = notes.map((item) => ({ path: item.path, bytes: item.bytes, updatedAt: item.updatedAt, doc: docByPath.get(item.path) ?? null }));
    for (const doc of documents) if (!known.has(doc.path)) rows.push({ path: doc.path, bytes: doc.bytes, updatedAt: doc.updatedAt, doc });
    return rows.sort((a, b) => a.path.localeCompare(b.path));
  });
  const current = $derived(openPath ? (docByPath.get(openPath) ?? null) : null);
  const isGlobal = $derived(scope === "global");
  const sharedWith = (target: string) => bindings.filter((b) => b.path === target || (b.path.endsWith("/") && target.startsWith(b.path))).length;

  const stats = $derived.by((): StatItem[] => {
    const scopeRow = overview?.scopes.find((row) => row.scopeKey === scope);
    const allDocs = overview?.scopes.reduce((n, row) => n + row.documents, 0) ?? 0;
    const used = overview?.maxChunks ? overview.chunks / overview.maxChunks : 0;
    const chunks = coverage?.chunks ?? scopeRow?.chunks ?? 0;
    const embedded = coverage?.embedded ?? scopeRow?.embedded ?? 0;
    // A conversation's knowledge base has its own share of the limit (DU-83); the global one counts against the whole.
    const share = !isGlobal && overview?.conversationMaxChunks ? overview.conversationMaxChunks : 0;
    return [
      {
        label: t("kbo.documents"), value: compact(documents.length || scopeRow?.documents || 0),
        sub: isGlobal ? t("kbo.documentsAll", { n: count(allDocs) }) : t("kbo.documentsOwn"),
      },
      share
        ? {
          label: t("kbo.passages"), value: compact(chunks), unit: "/ " + compact(share),
          dot: chunks >= share * 0.9 || used >= 0.9 ? "warn" : undefined,
          sub: t("kbo.passagesShare", { p: percent(chunks, share), all: overview?.maxChunks ? percent(overview.chunks, overview.maxChunks) : "—" }),
        }
        : {
          label: t("kbo.passages"), value: compact(overview?.chunks ?? chunks),
          unit: overview?.maxChunks ? "/ " + compact(overview.maxChunks) : undefined,
          dot: used >= 0.9 ? "warn" : undefined,
          sub: overview?.maxChunks ? t("kbo.passagesUsed", { p: percent(overview.chunks, overview.maxChunks) }) : t("kbo.passagesAll"),
        },
      embedding.state === "ready"
        ? { label: t("kbo.semantic"), value: chunks ? percent(embedded, chunks) : "—", sub: t("kbo.semanticSub", { embedded: count(embedded), chunks: count(chunks) }), title: embedding.model ?? undefined }
        : embedding.state === "unconfigured"
          ? { label: t("kbo.semantic"), value: "—", sub: t("kbo.noEmbedding") }
          : {
            label: t("kbo.semantic"), value: "—", dot: "warn", title: embedding.model ?? undefined,
            sub: embedding.state === "provider_disabled" ? t("kbo.semanticDisabled")
              : embedding.coolingUntil ? t("kbo.semanticCooling", { when: relative(embedding.coolingUntil) }) : t("kbo.semanticCoolingNoTime"),
          },
    ];
  });
  const nearLimit = $derived.by(() => {
    if (overview?.maxChunks && overview.chunks >= overview.maxChunks * 0.9) return true;
    const share = scope !== "global" ? overview?.conversationMaxChunks ?? 0 : 0;
    const own = coverage?.chunks ?? overview?.scopes.find((row) => row.scopeKey === scope)?.chunks ?? 0;
    return share > 0 && own >= share * 0.9;
  });

  async function reindex() {
    if (reindexing || !mayReindex(note)) return;
    reindexing = true;
    try {
      const result = await kbApi.reindex(scope);
      toast(t("kbo.reindexed", { indexed: result.indexed, removed: result.removed, failed: result.failed }), result.failed ? "danger" : "ok");
      await refresh();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      reindexing = false;
    }
  }

  /** Opens a stored note; unsaved text in the editor is dropped only after the operator agreed. */
  async function open(next: string) {
    if (busy || openPath === next) return;
    if (dirty && !(await confirmDiscard([mark]))) return;
    const gen = nextGen();
    send({ type: "open", path: next, gen });
    if (note.s !== "opening" || note.gen !== gen) return;
    error = "";
    resetChunks();
    try {
      const answer = await kbApi.read(scope, next);
      send({ type: "opened", path: next, gen, content: answer.content });
    } catch (err) {
      if (note.s === "opening" && note.gen === gen) error = failure(err);
      send({ type: "openFailed", path: next, gen });
    }
  }

  async function create() {
    if (busy) return;
    if (dirty && !(await confirmDiscard([mark]))) return;
    error = "";
    resetChunks();
    send({ type: "create" });
  }

  async function cancelNew() {
    if (dirty && !(await confirmDiscard([mark]))) return;
    send({ type: "close" });
  }

  async function save(event?: SubmitEvent) {
    event?.preventDefault();
    if (!canSave) return;
    send({ type: "save" });
    if (note.s !== "saving") return;
    // The editor is read-only while saving, so it still holds exactly what was sent.
    const { path: target, sent } = note;
    error = "";
    try {
      const result = await kbApi.write(scope, target, sent);
      send({ type: "saved", content: result.content });
      // The service masks secrets it recognises before writing; say so when the text came back changed.
      if (result.content === sent) toast(t("common.saved"));
      else toast(t("kb.savedRedacted"), "info");
      resetChunks();
      await refresh();
    } catch (err) {
      send({ type: "saveFailed" });
      error = failure(err);
    }
  }

  /** Ctrl+S / Cmd+S in the path or the text saves. */
  function shortcut(event: KeyboardEvent) {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void save();
    }
  }

  async function remove() {
    if (note.s !== "existing") return;
    const target = note.path;
    const shared = isGlobal ? sharedWith(target) : 0;
    const body = shared ? t("kb.deleteBody") + " " + t("kbd.deleteShared", { n: shared }) : t("kb.deleteBody");
    if (!(await confirmAction({ title: t("kb.deleteTitle", { path: target }), body, confirmLabel: t("common.delete"), danger: true }))) return;
    if (note.s !== "existing" || note.path !== target) return;
    send({ type: "delete" });
    error = "";
    try {
      await kbApi.remove(scope, target);
      send({ type: "deleted" });
      toast(t("kb.deleted", { path: target }));
      await refresh();
    } catch (err) {
      send({ type: "deleteFailed" });
      error = failure(err);
    }
  }

  // Passages of the open document, read page by page when the operator opens them.
  let chunks = $state<KbChunk[]>([]);
  let chunksNext = $state<number | null>(0);
  let chunksLoading = $state(false);
  let chunksError = $state("");
  function resetChunks() {
    chunks = [];
    chunksNext = 0;
    chunksError = "";
  }
  async function loadChunks() {
    if (chunksLoading || chunksNext === null || note.s !== "existing") return;
    const target = note.path;
    chunksLoading = true;
    try {
      const page = await kbApi.chunks(scope, target, chunksNext);
      if (target !== openPath) return;
      chunks = [...chunks, ...page.chunks];
      chunksNext = page.nextOffset;
      chunksError = "";
    } catch (err) {
      chunksError = errorText(err);
    } finally {
      chunksLoading = false;
    }
  }
  function toggleChunks(event: Event) {
    if ((event.currentTarget as HTMLDetailsElement).open && chunks.length === 0) void loadChunks();
  }

  function statusOf(doc: KbDocument | null, file: string): { tone: "ok" | "warn" | "danger" | "neutral"; label: string } {
    if (!doc) return { tone: "neutral", label: RESERVED.has(file) ? t("kbd.reserved") : t("kbd.notIndexed") };
    if (doc.status === "ready") return { tone: "ok", label: t("kbd.passages", { n: doc.chunkCount }) };
    if (doc.status === "failed") return { tone: "danger", label: t("kbd.status.failed") };
    return { tone: "warn", label: t("kbd.status.pending") };
  }
</script>

<div class="kb-panel">
  <div class="card kb-overview">
    <Stats items={stats} />
    <div class="kb-overview-bar">
      <span class="panel-note grow">
        {#if overview && !overview.indexing}{t("kbo.indexOff")}{:else if embedding.state === "ready"}{t("kbo.semanticOn")}{:else if embedding.state === "unconfigured"}{t("kbo.wordsOnly")}{:else}{kbEmbeddingNote(embedding)}{/if}
      </span>
      {#if embedding.state === "cooling" || embedding.state === "provider_disabled"}
        <a class="btn sm" href="#/models">{t("kbo.openModels")}<Icon name="arrow-right" size={14} /></a>
      {/if}
      <button class="btn sm" type="button" disabled={reindexing || busy || overview?.indexing === false} onclick={reindex} title={t("kbo.reindexTip")}>
        <span class:spin={reindexing}><Icon name={reindexing ? "loader" : "refresh"} size={14} /></span>{reindexing ? t("kbo.reindexing") : t("kbo.reindex")}
      </button>
    </div>
  </div>
  {#if nearLimit}<Notice tone="warn"><span>{t("kbo.nearLimit")}</span></Notice>{/if}

  {#each running as job (job.id)}
    <div class="kb-job" role="status">
      <span class="spin"><Icon name="loader" size={14} /></span>
      <span class="grow break-anywhere">{t(job.pdf ? "kbi.runningPdf" : "kbi.running", { name: job.name, s: Math.max(0, Math.round((now - job.startedAt) / 1000)) })}</span>
    </div>
  {/each}

  {#if listError}
    <Notice tone="danger">
      <div class="notice-row">
        <span class="grow">{t("common.loadFailedWith", { error: listError })}</span>
        <button class="btn sm" type="button" disabled={list.status === "loading"} onclick={() => void refresh()}>{t("common.retry")}</button>
      </div>
    </Notice>
  {/if}
  {#if error}<Notice tone="danger"><span class="break-anywhere">{error}</span></Notice>{/if}
  <div class="kb-layout">
    <div class="stack">
      <div class="kb-actions">
        <button class="btn sm" type="button" disabled={busy || !listed} onclick={create}><Icon name="plus" size={14} />{t("kb.new")}</button>
        <button class="btn sm" type="button" disabled={!listed} onclick={() => (importing = true)}><Icon name="upload" size={14} />{t("kbi.open")}</button>
      </div>
      <div class="kb-files" role="group" aria-label={t("kb.files")}>
        {#each files as file (file.path)}
          {@const status = statusOf(file.doc, file.path)}
          <button class="rail-item kb-file" type="button" aria-current={openPath === file.path} disabled={busy} onclick={() => open(file.path)}>
            <span class="truncate mono" title={file.path}>{file.path}</span>
            <span class="meta">
              <span class="kb-status {status.tone}">{status.label}</span>
              <span class="tnum">{size(file.bytes)}</span>
              <span title={datetimeFull(file.updatedAt)}>{relative(file.updatedAt)}</span>
            </span>
          </button>
        {:else}
          {#if !listed && !listError}<p class="rail-note" role="status">{t("common.loading")}</p>{:else if listed}<p class="rail-note">{t("kb.empty")}</p>{/if}
        {/each}
      </div>
    </div>

    {#if editing}
      <form class="kb-editor" onsubmit={save}>
        {#if current}
          {@const status = statusOf(current, current.path)}
          <div class="list-meta kb-doc-meta">
            <Badge tone={status.tone} dot>{current.status === "ready" ? t("kbd.status.ready") : status.label}</Badge>
            <Badge>{kbSourceLabel(current.sourceKind)}</Badge>
            {#if current.title}<span class="break-anywhere">{current.title}</span>{/if}
            {#if current.sourceRef}<span class="kb-ref">{t("kbd.sourceRef")}<IdText text={current.sourceRef} /></span>{/if}
            {#if current.status === "ready"}<span class="tnum">{t("kbd.passages", { n: current.chunkCount })}</span>{/if}
            {#if current.indexedAt}<span title={datetimeFull(current.indexedAt)}>{t("kbd.indexedAt", { when: relative(current.indexedAt) })}</span>{/if}
            {#if isGlobal && sharedWith(current.path)}<span>{t("kbd.sharedWith", { n: sharedWith(current.path) })}</span>{/if}
          </div>
          {#if current.status === "failed" && current.error}<Notice tone="danger"><span class="break-anywhere">{t("kbd.error", { error: current.error })}</span></Notice>{/if}
        {:else if openPath && RESERVED.has(path)}
          <p class="panel-note"><Icon name="info" size={14} />{t("kbd.reservedHint")}</p>
        {/if}
        <Field label={t("kb.path")} hint={isNew ? t("kb.pathHint") : ""} error={pathError}>
          <input class="input mono" value={path} oninput={(event) => send({ type: "rename", path: event.currentTarget.value })} required maxlength="512"
            placeholder="projects/notes.md" readonly={note.s !== "new"} autocomplete="off" spellcheck="false" onkeydown={shortcut} />
        </Field>
        <div class="stack editor-field">
          <Field label={t("kb.content")} error={contentBytes > SIZE_LIMIT ? t("kb.size") : ""}>
            <textarea class="textarea mono" rows="14" value={content} oninput={(event) => send({ type: "edit", content: event.currentTarget.value })}
              spellcheck="false" readonly={busy} onkeydown={shortcut}></textarea>
          </Field>
          {#if contentBytes <= SIZE_LIMIT}
            <div class="editor-hint"><span class="tnum">{t("kb.sizeHint", { used: size(contentBytes), max: size(SIZE_LIMIT) })}</span><span>{t("common.saveShortcut")}</span></div>
          {/if}
        </div>
        <div class="kb-actions">
          {#if !isNew}<button type="button" class="btn ghost danger" disabled={busy} onclick={remove}><Icon name="trash" size={14} />{t("common.delete")}</button>{/if}
          <span class="grow"></span>
          {#if note.s === "new"}<button type="button" class="btn" onclick={cancelNew}>{t("common.cancel")}</button>{/if}
          <button type="submit" class="btn primary" disabled={!canSave}>{note.s === "saving" ? t("common.saving") : t("common.save")}</button>
        </div>
        {#if current && current.chunkCount > 0 && !dirty && note.s === "existing"}
          <details class="manual" ontoggle={toggleChunks}>
            <summary>{t("kbd.showPassages", { n: current.chunkCount })}</summary>
            <div class="manual-body kb-chunks">
              <p class="field-hint">{t("kbd.passagesHint")}</p>
              {#if chunksError}<Notice tone="danger"><span>{t("common.loadFailedWith", { error: chunksError })}</span></Notice>{/if}
              {#each chunks as chunk (chunk.id)}
                <div class="kb-chunk">
                  <div class="list-meta">
                    <span class="tnum">#{chunk.seq + 1}</span>
                    {#if chunk.headingPath}<span class="break-anywhere fg-2">{chunk.headingPath}</span>{/if}
                    <span class="tnum">{t("sess.tokens", { n: count(chunk.tokensEst) })}</span>
                  </div>
                  <div class="pre-wrap kb-chunk-text">{chunk.text}</div>
                </div>
              {/each}
              {#if chunksLoading}<p class="fg-2" role="status">{t("common.loading")}</p>{/if}
              {#if chunks.length && chunksNext !== null && !chunksLoading}
                <div><button class="btn sm" type="button" onclick={loadChunks}>{t("kbd.morePassages")}</button></div>
              {/if}
            </div>
          </details>
        {/if}
      </form>
    {:else if note.s === "opening"}
      <p class="fg-2" role="status">{t("common.loading")}</p>
    {:else if listed}
      <div class="kb-placeholder"><Empty icon="book" title={t("kb.pick")} hint={t("kb.pickHint")} /></div>
    {/if}
  </div>
</div>

{#if importing}<KbImportDrawer {scope} {scopeLabel} existing={files.map((file) => file.path)} onclose={() => (importing = false)} onstarted={() => (importing = false)} />{/if}

<style>
  .kb-panel, .kb-editor { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
  .kb-panel { flex-shrink: 0; }
  .kb-panel > :global(*) { margin-top: 0; }
  .kb-overview-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 10px 20px; border-top: var(--hairline) solid var(--border); }
  .kb-overview-bar > .panel-note { flex: 1 1 220px; }
  .kb-job { display: flex; align-items: center; gap: 10px; padding: 10px 14px; border-radius: var(--r); background: var(--accent-soft); font-size: var(--text); line-height: var(--lh); }
  .kb-placeholder { border: var(--hairline) solid var(--border); border-radius: var(--r); }
  .kb-layout { display: grid; grid-template-columns: minmax(160px, 1fr) minmax(0, 3fr); gap: 16px; }
  .kb-layout > .stack { align-content: start; }
  /* The names line up with the buttons above: a row's own inset is taken back. */
  .kb-files { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; max-height: 28rem; overflow-y: auto; }
  /* Two lines (path + status, size and date): the shared rail item is a fixed 34px row, so it grows here. */
  .kb-file { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; height: auto; min-height: 34px; padding-block: 6px; text-align: left; }
  .kb-file .meta { display: flex; flex-wrap: wrap; gap: 0 8px; margin-left: 0; white-space: normal; overflow-wrap: anywhere; }
  .kb-status.ok { color: var(--ok-fg); }
  .kb-status.warn { color: var(--warn-fg); }
  .kb-status.danger { color: var(--danger-fg); }
  .kb-editor .input, .kb-editor .textarea { width: 100%; }
  .kb-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .kb-ref { display: inline-flex; align-items: center; gap: 4px; min-width: 0; max-width: 100%; }
  .kb-chunks { display: grid; gap: 12px; }
  .kb-chunk { display: grid; gap: 4px; padding-top: 10px; border-top: var(--hairline) solid var(--border); }
  .kb-chunk-text { font-size: var(--text); line-height: var(--lh-prose); max-height: 16rem; overflow-y: auto; }
  @media (max-width: 1000px) {
    .kb-layout { grid-template-columns: minmax(0, 1fr); }
    .kb-files { max-height: 14rem; }
  }
</style>
