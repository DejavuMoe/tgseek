<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import IdText from "../../components/IdText.svelte";
  import Notice from "../../components/Notice.svelte";
  import Stats, { type StatItem } from "../../components/Stats.svelte";
  import { ApiError, errorText, kbApi } from "../../lib/api";
  import { compact, count, datetimeFull, percent, relative, size } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { KbBinding, KbChunk, KbCoverage, KbDocument, KbOverview, KnowledgeNote } from "../../lib/types";
  import { confirmAction, confirmDiscard, markUnsaved, toast } from "../../lib/ui.svelte";
  import { kbSourceLabel } from "../labels";
  import KbImportDrawer from "./KbImportDrawer.svelte";
  import { kbImports } from "./kb-imports.svelte";

  /** `scopeLabel`: how the import drawer names the knowledge base ("Shared knowledge base" or the chat's name). */
  let { scope, scopeLabel }: { scope: string; scopeLabel: string } = $props();

  /** `KB_MAX_FILE_BYTES` in src/memory/kb.ts: what the console may save in one note. */
  const SIZE_LIMIT = 1024 * 1024;
  /** The bot's own notes (`RESERVED_NOTES` in src/memory/kb.ts) are editable here but never indexed. */
  const RESERVED = new Set(["MEMORY.md", "LESSONS.md", "USER.md"]);
  const mark = "kb:" + scope;
  let notes = $state<KnowledgeNote[]>([]);
  let documents = $state<KbDocument[]>([]);
  let coverage = $state<KbCoverage | null>(null);
  let embeddingModel = $state<string | null>(null);
  let bindings = $state<KbBinding[]>([]);
  let overview = $state<KbOverview | null>(null);
  let listed = $state(false);
  let editor = $state<"new" | "existing" | null>(null);
  let path = $state("");
  let content = $state("");
  let savedContent = $state("");
  let busy = $state(false);
  let reindexing = $state(false);
  let importing = $state(false);
  let error = $state("");
  const contentBytes = $derived(new TextEncoder().encode(content).length);
  const dirty = $derived(editor === "new" ? path !== "" || content !== "" : editor === "existing" && content !== savedContent);

  /** The service checks the same and more (reserved names, secrets in the path). */
  const pathError = $derived.by(() => {
    if (editor !== "new" || path === "") return "";
    if (!path.endsWith(".md")) return t("kb.pathMd");
    if (path.split("/").some((part) => part === "" || part === "." || part === "..")) return t("kb.invalidPath");
    if (notes.some((note) => note.path.toLowerCase() === path.toLowerCase())) return t("kb.duplicate");
    return "";
  });
  const canSave = $derived(!busy && path !== "" && !pathError && dirty && contentBytes <= SIZE_LIMIT);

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

  async function run(action: () => Promise<void>) {
    if (busy) return;
    busy = true;
    error = "";
    try {
      await action();
    } catch (err) {
      error = failure(err);
    } finally {
      busy = false;
    }
  }

  /** Notes are the files; documents are what the index made of them. The index part may be missing (no index service). */
  async function refresh() {
    const [list, docs, totals] = await Promise.all([
      kbApi.list(scope),
      kbApi.documents(scope).catch(() => null),
      kbApi.overview().catch(() => null),
    ]);
    notes = list.notes;
    if (docs) {
      documents = docs.documents;
      coverage = docs.coverage;
      embeddingModel = docs.embeddingModel;
      bindings = docs.bindings;
    }
    overview = totals;
    listed = true;
  }
  void run(refresh);

  // An import that ends (in this scope or another) may have added a document here.
  let seenImports = kbImports.done;
  $effect(() => {
    const done = kbImports.done;
    if (done === seenImports) return;
    seenImports = done;
    if (!busy) void refresh().catch(() => {});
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
    const known = new Set(notes.map((note) => note.path));
    const rows = notes.map((note) => ({ path: note.path, bytes: note.bytes, updatedAt: note.updatedAt, doc: docByPath.get(note.path) ?? null }));
    for (const doc of documents) if (!known.has(doc.path)) rows.push({ path: doc.path, bytes: doc.bytes, updatedAt: doc.updatedAt, doc });
    return rows.sort((a, b) => a.path.localeCompare(b.path));
  });
  const current = $derived(editor === "existing" ? (docByPath.get(path) ?? null) : null);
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
      embeddingModel
        ? { label: t("kbo.semantic"), value: chunks ? percent(embedded, chunks) : "—", sub: t("kbo.semanticSub", { embedded: count(embedded), chunks: count(chunks) }), title: embeddingModel }
        : { label: t("kbo.semantic"), value: "—", sub: t("kbo.noEmbedding") },
    ];
  });
  const nearLimit = $derived.by(() => {
    if (overview?.maxChunks && overview.chunks >= overview.maxChunks * 0.9) return true;
    const share = scope !== "global" ? overview?.conversationMaxChunks ?? 0 : 0;
    const own = coverage?.chunks ?? overview?.scopes.find((row) => row.scopeKey === scope)?.chunks ?? 0;
    return share > 0 && own >= share * 0.9;
  });

  async function reindex() {
    if (reindexing) return;
    reindexing = true;
    try {
      const result = await kbApi.reindex(scope);
      coverage = result.coverage;
      toast(t("kbo.reindexed", { indexed: result.indexed, removed: result.removed, failed: result.failed }), result.failed ? "danger" : "ok");
      await refresh();
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      reindexing = false;
    }
  }

  /** Drops unsaved edits after the operator agreed, so the editor matches what is stored. */
  function revert() {
    if (editor === "existing") content = savedContent;
    else {
      editor = null;
      path = content = savedContent = "";
    }
  }

  async function select(next?: string) {
    if (busy || (next === path && editor === "existing")) return;
    if (dirty) {
      if (!(await confirmDiscard())) return;
      revert();
    }
    await run(async () => {
      const data = next ? await kbApi.read(scope, next) : { content: "" };
      path = next ?? "";
      content = savedContent = data.content;
      editor = next ? "existing" : "new";
      resetChunks();
    });
  }

  async function cancelNew() {
    if (dirty && !(await confirmDiscard())) return;
    editor = null;
    path = content = savedContent = "";
  }

  async function save(event?: SubmitEvent) {
    event?.preventDefault();
    if (!canSave) return;
    await run(async () => {
      // The editor is read-only while saving, so it still holds exactly what was sent.
      const sent = content;
      const result = await kbApi.write(scope, path, sent);
      content = savedContent = result.content;
      editor = "existing";
      // The service masks secrets it recognises before writing; say so when the text came back changed.
      if (result.content === sent) toast(t("common.saved"));
      else toast(t("kb.savedRedacted"), "info");
      resetChunks();
      await refresh();
    });
  }

  /** Ctrl+S / Cmd+S in the path or the text saves. */
  function shortcut(event: KeyboardEvent) {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void save();
    }
  }

  async function remove() {
    const shared = isGlobal ? sharedWith(path) : 0;
    const body = shared ? t("kb.deleteBody") + " " + t("kbd.deleteShared", { n: shared }) : t("kb.deleteBody");
    if (busy || !(await confirmAction({ title: t("kb.deleteTitle", { path }), body, confirmLabel: t("common.delete"), danger: true }))) return;
    await run(async () => {
      const gone = path;
      await kbApi.remove(scope, gone);
      editor = null;
      path = content = savedContent = "";
      toast(t("kb.deleted", { path: gone }));
      await refresh();
    });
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
    if (chunksLoading || chunksNext === null || editor !== "existing") return;
    const target = path;
    chunksLoading = true;
    try {
      const data = await kbApi.chunks(scope, target, chunksNext);
      if (target !== path) return;
      chunks = [...chunks, ...data.chunks];
      chunksNext = data.nextOffset;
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
    <Stats items={stats} compact />
    <div class="kb-overview-bar">
      <span class="panel-note grow">
        {#if overview && !overview.indexing}{t("kbo.indexOff")}{:else if embeddingModel}{t("kbo.semanticOn")}{:else}{t("kbo.wordsOnly")}{/if}
      </span>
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

  {#if error}
    <Notice tone="danger">
      <div class="notice-row">
        <span class="grow">{error}</span>
        {#if !listed}<button class="btn sm" type="button" disabled={busy} onclick={() => run(refresh)}>{t("common.retry")}</button>{/if}
      </div>
    </Notice>
  {/if}
  <div class="kb-layout">
    <div class="stack">
      <div class="kb-actions">
        <button class="btn sm" type="button" disabled={busy || !listed} onclick={() => select()}><Icon name="plus" size={14} />{t("kb.new")}</button>
        <button class="btn sm" type="button" disabled={!listed} onclick={() => (importing = true)}><Icon name="upload" size={14} />{t("kbi.open")}</button>
      </div>
      <div class="kb-files" role="group" aria-label={t("kb.files")}>
        {#each files as file (file.path)}
          {@const status = statusOf(file.doc, file.path)}
          <button class="rail-item kb-file" type="button" aria-current={editor === "existing" && path === file.path} disabled={busy} onclick={() => select(file.path)}>
            <span class="truncate mono" title={file.path}>{file.path}</span>
            <span class="meta">
              <span class="kb-status {status.tone}">{status.label}</span>
              <span>{t("kb.fileMeta", { size: size(file.bytes), when: relative(file.updatedAt) })}</span>
            </span>
          </button>
        {:else}
          {#if !listed && !error}<p class="rail-note" role="status">{t("common.loading")}</p>{:else if listed}<p class="rail-note">{t("kb.empty")}</p>{/if}
        {/each}
      </div>
    </div>

    {#if editor}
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
        {:else if editor === "existing" && RESERVED.has(path)}
          <p class="panel-note"><Icon name="info" size={14} />{t("kbd.reservedHint")}</p>
        {/if}
        <Field label={t("kb.path")} hint={editor === "new" ? t("kb.pathHint") : ""} error={pathError}>
          <input class="input mono" bind:value={path} required maxlength="512" placeholder="projects/notes.md" readonly={editor === "existing" || busy}
            autocomplete="off" spellcheck="false" onkeydown={shortcut} />
        </Field>
        <Field label={t("kb.content")} hint={t("kb.sizeHint", { used: size(contentBytes), max: size(SIZE_LIMIT) })} error={contentBytes > SIZE_LIMIT ? t("kb.size") : ""}>
          <textarea class="textarea mono" rows="14" bind:value={content} spellcheck="false" readonly={busy} onkeydown={shortcut}></textarea>
        </Field>
        <div class="kb-actions">
          {#if editor === "existing"}<button type="button" class="btn ghost danger-fg" disabled={busy} onclick={remove}><Icon name="trash" size={14} />{t("common.delete")}</button>{/if}
          <span class="grow"></span>
          {#if editor === "new"}<button type="button" class="btn" disabled={busy} onclick={cancelNew}>{t("common.cancel")}</button>{/if}
          <button type="submit" class="btn primary" disabled={!canSave}>{busy ? t("common.saving") : t("common.save")}</button>
        </div>
        {#if current && current.chunkCount > 0 && !dirty}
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
              {#if chunksLoading}<p class="fg-3" role="status">{t("common.loading")}</p>{/if}
              {#if chunks.length && chunksNext !== null && !chunksLoading}
                <div><button class="btn sm" type="button" onclick={loadChunks}>{t("kbd.morePassages")}</button></div>
              {/if}
            </div>
          </details>
        {/if}
      </form>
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
  .kb-overview-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 10px 20px; border-top: 1px solid var(--border); }
  .kb-overview-bar > .panel-note { flex: 1 1 220px; }
  .kb-job { display: flex; align-items: center; gap: 10px; padding: 10px 14px; border-radius: var(--r-lg); background: var(--accent-soft); font-size: 13px; line-height: 20px; }
  .kb-placeholder { border-radius: var(--r-lg); box-shadow: inset 0 0 0 1px var(--border); }
  .kb-layout { display: grid; grid-template-columns: minmax(160px, 1fr) minmax(0, 3fr); gap: 16px; }
  .kb-layout > .stack { align-content: start; }
  /* The names line up with the buttons above: a row's own inset is taken back. */
  .kb-files { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; max-height: 28rem; overflow-y: auto; margin-inline: -8px; }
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
  .kb-chunk { display: grid; gap: 4px; padding-top: 10px; border-top: 1px solid var(--border); }
  .kb-chunk-text { font-size: 13px; line-height: 1.65; max-height: 16rem; overflow-y: auto; }
  @media (max-width: 1000px) {
    .kb-layout { grid-template-columns: minmax(0, 1fr); }
    .kb-files { max-height: 14rem; }
  }
</style>
