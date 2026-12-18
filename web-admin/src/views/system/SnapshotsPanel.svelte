<script lang="ts">
  import { untrack } from "svelte";
  import Empty from "../../components/Empty.svelte";
  import Field from "../../components/Field.svelte";
  import HoldButton from "../../components/HoldButton.svelte";
  import Icon from "../../components/Icon.svelte";
  import Notice from "../../components/Notice.svelte";
  import Section from "../../components/Section.svelte";
  import Setting from "../../components/Setting.svelte";
  import { ApiError, api, errorText } from "../../lib/api";
  import { dataOf, fail, idle, loading, settle, type AsyncState } from "../../lib/async-state";
  import { count, relative, size } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import { latest } from "../../lib/request-guard";
  import type { WorkspaceSnapshots } from "../../lib/types";
  import { confirmAction, toast } from "../../lib/ui.svelte";

  let { reloadKey, onchange, onrestore }: { reloadKey?: number; onchange: () => void; onrestore: () => void } = $props();
  const path = "sandbox/snapshots";
  const requests = latest();
  let state = $state<AsyncState<WorkspaceSnapshots>>(idle);
  const data = $derived(dataOf(state));
  let name = $state("");
  const exists = $derived(data?.snapshots.some((item) => item.name === name));
  let note = $state("");
  let error = $state("");
  let saving = $state(false);
  const disabled = $derived(saving || state.status !== "ready" || data?.busy);

  async function load() {
    const ticket = requests.begin();
    state = loading(state, ticket.gen);
    try {
      const result = await api<WorkspaceSnapshots>(path, "GET", undefined, ticket.signal);
      if (ticket.current()) state = settle(state, ticket.gen, result, Date.now());
    } catch (err) {
      if (ticket.current()) state = fail(state, ticket.gen, errorText(err));
    }
  }

  $effect(() => {
    reloadKey;
    untrack(load);
    return () => requests.cancel();
  });

  async function create() {
    if (!exists) {
      try {
        await api(path, "POST", { name, note });
        return true;
      } catch (err) {
        // A different client may have created the snapshot since the last refresh.
        if (!(err instanceof ApiError && err.status === 409 && err.data.code === "SNAPSHOT_EXISTS")) throw err;
      }
    }
    if (!(await confirmAction({
      title: t("snap.overwriteTitle", { name }), body: t("snap.overwriteBody"), confirmLabel: t("snap.overwrite"), danger: true,
    }))) return false;
    await api(path, "POST", { name, note, overwrite: true });
    return true;
  }

  async function save(restore?: string) {
    if (restore && !(await confirmAction({
      title: t("snap.confirm", { name: restore }), body: t("snap.warning"), confirmLabel: t("snap.restore"), danger: true,
    }))) return;
    if (disabled) return;
    saving = true;
    error = "";
    try {
      if (restore) {
        await api(`${path}/${encodeURIComponent(restore)}/restore`, "POST");
        onrestore();
        toast(t("snap.restored", { name: restore }));
      } else if (await create()) {
        name = note = "";
        onchange();
      }
    } catch (err) {
      error = errorText(err);
    } finally {
      saving = false;
      void load();
    }
  }

  async function remove(id: string) {
    saving = true;
    error = "";
    try {
      await api(`${path}/${encodeURIComponent(id)}`, "DELETE");
    } finally {
      saving = false;
    }
  }
</script>

{#snippet refreshAction()}
  <button class="btn sm" type="button" disabled={saving || state.status === "loading"} onclick={load}>
    <span class:spin={state.status === "loading"}><Icon name="refresh" size={14} /></span>{t("common.refresh")}
  </button>
{/snippet}

<Section title={t("snap.title")} description={t("snap.desc")} actions={data ? refreshAction : undefined}>
  {#if state.status === "error"}
    <Notice tone="danger">
      <div class="notice-row"><span class="grow">{state.message}</span><button class="btn sm" type="button" onclick={load}>{t("common.retry")}</button></div>
    </Notice>
  {:else if !data}
    <div class="card card-body muted">{t("common.loading")}</div>
  {/if}
  {#if data}
    <div class="card">
      <form class="card-body form" onsubmit={(event) => { event.preventDefault(); void save(); }}>
        <span class="row wrap usage tnum">
          <span>{t("snap.usage", { count: data.snapshots.length, limit: data.maxSnapshots, used: size(data.totalBytes) })}</span>
          <span class="fg-2">{t("snap.usageCap", { cap: size(data.maxBytes) })}</span>
        </span>
        {#if data.busy}<Notice tone="warn">{t("snap.busy")}</Notice>{/if}
        {#if error}<Notice tone="danger">{error}</Notice>{/if}
        <div class="form-grid">
          <Field label={t("snap.name")} hint={t("snap.hint")}>
            <input class="input" bind:value={name} required maxlength="48" disabled={disabled} />
          </Field>
          <Field label={t("snap.note")} optional>
            <input class="input" bind:value={note} maxlength="200" disabled={disabled} />
          </Field>
        </div>
        <div class="row-actions">
          <button class="btn primary" type="submit" disabled={disabled || !name || (!exists && data.snapshots.length >= data.maxSnapshots)}>{t("snap.create")}</button>
        </div>
      </form>
      <div class="settings snapshot-rows">
        {#each data.snapshots as item (item.name)}
          <Setting title={item.name} description={item.note}>
            {#snippet heading()}<span class="break-anywhere">{item.name}</span>{/snippet}
            {#snippet extra()}
              <span class="row wrap field-hint tnum">
                <span>{size(item.sizeBytes)}</span>
                <span>{t("snap.files", { n: count(item.fileCount) })}</span>
                <time datetime={item.createdAt}>{relative(Date.parse(item.createdAt))}</time>
              </span>
            {/snippet}
            <button class="btn sm" type="button" disabled={disabled} aria-label={t("snap.restoreNamed", { name: item.name })} onclick={() => save(item.name)}>{t("snap.restore")}</button>
            <HoldButton class="btn ghost sm danger" label={t("common.delete")} name={t("common.deleteNamed", { name: item.name })}
              disabled={disabled} action={() => remove(item.name)} ondone={() => { onchange(); void load(); }} />
          </Setting>
        {:else}
          <Empty title={t("snap.empty")} />
        {/each}
      </div>
    </div>
  {/if}
</Section>

<style>
  /* What is used, then the cap it counts against: each stays whole when the line wraps. */
  .row.wrap.usage { gap: 2px 12px; }
  /* On a phone every row reads the same way: what the snapshot is, then its actions under it. */
  @media (max-width: 640px) {
    .snapshot-rows :global(.setting) { flex-direction: column; align-items: stretch; }
    .snapshot-rows :global(.setting-control > .btn.ghost:last-child) { margin-left: -4px; }
  }
</style>
