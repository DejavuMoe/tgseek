<script lang="ts">
  import Segmented from "../../components/Segmented.svelte";
  import { api, errorText } from "../../lib/api";
  import { t } from "../../lib/i18n.svelte";
  import type { ChatAccess } from "../../lib/types";
  import { toast } from "../../lib/ui.svelte";
  import { CHAT_ACCESS, chatAccessHint, chatAccessLabel } from "../labels";

  /**
   * Who may talk to the bot in one group: owners only, the group's admins, or everyone. A choice is saved at once
   * (`PUT /api/onboarding/access`, which writes the `chat` capability of the two role rules). Picking the current
   * value of an undecided group still saves: "owners only" then counts as a decision and the owners are not asked again.
   */
  let { scopeKey, access, decided = true, name, onsaved }: {
    scopeKey: string; access: ChatAccess; decided?: boolean; name: string;
    onsaved?: (access: ChatAccess) => void;
  } = $props();

  /** The choice on screen: follows `access`, shows a new choice while it is saved and goes back when it is refused. */
  let shown = $derived(access);
  let busy = $state(false);

  async function choose(next: ChatAccess) {
    if (busy || (next === shown && decided)) return;
    const before = shown;
    shown = next;
    busy = true;
    try {
      const saved = await api<{ scopeKey: string; access: ChatAccess; decided: boolean }>("onboarding/access", "PUT", { scopeKey, access: next });
      shown = saved.access;
      toast(t("gacc.saved", { name }));
      onsaved?.(saved.access);
    } catch (err) {
      shown = before;
      toast(errorText(err), "danger");
    } finally {
      busy = false;
    }
  }
</script>

<div class="group-access" aria-busy={busy}>
  <Segmented label={t("gacc.labelNamed", { name })} value={shown} onchange={choose}
    options={CHAT_ACCESS.map((value) => ({ value, label: chatAccessLabel(value), title: chatAccessHint(value) }))} />
</div>

<style>
  .group-access { display: flex; min-width: 0; max-width: 100%; }
  .group-access[aria-busy="true"] { opacity: 0.7; pointer-events: none; }
</style>
