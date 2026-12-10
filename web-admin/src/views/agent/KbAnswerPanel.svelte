<script lang="ts">
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import IdText from "../../components/IdText.svelte";
  import Notice from "../../components/Notice.svelte";
  import Segmented from "../../components/Segmented.svelte";
  import { errorText, kbApi } from "../../lib/api";
  import { count } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { KbAnswerMode, KbChatView } from "../../lib/types";
  import { markUnsaved, toast } from "../../lib/ui.svelte";

  /** How one conversation answers from its knowledge base, and which documents it can read. */
  let { scope }: { scope: string } = $props();

  let view = $state<KbChatView | null>(null);
  let mode = $state<KbAnswerMode>("assist");
  let loaded = $state(false);
  let error = $state("");
  let busy = $state(false);
  let saveError = $state("");
  const dirty = $derived(view !== null && mode !== view.kbAnswerMode);
  const mark = "kb-answer:" + scope;

  $effect(() => {
    markUnsaved(mark, dirty);
    return () => markUnsaved(mark, false);
  });

  async function load() {
    try {
      view = await kbApi.chat(scope);
      mode = view.kbAnswerMode;
      error = "";
    } catch (err) {
      error = errorText(err);
    } finally {
      loaded = true;
    }
  }
  void load();

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !dirty) return;
    busy = true;
    saveError = "";
    try {
      view = await kbApi.setAnswerMode(scope, mode);
      mode = view.kbAnswerMode;
      toast(t("kba.saved"));
    } catch (err) {
      saveError = errorText(err);
    } finally {
      busy = false;
    }
  }

  const MODES: KbAnswerMode[] = ["assist", "strict"];
  const label = (value: KbAnswerMode) => (value === "strict" ? t("kba.strict") : t("kba.assist"));
  const hint = (value: KbAnswerMode) => (value === "strict" ? t("kba.strictHint") : t("kba.assistHint"));
  const nothingToRead = $derived(view !== null && view.documents === 0 && view.boundPaths.length === 0);
</script>

<div class="kba">
  <p class="panel-note"><Icon name="info" size={14} />{t("kba.desc")}</p>
  {#if error}
    <Notice tone="danger">
      <div class="notice-row">
        <span class="grow">{t("common.loadFailedWith", { error })}</span>
        <button class="btn sm" type="button" onclick={load}>{t("common.retry")}</button>
      </div>
    </Notice>
  {/if}
  {#if !loaded}
    <p class="fg-3" role="status">{t("common.loading")}</p>
  {:else if view}
    <form class="card" onsubmit={save}>
      <div class="card-body form">
        <Field label={t("kba.mode")} group>
          <Segmented label={t("kba.mode")} value={mode} onchange={(next) => (mode = next)} options={MODES.map((value) => ({ value, label: label(value) }))} />
        </Field>
        <dl class="kba-modes">
          {#each MODES as value (value)}
            <div class="kba-mode" class:on={mode === value}><dt>{label(value)}</dt><dd>{hint(value)}</dd></div>
          {/each}
        </dl>
        {#if mode === "strict" && nothingToRead}<Notice tone="warn"><span>{t("kba.strictEmpty")}</span></Notice>{/if}
        {#if saveError}<p class="form-error" role="alert">{saveError}</p>{/if}
      </div>
      <div class="card-footer">
        <span class="grow"></span>
        <button class="btn" type="button" disabled={busy || !dirty} onclick={() => { if (view) mode = view.kbAnswerMode; }}>{t("common.revert")}</button>
        <button class="btn primary" type="submit" disabled={busy || !dirty}>{busy ? t("common.saving") : t("common.save")}</button>
      </div>
    </form>

    <div class="card">
      <div class="card-band"><span>{t("kba.sources")}</span></div>
      <div class="card-body kba-sources">
        <p>{t("kba.docs", { n: count(view.documents) })}</p>
        {#if view.boundPaths.length}
          <p class="fg-2">{t("kba.shared")}</p>
          <ul class="kba-paths">
            {#each view.boundPaths as item (item)}
              <li><Icon name={item.endsWith("/") ? "layers" : "file"} size={14} /><IdText text={item} /></li>
            {/each}
          </ul>
        {:else}
          <p class="fg-3">{t("kba.sharedNone")}</p>
        {/if}
      </div>
    </div>
  {/if}
</div>

<style>
  .kba { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; flex-shrink: 0; min-width: 0; }
  .kba > :global(*) { margin-top: 0; }
  .kba-modes { display: grid; gap: 8px; margin: 0; }
  .kba-mode { padding: 10px 12px; border-radius: var(--r); box-shadow: inset 0 0 0 1px var(--border); }
  .kba-mode.on { box-shadow: inset 0 0 0 1px var(--accent-line); background: var(--accent-soft); }
  .kba-mode dt { font-weight: 500; }
  .kba-mode dd { margin: 2px 0 0; color: var(--fg-2); font-size: 13px; line-height: 20px; overflow-wrap: anywhere; }
  .kba-sources { display: grid; gap: 8px; }
  .kba-paths { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
  .kba-paths li { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .kba-paths li > :global(svg) { flex-shrink: 0; color: var(--fg-3); }
</style>
