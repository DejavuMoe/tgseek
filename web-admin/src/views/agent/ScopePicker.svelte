<script lang="ts">
  import { t } from "../../lib/i18n.svelte";
  import type { Chat } from "../../lib/types";
  import { skillScopeLabel } from "../labels";
  import Checkbox from "../../components/Checkbox.svelte";
  import Field from "../../components/Field.svelte";
  import Icon from "../../components/Icon.svelte";
  import Select from "../../components/Select.svelte";

  /** Where a skill is on: `global`, a scope type, or full scope keys of known chats. */
  let { scopes = $bindable(["global"]), chats }: { scopes?: string[]; chats: Chat[] } = $props();

  const TYPES = ["global", "chat", "channel", "dm"];
  let custom = $state("");
  /** Known chats not picked yet, offered in the custom Select. */
  const chatOptions = $derived(chats.filter((chat) => !scopes.includes(chat.scopeKey)).map((chat) => ({ value: chat.scopeKey, label: chat.title || chat.chatId, hint: chat.scopeKey })));
  const extra = $derived(scopes.filter((scope) => !TYPES.includes(scope)));

  function toggle(scope: string, on: boolean) {
    scopes = on ? [...new Set([...scopes, scope])] : scopes.filter((item) => item !== scope);
  }
  function addCustom() {
    const value = custom.trim();
    if (value) toggle(value, true);
    custom = "";
  }
</script>

<Field label={t("skills.f.scopes")} hint={t("skills.f.scopesHint")} group>
  <div class="check-list">
    {#each TYPES as scope (scope)}
      <Checkbox checked={scopes.includes(scope)} onchange={(on) => toggle(scope, on)} label={skillScopeLabel(scope)} meta={scope} metaMono />
    {/each}
    {#each extra as scope (scope)}
      <Checkbox checked onchange={(on) => toggle(scope, on)} label={chats.find((chat) => chat.scopeKey === scope)?.title || scope} meta={scope} metaMono />
    {/each}
  </div>
  <div class="row">
    <input class="input mono grow" bind:value={custom} placeholder={t("skills.f.customScopePh")} aria-label={t("skills.f.customScope")}
      onkeydown={(event) => { if (event.key === "Enter") { event.preventDefault(); addCustom(); } }} />
    {#if chatOptions.length}<div class="scope-select"><Select size="sm" label={t("skills.f.customScope")} value="" placeholder={t("skills.f.pickChat")} options={chatOptions} onchange={(v) => { if (v) toggle(v, true); }} /></div>{/if}
    <button class="btn" type="button" onclick={addCustom} disabled={!custom.trim()}><Icon name="plus" size={14} />{t("skills.f.addScope")}</button>
  </div>
</Field>
