<script lang="ts">
  import Drawer from "../../components/Drawer.svelte";
  import Field from "../../components/Field.svelte";
  import Notice from "../../components/Notice.svelte";
  import Select from "../../components/Select.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { count, sentences } from "../../lib/format";
  import { t } from "../../lib/i18n.svelte";
  import type { ChatContextView, ContextBudget } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";

  /** Per-conversation context budget; "follow" means the runtime setting applies. */
  /** `scopeLabel`: the conversation as the operator knows it, named under the title (DEF-13). */
  let { scopeKey, scopeLabel = "", onclose, onsaved }: { scopeKey: string; scopeLabel?: string; onclose: () => void; onsaved: () => void } = $props();

  let view = $state<ChatContextView | null>(null);
  let choice = $state("follow");
  let loadedChoice = $state("follow");
  let loadError = $state("");
  let busy = $state(false);
  let error = $state("");

  const dirty = $derived(choice !== loadedChoice);
  const presetLabel = (preset: ContextBudget) => t("budget." + preset);

  async function load() {
    loadError = "";
    try {
      view = await api<ChatContextView>("chats/" + enc(scopeKey) + "/context");
      choice = loadedChoice = view.contextBudget ?? "follow";
    } catch (err) {
      loadError = errorText(err);
    }
  }
  void load();

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !view || !dirty) return;
    busy = true;
    error = "";
    try {
      await api<ChatContextView>("chats/" + enc(scopeKey) + "/context", "PUT", { contextBudget: choice === "follow" ? null : choice });
      toast(t("ctxb.saved"));
      onsaved();
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
</script>

<Drawer title={t("ctxb.title")} subtitle={sentences(scopeLabel ? t("chat.subject", { name: scopeLabel }) : "", t("ctxb.sub"))} {dirty} {busy} {onclose}>
  <form id="ctxb-form" class="form" onsubmit={save}>
    {#if loadError}
      <Notice tone="danger">
        <div class="notice-row">
          <span class="grow">{t("common.loadFailedWith", { error: loadError })}</span>
          <button class="btn sm" type="button" onclick={load}>{t("common.retry")}</button>
        </div>
      </Notice>
    {:else if !view}
      <p class="fg-2" role="status">{t("common.loading")}</p>
    {:else}
      <Field label={t("ctxb.label")} hint={t("ctxb.tokens", { n: count(view.budgetTokens) })}>
        <Select label={t("ctxb.label")} bind:value={choice} disabled={busy}
          options={[
            { value: "follow", label: t("ctxb.follow", { effective: presetLabel(view.effective) }) },
            { value: "compact", label: presetLabel("compact") },
            { value: "balanced", label: presetLabel("balanced") },
            { value: "generous", label: presetLabel("generous") },
          ]} />
      </Field>
      <p class="fg-2">{t("ctxb.help")}</p>
    {/if}
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn" type="button" disabled={busy} onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn primary" type="submit" form="ctxb-form" disabled={busy || !view || !dirty}>{busy ? t("common.saving") : t("common.save")}</button>
  {/snippet}
</Drawer>
