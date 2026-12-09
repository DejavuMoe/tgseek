<script lang="ts">
  import Notice from "../../components/Notice.svelte";
  import { ApiError, errorText, kbApi } from "../../lib/api";
  import { relative } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { KnowledgeNote } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";

  let { scope, dirty = $bindable(false) }: { scope: string; dirty?: boolean } = $props();

  const sizeLimit = 128 * 1024;
  let notes = $state<KnowledgeNote[]>([]);
  let editor = $state<"new" | "existing" | null>(null);
  let path = $state("");
  let content = $state("");
  let savedContent = $state("");
  let busy = $state(false);
  let error = $state("");
  const contentBytes = $derived(new TextEncoder().encode(content).length);

  $effect(() => {
    dirty = editor === "new" ? path !== "" || content !== "" : editor === "existing" && content !== savedContent;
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
  }
  void run(refresh);

  async function select(next?: string) {
    if (busy || (next === path && editor === "existing")) return;
    if (dirty && !(await confirmAction({ title: t("persona.discardTitle"), confirmLabel: t("persona.discard"), danger: true }))) return;
    await run(async () => {
      const data = next ? await kbApi.read(scope, next) : { content: "" };
      path = next ?? "";
      content = savedContent = data.content;
      editor = next ? "existing" : "new";
    });
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    await run(async () => {
      if (editor === "new" && notes.some((note) => note.path.toLowerCase() === path.toLowerCase())) {
        error = t("kb.duplicate");
        return;
      }
      const result = await kbApi.write(scope, path, content);
      content = savedContent = result.content;
      editor = "existing";
      toast(t("common.saved"));
      await refresh();
    });
  }

  async function remove() {
    if (!(await confirmAction({ title: t("kb.deleteTitle", { path }), body: t("kb.deleteBody"), confirmLabel: t("common.delete"), danger: true }))) return;
    await run(async () => {
      await kbApi.remove(scope, path);
      editor = null;
      path = content = savedContent = "";
      await refresh();
    });
  }
</script>

<div class="kb-panel">
  {#if error}<Notice tone="danger">{error}</Notice>{/if}
  <div class="kb-layout">
    <div class="stack">
      <button class="btn sm" type="button" disabled={busy} onclick={() => select()}>{t("kb.new")}</button>
      <div class="kb-files" role="group" aria-label={t("kb.files")}>
        {#each notes as note (note.path)}
          <button class="rail-item kb-file" type="button" aria-current={editor === "existing" && path === note.path} disabled={busy} onclick={() => select(note.path)}>
            <span class="truncate mono" title={note.path}>{note.path}</span>
            <span class="meta">{note.bytes.toLocaleString()} B · {t("common.updatedAt", { when: relative(note.updatedAt) })}</span>
          </button>
        {:else}
          {#if busy}<p class="rail-note" role="status">{t("common.loading")}</p>{:else if !error}<p class="rail-note">{t("kb.empty")}</p>{/if}
        {/each}
      </div>
    </div>

    {#if editor}
      <form class="kb-editor" onsubmit={save}>
        <label class="stack">
          <span>{t("kb.path")}</span>
          <input class="input mono" bind:value={path} required maxlength="512" placeholder="projects/notes.md" readonly={editor === "existing"} disabled={busy} />
        </label>
        <label class="stack">
          <span>{t("kb.content")}</span>
          <textarea class="textarea mono" rows="14" bind:value={content} spellcheck="false" disabled={busy}></textarea>
        </label>
        <div class="kb-actions">
          <span class="meta">{contentBytes.toLocaleString()} B / 128 KiB</span>
          {#if contentBytes > sizeLimit}<span class="form-error">{t("kb.size")}</span>{/if}
          <button type="submit" class="btn primary" disabled={busy || !path || !dirty || contentBytes > sizeLimit}>{t("common.save")}</button>
          {#if editor === "existing"}<button type="button" class="btn danger-solid" disabled={busy} onclick={remove}>{t("common.delete")}</button>{/if}
        </div>
      </form>
    {/if}
  </div>
</div>

<style>
  .kb-panel, .kb-editor { display: grid; gap: 12px; }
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
