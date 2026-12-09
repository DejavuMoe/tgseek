<script lang="ts">
  import Empty from "../../components/Empty.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import { ApiError, errorText, kbApi } from "../../lib/api";
  import { relative, size } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { KnowledgeNote } from "../../lib/types";
  import { confirmAction, confirmDiscard, markUnsaved, toast } from "../../lib/ui.svelte";

  let { scope }: { scope: string } = $props();

  /** `KB_MAX_FILE_BYTES` in src/memory/kb.ts. */
  const SIZE_LIMIT = 128 * 1024;
  const mark = "kb:" + scope;
  let notes = $state<KnowledgeNote[]>([]);
  let listed = $state(false);
  let editor = $state<"new" | "existing" | null>(null);
  let path = $state("");
  let content = $state("");
  let savedContent = $state("");
  let busy = $state(false);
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

  async function refresh() {
    notes = (await kbApi.list(scope)).notes;
    listed = true;
  }
  void run(refresh);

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
    if (busy || !(await confirmAction({ title: t("kb.deleteTitle", { path }), body: t("kb.deleteBody"), confirmLabel: t("common.delete"), danger: true }))) return;
    await run(async () => {
      const gone = path;
      await kbApi.remove(scope, gone);
      editor = null;
      path = content = savedContent = "";
      toast(t("kb.deleted", { path: gone }));
      await refresh();
    });
  }
</script>

<div class="kb-panel">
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
      <button class="btn sm" type="button" disabled={busy || !listed} onclick={() => select()}><Icon name="plus" size={14} />{t("kb.new")}</button>
      <div class="kb-files" role="group" aria-label={t("kb.files")}>
        {#each notes as note (note.path)}
          <button class="rail-item kb-file" type="button" aria-current={editor === "existing" && path === note.path} disabled={busy} onclick={() => select(note.path)}>
            <span class="truncate mono" title={note.path}>{note.path}</span>
            <span class="meta">{t("kb.fileMeta", { size: size(note.bytes), when: relative(note.updatedAt) })}</span>
          </button>
        {:else}
          {#if !listed && !error}<p class="rail-note" role="status">{t("common.loading")}</p>{:else if listed}<p class="rail-note">{t("kb.empty")}</p>{/if}
        {/each}
      </div>
    </div>

    {#if editor}
      <form class="kb-editor" onsubmit={save}>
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
      </form>
    {:else if listed}
      <div class="kb-placeholder"><Empty icon="book" title={t("kb.pick")} hint={t("kb.pickHint")} /></div>
    {/if}
  </div>
</div>

<style>
  .kb-panel, .kb-editor { display: grid; gap: 12px; }
  .kb-placeholder { border-radius: var(--r-lg); box-shadow: inset 0 0 0 1px var(--border); }
  .kb-layout { display: grid; grid-template-columns: minmax(140px, 1fr) minmax(0, 3fr); gap: 16px; }
  .kb-layout > .stack { align-content: start; }
  .kb-files { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; max-height: 28rem; overflow-y: auto; }
  /* Two lines (path + size/date): the shared rail item is a fixed 34px row, so it grows here. */
  .kb-file { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; height: auto; min-height: 34px; padding-block: 6px; text-align: left; }
  .kb-file .meta { margin-left: 0; white-space: normal; overflow-wrap: anywhere; }
  .kb-editor .input, .kb-editor .textarea { width: 100%; }
  .kb-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  @media (max-width: 1000px) {
    .kb-layout { grid-template-columns: minmax(0, 1fr); }
    .kb-files { max-height: 14rem; }
  }
</style>
