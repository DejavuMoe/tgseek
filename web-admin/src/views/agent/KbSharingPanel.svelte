<script lang="ts">
  import Badge from "../../components/Badge.svelte";
  import Empty from "../../components/Empty.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import IdText from "../../components/IdText.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select from "../../components/Select.svelte";
  import { errorText, kbApi } from "../../lib/api";
  import { datetimeFull, relative } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { Chat, KbBinding } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";
  import { chatName } from "./scopes";

  /**
   * Which conversation may read which shared (`global`) document or folder. Without a binding only the owner's
   * own direct chat reads them. `chats` names the conversations and offers them in the picker.
   */
  let { chats = [] }: { chats?: Chat[] } = $props();

  /** The bot's own notes (`RESERVED_NOTES` in src/memory/kb.ts) cannot be shared. */
  const RESERVED = new Set(["MEMORY.md", "LESSONS.md", "USER.md"]);
  let bindings = $state<KbBinding[]>([]);
  let paths = $state<string[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let path = $state("");
  let target = $state("");
  let submitted = $state(false);
  let busy = $state(false);
  let formError = $state("");

  async function load() {
    try {
      const [listed, notes] = await Promise.all([kbApi.bindings(), kbApi.list("global")]);
      bindings = listed.bindings;
      paths = notes.notes.map((note) => note.path).filter((item) => !RESERVED.has(item));
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  void load();

  /** Every folder that holds a document ("guides/", "guides/channels/"), then the documents. */
  const pathOptions = $derived.by(() => {
    const folders = new Set<string>();
    for (const item of paths) {
      const parts = item.split("/");
      for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join("/") + "/");
    }
    return [
      ...[...folders].sort().map((value) => ({ value, label: value, hint: t("kbsh.folder") })),
      ...[...paths].sort().map((value) => ({ value, label: value })),
    ];
  });
  const chatOptions = $derived(chats.map((chat) => ({ value: chat.scopeKey, label: chatName(chat), hint: chat.scopeKey })));
  const nameOf = (scopeKey: string) => {
    const chat = chats.find((item) => item.scopeKey === scopeKey);
    return chat ? chatName(chat) : scopeKey;
  };
  const sorted = $derived([...bindings].sort((a, b) => a.path.localeCompare(b.path) || nameOf(a.scopeKey).localeCompare(nameOf(b.scopeKey))));

  const pathError = $derived(submitted && !path ? t("kbsh.pickPath") : path && !path.endsWith(".md") && !path.endsWith("/") ? t("kbsh.pathInvalid") : "");
  const chatError = $derived(submitted && !target ? t("kbsh.pickChat") : "");

  async function add(event: SubmitEvent) {
    event.preventDefault();
    submitted = true;
    if (busy || !path || !target || pathError) return;
    busy = true;
    formError = "";
    try {
      const result = await kbApi.bind(path, target);
      toast(result.created ? t("kbsh.added", { name: nameOf(target) }) : t("kbsh.exists"), result.created ? "ok" : "info");
      submitted = false;
      target = "";
      await load();
    } catch (err) {
      formError = errorText(err);
    } finally {
      busy = false;
    }
  }

  async function remove(binding: KbBinding) {
    const name = nameOf(binding.scopeKey);
    if (busy || !(await confirmAction({ title: t("kbsh.removeTitle", { path: binding.path }), body: t("kbsh.removeBody", { name }), confirmLabel: t("kbsh.remove"), danger: true }))) return;
    busy = true;
    try {
      await kbApi.unbind(binding.path, binding.scopeKey);
      bindings = bindings.filter((item) => !(item.path === binding.path && item.scopeKey === binding.scopeKey));
      toast(t("kbsh.removed"));
    } catch (err) {
      toast(errorText(err), "danger");
    } finally {
      busy = false;
    }
  }
</script>

<div class="kbsh">
  <p class="panel-note"><Icon name="info" size={14} />{t("kbsh.desc")}</p>
  {#if error}
    <Notice tone="danger">
      <div class="notice-row">
        <span class="grow">{t("common.loadFailedWith", { error })}</span>
        <button class="btn sm" type="button" onclick={load}>{t("common.retry")}</button>
      </div>
    </Notice>
  {/if}

  {#if loaded && !error && paths.length === 0}
    <Notice><span>{t("kbsh.noDocuments")}</span></Notice>
  {:else if loaded && !error && chats.length === 0}
    <Notice><span>{t("kbsh.noChats")}</span></Notice>
  {:else if loaded && !error}
    <form class="card card-body form" onsubmit={add} novalidate>
      <div class="form-grid">
        <Field label={t("kbsh.path")} hint={t("kbsh.pathHint")} error={pathError}>
          <Select label={t("kbsh.path")} bind:value={path} options={pathOptions} placeholder={t("kbsh.pickPath")} mono />
        </Field>
        <Field label={t("kbsh.chat")} error={chatError}>
          <Select label={t("kbsh.chat")} bind:value={target} options={chatOptions} placeholder={t("kbsh.pickChat")} />
        </Field>
      </div>
      {#if formError}<p class="form-error" role="alert">{formError}</p>{/if}
      <div class="kbsh-actions"><button class="btn primary" type="submit" disabled={busy}><Icon name="link" size={14} />{t("kbsh.add")}</button></div>
    </form>
  {/if}

  <div class="card">
    {#if sorted.length}
      <div class="card-band"><span>{t("kbsh.listTitle", { n: sorted.length })}</span></div>
      <div class="list">
        {#each sorted as binding (binding.path + "|" + binding.scopeKey)}
          {@const folder = binding.path.endsWith("/")}
          <div class="list-item">
            <div class="list-body">
              <span class="cell-title kbsh-path">
                <Icon name={folder ? "layers" : "file"} size={14} />
                <IdText text={binding.path} />
                {#if folder}<Badge>{t("kbsh.folder")}</Badge>{/if}
              </span>
              <div class="list-meta">
                <span class="break-anywhere">{t("kbsh.readBy", { name: nameOf(binding.scopeKey) })}</span>
                {#if binding.createdAt}<span title={datetimeFull(binding.createdAt)}>{t("kbsh.sharedAt", { when: relative(binding.createdAt) })}</span>{/if}
              </div>
            </div>
            <div class="row-actions">
              <button class="btn ghost danger-fg" type="button" disabled={busy} onclick={() => remove(binding)}>{t("kbsh.remove")}</button>
            </div>
          </div>
        {/each}
      </div>
    {:else if loaded}
      {#if !error}<Empty icon="link" title={t("kbsh.empty")} hint={t("kbsh.emptyHint")} />{/if}
    {:else}
      <p class="card-body fg-3" role="status">{t("common.loading")}</p>
    {/if}
  </div>
</div>

<style>
  .kbsh { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; flex-shrink: 0; min-width: 0; }
  .kbsh > :global(*) { margin-top: 0; }
  .kbsh-actions { display: flex; justify-content: flex-end; }
  .kbsh-path { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .kbsh-path > :global(svg) { flex-shrink: 0; color: var(--fg-3); }
</style>
