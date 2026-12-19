<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Notice from "../../components/Notice.svelte";
  import Setting from "../../components/Setting.svelte";
  import Switch from "../../components/Switch.svelte";
  import { errorText, learningApi, learningUnavailable } from "../../lib/api";
  import { sentences } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { LearningChatView } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  /** One conversation's own learning switch: off means nothing new is learned from it; what was learned stays in use. */
  /** `scopeLabel`: the conversation as the operator knows it, named under the title (DEF-13). */
  let { scopeKey, scopeLabel = "", onclose, onsaved }: { scopeKey: string; scopeLabel?: string; onclose: () => void; onsaved: () => void } = $props();

  let view = $state<LearningChatView | null>(null);
  let enabled = $state(true);
  let loadError = $state("");
  let unavailable = $state(false);
  let busy = $state(false);
  let error = $state("");

  const dirty = $derived(view !== null && enabled !== view.learningEnabled);

  async function load() {
    loadError = "";
    try {
      view = await learningApi.chat(scopeKey);
      enabled = view.learningEnabled;
    } catch (err) {
      if (learningUnavailable(err)) unavailable = true;
      else loadError = errorText(err);
    }
  }
  void load();

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !view || !dirty) return;
    busy = true;
    error = "";
    try {
      view = await learningApi.setChat(scopeKey, enabled);
      enabled = view.learningEnabled;
      toast(t("lchat.saved"));
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={t("lchat.title")} subtitle={sentences(scopeLabel ? t("chat.subject", { name: scopeLabel }) : "", t("lchat.sub"))} {dirty} {busy} {onclose}>
  <form id="lchat-form" class="form" onsubmit={save}>
    {#if unavailable}
      <Notice><span>{t("lrn.unavailable")}</span></Notice>
    {:else if loadError}
      <Notice tone="danger">
        <div class="notice-row">
          <span class="grow">{t("common.loadFailedWith", { error: loadError })}</span>
          <button class="btn sm" type="button" onclick={load}>{t("common.retry")}</button>
        </div>
      </Notice>
    {:else if !view}
      <p class="fg-2" role="status">{t("common.loading")}</p>
    {:else}
      <div class="card settings">
        <Setting title={t("lchat.switch")} description={t("lchat.hint")}>
          <Switch checked={enabled} disabled={busy} label={t("lchat.switch")} onchange={(next) => (enabled = next)} />
        </Setting>
      </div>
      <p class="fg-2">{t("lchat.global")}</p>
    {/if}
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="lchat-form" disabled={busy || !view || !dirty}>{busy ? t("common.saving") : t("common.save")}</button>
  {/snippet}
</Drawer>
