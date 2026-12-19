<script lang="ts">
  import { untrack } from "svelte";
  import Notice from "../../components/Notice.svelte";
  import { api, enc, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { ConversationView } from "../../lib/types";
  import { markUnsaved, toast } from "../../lib/ui.svelte";
  import SelfServiceSettings from "./SelfServiceSettings.svelte";

  let { scopeKey, locked = $bindable(false) }: { scopeKey: string; locked: boolean } = $props();
  // Mounted anew for each group (`{#key scopeKey}` in RbacTab), so the path never changes.
  const path = "chats/" + enc(untrack(() => scopeKey)) + "/conversation";
  const keys = ["selfMuteMaxSec", "selfKick", "selfDeleteMaxMin", "selfRemind", "allowModRequests", "allowMemberMusic", "allowMemberVideo"] as const;
  let view = $state<ConversationView>();
  let draft = $state<ConversationView>();
  let error = $state("");
  let busy = $state(false);
  const changes = $derived(keys.filter((key) => draft?.[key] !== view?.[key]));
  const dirty = $derived(changes.length > 0);
  // The group picker waits while the settings load or save and while they hold edits; only edits are unsaved (SM-03).
  $effect(() => {
    locked = busy || dirty;
    return () => { locked = false; };
  });
  $effect(() => {
    markUnsaved("rbac-self", dirty);
    return () => markUnsaved("rbac-self", false);
  });

  async function sync(save = false) {
    busy = true;
    error = "";
    try {
      const patch = Object.fromEntries(changes.map((key) => [key, draft?.[key]]));
      view = save ? await api<ConversationView>(path, "PUT", patch) : await api<ConversationView>(path);
      draft = { ...view };
      if (save) toast(t("conv.saved"));
    } catch (err) {
      error = errorText(err);
    } finally {
      busy = false;
    }
  }
  void sync();
</script>

<div class="card">
  {#if error}<Notice tone="danger">{error} <button class="btn sm" type="button" onclick={() => sync()}>{t("common.retry")}</button></Notice>{/if}
  {#if view && draft}
    <div class="card-body">
      <SelfServiceSettings {view} {busy} bind:selfMuteMaxSec={draft.selfMuteMaxSec} bind:selfKick={draft.selfKick}
        bind:selfDeleteMaxMin={draft.selfDeleteMaxMin} bind:selfRemind={draft.selfRemind} bind:allowModRequests={draft.allowModRequests}
        bind:allowMemberMusic={draft.allowMemberMusic} bind:allowMemberVideo={draft.allowMemberVideo} />
    </div>
    <div class="card-footer">
      <span class="grow"></span>
      <button class="btn" type="button" disabled={busy || !changes.length} onclick={() => (draft = { ...view! })}>{t("common.revert")}</button>
      <button class="btn primary" type="button" disabled={busy || !changes.length} onclick={() => sync(true)}>{t("common.save")}</button>
    </div>
  {/if}
</div>
